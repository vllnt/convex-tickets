import { v } from "convex/values";

import { mutation } from "./_generated/server.js";
import { parties, tickets } from "./tickets.js";

/**
 * Agent queue, step 1. The support agent opens a refund ticket in `billing`.
 * The hook then wakes the billing agent. A retry with the same conversation
 * returns the same ticket.
 */
export const openRefund = mutation({
  args: {
    amount: v.number(),
    conversationId: v.string(),
    currency: v.union(v.literal("EUR"), v.literal("USD")),
    customerRef: v.string(),
  },
  handler: async (ctx, args): Promise<string> => {
    return await tickets.open(ctx, {
      actor: parties.support,
      fields: { amount: args.amount, currency: args.currency },
      idempotencyKey: `refund:${args.conversationId}`,
      queue: "billing",
      subjectRef: args.customerRef,
      title: "Refund for a double charge",
    });
  },
  returns: v.string(),
});

/** Agent queue, step 2. The support agent answers the billing agent's question with a typed field. */
export const answerOrderId = mutation({
  args: { orderId: v.string(), ticketId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const reply = await tickets.reply(ctx, {
      actor: parties.support,
      body: `Order ${args.orderId}.`,
      fields: { orderId: args.orderId },
      queue: "billing",
      ticketId: args.ticketId,
    });
    return reply.ok && reply.resumed;
  },
  returns: v.boolean(),
});

/**
 * Human queue. An approver claims and decides. The queue has no lease, so the
 * claim never expires on its own: a person may take a day.
 */
export const decideApproval = mutation({
  args: { approved: v.boolean(), ticketId: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const claim = await tickets.claim(ctx, {
      actor: parties.approver,
      ticketId: args.ticketId,
    });
    if (!claim.ok) throw new Error(`cannot claim: ${claim.reason}`);
    await tickets.resolve(ctx, {
      actor: parties.approver,
      claimSeq: claim.claimSeq,
      queue: "approvals",
      resolution: "completed",
      result: { approved: args.approved },
      ticketId: args.ticketId,
    });
    return null;
  },
  returns: v.null(),
});
