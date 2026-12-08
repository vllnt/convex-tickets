import { v } from "convex/values";

import { SYSTEM_PARTY } from "../shared.js";

import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./_generated/server.js";
import type { Environment, Ticket } from "./engine.js";
import {
  escalateTicket,
  makeEnvironment,
  queueOf,
  removeBlocker,
  seal,
  stopLease,
  transition,
} from "./engine.js";
import { landingState, loadConfig } from "./queues.js";

/** Rows deleted per purge pass before the purge reschedules itself. */
export const PURGE_BATCH = 200;

/**
 * Lease timer. Runs at the lease's expiry. Does nothing when the lease the timer
 * belongs to is gone (a renewal keeps the lease row, a claim or resume makes a new one,
 * so the old timer ends), or when the queue no longer has leases; follows a
 * renewal by rescheduling; otherwise returns the ticket to its queue, or
 * escalates it after `maxReturns` expiries, once.
 *
 * Args: `ticketId`, the `claimSeq` the timer was set for, and its `leaseId`.
 * Returns null. Throws no coded error.
 */
export const expireLease = internalMutation({
  args: {
    claimSeq: v.number(),
    leaseId: v.id("leases"),
    ticketId: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await ctx.db.get("tickets", args.ticketId);
    const lease = await ctx.db
      .query("leases")
      .withIndex("by_ticket", (q) => q.eq("ticketId", args.ticketId))
      .unique();
    if (
      !ticket ||
      lease?._id !== args.leaseId ||
      ticket.claimSeq !== args.claimSeq
    )
      return null;
    const queue = await queueOf(environment, ticket.queue);
    if (queue.policy.leaseMs === null) return null;
    if (lease.expiresAt > environment.now) {
      await ctx.scheduler.runAt(
        lease.expiresAt,
        internal.internal_mutations.expireLease,
        args,
      );
      return null;
    }
    await stopLease(environment, ticket._id);
    await expire(environment, ticket, queue);
    return null;
  },
  returns: v.null(),
});

/** After a lease expired: return the ticket to its queue, or escalate it once after `maxReturns` expiries. */
async function expire(
  environment: Environment,
  ticket: Ticket,
  queue: Doc<"queues">,
): Promise<void> {
  const leaseExpiryCount = ticket.leaseExpiryCount + 1;
  const escalates =
    leaseExpiryCount >= queue.policy.maxReturns &&
    queue.policy.escalateTo !== undefined &&
    ticket.escalatedAt === undefined;
  if (escalates) {
    await escalateTicket(environment, ticket, {
      actor: SYSTEM_PARTY,
      extra: { leaseExpiryCount },
      reason: `lease expired ${leaseExpiryCount} times`,
    });
    return;
  }
  await transition(environment, ticket, {
    meta: { actor: SYSTEM_PARTY, type: "lease_expired" },
    patch: {
      assigneeKind: undefined,
      assigneeRef: undefined,
      category: "unstarted",
      claimSeq: ticket.claimSeq + 1,
      leaseExpiryCount,
      state: landingState(queue, "unstarted"),
    },
  });
}

/**
 * Due timer. Emits `due_breached` once, and escalates when the queue policy says so and the ticket has not escalated yet.
 * Does nothing when the due time changed, the breach was already recorded, or the ticket is done or canceled.
 *
 * Args: `ticketId` and the `dueAt` the timer was set for.
 * Returns null. Throws no coded error.
 */
export const dueTimer = internalMutation({
  args: { dueAt: v.number(), ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await ctx.db.get("tickets", args.ticketId);
    if (ticket?.dueAt !== args.dueAt || ticket.dueBreachedAt !== undefined)
      return null;
    if (ticket.category === "done" || ticket.category === "canceled")
      return null;
    const breached = await transition(environment, ticket, {
      meta: { actor: SYSTEM_PARTY, type: "due_breached" },
      patch: { dueBreachedAt: environment.now },
    });
    await escalateOnDue(environment, breached);
    return null;
  },
  returns: v.null(),
});

/** Escalate a ticket past its due time when the queue asks for it and the ticket has not escalated yet. */
async function escalateOnDue(
  environment: Environment,
  breached: Ticket,
): Promise<void> {
  const queue = await queueOf(environment, breached.queue);
  if (
    queue.policy.escalateOnDue === true &&
    breached.escalatedAt === undefined
  ) {
    await escalateTicket(environment, breached, {
      actor: SYSTEM_PARTY,
      reason: "due time passed",
    });
  }
}

