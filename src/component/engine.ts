import { RateLimiter } from "@convex-dev/rate-limiter";
import type { FunctionHandle } from "convex/server";

import type {
  Category,
  Limits,
  Party,
  TicketEvent,
  TransitionType,
  WaitingOn,
} from "../shared.js";
import {
  LIMIT_CEILINGS,
  PRIORITY_MIN,
  SYSTEM_PARTY,
  ticketsError,
} from "../shared.js";
import { definedProps } from "../shared.js";

import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { landingState, loadConfig, loadQueue } from "./queues.js";

/** A ticket row as stored. */
export type Ticket = Doc<"tickets">;
/** A queue row as stored. */
export type Queue = Doc<"queues">;

const MINUTE = 60_000;
const rateLimiter = new RateLimiter(components.rateLimiter);

/** Everything one mutation needs: its ctx, one clock reading, the mount config and a queue cache. */
export type Environment = {
  /** The mutation context. */
  ctx: MutationCtx;
  /** The mount's limits, with defaults when `sync` has not run. */
  limits: Limits;
  /** The clock reading every timestamp in this mutation uses. */
  now: number;
  /** The host hook's function handle, when one was synced. */
  onEventHandle?: string;
  /** Queue rows loaded so far, by name. */
  queues: Map<string, Queue>;
};

/**
 * Build the per-mutation environment.
 *
 * @param ctx - The mutation context.
 * @returns A fresh `Env`.
 */
export async function makeEnvironment(ctx: MutationCtx): Promise<Environment> {
  const config = await loadConfig(ctx);
  return definedProps({
    ctx,
    limits: config.limits,
    now: Date.now(),
    onEventHandle: config.onEventHandle,
    queues: new Map(),
  });
}

/**
 * Load a queue through the per-mutation cache.
 *
 * @param environment - The mutation environment.
 * @param name - The queue name.
 * @returns The queue row.
 * @throws `UNKNOWN_QUEUE` when `sync` never wrote the queue.
 */
export async function queueOf(
  environment: Environment,
  name: string,
): Promise<Queue> {
  const cached = environment.queues.get(name);
  if (cached) return cached;
  const queue = await loadQueue(environment.ctx, name);
  environment.queues.set(name, queue);
  return queue;
}

/**
 * Load a ticket by id.
 *
 * @param environment - The mutation environment.
 * @param ticketId - The ticket id.
 * @returns The ticket row.
 * @throws `NOT_FOUND` when the ticket does not exist.
 */
export async function loadTicket(
  environment: Environment,
  ticketId: Id<"tickets">,
): Promise<Ticket> {
  const ticket = await environment.ctx.db.get("tickets", ticketId);
  if (!ticket)
    throw ticketsError("NOT_FOUND", `ticket ${ticketId} does not exist`);
  return ticket;
}

/**
 * Refuse a closed ticket.
 *
 * @param ticket - The ticket being written.
 * @throws `SEALED` when the ticket is closed.
 */
export function assertNotSealed(ticket: Ticket): void {
  if (ticket.closedAt !== undefined)
    throw ticketsError(
      "SEALED",
      "the ticket is closed and takes no more writes",
    );
}

/**
 * Refuse a ticket the caller typed for a different queue.
 *
 * @param ticket - The ticket being written.
 * @param queue - The queue the caller expects, if it named one.
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 */
export function assertQueue(ticket: Ticket, queue: string | undefined): void {
  if (queue !== undefined && ticket.queue !== queue) {
    throw ticketsError(
      "WRONG_QUEUE",
      `the ticket is in queue "${ticket.queue}", not "${queue}"`,
    );
  }
}

/**
 * Refuse a ticket that is in the wrong category for a verb.
 *
 * @param ticket - The ticket being written.
 * @param allowed - The categories the verb accepts.
 * @param verb - The verb name, for messages.
 * @throws `INVALID_MOVE` unless the ticket is in one of `allowed`.
 */
export function assertCategory(
  ticket: Ticket,
  allowed: readonly Category[],
  verb: string,
): void {
  if (!allowed.includes(ticket.category)) {
    throw ticketsError(
      "INVALID_MOVE",
      `${verb} needs a ${allowed.join(" or ")} ticket; this one is ${ticket.category}`,
    );
  }
}

