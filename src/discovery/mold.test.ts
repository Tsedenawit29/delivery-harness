import { describe, expect, it, vi } from "vitest";
import {
  applyChangeOrderToMold,
  renderMoldMarkdown,
  runGenericDiscovery,
  type DiscoveryWorldClientLike,
} from "./mold.js";

describe("Dynamic Multi-Persona Discovery & Mold Builder", () => {
  it("discovers an unknown Friday client from view(), policy docs, and suggested_questions", async () => {
    const asked: Array<{ persona_id: string; question: string }> = [];

    const mockClient: DiscoveryWorldClientLike = {
      view: vi.fn(async () => ({
        scenario: {
          id: "northwind-claims",
          title: "Northwind Claims Desk",
          instruction_md:
            "Process warranty claims and run schedule.daily_digest at 18:00 posting to #ops-digest.",
        },
        personas: [
          {
            id: "maya",
            display_name: "Maya Lin · Finance Manager",
            role: "finance-manager",
            suggested_questions: ["What claim amount needs manager approval?"],
          },
          {
            id: "devon",
            display_name: "Devon Patel · Platform Engineer",
            role: "it-engineer",
            suggested_questions: ["Which transient errors happen in claims?"],
          },
        ],
      })),
      listTools: vi.fn(async () => [
        { name: "view", inputSchema: { type: "object", properties: {} } },
        {
          name: "kb_list",
          inputSchema: { type: "object", properties: {}, required: [] },
        },
        {
          name: "kb_read",
          inputSchema: {
            type: "object",
            properties: { doc_id: { type: "string" } },
            required: ["doc_id"],
          },
        },
        {
          name: "claims_get",
          inputSchema: {
            type: "object",
            properties: { claim_id: { type: "string" } },
            required: ["claim_id"],
          },
        },
        {
          name: "claims_payout",
          inputSchema: {
            type: "object",
            properties: {
              claim_id: { type: "string" },
              amount: { type: "integer" },
              idempotency_key: { type: "string" },
            },
            required: ["claim_id", "amount", "idempotency_key"],
          },
        },
        {
          name: "teamchat_request_approval",
          inputSchema: {
            type: "object",
            properties: {
              channel: { type: "string" },
              subject: { type: "string" },
              amount: { type: "integer" },
              reason: { type: "string" },
              idempotency_key: { type: "string" },
            },
            required: ["channel", "subject", "amount", "reason", "idempotency_key"],
          },
        },
      ]),
      callScenarioTool: vi.fn(async (name: string, args?: Record<string, unknown>) => {
        if (name === "kb_list") {
          return { docs: [{ doc_id: "warranty-v1" }] };
        }
        if (name === "kb_read" && args?.doc_id === "warranty-v1") {
          return {
            body: "R1 — Cover manufacturing defects within 90 days.\nR2 — Escalate any safety injury or legal threat.",
          };
        }
        return {};
      }) as DiscoveryWorldClientLike["callScenarioTool"],
      askPerson: vi.fn(async (personaId: string, question: string) => {
        asked.push({ persona_id: personaId, question });
        if (personaId === "maya") {
          if (question.includes("manager approval")) {
            return {
              persona_id: personaId,
              question,
              answer: {
                answer: "Any payout over $500 needs approval in #claims-approvals before paying.",
              },
            };
          }
          // Repeat same fallback answer to verify early short-circuit
          return {
            persona_id: personaId,
            question,
            answer: { answer: "Nothing else to add." },
          };
        }
        return {
          persona_id: personaId,
          question,
          answer: {
            answer: "Expect HTTP 503 service_unavailable errors and duplicate deliveries; always send idempotency_key.",
          },
        };
      }),
    };

    const { mold, questionsAsked } = await runGenericDiscovery({
      client: mockClient,
      productId: "northwind-claims",
      version: "1.0.0",
      orderId: "nw-order-1",
      runId: "run-nw-1",
      clientName: "Northwind Claims",
      requestText: "Automate warranty claims",
    });

    expect(questionsAsked).toBeGreaterThanOrEqual(2);
    // Maya's suggested question must be asked first
    expect(asked[0]).toEqual({
      persona_id: "maya",
      question: "What claim amount needs manager approval?",
    });
    // Maya repeated "Nothing else to add." twice -> stopped early before exhausting 6 Qs
    const mayaCount = asked.filter((a) => a.persona_id === "maya").length;
    expect(mayaCount).toBeLessThanOrEqual(3);

    expect(mold.policy_docs["kb:warranty-v1"]).toContain("90 days");
    expect(mold.approval_policy.threshold_cents).toBe(50000);
    expect(mold.approval_policy.channel).toBe("claims-approvals");
    expect(mold.escalation_policy.triggers).toContain("safety_or_injury");
    expect(mold.scheduled_jobs.some((j) => j.kind === "schedule.daily_digest")).toBe(
      true,
    );
    expect(mold.rules.some((r) => r.id === "R1")).toBe(true);

    const md = renderMoldMarkdown(mold);
    expect(md).toContain("Northwind Claims");
    expect(md).toContain("schedule.daily_digest");
  });

  it("explicitly records defaults_assumed when discovery leaves limits unspecified, and updates them on change order", async () => {
    const mockClient: DiscoveryWorldClientLike = {
      view: vi.fn(async () => ({
        scenario: { title: "Sparse Client", instruction_md: "Handle incoming tasks." },
        personas: [{ id: "alex", role: "owner", suggested_questions: [] }],
      })),
      listTools: vi.fn(async () => [
        {
          name: "teamchat_request_approval",
          inputSchema: { type: "object", properties: { channel: { type: "string" } }, required: ["channel"] },
        },
      ]),
      callScenarioTool: vi.fn(async () => ({})) as DiscoveryWorldClientLike["callScenarioTool"],
      askPerson: vi.fn(async (personaId: string, question: string) => ({
        persona_id: personaId,
        question,
        answer: "Just handle routine cases politely.",
      })),
    };

    const { mold: v1 } = await runGenericDiscovery({
      client: mockClient,
      productId: "sparse-app",
      version: "1.0.0",
      orderId: "sp-1",
      runId: "run-sp-1",
      clientName: "Sparse Client",
      requestText: "Handle incoming tasks.",
    });

    expect(v1.approval_policy.source).toBe("default");
    expect(
      v1.defaults_assumed.some((d) => d.field === "approval_policy.threshold_cents"),
    ).toBe(true);
    expect(
      v1.defaults_assumed.some((d) => d.field === "approval_policy.channel"),
    ).toBe(true);

    const v2 = applyChangeOrderToMold({
      previous: v1,
      newVersion: "2.0.0",
      orderId: "sp-change-1",
      runId: "run-sp-1",
      requestText: "Lower approval threshold to $150 and post in #urgent-approvals.",
    });

    expect(v2.version).toBe("2.0.0");
    expect(v2.approval_policy.threshold_cents).toBe(15000);
    expect(v2.approval_policy.channel).toBe("urgent-approvals");
    expect(
      v2.defaults_assumed.some((d) => d.field === "approval_policy.threshold_cents"),
    ).toBe(false);
    expect(v2.change_history).toHaveLength(1);
  });

  it("parses Euro inclusive approval thresholds (€300.00 or more) and caches zero-arg info tools", async () => {
    const mockClient: DiscoveryWorldClientLike = {
      view: vi.fn(async () => ({
        scenario: { id: "box-desk", title: "Box Desk", instruction_md: "Handle weekly box tickets." },
        personas: [
          { id: "aoife", display_name: "Aoife · Accounts", role: "accounts", suggested_questions: [] },
          { id: "tomas", display_name: "Tomás · Office accounts", role: "account-manager", suggested_questions: [] },
        ],
      })),
      listTools: vi.fn(async () => [
        { name: "kitchen_get_cutoffs", inputSchema: { type: "object", properties: {}, required: [] } },
        { name: "teamchat_request_approval", inputSchema: { type: "object", properties: { channel: { type: "string" } }, required: ["channel"] } },
      ]),
      callScenarioTool: vi.fn(async (name: string) => {
        if (name === "kitchen_get_cutoffs") return { tuesday: "Sunday 18:00" };
        return {};
      }) as DiscoveryWorldClientLike["callScenarioTool"],
      askPerson: vi.fn(async (personaId: string, question: string) => {
        if (personaId === "aoife" && /threshold|approval/i.test(question)) {
          return {
            persona_id: personaId,
            question,
            answer: "Refunds of €300.00 or more need my approval in #accounts before money moves.",
          };
        }
        if (personaId === "tomas" && /office/i.test(question)) {
          return {
            persona_id: personaId,
            question,
            answer: "Office accounts are invoiced monthly and cancellations need Tomás approval.",
          };
        }
        return { persona_id: personaId, question, answer: "Ask me about anything specific." };
      }),
    };

    const { mold } = await runGenericDiscovery({
      client: mockClient,
      productId: "box-desk",
      version: "1.0.0",
      orderId: "box-1",
      runId: "run-box-1",
      clientName: "Box Desk",
      requestText: "Handle boxes",
      enableLlmFollowUps: false,
    });

    expect(mold.approval_policy.threshold_cents).toBe(30000);
    expect(mold.approval_policy.inclusive).toBe(true);
    expect(mold.approval_policy.channel).toBe("accounts");
    expect(mold.approval_policy.source).toBe("discovered");
    expect(mold.policy_docs["info:kitchen_get_cutoffs"]).toContain("Sunday 18:00");
    expect(mold.rules.some((r) => /Office accounts/i.test(r.summary))).toBe(true);
    expect(mold.rules.some((r) => /Ask me about anything specific/i.test(r.summary))).toBe(false);
  });
});
