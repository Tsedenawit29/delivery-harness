import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateRefundPolicy } from "../src/apps/halden/policy.js";
import { ContractHandlers } from "../src/contract/handlers.js";
import { BlueGreenRouter } from "../src/router/blueGreen.js";
import { createStore, HarnessStore } from "../src/storage/db.js";

const noopLog = () => {};

describe("Blue-Green Deployment & Change Orders (v1 -> v2)", () => {
  let store: HarnessStore;
  let router: BlueGreenRouter;

  beforeEach(() => {
    store = createStore(":memory:");
    router = new BlueGreenRouter(store);
  });

  afterEach(() => {
    store.close();
  });

  it("serves 1.0.0 during change build, switches to 2.0.0 after report_change_live, and applies v2 policy overrides", async () => {
    let releaseChangeDiscovery!: () => void;
    const changeDiscoveryGate = new Promise<void>((resolve) => {
      releaseChangeDiscovery = resolve;
    });

    const observedStates: string[] = [];
    const origUpdate = store.updateOrderStatusByKey.bind(store);
    vi.spyOn(store, "updateOrderStatusByKey").mockImplementation(
      (key, state, stage, release) => {
        observedStates.push(state);
        return origUpdate(key, state, stage, release);
      },
    );

    const mockWorldClient = {
      view: vi.fn().mockResolvedValue({ personas: [{ persona_id: "sam" }] }),
      askPerson: vi.fn().mockResolvedValue({
        persona_id: "sam",
        question: "policy?",
        answer: "unused",
      }),
      markBuildComplete: vi.fn().mockResolvedValue({ ok: true }),
      reportChangeLive: vi.fn().mockImplementation(async () => {
        await changeDiscoveryGate;
        return { ok: true };
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const tmpRoot = mkdtempSync(join(tmpdir(), "vdh-bg-test-"));
    const handlers = new ContractHandlers(store, noopLog, {
      router,
      productsDir: join(tmpRoot, "products"),
      holdoutsDir: join(tmpRoot, "holdouts"),
      worldClientFactory: () => mockWorldClient,
    });

    try {
      // Seed v1 active release
      await router.promoteVersion(
        "halden-refund-desk",
        "1.0.0",
        router.getActiveRelease("halden-refund-desk").policyConfig,
      );

      // Start an in-flight v1 request before change order completes
      let resolveInFlight!: () => void;
      const inFlightBarrier = new Promise<void>((resolve) => {
        resolveInFlight = resolve;
      });
      const inFlightPromise = router.withActiveRelease(
        "halden-refund-desk",
        async (release) => {
          await inFlightBarrier;
          return release.version;
        },
      );

      // Submit mid-shift change order (ask_person skipped; parsed directly from request_text)
      const submitRes = handlers.submitOrder({
        order_id: "chg-1",
        run_id: "run-bg",
        kind: "change",
        product_id: "halden-refund-desk",
        request_text:
          "Update return window to 14 days, restocking fee to 20%, approval limit to $500, non-returnable categories: electronics.",
        virtual_now: "2026-01-20T09:00:00Z",
        world: {
          mcp_url: "https://world.test/mcp",
          factory_token: "f-tok",
        },
      });
      expect(submitRes).toEqual({ accepted: true, product_id: "halden-refund-desk" });

      // Wait briefly for worker to reach reportChangeLive gate
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Verify ask_person was skipped during mid-shift change order
      expect(mockWorldClient.askPerson).not.toHaveBeenCalled();

      // While in-flight v1 request is still open, deliver MUST still serve 1.0.0
      const duringBuild = await handlers.deliver({
        request_id: "req-during-build",
        product_id: "halden-refund-desk",
        order_id: "chg-1",
      });
      expect(duringBuild.served_by_version).toBe("1.0.0");

      // Release in-flight v1 request and change gate
      resolveInFlight();
      expect(await inFlightPromise).toBe("1.0.0");
      releaseChangeDiscovery();

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(observedStates).toEqual([
        "discovering",
        "building",
        "testing",
        "deploying",
        "live",
      ]);
      expect(mockWorldClient.reportChangeLive).toHaveBeenCalledWith("chg-1", "2.0.0");
      expect(handlers.orderStatus({ order_id: "chg-1" })).toEqual({
        state: "live",
        stage: "active",
        release: "2.0.0",
      });

      // Immediately after report_change_live, deliver serves 2.0.0
      const afterPromote = await handlers.deliver({
        request_id: "req-after-promote",
        product_id: "halden-refund-desk",
        order_id: "chg-1",
      });
      expect(afterPromote.served_by_version).toBe("2.0.0");

      // Verify v2 policy overrides are active and deterministic relative to virtual_now
      const activeV2 = router.getActiveRelease("halden-refund-desk");
      expect(activeV2.policyConfig.returnWindowDays).toBe(14);
      expect(activeV2.policyConfig.openedRestockingFeePct).toBe(20);
      expect(activeV2.policyConfig.approvalLimitCents).toBe(50_000);
      expect(activeV2.policyConfig.nonReturnableCategories).toEqual(["electronics"]);

      // $400 refund is auto-approved under v2 ($500 limit), and day 15 (> 14 days) is late store credit
      const v2Decision = evaluateRefundPolicy(
        {
          ticket_id: "t-v2-1",
          virtual_now: "2026-01-16T09:00:00Z", // day 15 (> 14-day v2 window)
          facts: {
            order_number: "HT-900",
            email: "buyer@example.com",
            item: "Alpine Jacket",
            reason: "Too large",
            defective_or_damaged: false,
            missing_parts: false,
            wants_exchange: false,
            safety_or_legal_threat: false,
          },
          order: {
            order_id: "HT-900",
            customer_email: "buyer@example.com",
            delivered_at: "2026-01-01T12:00:00Z",
            items: [
              {
                line_id: "line-1",
                name: "Alpine Jacket",
                unit_price_cents: 40_000,
                quantity: 1,
              },
            ],
          },
        },
        activeV2.policyConfig,
      );

      expect(v2Decision.action).toBe("store_credit");
      expect(v2Decision.amount_cents).toBe(44_000); // $400 + 10% late bonus
      expect(v2Decision.requires_approval).toBe(false); // <= $500 v2 limit
    } finally {
      handlers.dispose();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