/**
 * Check whether a ticket ended in the one way that clears a blocker.
 *
 * @param ticket - The ticket to check.
 * @returns True when the ticket is done with resolution `completed`.
 */
export function isCompleted(ticket: Ticket): boolean {
  return ticket.category === "done" && ticket.resolution === "completed";
}

/**
 * Check whether a category has a holder.
 *
 * @param category - The category to check.
 * @returns True for `started` and `waiting`.
 */
export function isHeld(category: Category): boolean {
  return category === "started" || category === "waiting";
}

export async function leaseOf(
  environment: Environment,
  ticketId: Id<"tickets">,
): Promise<Doc<"leases"> | null> {
  return await environment.ctx.db
    .query("leases")
    .withIndex("by_ticket", (q) => q.eq("ticketId", ticketId))
    .unique();
}

/**
 * The fence. Checks, in order: the claim number is current (else `CLAIM_LOST`),
 * the ticket is in a category the verb allows (else `INVALID_MOVE`), the caller
 * is the holder (else `NOT_HOLDER`), and in a lease queue a started ticket's
 * lease is still live (else `CLAIM_LOST`).
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket being written.
 * @param actor - The party claiming to hold it.
 * @param claimSeq - The claim number the caller got from `claim`.
 * @param allowed - The categories the verb accepts.
 * @param verb - The verb name, for messages.
 * @throws `CLAIM_LOST` when the claim number is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in one of `allowed`.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 */
export async function assertHolder(
  environment: Environment,
  ticket: Ticket,
  {
    actor,
    allowed,
    claimSeq,
    verb,
  }: {
    actor: Party;
    allowed: readonly Category[];
    claimSeq: number;
    verb: string;
  },
): Promise<void> {
  if (claimSeq !== ticket.claimSeq) {
    throw ticketsError(
      "CLAIM_LOST",
      "the claim number is stale: the ticket changed hands",
    );
  }
  assertCategory(ticket, allowed, verb);
  if (!isHeld(ticket.category) || ticket.assigneeRef !== actor.ref) {
    throw ticketsError("NOT_HOLDER", `${actor.ref} does not hold this ticket`);
  }
  await assertLeaseLive(environment, ticket);
}

/** Refuse a started ticket whose lease has expired or belongs to an older claim. A queue without leases passes. */
async function assertLeaseLive(
  environment: Environment,
  ticket: Ticket,
): Promise<void> {
  if (ticket.category !== "started") return;
  const queue = await queueOf(environment, ticket.queue);
  if (queue.policy.leaseMs === null) return;
  const lease = await leaseOf(environment, ticket._id);
  if (
    lease?.claimSeq !== ticket.claimSeq ||
    lease.expiresAt <= environment.now
  ) {
    throw ticketsError("CLAIM_LOST", "the lease has expired");
  }
}

/**
 * Accept the holder, or anyone when the host vouches with `trusted`. A trusted
 * call still has to fit the verb's categories.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket being written.
 * @param args - The caller, its claim number and the trusted flag.
 * @param allowed - The categories the verb accepts.
 * @param verb - The verb name, for messages.
 * @throws `INVALID_MOVE` when the ticket is not in one of `allowed`.
 * @throws `INVALID_ARGUMENT` when the call is not trusted and has no claim number.
 * @throws `CLAIM_LOST` and `NOT_HOLDER` as `assertHolder` does, for a call that is not trusted.
 */
export async function assertHolderOrTrusted(
  environment: Environment,
  ticket: Ticket,
  {
    allowed,
    args,
    verb,
  }: {
    allowed: readonly Category[];
    args: { actor: Party; claimSeq?: number; trusted?: boolean };
    verb: string;
  },
): Promise<void> {
  if (args.trusted === true) {
    assertCategory(ticket, allowed, verb);
    return;
  }
  if (args.claimSeq === undefined) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      "claimSeq is required unless the host call is trusted",
    );
  }
  await assertHolder(environment, ticket, {
    actor: args.actor,
    allowed,
    claimSeq: args.claimSeq,
    verb,
  });
}

/**
 * Accept the requester, or anyone when the host vouches with `trusted`.
 *
 * @param ticket - The ticket being written.
 * @param actor - The caller.
 * @param trusted - True when the host vouches for the call.
 * @throws `NOT_REQUESTER` when `actor` is not the requester and the call is not trusted.
 */
