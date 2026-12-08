import { v } from "convex/values";

import type {
  TicketDetail,
  TicketEvent,
  TicketView,
  TypedTicket,
} from "../../src/client/index.js";
import { ticketEvent } from "../../src/client/index.js";
import { definedProps } from "../../src/shared.js";

import { internal } from "./_generated/api.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./_generated/server.js";
import { parties, strictTickets, tickets } from "./tickets.js";

/** Run once per deploy: writes queues, states, field types and the hook handle. */
export const syncTickets = internalMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    await tickets.sync(ctx);
    await strictTickets.sync(ctx);
    return null;
  },
  returns: v.null(),
});

type BillingTicket = TicketView &
  TypedTicket<(typeof tickets.queues)["billing"]>;

/** Claims an unstarted ticket or keeps one the agent holds. Returns the claim sequence, or undefined to stop. */
async function claimFor(
  ctx: MutationCtx,
  ticket: BillingTicket,
): Promise<number | undefined> {
  const actor = parties.billing;
  if (ticket.category === "unstarted") {
    const claim = await tickets.claim(ctx, {
      actor,
      ticketId: ticket.ticketId,
    });
    return claim.ok ? claim.claimSeq : undefined;
  }
  const holds =
    ticket.category === "started" && ticket.assigneeRef === actor.ref;
  return holds ? ticket.claimSeq : undefined;
}

/** Asks the requester which order was charged twice. */
async function askForOrder(
  ctx: MutationCtx,
  ticket: BillingTicket,
  claimSeq: number,
): Promise<void> {
  await tickets.requestInput(ctx, {
    actor: parties.billing,
    body: "Which order was charged twice?",
    claimSeq,
    fields: ["orderId"],
    queue: "billing",
    ticketId: ticket.ticketId,
  });
}

/** Opens an approval ticket for a human and holds the refund on it. */
async function askForApproval(
  ctx: MutationCtx,
  ticket: BillingTicket,
  claimSeq: number,
): Promise<void> {
  const actor = parties.billing;
  const childId = await tickets.open(ctx, {
    actor,
    fields: { amount: ticket.fields.amount ?? 0 },
    parentId: ticket.ticketId,
    queue: "approvals",
    title: `Approve a refund of ${ticket.fields.amount ?? 0} ${ticket.fields.currency ?? ""}`,
  });
  await tickets.hold(ctx, {
    actor,
    blockers: [childId],
    claimSeq,
    reason: "needs a human approval",
    ticketId: ticket.ticketId,
  });
}

/** Resolves the refund with the human's answer on the approval ticket. */
async function settle(
  ctx: MutationCtx,
  ticket: BillingTicket,
  {
    approval,
    claimSeq,
  }: { approval: TicketDetail["blockers"][number]; claimSeq: number },
): Promise<void> {
  const child = await tickets.get(ctx, { ticketId: approval.ticketId });
  const approved =
    approval.completed && child?.ticket.result?.approved === true;
  await tickets.resolve(ctx, {
    actor: parties.billing,
    body: approved
      ? "Refunded to the original card."
      : "The refund was not approved.",
    claimSeq,
    queue: "billing",
    resolution: approved ? "completed" : "rejected",
    result: approved
      ? { refunded: true, refundId: `re_${String(ticket.fields.orderId)}` }
      : { refunded: false },
    ticketId: ticket.ticketId,
  });
}

/**
 * The billing agent, scripted. A real app runs an LLM here (for example with
 * @convex-dev/agent); this one follows the refund example's steps so the flow
 * runs end to end: claim, ask for the order number, ask a human to approve,
 * then resolve with a typed result.
 */
export const runBillingAgent = internalMutation({
  args: { ticketId: v.string() },
  handler: async (ctx, { ticketId }): Promise<null> => {
    const detail = await tickets.get(ctx, { ticketId, view: "internal" });
    if (!detail || !tickets.isIn(detail.ticket, "billing")) return null;
    const ticket = detail.ticket;
    const claimSeq = await claimFor(ctx, ticket);
    if (claimSeq === undefined) return null;
    const [approval] = detail.blockers;
    if (ticket.fields.orderId === undefined) {
      await askForOrder(ctx, ticket, claimSeq);
    } else if (approval) {
      await settle(ctx, ticket, { approval, claimSeq });
    } else {
      await askForApproval(ctx, ticket, claimSeq);
    }
    return null;
  },
  returns: v.null(),
});

async function record(
  ctx: MutationCtx,
  mount: string,
  e: TicketEvent,
): Promise<void> {
  await ctx.db.insert("ticketEvents", {
    actorRef: e.actor.ref,
    ...definedProps({ assigneeRef: e.assigneeRef }),
    at: e.at,
    blocked: e.blocked,
    category: e.category,
    mount,
    queue: e.queue,
    seq: e.seq,
    state: e.state,
    ticketId: e.ticketId,
    type: e.type,
  });
}

/**
 * The example's hook. The component schedules it after every transition.
 * It logs the event, then wakes the billing agent when there is work for it:
 * new, returned or unblocked billing work, or an answer or resume on a ticket
 * it holds. A real app would enqueue an agent run on @convex-dev/workpool here.
 */
export const onEvent = internalMutation({
  args: ticketEvent,
  handler: async (ctx, e): Promise<null> => {
    await record(ctx, "tickets", e);
    const newWork =
      e.queue === "billing" && e.category === "unstarted" && !e.blocked;
    const wakeHolder =
      (e.type === "input_provided" || e.type === "resumed") &&
      e.assigneeRef === parties.billing.ref;
    if (newWork || wakeHolder) {
      await ctx.scheduler.runAfter(
        0,
        internal.internal_mutations.runBillingAgent,
        {
          ticketId: e.ticketId,
        },
      );
    }
    return null;
  },
  returns: v.null(),
});

/** A hook that only logs. Tests use it to check delivery and order. */
export const recordOnly = internalMutation({
  args: ticketEvent,
  handler: async (ctx, e): Promise<null> => {
    await record(ctx, "tickets", e);
    return null;
  },
  returns: v.null(),
});

/** A hook that always throws: the ticket move it follows must stay in place. */
export const failingHook = internalMutation({
  args: ticketEvent,
  handler: (): Promise<null> =>
    Promise.reject(new Error("this hook fails on purpose")),
  returns: v.null(),
});
