import { defineQueue, Tickets } from "../../src/client/index.js";
import {
  agentQueue,
  deskQueue,
  projectQueue,
} from "../../src/client/presets.js";
import { inOrder } from "../../src/shared.js";

import { components, internal } from "./_generated/api.js";

const MINUTE = 60_000;

/**
 * The example app's queues. One mount, four queues, one hook:
 * - `billing`: worked by an AI agent. Lease on (5 minutes), due in an hour.
 * - `approvals`: worked by people. Lease off, so an approver may hold a ticket for days.
 * - `billing-humans`: the desk preset, where billing escalates.
 * - `eng`: the project preset with an estimate field.
 */
const queues = inOrder(
  {
    approvals: defineQueue({
      fields: { amount: { required: true, type: "number" } },
      policy: { leaseMs: null },
      result: { approved: { required: true, type: "boolean" } },
    }),
    billing: defineQueue(
      agentQueue({
        fields: {
          amount: { required: true, type: "number" },
          currency: { options: ["EUR", "USD"], required: true, type: "enum" },
          orderId: { type: "string" },
        },
        policy: {
          dueInMs: 60 * MINUTE,
          escalateTo: "billing-humans",
          maxHops: 6,
        },
        result: {
          refunded: { required: true, type: "boolean" },
          refundId: { type: "string" },
        },
      }),
    ),
    "billing-humans": defineQueue(deskQueue()),
    eng: defineQueue(
      projectQueue({ fields: { estimate: { type: "number" } } }),
    ),
  },
  ["billing", "approvals", "billing-humans", "eng"],
);

/** The main mount's client. The explicit type keeps the generated api from referring back to itself. */
export const tickets: Tickets<typeof queues> = new Tickets<typeof queues>(
  components.tickets,
  {
    onEvent: internal.internal_mutations.onEvent,
    queues,
  },
);

const strictQueues = { jobs: defineQueue({}) };

/** A second mount of the same component, with a hook that always throws. */
export const strictTickets: Tickets<typeof strictQueues> = new Tickets<
  typeof strictQueues
>(components.strictTickets, {
  limits: { opensPerMinute: 2 },
  onEvent: internal.internal_mutations.failingHook,
  queues: strictQueues,
  retentionMs: 30 * 24 * 60 * MINUTE,
});

/** The parties of the refund example. In a real app the host binds these from its auth. */
export const parties = {
  approver: { kind: "human", ref: "user:approver" },
  billing: { kind: "agent", ref: "agent:billing" },
  coder: { kind: "agent", ref: "agent:coder" },
  lead: { kind: "human", ref: "user:lead" },
  support: { kind: "agent", ref: "agent:support" },
} as const;