export function assertRequesterOrTrusted(
  ticket: Ticket,
  actor: Party,
  trusted: boolean | undefined,
): void {
  if (trusted !== true && ticket.requesterRef !== actor.ref) {
    throw ticketsError(
      "NOT_REQUESTER",
      `only the requester (or a trusted host call) may do this`,
    );
  }
}

/**
 * Consume one token of a per-party rate limit.
 *
 * @param environment - The mutation environment.
 * @param name - `open` or `message`.
 * @param partyRef - The party the limit is counted for.
 * @throws `RATE_LIMITED` when the party is out of tokens. The error data carries `retryAt`.
 */
export async function rateLimit(
  environment: Environment,
  name: "message" | "open",
  partyRef: string,
): Promise<void> {
  const rate =
    name === "open"
      ? environment.limits.opensPerMinute
      : environment.limits.messagesPerMinute;
  const status = await rateLimiter.limit(environment.ctx, name, {
    config: { capacity: rate, kind: "token bucket", period: MINUTE, rate },
    key: partyRef,
  });
  if (!status.ok) {
    throw ticketsError(
      "RATE_LIMITED",
      `${partyRef} is over ${rate} ${name}s per minute`,
      {
        retryAt: environment.now + status.retryAfter,
      },
    );
  }
}

/**
 * Convex `db.patch` values: `undefined` unsets an optional field (the same
 * mapping as Convex's own `PatchValue`, which it does not export).
 */
type PatchValue<T> = {
  [K in keyof T]?: undefined extends T[K] ? T[K] | undefined : T[K];
};

/** The fields of a ticket that a transition may change. */
export type TicketPatch = PatchValue<
  Pick<
    Ticket,
    | "assigneeKind"
    | "assigneeRef"
    | "canceledAt"
    | "category"
    | "claimSeq"
    | "closedAt"
    | "dueBreachedAt"
    | "escalatedAt"
    | "fields"
    | "hopCount"
    | "leaseExpiryCount"
    | "messageCount"
    | "openBlockers"
    | "priority"
    | "queue"
    | "resolution"
    | "resolvedAt"
    | "result"
    | "state"
    | "waitingOn"
  >
>;

/**
 * Apply one move: patch the ticket, append a transition row and schedule the host hook.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket before the move.
 * @param patch - The changes. An `undefined` value clears the field.
 * @param meta - The transition type, who made it and an optional reason.
 * @returns The ticket after the move.
 */
export async function transition(
  environment: Environment,
  ticket: Ticket,
  { meta, patch }: { meta: TransitionMeta; patch: TicketPatch },
): Promise<Ticket> {
  const seq = ticket.transitionCount + 1;
  const next: Ticket = definedProps({
    ...ticket,
    ...patch,
    transitionCount: seq,
    updatedAt: environment.now,
  });
  await environment.ctx.db.patch("tickets", ticket._id, {
    ...patch,
    transitionCount: seq,
    updatedAt: environment.now,
  });
  await recordTransition(environment, next, { before: ticket, meta });
  await emit(environment, next, { before: ticket, meta });
  return next;
}

/** What a transition records about itself: who moved the ticket, the transition type and an optional reason. */
type TransitionMeta = { actor: Party; reason?: string; type: TransitionType };

/** A move from `before`, described by `meta`. */
type Move = { before: Ticket; meta: TransitionMeta };

/** Insert the history row of the move from `before` to `next`. */
async function recordTransition(
  environment: Environment,
  next: Ticket,
  { before, meta }: Move,
): Promise<void> {
  const queueChanged = next.queue !== before.queue;
  const assigneeChanged = next.assigneeRef !== before.assigneeRef;
  const opened = meta.type === "opened";
  await environment.ctx.db.insert(
    "transitions",
    definedProps({
      actorKind: meta.actor.kind,
      actorRef: meta.actor.ref,
      at: environment.now,
      fromAssigneeRef: assigneeChanged ? before.assigneeRef : undefined,
      fromCategory: opened ? undefined : before.category,
      fromQueue: queueChanged ? before.queue : undefined,
      fromState: opened ? undefined : before.state,
      reason: meta.reason,
      seq: next.transitionCount,
      ticketId: before._id,
      toAssigneeRef: assigneeChanged ? next.assigneeRef : undefined,
      toCategory: next.category,
      toQueue: queueChanged ? next.queue : undefined,
      toState: next.state,
      type: meta.type,
    }),
  );
}

