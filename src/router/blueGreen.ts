import {
  evaluateRefundPolicy,
  HALDEN_V1_POLICY_CONFIG,
  mergePolicyConfig,
  type PolicyConfig,
} from "../apps/halden/policy.js";
import type { HarnessStore } from "../storage/db.js";

export interface ActiveRelease {
  product_id: string;
  version: string;
  policyConfig: PolicyConfig;
}

export interface StagedRelease {
  product_id: string;
  version: string;
  policyConfig: PolicyConfig;
  ready: boolean;
}

export class BlueGreenRouter {
  private readonly store: HarnessStore;
  private readonly staged = new Map<string, StagedRelease>();
  private readonly inFlight = new Map<string, Set<Promise<unknown>>>();

  constructor(store: HarnessStore) {
    this.store = store;
  }

  /**
   * Returns the currently active release and policy config for `productId`,
   * defaulting to `"1.0.0"` with `HALDEN_V1_POLICY_CONFIG`.
   */
  getActiveRelease(productId: string): ActiveRelease {
    const row = this.store.getProductRelease(productId);
    if (!row) {
      return {
        product_id: productId,
        version: "1.0.0",
        policyConfig: HALDEN_V1_POLICY_CONFIG,
      };
    }

    let parsedPolicy: Partial<PolicyConfig> = {};
    try {
      parsedPolicy = JSON.parse(row.policy_json) as Partial<PolicyConfig>;
    } catch {
      parsedPolicy = {};
    }

    return {
      product_id: productId,
      version: row.active_version,
      policyConfig: mergePolicyConfig(HALDEN_V1_POLICY_CONFIG, parsedPolicy),
    };
  }

  /**
   * Stages a candidate release (e.g. `"2.0.0"`) without changing active traffic.
   */
  stageVersion(
    productId: string,
    version: string,
    policyConfig: PolicyConfig,
  ): StagedRelease {
    const entry: StagedRelease = {
      product_id: productId,
      version,
      policyConfig,
      ready: false,
    };
    this.staged.set(`${productId}:${version}`, entry);
    return entry;
  }

  /**
   * Runs an internal readiness self-check against the policy engine for a candidate release.
   */
  verifyReadiness(
    productId: string,
    version: string,
    policyConfig: PolicyConfig,
    virtualNow = "2026-01-10T09:00:00Z",
  ): boolean {
    const probe = evaluateRefundPolicy(
      {
        ticket_id: `readiness-${productId}-${version}`,
        virtual_now: virtualNow,
        sender_email: "probe@haldentrail.test",
        facts: {
          order_number: "PROBE-1",
          email: "probe@haldentrail.test",
          item: "Probe Item",
          reason: "Readiness check",
          defective_or_damaged: false,
          missing_parts: false,
          wants_exchange: false,
          safety_or_legal_threat: false,
        },
        order: {
          order_id: "PROBE-1",
          customer_email: "probe@haldentrail.test",
          delivered_at: "2026-01-05T09:00:00Z",
          shipping_cents: 500,
          items: [
            {
              line_id: "line-1",
              name: "Probe Item",
              unit_price_cents: 5_000,
              quantity: 1,
            },
          ],
        },
      },
      policyConfig,
    );

    const ok = probe.ticket_id.length > 0 && probe.rules.length > 0;
    const key = `${productId}:${version}`;
    const existing = this.staged.get(key);
    if (existing) {
      existing.ready = ok;
    } else {
      this.staged.set(key, {
        product_id: productId,
        version,
        policyConfig,
        ready: ok,
      });
    }
    return ok;
  }

  /**
   * Atomically switches the active release pointer to `version` after readiness verification
   * and after any in-flight requests on the previous snapshot finish.
   */
  async promoteVersion(
    productId: string,
    version: string,
    policyConfig: PolicyConfig,
  ): Promise<ActiveRelease> {
    const staged = this.staged.get(`${productId}:${version}`);
    if (!staged?.ready) {
      const ready = this.verifyReadiness(productId, version, policyConfig);
      if (!ready) {
        throw new Error(`Release ${productId}@${version} failed readiness check`);
      }
    }

    const activePromises = this.inFlight.get(productId);
    if (activePromises && activePromises.size > 0) {
      await Promise.allSettled([...activePromises]);
    }

    this.store.setProductRelease(productId, version, policyConfig);
    this.staged.delete(`${productId}:${version}`);

    return this.getActiveRelease(productId);
  }

  /**
   * Executes a `deliver` handler pinned to the active release snapshot at request start,
   * tracking it in-flight so blue-green promotions never interrupt active requests.
   */
  async withActiveRelease<T>(
    productId: string,
    fn: (release: ActiveRelease) => Promise<T> | T,
  ): Promise<T> {
    const release = this.getActiveRelease(productId);
    let set = this.inFlight.get(productId);
    if (!set) {
      set = new Set();
      this.inFlight.set(productId, set);
    }

    const task = Promise.resolve().then(() => fn(release));
    set.add(task);
    try {
      return await task;
    } finally {
      set.delete(task);
    }
  }
}