/**
 * Seal timer. Seals a ticket at the end of its reopen window. Does nothing when
 * the ticket was reopened since: its end time no longer matches the one the
 * timer was set for. A move between done (or canceled) states keeps the timer.
 *
 * Args: `ticketId` and `endedAt`, the end time the timer was set for.
 * Returns null. Throws no coded error.
 */
export const sealTimer = internalMutation({
  args: { endedAt: v.number(), ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await ctx.db.get("tickets", args.ticketId);
    if (!ticket || ticket.closedAt !== undefined) return null;
    if ((ticket.resolvedAt ?? ticket.canceledAt) !== args.endedAt) return null;
    await seal(environment, ticket, SYSTEM_PARTY);
    return null;
  },
  returns: v.null(),
});

/**
 * Retention purge. Deletes sealed tickets older than `retentionMs` with their
 * messages, history and links, in batches (a sealed ticket has no lease row), rescheduling itself until
 * nothing is left. Idempotent. Does nothing when retention is off (the default).
 *
 * Args: optional `batch`, the most rows to delete per kind in one pass (default `PURGE_BATCH`).
 * Returns `{ deleted, more }`: the rows deleted in this pass, and whether the purge rescheduled itself. Throws no coded error.
 */
export const purge = internalMutation({
  args: { batch: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const config = await loadConfig(ctx);
    if (config.retentionMs === undefined) return { deleted: 0, more: false };
    const environment = await makeEnvironment(ctx);
    const batch = Math.max(1, Math.floor(args.batch ?? PURGE_BATCH));
    const cutoff = environment.now - config.retentionMs;
    const ticket = await ctx.db
      .query("tickets")
      .withIndex("by_closed", (q) => q.gt("closedAt", 0).lt("closedAt", cutoff))
      .first();
    if (!ticket) return { deleted: 0, more: false };
    const id = ticket._id;
    const rows = await purgeRows(ctx, id, batch);
    const deleted = await deleteRows(environment, rows);
    const full = [
      rows.messages,
      rows.transitions,
      rows.outgoing,
      rows.incoming,
    ].some((list) => list.length === batch);
    if (!full) await ctx.db.delete("tickets", id);
    await ctx.scheduler.runAfter(0, internal.internal_mutations.purge, {
      batch,
    });
    return { deleted: full ? deleted : deleted + 1, more: true };
  },
  returns: v.object({ deleted: v.number(), more: v.boolean() }),
});

/** The rows of one sealed ticket that a purge pass deletes. */
type PurgeRows = {
  incoming: Doc<"links">[];
  messages: Doc<"messages">[];
  outgoing: Doc<"links">[];
  transitions: Doc<"transitions">[];
};

/** Read up to `batch` rows of each kind that belong to ticket `id`. */
async function purgeRows(
  ctx: MutationCtx,
  id: Id<"tickets">,
  batch: number,
): Promise<PurgeRows> {
  const [messages, transitions, outgoing, incoming] = await Promise.all([
    ctx.db
      .query("messages")
      .withIndex("by_ticket_seq", (q) => q.eq("ticketId", id))
      .take(batch),
    ctx.db
      .query("transitions")
      .withIndex("by_ticket_seq", (q) => q.eq("ticketId", id))
      .take(batch),
    ctx.db
      .query("links")
      .withIndex("by_ticket", (q) => q.eq("ticketId", id))
      .take(batch),
    ctx.db
      .query("links")
      .withIndex("by_target", (q) => q.eq("toTicketId", id))
      .take(batch),
  ]);
  return { incoming, messages, outgoing, transitions };
}

/** Delete the rows of one purge pass, outgoing links first. Returns the number of deleted rows. */
async function deleteRows(
  environment: Environment,
  { incoming, messages, outgoing, transitions }: PurgeRows,
): Promise<number> {
  const { db } = environment.ctx;
  for (const link of outgoing) {
    await (link.relation === "blocks"
      ? removeBlocker(environment, link)
      : db.delete("links", link._id));
  }
  await Promise.all([
    ...messages.map((row) => db.delete("messages", row._id)),
    ...transitions.map((row) => db.delete("transitions", row._id)),
    ...incoming.map((row) => db.delete("links", row._id)),
  ]);
  return (
    messages.length + transitions.length + incoming.length + outgoing.length
  );
}