async function emit(
  environment: Environment,
  next: Ticket,
  move: Move,
): Promise<void> {
  const handle = environment.onEventHandle;
  if (handle === undefined || !isEventHandle(handle)) return;
  await environment.ctx.scheduler.runAfter(
    0,
    handle,
    eventOf(environment, next, move),
  );
}

/** The hook event for the move from `before` to `next`. */
function eventOf(
  environment: Environment,
  next: Ticket,
  { before, meta }: Move,
): TicketEvent {
  const opened = meta.type === "opened";
  return definedProps({
    actor: meta.actor,
    assigneeRef: next.assigneeRef,
    at: environment.now,
    blocked: next.openBlockers > 0,
    category: next.category,
    claimSeq: next.claimSeq,
    fromCategory: opened ? undefined : before.category,
    fromQueue:
      !opened && before.queue !== next.queue ? before.queue : undefined,
    fromState: opened ? undefined : before.state,
    openBlockers: next.openBlockers,
    priority: next.priority,
    queue: next.queue,
    reason: meta.reason,
    requesterRef: next.requesterRef,
    seq: next.transitionCount,
    state: next.state,
    ticketId: next._id,
    type: meta.type,
    waitingOn: next.waitingOn,
  });
}

/**
 * Narrow a stored string to a host function handle. `sync` only stores strings
 * that came from `createFunctionHandle`, so this always holds for real rows.
 *
 * @param value - The stored handle.
 * @returns True when the string has the function-handle shape.
 */
export function isEventHandle(
  value: string,
): value is FunctionHandle<"action" | "mutation", TicketEvent> {
  return value.startsWith("function://");
}

/**
 * Start (or restart) the lease of a started ticket in a lease queue. No-op without a lease.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket after the move, with its new holder and claim number.
 * @returns When the lease expires, or undefined in a queue without a lease.
 */
export async function startLease(
  environment: Environment,
  ticket: Ticket,
): Promise<number | undefined> {
  await stopLease(environment, ticket._id);
  const queue = await queueOf(environment, ticket.queue);
  if (queue.policy.leaseMs === null || ticket.assigneeRef === undefined)
    return undefined;
  const expiresAt = environment.now + queue.policy.leaseMs;
  const leaseId = await environment.ctx.db.insert("leases", {
    claimSeq: ticket.claimSeq,
    expiresAt,
    partyRef: ticket.assigneeRef,
    ticketId: ticket._id,
  });
  await environment.ctx.scheduler.runAt(
    expiresAt,
    internal.internal_mutations.expireLease,
    {
      claimSeq: ticket.claimSeq,
      leaseId,
      ticketId: ticket._id,
    },
  );
  return expiresAt;
}

/**
 * Remove a ticket's lease row, if any.
 *
 * @param environment - The mutation environment.
 * @param ticketId - The ticket.
 */
export async function stopLease(
  environment: Environment,
  ticketId: Id<"tickets">,
): Promise<void> {
  const lease = await leaseOf(environment, ticketId);
  if (lease) await environment.ctx.db.delete("leases", lease._id);
}

/**
 * Extend a live lease. The caller already passed the fence.
 *
 * @param environment - The mutation environment.
 * @param ticket - The started ticket.
 * @returns The new expiry, or null when the queue has no lease or the ticket is not started.
 */
export async function renewLease(
  environment: Environment,
  ticket: Ticket,
): Promise<null | number> {
  const queue = await queueOf(environment, ticket.queue);
  const lease = await leaseOf(environment, ticket._id);
  if (queue.policy.leaseMs === null || !lease) return null;
  const expiresAt = environment.now + queue.policy.leaseMs;
  await environment.ctx.db.patch("leases", lease._id, { expiresAt });
  return expiresAt;
}

/**
 * After a ticket reaches done or canceled: seal it now (window 0) or set the seal timer.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket after it ended.
 * @returns The ticket, sealed when the window is 0.
 */
export async function afterEnd(
  environment: Environment,
  ticket: Ticket,
): Promise<Ticket> {
  const queue = await queueOf(environment, ticket.queue);
  const window = queue.policy.reopenWindowMs;
  if (window === null) return ticket;
  if (window === 0) return await seal(environment, ticket, SYSTEM_PARTY);
  await environment.ctx.scheduler.runAt(
    environment.now + window,
    internal.internal_mutations.sealTimer,
    {
      endedAt: environment.now,
      ticketId: ticket._id,
    },
  );
  return ticket;
}

/**
 * Seal a done or canceled ticket. Final.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket to seal.
 * @param actor - Who seals it.
 * @returns The ticket after the move, with `closedAt` set.
 */
export async function seal(
  environment: Environment,
  ticket: Ticket,
  actor: Party,
): Promise<Ticket> {
  return await transition(environment, ticket, {
    meta: { actor, type: "closed" },
    patch: { closedAt: environment.now },
  });
}

/**
 * Return a waiting ticket to work: land on a started state, restart the lease.
 *
 * @param environment - The mutation environment.
 * @param ticket - The waiting ticket.
 * @param meta - The transition type (`resumed` or `input_provided`), actor, optional target state, reason and extra patch.
 * @returns The ticket after the move.
 * @throws `UNKNOWN_STATE` or `INVALID_TARGET` when `meta.to` is not a started state of the queue.
 */
export async function resumeTicket(
  environment: Environment,
  ticket: Ticket,
  meta: {
    actor: Party;
    patch?: TicketPatch;
    reason?: string;
    to?: string;
    type: "input_provided" | "resumed";
  },
): Promise<Ticket> {
  const queue = await queueOf(environment, ticket.queue);
  const state = landingState(queue, "started", definedProps({ to: meta.to }));
  const next = await transition(environment, ticket, {
    meta: definedProps({
      actor: meta.actor,
      reason: meta.reason,
      type: meta.type,
    }),
    patch: { ...meta.patch, category: "started", state, waitingOn: undefined },
  });
  await startLease(environment, next);
  return next;
}

/**
 * Move a ticket to the unstarted landing state of its queue's escalation target.
 * Exempt from the hop limit. Raises priority by one step.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket to escalate, in any category before done.
 * @param actor - Who escalates (the system party for automatic trips).
 * @param reason - Why, stored on the transition.
 * @param extra - More changes to apply in the same move.
 * @returns The ticket after the move, or null when its queue has no `escalateTo`.
 */
export async function escalateTicket(
  environment: Environment,
  ticket: Ticket,
  {
    actor,
    extra = {},
    reason,
  }: { actor: Party; extra?: TicketPatch; reason: string },
): Promise<null | Ticket> {
  const queue = await queueOf(environment, ticket.queue);
  const targetName = queue.policy.escalateTo;
  if (targetName === undefined) return null;
  const target = await queueOf(environment, targetName);
  await stopLease(environment, ticket._id);
  return await transition(environment, ticket, {
    meta: { actor, reason, type: "escalated" },
    patch: {
      ...extra,
      assigneeKind: undefined,
      assigneeRef: undefined,
      category: "unstarted",
      claimSeq: ticket.claimSeq + 1,
      escalatedAt: environment.now,
      priority: Math.max(PRIORITY_MIN, ticket.priority - 1),
      queue: target.name,
      state: landingState(target, "unstarted"),
      waitingOn: undefined,
    },
  });
}

/**
 * Reads take the ceiling, not the current limit: lowering a limit after links
 * exist must not hide them, or a cascade would skip dependents and a cycle walk
 * would miss edges. Only the cap checks use `env.limits`.
 */
async function blockerLinks(
  environment: Environment,
  blockerId: Id<"tickets">,
): Promise<Doc<"links">[]> {
  return await environment.ctx.db
    .query("links")
    .withIndex("by_ticket", (q) =>
      q.eq("ticketId", blockerId).eq("relation", "blocks"),
    )
    .take(LIMIT_CEILINGS.maxBlocked);
}

async function blockersOf(
  environment: Environment,
  ticketId: Id<"tickets">,
): Promise<Doc<"links">[]> {
  return await environment.ctx.db
    .query("links")
    .withIndex("by_target", (q) =>
      q.eq("toTicketId", ticketId).eq("relation", "blocks"),
    )
    .take(LIMIT_CEILINGS.maxBlockers);
}

async function dependentsOf(
  environment: Environment,
  blockerId: Id<"tickets">,
): Promise<Ticket[]> {
  const links = await blockerLinks(environment, blockerId);
  const tickets = await Promise.all(
    links.map((link) =>
      link.toTicketId
        ? environment.ctx.db.get("tickets", link.toTicketId)
        : Promise.resolve(null),
    ),
  );
  return tickets.filter(
    (t): t is Ticket => t !== null && t.closedAt === undefined,
  );
}

/**
 * Refuse a blocks link that would close a cycle: walk upstream from the blocker
 * and fail if the blocked ticket is already among its prerequisites.
 */
async function assertNoCycle(
  environment: Environment,
  blockerId: Id<"tickets">,
  blockedId: Id<"tickets">,
): Promise<void> {
  if (blockerId === blockedId)
    throw ticketsError("CYCLE", "a ticket cannot block itself");
  await walkBlockers(environment, blockedId, {
    frontier: [blockerId],
    seen: new Set<Id<"tickets">>([blockerId]),
  });
}

/** One breadth-first step up the blockers of `frontier`: throws on reaching `blockedId` or on a walk past the limit. */
async function walkBlockers(
  environment: Environment,
  blockedId: Id<"tickets">,
  { frontier, seen }: { frontier: Id<"tickets">[]; seen: Set<Id<"tickets">> },
): Promise<void> {
  if (frontier.length === 0) return;
  const levels = await Promise.all(
    frontier.map((id) => blockersOf(environment, id)),
  );
  const nextFrontier: Id<"tickets">[] = [];
  for (const link of levels.flat()) {
    if (link.ticketId === blockedId)
      throw ticketsError("CYCLE", "this link would close a cycle of blockers");
    if (seen.has(link.ticketId)) continue;
    seen.add(link.ticketId);
    if (seen.size > environment.limits.maxGraphWalk) {
      throw ticketsError(
        "GRAPH_TOO_DEEP",
        `the blocker chain is longer than ${environment.limits.maxGraphWalk} tickets`,
      );
    }
    nextFrontier.push(link.ticketId);
  }
  await walkBlockers(environment, blockedId, { frontier: nextFrontier, seen });
}

/**
 * Add one blocks link from `blockerId` to `blocked`, checking both caps and the cycle walk.
 * Does not patch `blocked`: the caller adds to `openBlockers` when `open` is true.
 *
 * @param environment - The mutation environment.
 * @param blocked - The ticket that must wait.
 * @param blockerId - The prerequisite.
 * @param actor - Who links them.
 * @param options - `isNew` skips the cycle walk for a ticket that blocks nothing yet.
 * @returns The new link id, and whether the blocker still counts as open.
 * @throws `NOT_FOUND` when the blocker does not exist.
 * @throws `SEALED` when the blocker is sealed (closed), even a completed one.
 * @throws `TOO_MANY_BLOCKERS` or `TOO_MANY_BLOCKED` when a blocker cap would be passed.
 * @throws `INVALID_ARGUMENT` when the blocker ended without completing, so it can never clear.
 * @throws `CYCLE` or `GRAPH_TOO_DEEP` when the walk finds a cycle, or the blocker chain is too long to check.
 */
export async function addBlocker(
  environment: Environment,
  blocked: Ticket,
  {
    actor,
    blockerId,
    options,
  }: { actor: Party; blockerId: Id<"tickets">; options: { isNew: boolean } },
): Promise<{ linkId: Id<"links">; open: boolean }> {
  const blocker = await loadBlocker(environment, blocked, blockerId);
  const ended = blocker.category === "done" || blocker.category === "canceled";
  if (ended && !isCompleted(blocker)) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      `blocker ${blockerId} ended without completing, so it can never clear`,
    );
  }
  if (!options.isNew) await assertNoCycle(environment, blockerId, blocked._id);
  const linkId = await environment.ctx.db.insert("links", {
    createdAt: environment.now,
    createdByRef: actor.ref,
    relation: "blocks",
    ticketId: blockerId,
    toTicketId: blocked._id,
  });
  return { linkId, open: !isCompleted(blocker) };
}

/** Load a blocker for `blocked`, refusing it when either blocker cap is full or the blocker is sealed. */
async function loadBlocker(
  environment: Environment,
  blocked: Ticket,
  blockerId: Id<"tickets">,
): Promise<Ticket> {
  const [existing, blocker, dependents] = await Promise.all([
    blockersOf(environment, blocked._id),
    loadTicket(environment, blockerId),
    blockerLinks(environment, blockerId),
  ]);
  if (existing.length >= environment.limits.maxBlockers) {
    throw ticketsError(
      "TOO_MANY_BLOCKERS",
      `a ticket can have at most ${environment.limits.maxBlockers} blockers`,
    );
  }
  if (dependents.length >= environment.limits.maxBlocked) {
    throw ticketsError(
      "TOO_MANY_BLOCKED",
      `a ticket can block at most ${environment.limits.maxBlocked} others`,
    );
  }
  assertNotSealed(blocker);
  return blocker;
}

/**
 * Add blocks links from each blocker to `blocked`, skipping links that already exist.
 *
 * @param environment - The mutation environment.
 * @param blocked - The ticket that must wait.
 * @param blockerIds - The prerequisites.
 * @param actor - Who links them.
 * @param options - `isNew` skips the cycle walk for a ticket that blocks nothing yet.
 * @returns The number of new links that point at a blocker that is not completed.
 */
export async function addBlockers(
  environment: Environment,
  blocked: Ticket,
  {
    actor,
    blockerIds,
    options,
  }: {
    actor: Party;
    blockerIds: readonly Id<"tickets">[];
    options: { isNew: boolean };
  },
): Promise<number> {
  const existing = await blockersOf(environment, blocked._id);
  const fresh = [...new Set(blockerIds)].filter(
    (id) => !existing.some((l) => l.ticketId === id),
  );
  let open = 0;
  for (const id of fresh) {
    const added = await addBlocker(environment, blocked, {
      actor,
      blockerId: id,
      options,
    });
    if (added.open) open += 1;
  }
  return open;
}

/**
 * Lower a dependent's counter by one and act when it reaches zero: an item
 * nobody holds gets `unblocked`, a holder waiting on blockers resumes.
 */
async function releaseOne(
  environment: Environment,
  dependent: Ticket,
): Promise<void> {
  const openBlockers = Math.max(0, dependent.openBlockers - 1);
  const { _id: dependentId, category, waitingOn } = dependent;
  const cleared = openBlockers === 0;
  if (cleared && category === "waiting" && waitingOn === "blockers") {
    await resumeTicket(environment, dependent, {
      actor: SYSTEM_PARTY,
      patch: { openBlockers },
      type: "resumed",
    });
  } else if (cleared && (category === "backlog" || category === "unstarted")) {
    await transition(environment, dependent, {
      meta: { actor: SYSTEM_PARTY, type: "unblocked" },
      patch: { openBlockers },
    });
  } else {
    await environment.ctx.db.patch("tickets", dependentId, { openBlockers });
  }
}

/**
 * Tell every dependent that a blocker ended. `completed` clears one blocker each;
 * any other ending clears nothing, emits `blocker_failed` and resumes held waiters.
 * Dependents that are done or canceled are left alone.
 *
 * @param environment - The mutation environment.
 * @param blocker - The ticket that has now reached done or canceled.
 */
export async function onBlockerEnded(
  environment: Environment,
  blocker: Ticket,
): Promise<void> {
  const dependents = await dependentsOf(environment, blocker._id);
  const completed = isCompleted(blocker);
  for (const dependent of dependents) {
    if (completed) {
      await releaseOne(environment, dependent);
      continue;
    }
    if (dependent.category === "done" || dependent.category === "canceled")
      continue;
    const reason = `blocker ${blocker._id} ended as ${blocker.resolution ?? "canceled"}`;
    const failed = await transition(environment, dependent, {
      meta: { actor: SYSTEM_PARTY, reason, type: "blocker_failed" },
      patch: {},
    });
    if (failed.category === "waiting" && failed.waitingOn === "blockers") {
      await resumeTicket(environment, failed, {
        actor: SYSTEM_PARTY,
        reason,
        type: "resumed",
      });
    }
  }
}

/**
 * A completed blocker was reopened: each dependent counts it as open again.
 *
 * @param environment - The mutation environment.
 * @param blockerId - The reopened ticket.
 */
export async function onBlockerReopened(
  environment: Environment,
  blockerId: Id<"tickets">,
): Promise<void> {
  const dependents = await dependentsOf(environment, blockerId);
  for (const dependent of dependents) {
    await environment.ctx.db.patch("tickets", dependent._id, {
      openBlockers: dependent.openBlockers + 1,
    });
  }
}

/**
 * Delete a blocks link and keep the dependent's counter exact.
 *
 * @param environment - The mutation environment.
 * @param link - The blocks link.
 */
export async function removeBlocker(
  environment: Environment,
  link: Doc<"links">,
): Promise<void> {
  await environment.ctx.db.delete("links", link._id);
  if (link.toTicketId === undefined) return;
  const [blocker, dependent] = await Promise.all([
    environment.ctx.db.get("tickets", link.ticketId),
    environment.ctx.db.get("tickets", link.toTicketId),
  ]);
  if (!dependent || dependent.closedAt !== undefined) return;
  if (blocker && isCompleted(blocker)) return;
  await releaseOne(environment, dependent);
}

/**
 * Count a requester's active tickets in one queue, reading at most `cap` rows per category.
 *
 * @param environment - The mutation environment.
 * @param requesterRef - The requester.
 * @param queue - The queue name.
 * @param cap - The most rows to read per category, and the most this returns.
 * @returns The count, capped at `cap`.
 */
export async function countOpenFor(
  environment: Environment,
  requesterRef: string,
  { cap, queue }: { cap: number; queue: string },
): Promise<number> {
  const counts = await Promise.all(
    (["backlog", "unstarted", "started", "waiting"] as const).map(
      async (category) => {
        const rows = await environment.ctx.db
          .query("tickets")
          .withIndex("by_requester_queue", (q) =>
            q
              .eq("requesterRef", requesterRef)
              .eq("queue", queue)
              .eq("category", category),
          )
          .take(cap);
        return rows.length;
      },
    ),
  );
  return Math.min(
    cap,
    counts.reduce((sum, n) => sum + n, 0),
  );
}

/**
 * Pick the waiting state a ticket lands in for a given wait.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket that will wait.
 * @param waitingOn - What it waits on.
 * @param to - An explicit waiting state, if the caller chose one.
 * @returns The waiting state to land on.
 * @throws `UNKNOWN_STATE` or `INVALID_TARGET` when `to` is not a waiting state that fits `waitingOn`.
 * @throws `NO_LANDING_STATE` when the queue has no waiting state that fits.
 */
export async function waitingLanding(
  environment: Environment,
  ticket: Ticket,
  { to, waitingOn }: { to?: string; waitingOn: WaitingOn },
): Promise<string> {
  const queue = await queueOf(environment, ticket.queue);
  return landingState(queue, "waiting", definedProps({ to, waitingOn }));
}

/** A message to append: its author, visibility, kind, body and optional data. */
type NewMessage = {
  author: Party;
  body: string;
  data?: Record<string, boolean | null | number | string>;
  idempotencyKey?: string;
  kind: "input_request" | "message" | "system";
  requestedFields?: string[];
  visibility: "internal" | "public";
};

/**
 * Append one message and bump the ticket's message count.
 *
 * @param environment - The mutation environment.
 * @param ticket - The ticket the message belongs to.
 * @param message - Author, visibility, kind, body and optional data.
 * @returns The new message id and the ticket with its new count.
 */
export async function insertMessage(
  environment: Environment,
  ticket: Ticket,
  message: NewMessage,
): Promise<{ messageId: Id<"messages">; ticket: Ticket }> {
  const seq = ticket.messageCount + 1;
  const messageId = await environment.ctx.db.insert(
    "messages",
    definedProps({
      authorKind: message.author.kind,
      authorRef: message.author.ref,
      body: message.body,
      createdAt: environment.now,
      data: message.data,
      idempotencyKey: message.idempotencyKey,
      kind: message.kind,
      requestedFields: message.requestedFields,
      seq,
      ticketId: ticket._id,
      visibility: message.visibility,
    }),
  );
  await environment.ctx.db.patch("tickets", ticket._id, { messageCount: seq });
  return { messageId, ticket: { ...ticket, messageCount: seq } };
}

/**
 * Read the most recent transitions of a ticket, newest first. A bounded read.
 *
 * @param environment - The mutation environment.
 * @param ticketId - The ticket.
 * @returns Up to 50 recent transitions.
 */
export async function recentTransitions(
  environment: Environment,
  ticketId: Id<"tickets">,
): Promise<Doc<"transitions">[]> {
  return await environment.ctx.db
    .query("transitions")
    .withIndex("by_ticket_seq", (q) => q.eq("ticketId", ticketId))
    .order("desc")
    .take(50);
}
