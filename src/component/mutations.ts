import type { ObjectType } from "convex/values";
import { v } from "convex/values";

import type { Category, Limits, Party, ScalarRecord } from "../shared.js";
import {
  DEFAULT_PRIORITY,
  linkRelationValidator,
  partyValidator,
  PRIORITY_MAX,
  PRIORITY_MIN,
  resolutionValidator,
  scalarRecordValidator,
  SYSTEM_PARTY,
  ticketsError,
  visibilityValidator,
} from "../shared.js";
import { definedProps } from "../shared.js";

import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { mutation } from "./_generated/server.js";
import type { Environment, Queue, Ticket } from "./engine.js";
import {
  addBlocker,
  addBlockers,
  afterEnd,
  assertCategory,
  assertHolder,
  assertHolderOrTrusted,
  assertNotSealed,
  assertQueue,
  assertRequesterOrTrusted,
  countOpenFor,
  escalateTicket,
  insertMessage,
  isCompleted,
  isEventHandle,
  isHeld,
  leaseOf,
  loadTicket,
  makeEnvironment,
  onBlockerEnded,
  onBlockerReopened,
  queueOf,
  rateLimit,
  recentTransitions,
  removeBlocker,
  renewLease,
  resumeTicket,
  seal,
  startLease,
  stopLease,
  transition,
  waitingLanding,
} from "./engine.js";
import {
  assertLength,
  checkAdditive,
  checkFields,
  landingState,
  resolveLimits,
  stateOf,
  validateQueueDefinition,
  withoutNulls,
} from "./queues.js";
import type { QueueDefinition, StateDefinition } from "./validators.js";
import {
  claimResult,
  handoffResult,
  limitsInputValidator,
  moveResult,
  queueDefinitionValidator,
  replyResult,
} from "./validators.js";

const ACTIVE: readonly Category[] = [
  "backlog",
  "unstarted",
  "started",
  "waiting",
];
const ENDED: readonly Category[] = ["done", "canceled"];

function moved(t: Ticket): {
  category: Category;
  claimSeq: number;
  queue: string;
  state: string;
} {
  return {
    category: t.category,
    claimSeq: t.claimSeq,
    queue: t.queue,
    state: t.state,
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, inner]) => inner !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, inner]) => `${JSON.stringify(k)}:${stableJson(inner)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function checkReason(
  environment: Environment,
  reason: string | undefined,
): void {
  if (reason !== undefined)
    assertLength("reason", reason, environment.limits.maxStringChars);
}

async function assertOpenRoom(
  environment: Environment,
  requesterRef: string,
  queue: Queue,
): Promise<void> {
  const cap = queue.policy.maxOpenPerRequester;
  if (
    (await countOpenFor(environment, requesterRef, {
      cap,
      queue: queue.name,
    })) >= cap
  ) {
    throw ticketsError(
      "TOO_MANY_OPEN",
      `${requesterRef} already has ${cap} open tickets in "${queue.name}"`,
    );
  }
}

async function takeMessageSlot(
  environment: Environment,
  ticket: Ticket,
  { actor, queue }: { actor: Party; queue: Queue },
): Promise<void> {
  if (ticket.messageCount >= queue.policy.maxMessages) {
    throw ticketsError(
      "MESSAGE_LIMIT",
      `the ticket already has ${queue.policy.maxMessages} messages`,
    );
  }
  await rateLimit(environment, "message", actor.ref);
}

async function recordTrip(
  environment: Environment,
  ticket: Ticket,
  {
    actor,
    code,
    text,
  }: {
    actor: Party;
    code: "HOP_LIMIT" | "MESSAGE_LIMIT" | "PING_PONG";
    text: string;
  },
): Promise<void> {
  const reason = `${code}: ${text}`;
  const recent = await recentTransitions(environment, ticket._id);
  for (const row of recent) {
    if (row.type !== "guardrail_tripped") break;
    if (row.reason === reason) return;
  }
  await transition(environment, ticket, {
    meta: { actor, reason, type: "guardrail_tripped" },
    patch: {},
  });
}

type SyncOutcome = "created" | "unchanged" | "updated";

/** Replace the config row, or insert it on the first sync. */
async function writeConfig(
  ctx: MutationCtx,
  row: Omit<Doc<"config">, "_creationTime" | "_id">,
): Promise<void> {
  const config = await ctx.db.query("config").first();
  await (config
    ? ctx.db.replace("config", config._id, row)
    : ctx.db.insert("config", row));
}

/**
 * Check the sync arguments that do not depend on stored rows.
 *
 * @returns The limits merged over the defaults.
 */
function checkSyncArgs(args: {
  limits?: Partial<Limits>;
  onEventHandle?: string;
  queues: QueueDefinition[];
  retentionMs?: number;
}): Limits {
  if (args.onEventHandle !== undefined && !isEventHandle(args.onEventHandle)) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      "onEventHandle must come from createFunctionHandle",
    );
  }
  if (
    args.retentionMs !== undefined &&
    !(Number.isFinite(args.retentionMs) && args.retentionMs > 0)
  ) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      "retentionMs must be a positive finite number",
    );
  }
  const limits = resolveLimits(args.limits);
  const names = args.queues.map((q) => q.name);
  if (new Set(names).size !== names.length) {
    throw ticketsError("INVALID_QUEUE", "two queues share a name");
  }
  return limits;
}

/** The stored row of each queue, in the order of `queues`; null for a new queue. */
async function existingQueues(
  ctx: MutationCtx,
  queues: readonly QueueDefinition[],
): Promise<(Doc<"queues"> | null)[]> {
  return await Promise.all(
    queues.map((definition) =>
      ctx.db
        .query("queues")
        .withIndex("by_name", (q) => q.eq("name", definition.name))
        .unique(),
    ),
  );
}

/** For each queue whose `leaseMs` would switch between a number and null, a started ticket of it, if any. */
async function startedUnderFlip(
  ctx: MutationCtx,
  queues: readonly QueueDefinition[],
  existing: readonly (Doc<"queues"> | null)[],
): Promise<(Doc<"tickets"> | null)[]> {
  return await Promise.all(
    queues.map((definition, index) => {
      const current = existing[index];
      if (
        !current ||
        (current.policy.leaseMs === null) ===
          (definition.policy.leaseMs === null)
      )
        return Promise.resolve(null);
      return ctx.db
        .query("tickets")
        .withIndex("by_queue_category", (q) =>
          q.eq("queue", definition.name).eq("category", "started"),
        )
        .first();
    }),
  );
}

/** Every queue name that exists after this sync: the synced ones and the stored ones an `escalateTo` names. */
async function knownQueueNames(
  ctx: MutationCtx,
  queues: readonly QueueDefinition[],
): Promise<Set<string>> {
  const names = queues.map((q) => q.name);
  const outside = [
    ...new Set(
      queues
        .map((q) => q.policy.escalateTo)
        .filter(
          (name): name is string => name !== undefined && !names.includes(name),
        ),
    ),
  ];
  const outsideRows = await Promise.all(
    outside.map((name) =>
      ctx.db
        .query("queues")
        .withIndex("by_name", (q) => q.eq("name", name))
        .unique(),
    ),
  );
  return new Set([
    ...names,
    ...outside.filter((_, index) => outsideRows[index] !== null),
  ]);
}

/** What `syncQueue` needs besides the definition: the stored row, a started ticket that blocks a lease flip, the known queue names and the time. */
type QueueSync = {
  current: Doc<"queues"> | null;
  flipped: Doc<"tickets"> | null;
  known: ReadonlySet<string>;
  now: number;
};

/** Write one queue definition: insert a new queue, or patch a stored one after the additive checks. */
async function syncQueue(
  ctx: MutationCtx,
  definition: QueueDefinition,
  { current, flipped, known, now }: QueueSync,
): Promise<SyncOutcome> {
  validateQueueDefinition(definition, known);
  if (!current) {
    await ctx.db.insert("queues", {
      ...definition,
      schemaVersion: 1,
      updatedAt: now,
    });
    return "created";
  }
  const removed = checkAdditive(current, definition);
  if (flipped) {
    throw ticketsError(
      "INVALID_QUEUE",
      `queue "${definition.name}": leaseMs cannot switch between a number and null while a ticket is started`,
    );
  }
  await assertStatesUnused(ctx, definition.name, removed);
  if (sameDefinition(current, definition)) return "unchanged";
  await ctx.db.patch("queues", current._id, {
    ...definitionParts(definition),
    schemaVersion: current.schemaVersion + 1,
    updatedAt: now,
  });
  return "updated";
}

/** The parts of a queue definition that a sync can change, in the stored key order. */
function definitionParts(
  definition: Pick<
    QueueDefinition,
    "fields" | "policy" | "resultFields" | "states"
  >,
) {
  return {
    fields: definition.fields,
    policy: definition.policy,
    resultFields: definition.resultFields,
    states: definition.states,
  };
}

/** Refuse dropping a state that still has tickets. */
async function assertStatesUnused(
  ctx: MutationCtx,
  queue: string,
  removed: readonly string[],
): Promise<void> {
  const inUse = await Promise.all(
    removed.map((state) =>
      ctx.db
        .query("tickets")
        .withIndex("by_queue_state", (q) =>
          q.eq("queue", queue).eq("state", state),
        )
        .first(),
    ),
  );
  const busy = removed.find((_, index) => inUse[index] !== null);
  if (busy !== undefined) {
    throw ticketsError(
      "STATE_IN_USE",
      `queue "${queue}": state "${busy}" still has tickets`,
    );
  }
}

/** True when the stored queue already has the definition's fields, policy, result fields and states. */
function sameDefinition(
  current: Doc<"queues">,
  definition: QueueDefinition,
): boolean {
  return (
    stableJson(definitionParts(current)) ===
    stableJson(definitionParts(definition))
  );
}

/**
 * Write the queue definitions, state names, field types, limits and hook handle.
 * Run once per deploy from the host (the client's `sync`). Additive only.
 *
 * Args: `queues` (full definitions), optional `onEventHandle`, `limits` and `retentionMs`.
 * Returns the names of the queues `created`, `updated` and `unchanged`.
 *
 * @throws `INVALID_ARGUMENT` when `onEventHandle` did not come from `createFunctionHandle`, `retentionMs` is not a positive number, or a limit is not a positive integer or is over its ceiling.
 * @throws `INVALID_QUEUE` when two queues share a name, a queue definition is invalid, or `leaseMs` would switch between a number and `null` while a ticket is started.
 * @throws `STATE_CATEGORY_CHANGED` when a state would change category.
 * @throws `FIELD_CHANGED` when a field or result field would be removed, change type or lose an enum option.
 * @throws `STATE_IN_USE` when a dropped state still has tickets.
 */
export const sync = mutation({
  args: {
    limits: v.optional(limitsInputValidator),
    onEventHandle: v.optional(v.string()),
    queues: v.array(queueDefinitionValidator),
    retentionMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limits = checkSyncArgs(args);
    const existing = await existingQueues(ctx, args.queues);
    const flipped = await startedUnderFlip(ctx, args.queues, existing);
    const known = await knownQueueNames(ctx, args.queues);
    const result: Record<SyncOutcome, string[]> = {
      created: [],
      unchanged: [],
      updated: [],
    };
    const now = Date.now();
    for (const [index, definition] of args.queues.entries()) {
      const outcome = await syncQueue(ctx, definition, {
        current: existing[index] ?? null,
        flipped: flipped[index] ?? null,
        known,
        now,
      });
      result[outcome].push(definition.name);
    }
    await writeConfig(
      ctx,
      definedProps({
        limits,
        onEventHandle: args.onEventHandle,
        retentionMs: args.retentionMs,
      }),
    );
    return result;
  },
  returns: v.object({
    created: v.array(v.string()),
    unchanged: v.array(v.string()),
    updated: v.array(v.string()),
  }),
});

const openArgs = {
  actor: partyValidator,
  blockedBy: v.optional(v.array(v.id("tickets"))),
  body: v.optional(v.string()),
  fields: v.optional(scalarRecordValidator),
  idempotencyKey: v.optional(v.string()),
  parentId: v.optional(v.id("tickets")),
  priority: v.optional(v.number()),
  queue: v.string(),
  subjectRef: v.optional(v.string()),
  title: v.string(),
  to: v.optional(v.string()),
};

type OpenArgs = ObjectType<typeof openArgs>;

/** The ticket this requester already opened with the same idempotency key, if any. */
async function previousOpen(
  ctx: MutationCtx,
  args: OpenArgs,
): Promise<null | Ticket> {
  if (args.idempotencyKey === undefined) return null;
  return await ctx.db
    .query("tickets")
    .withIndex("by_requester_key", (q) =>
      q
        .eq("requesterRef", args.actor.ref)
        .eq("idempotencyKey", args.idempotencyKey),
    )
    .first();
}

/** Check the title, body, priority, fields and target state of an open, in that order. */
function checkOpenInput(
  environment: Environment,
  queue: Queue,
  args: OpenArgs,
): Omit<OpenRow, "dueAt"> {
  checkOpenText(environment, args);
  const priority = checkedPriority(args.priority);
  const fields = args.fields ?? {};
  checkFields(queue.fields, fields, {
    limits: environment.limits,
    options: { label: "fields", requireAll: true },
  });
  return definedProps({ fields, priority, target: openTarget(queue, args.to) });
}

/** Refuse an empty title, and a title or body over its limit. */
function checkOpenText(environment: Environment, args: OpenArgs): void {
  if (!args.title.trim())
    throw ticketsError("INVALID_ARGUMENT", "title must not be empty");
  assertLength("title", args.title, environment.limits.maxStringChars);
  if (args.body !== undefined)
    assertLength("body", args.body, environment.limits.maxBodyChars);
}

/** The priority to store: the default when absent, refused unless an integer in range. */
function checkedPriority(input: number | undefined): number {
  const priority = input ?? DEFAULT_PRIORITY;
  if (
    !Number.isInteger(priority) ||
    priority < PRIORITY_MIN ||
    priority > PRIORITY_MAX
  ) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      `priority must be an integer from ${PRIORITY_MIN} to ${PRIORITY_MAX}`,
    );
  }
  return priority;
}

/** The state named by `to`, which must be unstarted or backlog; undefined when `to` is absent. */
function openTarget(
  queue: Queue,
  to: string | undefined,
): StateDefinition | undefined {
  const target = to === undefined ? undefined : stateOf(queue, to);
  if (
    target &&
    target.category !== "unstarted" &&
    target.category !== "backlog"
  ) {
    throw ticketsError(
      "INVALID_TARGET",
      `a ticket opens in an unstarted or backlog state, not "${target.name}"`,
    );
  }
  return target;
}

/** What an open stores beyond its arguments: the due time, checked fields, priority and target state. */
type OpenRow = {
  dueAt?: number;
  fields: ScalarRecord;
  priority: number;
  target?: StateDefinition;
};

/** Every counter of a new ticket starts at zero. */
const NEW_COUNTERS = {
  claimSeq: 0,
  hopCount: 0,
  leaseExpiryCount: 0,
  messageCount: 0,
  openBlockers: 0,
  transitionCount: 0,
};

/** Insert the new ticket row, before its blockers, first message and `opened` transition. */
async function insertTicket(
  environment: Environment,
  queue: Queue,
  { args, row }: { args: OpenArgs; row: OpenRow },
): Promise<Id<"tickets">> {
  return await environment.ctx.db.insert(
    "tickets",
    definedProps({
      ...NEW_COUNTERS,
      category: row.target?.category ?? "unstarted",
      createdAt: environment.now,
      dueAt: row.dueAt,
      fields: withoutNulls(row.fields),
      idempotencyKey: args.idempotencyKey,
      parentId: args.parentId,
      priority: row.priority,
      queue: queue.name,
      requesterKind: args.actor.kind,
      requesterRef: args.actor.ref,
      schemaVersion: queue.schemaVersion,
      state: row.target?.name ?? landingState(queue, "unstarted"),
      subjectRef: args.subjectRef,
      title: args.title,
      updatedAt: environment.now,
    }),
  );
}

/** Link the new ticket's blockers, add its first message and record `opened`. */
async function settleOpened(
  environment: Environment,
  ticketId: Id<"tickets">,
  args: OpenArgs,
): Promise<void> {
  let ticket = await loadTicket(environment, ticketId);
  const openBlockers = await addBlockers(environment, ticket, {
    actor: args.actor,
    blockerIds: args.blockedBy ?? [],
    options: { isNew: true },
  });
  if (args.body !== undefined) {
    ({ ticket } = await insertMessage(environment, ticket, {
      author: args.actor,
      body: args.body,
      kind: "message",
      visibility: "public",
    }));
  }
  await transition(environment, ticket, {
    meta: { actor: args.actor, type: "opened" },
    patch: { openBlockers },
  });
}

/**
 * Open a ticket in a queue. A repeat with the same idempotency key returns the first ticket.
 *
 * Args: `queue`, `actor` (the requester) and `title`; optional `fields`, `to`, `priority`, `subjectRef`, `parentId`, `blockedBy`, `idempotencyKey` and `body`.
 * Returns the new ticket's id.
 *
 * @throws `UNKNOWN_QUEUE` when the queue was never synced.
 * @throws `NOT_FOUND` when the parent or a blocker does not exist.
 * @throws `INVALID_ARGUMENT` when the title is empty, `priority` is not an integer from 0 to 4, or a blocker ended without completing.
 * @throws `SEALED` when a blocker is sealed (closed), even a completed one.
 * @throws `TOO_LONG` when the title, body or a string field is over its limit.
 * @throws `UNKNOWN_FIELD`, `INVALID_FIELD`, `MISSING_FIELD`, `TOO_MANY_FIELDS` when `fields` does not fit the queue.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not an unstarted or backlog state.
 * @throws `RATE_LIMITED` when the requester is over the opens-per-minute limit; the error data carries `retryAt`.
 * @throws `TOO_MANY_OPEN` when the requester already has `maxOpenPerRequester` active tickets in the queue.
 * @throws `TOO_MANY_BLOCKERS`, `TOO_MANY_BLOCKED` when a blocker cap would be passed.
 */
export const open = mutation({
  args: openArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const previous = await previousOpen(ctx, args);
    if (previous) return previous._id;
    const queue = await queueOf(environment, args.queue);
    const input = checkOpenInput(environment, queue, args);
    if (args.parentId !== undefined)
      await loadTicket(environment, args.parentId);
    await rateLimit(environment, "open", args.actor.ref);
    await assertOpenRoom(environment, args.actor.ref, queue);
    const dueAt =
      queue.policy.dueInMs === undefined
        ? undefined
        : environment.now + queue.policy.dueInMs;
    const ticketId = await insertTicket(environment, queue, {
      args,
      row: definedProps({ dueAt, ...input }),
    });
    await settleOpened(environment, ticketId, args);
    if (dueAt !== undefined) {
      await ctx.scheduler.runAt(dueAt, internal.internal_mutations.dueTimer, {
        dueAt,
        ticketId,
      });
    }
    return ticketId;
  },
  returns: v.id("tickets"),
});

async function claimTicket(
  environment: Environment,
  ticket: Ticket,
  { actor, to }: { actor: Party; to?: string },
) {
  const queue = await queueOf(environment, ticket.queue);
  const next = await transition(environment, ticket, {
    meta: { actor, type: "claimed" },
    patch: {
      assigneeKind: actor.kind,
      assigneeRef: actor.ref,
      category: "started",
      claimSeq: ticket.claimSeq + 1,
      state: landingState(queue, "started", definedProps({ to })),
    },
  });
  const leaseExpiresAt = await startLease(environment, next);
  return definedProps({
    claimSeq: next.claimSeq,
    leaseExpiresAt,
    ok: true as const,
    state: next.state,
    ticketId: next._id,
  });
}

async function nextClaimable(
  environment: Environment,
  queue: string,
  actor: Party,
): Promise<null | Ticket> {
  const range = (assigneeRef?: string) =>
    environment.ctx.db
      .query("tickets")
      .withIndex("by_queue_category", (q) =>
        q
          .eq("queue", queue)
          .eq("category", "unstarted")
          .eq("openBlockers", 0)
          .eq("assigneeRef", assigneeRef),
      )
      .first();
  const [reserved, open] = await Promise.all([range(actor.ref), range()]);
  return reserved ?? open;
}

/** Claim the next claimable ticket of `queue`, or report `EMPTY`. */
async function claimNext(
  environment: Environment,
  queue: string | undefined,
  claimer: { actor: Party; to?: string },
) {
  if (queue === undefined)
    throw ticketsError("INVALID_ARGUMENT", "claim needs a ticketId or a queue");
  await queueOf(environment, queue);
  const next = await nextClaimable(environment, queue, claimer.actor);
  if (!next) return { ok: false as const, reason: "EMPTY" as const };
  return await claimTicket(environment, next, claimer);
}

/** A claim on a held ticket: `TAKEN` for someone else's, the current claim for the actor's own. */
async function heldClaim(
  environment: Environment,
  ticket: Ticket,
  actor: Party,
) {
  const ticketId = ticket._id;
  if (ticket.assigneeRef !== actor.ref)
    return { ok: false as const, reason: "TAKEN" as const, ticketId };
  const lease = await leaseOf(environment, ticketId);
  return definedProps({
    claimSeq: ticket.claimSeq,
    leaseExpiresAt: lease?.expiresAt,
    ok: true as const,
    state: ticket.state,
    ticketId,
  });
}

/** Why `actor` cannot claim an unheld ticket, or undefined when the claim may go ahead. */
function claimRefusal(
  ticket: Ticket,
  actor: Party,
): "BLOCKED" | "NOT_CLAIMABLE" | "RESERVED" | undefined {
  if (ticket.category !== "unstarted") return "NOT_CLAIMABLE";
  if (ticket.openBlockers > 0) return "BLOCKED";
  if (ticket.assigneeRef !== undefined && ticket.assigneeRef !== actor.ref)
    return "RESERVED";
  return undefined;
}

/**
 * Take a ticket, or the next claimable one in a queue. One transaction: of two
 * racing callers only one wins. Losing returns a reason instead of throwing.
 *
 * Args: `actor`, and `ticketId` or `queue`; optional `to`, the started state to land in.
 * Returns `{ ok: true, ticketId, claimSeq, state, leaseExpiresAt? }`, or `{ ok: false, reason }` with `TAKEN`, `BLOCKED`, `RESERVED`, `EMPTY` or `NOT_CLAIMABLE`. A ticket the actor already holds returns `ok: true` with its current `claimSeq`.
 *
 * @throws `INVALID_ARGUMENT` when neither `ticketId` nor `queue` is given.
 * @throws `UNKNOWN_QUEUE` when claiming by `queue` and the queue was never synced.
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not a started state.
 */
export const claim = mutation({
  args: {
    actor: partyValidator,
    queue: v.optional(v.string()),
    ticketId: v.optional(v.id("tickets")),
    to: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const claimer = definedProps({ actor: args.actor, to: args.to });
    if (args.ticketId === undefined)
      return await claimNext(environment, args.queue, claimer);
    const ticket = await loadTicket(environment, args.ticketId);
    assertQueue(ticket, args.queue);
    if (isHeld(ticket.category))
      return await heldClaim(environment, ticket, args.actor);
    const reason = claimRefusal(ticket, args.actor);
    if (reason !== undefined)
      return { ok: false as const, reason, ticketId: ticket._id };
    return await claimTicket(environment, ticket, claimer);
  },
  returns: claimResult,
});

/**
 * Extend the holder's lease on a started ticket. A stale claim number gets `CLAIM_LOST`. No-op without a lease.
 *
 * Args: `ticketId`, `actor` and `claimSeq`.
 * Returns `{ expiresAt }`, the new expiry in epoch ms, or null in a queue without a lease.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 */
export const renew = mutation({
  args: {
    actor: partyValidator,
    claimSeq: v.number(),
    ticketId: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    await assertHolder(environment, ticket, {
      actor: args.actor,
      allowed: ["started"],
      claimSeq: args.claimSeq,
      verb: "renew",
    });
    return { expiresAt: await renewLease(environment, ticket) };
  },
  returns: v.object({ expiresAt: v.union(v.number(), v.null()) }),
});

/**
 * Give a started ticket back to its queue. Holder, or a trusted host call.
 *
 * Args: `ticketId` and `actor`; `claimSeq` or `trusted`; optional `to` (an unstarted state) and `reason`.
 * Returns where the ticket is now: `queue`, `state`, `category` and `claimSeq`.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_ARGUMENT` when `claimSeq` is missing on a call that is not `trusted`.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not an unstarted state.
 */
export const release = mutation({
  args: {
    actor: partyValidator,
    claimSeq: v.optional(v.number()),
    reason: v.optional(v.string()),
    ticketId: v.id("tickets"),
    to: v.optional(v.string()),
    trusted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    await assertHolderOrTrusted(environment, ticket, {
      allowed: ["started"],
      args,
      verb: "release",
    });
    checkReason(environment, args.reason);
    const queue = await queueOf(environment, ticket.queue);
    await stopLease(environment, ticket._id);
    const next = await transition(environment, ticket, {
      meta: definedProps({
        actor: args.actor,
        reason: args.reason,
        type: "released",
      }),
      patch: {
        assigneeKind: undefined,
        assigneeRef: undefined,
        category: "unstarted",
        claimSeq: ticket.claimSeq + 1,
        state: landingState(queue, "unstarted", definedProps({ to: args.to })),
      },
    });
    return moved(next);
  },
  returns: moveResult,
});

/**
 * Set or clear the assignee. A host move: call it only from trusted code.
 * Before start it reserves the ticket; on a held ticket it replaces the holder.
 *
 * Args: `ticketId`, `actor` and `assignee` (a party, or null); optional `reason`.
 * Returns where the ticket is now. Assigning the party it already has changes nothing.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_MOVE` when the ticket is done or canceled.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `HOLDER_REQUIRED` when `assignee` is null on a started or waiting ticket.
 */
export const assign = mutation({
  args: {
    actor: partyValidator,
    assignee: v.union(partyValidator, v.null()),
    reason: v.optional(v.string()),
    ticketId: v.id("tickets"),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    assertCategory(ticket, ACTIVE, "assign");
    checkReason(environment, args.reason);
    if (args.assignee === null && isHeld(ticket.category)) {
      throw ticketsError(
        "HOLDER_REQUIRED",
        "a started or waiting ticket must keep a holder; release it instead",
      );
    }
    const assigneeRef = args.assignee?.ref;
    if (assigneeRef === ticket.assigneeRef) return moved(ticket);
    const next = await transition(environment, ticket, {
      meta: definedProps({
        actor: args.actor,
        reason: args.reason,
        type: "assigned",
      }),
      patch: {
        assigneeKind: args.assignee?.kind,
        assigneeRef,
        claimSeq: ticket.claimSeq + 1,
      },
    });
    if (next.category === "started") await startLease(environment, next);
    return moved(next);
  },
  returns: moveResult,
});

/**
 * Change the state inside one category, or between backlog and unstarted.
 * A held ticket needs its holder (or a trusted host call).
 *
 * Args: `ticketId`, `actor` and `to`; optional `queue`, `claimSeq` and `trusted`.
 * Returns where the ticket is now. A move to the current state changes nothing.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 * @throws `SEALED` when the ticket is closed.
 * @throws `UNKNOWN_STATE` when `to` is not a state of the queue.
 * @throws `INVALID_MOVE` when `to` is in another category; only backlog and unstarted may swap.
 * @throws `INVALID_TARGET` when a waiting ticket is moved to a waiting state that does not fit what it waits on.
 * @throws `INVALID_ARGUMENT` when `claimSeq` is missing on a call that is not `trusted`.
 * @throws `CLAIM_LOST`, `NOT_HOLDER` when a held ticket is moved without its holder's current `claimSeq` and `actor`.
 */
export const move = mutation({
  args: {
    actor: partyValidator,
    claimSeq: v.optional(v.number()),
    queue: v.optional(v.string()),
    ticketId: v.id("tickets"),
    to: v.string(),
    trusted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertQueue(ticket, args.queue);
    assertNotSealed(ticket);
    const queue = await queueOf(environment, ticket.queue);
    const target = moveTarget(queue, ticket, args.to);
    const from = ticket.category;
    if (isHeld(from))
      await assertHolderOrTrusted(environment, ticket, {
        allowed: [from],
        args,
        verb: "move",
      });
    if (target.name === ticket.state) return moved(ticket);
    const next = await transition(environment, ticket, {
      meta: { actor: args.actor, type: "moved" },
      patch: { category: target.category, state: target.name },
    });
    return moved(next);
  },
  returns: moveResult,
});

/** The state `to` names, refused when the move would leave the ticket's category (backlog and unstarted may swap) or its wait. */
function moveTarget(queue: Queue, ticket: Ticket, to: string): StateDefinition {
  const target = stateOf(queue, to);
  const from = ticket.category;
  const acrossIntake =
    (from === "backlog" && target.category === "unstarted") ||
    (from === "unstarted" && target.category === "backlog");
  if (target.category !== from && !acrossIntake) {
    throw ticketsError(
      "INVALID_MOVE",
      `move stays inside one category; "${to}" is ${target.category}, the ticket is ${from}`,
    );
  }
  if (from === "waiting")
    landingState(
      queue,
      "waiting",
      definedProps({ to, waitingOn: ticket.waitingOn }),
    );
  return target;
}

const requestInputArgs = {
  actor: partyValidator,
  body: v.string(),
  claimSeq: v.number(),
  fields: v.optional(v.array(v.string())),
  queue: v.optional(v.string()),
  ticketId: v.id("tickets"),
  to: v.optional(v.string()),
};

type RequestInputArgs = ObjectType<typeof requestInputArgs>;

/** Check an input request: the holder, the body length, the requested field names, then the message slot. */
async function checkInputRequest(
  environment: Environment,
  ticket: Ticket,
  args: RequestInputArgs,
): Promise<void> {
  await assertHolder(environment, ticket, {
    actor: args.actor,
    allowed: ["started"],
    claimSeq: args.claimSeq,
    verb: "requestInput",
  });
  assertLength("body", args.body, environment.limits.maxBodyChars);
  const queue = await queueOf(environment, ticket.queue);
  for (const key of args.fields ?? []) {
    if (!queue.fields.some((f) => f.key === key)) {
      throw ticketsError(
        "UNKNOWN_FIELD",
        `fields.${key} is not declared by the queue`,
      );
    }
  }
  await takeMessageSlot(environment, ticket, { actor: args.actor, queue });
}

/** Post the input request, stop the lease and move the ticket to wait on the requester. */
async function parkForInput(
  environment: Environment,
  ticket: Ticket,
  args: RequestInputArgs,
): Promise<{ messageId: Id<"messages">; next: Ticket }> {
  const state = await waitingLanding(
    environment,
    ticket,
    definedProps({ to: args.to, waitingOn: "requester" as const }),
  );
  const written = await insertMessage(
    environment,
    ticket,
    definedProps({
      author: args.actor,
      body: args.body,
      kind: "input_request",
      requestedFields: args.fields,
      visibility: "public",
    }),
  );
  await stopLease(environment, ticket._id);
  const next = await transition(environment, written.ticket, {
    meta: { actor: args.actor, type: "input_requested" },
    patch: { category: "waiting", state, waitingOn: "requester" },
  });
  return { messageId: written.messageId, next };
}

/**
 * The holder asks the requester for input. The ticket waits on the requester and the lease stops.
 *
 * Args: `ticketId`, `actor`, `claimSeq` and `body`; optional `fields` (queue field names to ask for), `to` and `queue`.
 * Returns where the ticket is now (category `waiting`) and the new `messageId`.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 * @throws `SEALED` when the ticket is closed.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `TOO_LONG` when `body` is over the body limit.
 * @throws `UNKNOWN_FIELD` when a requested field is not declared by the queue.
 * @throws `MESSAGE_LIMIT` when the ticket already has `maxMessages` messages.
 * @throws `RATE_LIMITED` when `actor` is over the messages-per-minute limit; the error data carries `retryAt`.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not a waiting state that waits on the requester.
 * @throws `NO_LANDING_STATE` when the queue has no waiting state for the requester.
 */
export const requestInput = mutation({
  args: requestInputArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertQueue(ticket, args.queue);
    assertNotSealed(ticket);
    await checkInputRequest(environment, ticket, args);
    const { messageId, next } = await parkForInput(environment, ticket, args);
    return {
      category: "waiting" as const,
      claimSeq: next.claimSeq,
      messageId,
      queue: next.queue,
      state: next.state,
    };
  },
  returns: v.object({
    category: v.literal("waiting"),
    claimSeq: v.number(),
    messageId: v.id("messages"),
    queue: v.string(),
    state: v.string(),
  }),
});

const replyArgs = {
  actor: partyValidator,
  body: v.string(),
  fields: v.optional(scalarRecordValidator),
  idempotencyKey: v.optional(v.string()),
  queue: v.optional(v.string()),
  ticketId: v.id("tickets"),
  visibility: v.optional(visibilityValidator),
};

type ReplyArgs = ObjectType<typeof replyArgs>;

/** The result for a reply whose idempotency key this ticket has seen, or null. */
async function duplicateReply(
  ctx: MutationCtx,
  ticketId: Id<"tickets">,
  idempotencyKey: string | undefined,
) {
  if (idempotencyKey === undefined) return null;
  const previous = await ctx.db
    .query("messages")
    .withIndex("by_ticket_key", (q) =>
      q.eq("ticketId", ticketId).eq("idempotencyKey", idempotencyKey),
    )
    .first();
  if (!previous) return null;
  return {
    duplicate: true,
    messageId: previous._id,
    ok: true as const,
    resumed: false,
  };
}

/** Refuse reply fields unless the requester answers an input request, then check them against the queue. */
function checkReplyFields(
  environment: Environment,
  queue: Queue,
  { answers, fields }: { answers: boolean; fields: ScalarRecord },
): void {
  if (Object.keys(fields).length === 0) return;
  if (!answers) {
    throw ticketsError(
      "FIELDS_NOT_ACCEPTED",
      "only the requester answering an input request may supply fields",
    );
  }
  checkFields(queue.fields, fields, {
    limits: environment.limits,
    options: { label: "fields", requireAll: false },
  });
}

/** A full thread: escalate an active ticket once, or record a `guardrail_tripped`, and report `MESSAGE_LIMIT`. */
async function refuseFullThread(
  environment: Environment,
  ticket: Ticket,
  { actor, queue }: { actor: Party; queue: Queue },
) {
  const canEscalate =
    ACTIVE.includes(ticket.category) && ticket.escalatedAt === undefined;
  const escalated = canEscalate
    ? (await escalateTicket(environment, ticket, {
        actor: SYSTEM_PARTY,
        reason: `message limit of ${queue.policy.maxMessages} reached`,
      })) !== null
    : false;
  if (!escalated) {
    await recordTrip(environment, ticket, {
      actor,
      code: "MESSAGE_LIMIT",
      text: `the ticket already has ${queue.policy.maxMessages} messages`,
    });
  }
  return { escalated, ok: false as const, reason: "MESSAGE_LIMIT" as const };
}

/** The message row a reply adds; `data` only when it carries fields. */
function replyMessage(args: ReplyArgs, fields: ScalarRecord) {
  return definedProps({
    author: args.actor,
    body: args.body,
    data: Object.keys(fields).length > 0 ? fields : undefined,
    idempotencyKey: args.idempotencyKey,
    kind: "message" as const,
    visibility: args.visibility ?? "public",
  });
}

/** Add the reply, and resume the ticket with the merged fields when it answers an input request. */
async function postReply(
  environment: Environment,
  ticket: Ticket,
  {
    answers,
    args,
    fields,
  }: { answers: boolean; args: ReplyArgs; fields: ScalarRecord },
) {
  const written = await insertMessage(
    environment,
    ticket,
    replyMessage(args, fields),
  );
  if (answers) {
    await resumeTicket(environment, written.ticket, {
      actor: args.actor,
      patch: { fields: withoutNulls({ ...ticket.fields, ...fields }) },
      type: "input_provided",
    });
  }
  return {
    duplicate: false,
    messageId: written.messageId,
    ok: true as const,
    resumed: answers,
  };
}

/**
 * Add a message to the thread. A requester reply to an input request supplies
 * fields and returns the ticket to work. Any other reply only adds a message.
 *
 * Args: `ticketId`, `actor` and `body`; optional `visibility`, `fields`, `idempotencyKey` and `queue`.
 * Returns `{ ok: true, messageId, resumed, duplicate }`, or `{ ok: false, reason: "MESSAGE_LIMIT", escalated }` when the ticket is full. A full active ticket escalates once if its queue has an `escalateTo`; otherwise a `guardrail_tripped` transition is recorded. A repeated `idempotencyKey` returns the first message with `duplicate: true`.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 * @throws `SEALED` when the ticket is closed.
 * @throws `TOO_LONG` when `body` or a string field is over its limit.
 * @throws `FIELDS_NOT_ACCEPTED` when `fields` is given by anyone but the requester answering an input request.
 * @throws `UNKNOWN_FIELD`, `INVALID_FIELD`, `MISSING_FIELD`, `TOO_MANY_FIELDS` when `fields` does not fit the queue.
 * @throws `RATE_LIMITED` when `actor` is over the messages-per-minute limit; the error data carries `retryAt`.
 */
export const reply = mutation({
  args: replyArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertQueue(ticket, args.queue);
    assertNotSealed(ticket);
    assertLength("body", args.body, environment.limits.maxBodyChars);
    const duplicate = await duplicateReply(
      ctx,
      ticket._id,
      args.idempotencyKey,
    );
    if (duplicate) return duplicate;
    const answers =
      ticket.category === "waiting" &&
      ticket.waitingOn === "requester" &&
      ticket.requesterRef === args.actor.ref;
    const queue = await queueOf(environment, ticket.queue);
    const fields = args.fields ?? {};
    checkReplyFields(environment, queue, { answers, fields });
    if (ticket.messageCount >= queue.policy.maxMessages)
      return await refuseFullThread(environment, ticket, {
        actor: args.actor,
        queue,
      });
    await rateLimit(environment, "message", args.actor.ref);
    return await postReply(environment, ticket, { answers, args, fields });
  },
  returns: replyResult,
});

const holdArgs = {
  actor: partyValidator,
  blockers: v.optional(v.array(v.id("tickets"))),
  claimSeq: v.number(),
  reason: v.optional(v.string()),
  ticketId: v.id("tickets"),
  to: v.optional(v.string()),
  waitingOn: v.optional(v.union(v.literal("blockers"), v.literal("external"))),
};

type HoldTarget = {
  openBlockers: number;
  state: string;
  waitingOn: "blockers" | "external";
};

/** Link a hold's blockers, then pick what the ticket waits on and its waiting state; refuse a hold on blockers when none is open. */
async function holdTarget(
  environment: Environment,
  ticket: Ticket,
  args: ObjectType<typeof holdArgs>,
): Promise<HoldTarget> {
  const blockers = args.blockers ?? [];
  const onBlockers = blockers.length > 0 || args.waitingOn === "blockers";
  const added = await addBlockers(environment, ticket, {
    actor: args.actor,
    blockerIds: blockers,
    options: { isNew: false },
  });
  const openBlockers = ticket.openBlockers + added;
  if (onBlockers && openBlockers === 0) {
    throw ticketsError(
      "NOT_BLOCKED",
      "every blocker is already completed; there is nothing to wait on",
    );
  }
  const waitingOn = onBlockers ? "blockers" : "external";
  const state = await waitingLanding(
    environment,
    ticket,
    definedProps({ to: args.to, waitingOn }),
  );
  return { openBlockers, state, waitingOn };
}

/**
 * The holder pauses work. With blockers it links them and waits on them; without
 * them it waits on something outside until `resume`.
 *
 * Args: `ticketId`, `actor` and `claimSeq`; optional `blockers`, `waitingOn`, `to` and `reason`.
 * Returns where the ticket is now.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `NOT_BLOCKED` when the hold is on blockers but none is still open.
 * @throws `NOT_FOUND` when a blocker does not exist.
 * @throws `INVALID_ARGUMENT` when a blocker ended without completing.
 * @throws `SEALED` when a blocker is sealed (closed), even a completed one.
 * @throws `TOO_MANY_BLOCKERS`, `TOO_MANY_BLOCKED` when a blocker cap would be passed.
 * @throws `CYCLE`, `GRAPH_TOO_DEEP` when a new blocks link would close a cycle, or the blocker chain is too long to check.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not a waiting state that fits what the ticket waits on.
 * @throws `NO_LANDING_STATE` when the queue has no waiting state for this hold.
 */
export const hold = mutation({
  args: holdArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    await assertHolder(environment, ticket, {
      actor: args.actor,
      allowed: ["started"],
      claimSeq: args.claimSeq,
      verb: "hold",
    });
    checkReason(environment, args.reason);
    const { openBlockers, state, waitingOn } = await holdTarget(
      environment,
      ticket,
      args,
    );
    await stopLease(environment, ticket._id);
    const next = await transition(environment, ticket, {
      meta: definedProps({
        actor: args.actor,
        reason: args.reason,
        type: "held",
      }),
      patch: { category: "waiting", openBlockers, state, waitingOn },
    });
    return moved(next);
  },
  returns: moveResult,
});

const handoffArgs = {
  actor: partyValidator,
  claimSeq: v.number(),
  fields: v.optional(scalarRecordValidator),
  reason: v.optional(v.string()),
  ticketId: v.id("tickets"),
  toParty: v.optional(partyValidator),
  toQueue: v.optional(v.string()),
};

type HandoffArgs = ObjectType<typeof handoffArgs>;

/** Load the ticket a handoff moves, after checking it names a target; refused unless `actor` holds it. */
async function heldForHandoff(
  environment: Environment,
  args: HandoffArgs,
): Promise<Ticket> {
  if (args.toQueue === undefined && args.toParty === undefined) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      "handoff needs toQueue, toParty or both",
    );
  }
  const ticket = await loadTicket(environment, args.ticketId);
  assertNotSealed(ticket);
  await assertHolder(environment, ticket, {
    actor: args.actor,
    allowed: ["started"],
    claimSeq: args.claimSeq,
    verb: "handoff",
  });
  checkReason(environment, args.reason);
  return ticket;
}

/** Why a guardrail refuses this handoff: `HOP_LIMIT` first, then `PING_PONG`; undefined when it may go ahead. */
async function handoffRefusal(
  environment: Environment,
  ticket: Ticket,
  { queue, target, toParty }: { queue: Queue; target: Queue; toParty?: Party },
): Promise<"HOP_LIMIT" | "PING_PONG" | undefined> {
  if (ticket.hopCount >= queue.policy.maxHops) return "HOP_LIMIT";
  const bounced = await pingPong(
    environment,
    ticket,
    definedProps({ party: toParty, queue: target.name }),
  );
  return bounced ? "PING_PONG" : undefined;
}

/** Where a handoff lands: started on `toParty` (keeping the state inside one queue), or unstarted and unassigned. */
function handoffLanding(ticket: Ticket, target: Queue, toParty?: Party) {
  if (!toParty)
    return {
      assigneeKind: undefined,
      assigneeRef: undefined,
      category: "unstarted" as const,
      state: landingState(target, "unstarted"),
    };
  const sameQueue = target.name === ticket.queue;
  return {
    assigneeKind: toParty.kind,
    assigneeRef: toParty.ref,
    category: "started" as const,
    state: sameQueue ? ticket.state : landingState(target, "started"),
  };
}

/** Stop the lease, move the ticket to its new queue and holder, and start a lease for a new holder. */
async function handTicket(
  environment: Environment,
  ticket: Ticket,
  { args, target }: { args: HandoffArgs; target: Queue },
) {
  const fields = args.fields ?? {};
  const landing = handoffLanding(ticket, target, args.toParty);
  await stopLease(environment, ticket._id);
  const next = await transition(environment, ticket, {
    meta: definedProps({
      actor: args.actor,
      reason: args.reason,
      type: "handed_off",
    }),
    patch: {
      ...landing,
      claimSeq: ticket.claimSeq + 1,
      fields: withoutNulls({ ...ticket.fields, ...fields }),
      hopCount: ticket.hopCount + 1,
      queue: target.name,
    },
  });
  if (args.toParty) await startLease(environment, next);
  const { claimSeq, queue, state } = next;
  return { claimSeq, ok: true as const, queue, state };
}

/**
 * Return a waiting ticket to work. Holder, or a trusted host call.
 *
 * Args: `ticketId` and `actor`; `claimSeq` or `trusted`; optional `to` (a started state) and `reason`.
 * Returns where the ticket is now.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_ARGUMENT` when `claimSeq` is missing on a call that is not `trusted`.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not a started state.
 */
export const resume = mutation({
  args: {
    actor: partyValidator,
    claimSeq: v.optional(v.number()),
    reason: v.optional(v.string()),
    ticketId: v.id("tickets"),
    to: v.optional(v.string()),
    trusted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    await assertHolderOrTrusted(environment, ticket, {
      allowed: ["waiting"],
      args,
      verb: "resume",
    });
    checkReason(environment, args.reason);
    const next = await resumeTicket(
      environment,
      ticket,
      definedProps({
        actor: args.actor,
        reason: args.reason,
        to: args.to,
        type: "resumed",
      }),
    );
    return moved(next);
  },
  returns: moveResult,
});

async function pingPong(
  environment: Environment,
  ticket: Ticket,
  target: { party?: Party; queue: string },
): Promise<boolean> {
  const history = await recentTransitions(environment, ticket._id);
  const gaveAway = history.filter(
    (t) =>
      t.type === "handed_off" &&
      (target.party === undefined
        ? t.fromQueue === target.queue
        : t.fromAssigneeRef === target.party.ref),
  );
  return gaveAway.length >= 2;
}

async function refuseHandoff(
  environment: Environment,
  ticket: Ticket,
  { actor, reason }: { actor: Party; reason: "HOP_LIMIT" | "PING_PONG" },
) {
  const escalated =
    ticket.escalatedAt === undefined &&
    (await escalateTicket(environment, ticket, {
      actor: SYSTEM_PARTY,
      reason: `handoff refused: ${reason}`,
    })) !== null;
  if (!escalated)
    await recordTrip(environment, ticket, {
      actor,
      code: reason,
      text: "handoff refused",
    });
  return { escalated, ok: false as const, reason };
}

/**
 * Pass a started ticket to another queue (it lands unstarted) or to a named
 * party (it stays started for them). Counts one hop; the hop limit and the
 * ping-pong check refuse and escalate.
 *
 * Args: `ticketId`, `actor` and `claimSeq`; `toQueue`, `toParty` or both; optional `fields` and `reason`.
 * Returns `{ ok: true, queue, state, claimSeq }`, or `{ ok: false, reason, escalated }` with `HOP_LIMIT` or `PING_PONG`.
 *
 * @throws `INVALID_ARGUMENT` when neither `toQueue` nor `toParty` is given.
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `UNKNOWN_QUEUE` when `toQueue` was never synced.
 * @throws `UNKNOWN_FIELD`, `INVALID_FIELD`, `MISSING_FIELD`, `TOO_MANY_FIELDS`, `TOO_LONG` when `fields` does not fit the target queue.
 */
export const handoff = mutation({
  args: handoffArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await heldForHandoff(environment, args);
    const queue = await queueOf(environment, ticket.queue);
    const target = await queueOf(environment, args.toQueue ?? ticket.queue);
    checkFields(target.fields, args.fields ?? {}, {
      limits: environment.limits,
      options: { label: "fields", requireAll: false },
    });
    const reason = await handoffRefusal(
      environment,
      ticket,
      definedProps({ queue, target, toParty: args.toParty }),
    );
    if (reason !== undefined)
      return await refuseHandoff(environment, ticket, {
        actor: args.actor,
        reason,
      });
    return await handTicket(environment, ticket, { args, target });
  },
  returns: handoffResult,
});

const resolveArgs = {
  actor: partyValidator,
  body: v.optional(v.string()),
  claimSeq: v.number(),
  queue: v.optional(v.string()),
  resolution: resolutionValidator,
  result: v.optional(scalarRecordValidator),
  ticketId: v.id("tickets"),
  to: v.optional(v.string()),
};

type ResolveArgs = ObjectType<typeof resolveArgs>;

/**
 * Check a resolve: the result against the queue, the body and its message slot.
 *
 * @returns The done state the ticket lands in.
 */
async function checkResolve(
  environment: Environment,
  ticket: Ticket,
  args: ResolveArgs,
): Promise<string> {
  const queue = await queueOf(environment, ticket.queue);
  checkFields(queue.resultFields, args.result ?? {}, {
    limits: environment.limits,
    options: { label: "result", requireAll: args.resolution === "completed" },
  });
  if (args.body !== undefined) {
    assertLength("body", args.body, environment.limits.maxBodyChars);
    await takeMessageSlot(environment, ticket, { actor: args.actor, queue });
  }
  return landingState(queue, "done", definedProps({ to: args.to }));
}

/** Post the closing message, stop the lease and move the ticket to its done state. */
async function finishResolved(
  environment: Environment,
  ticket: Ticket,
  { args, state }: { args: ResolveArgs; state: string },
): Promise<Ticket> {
  let current = ticket;
  if (args.body !== undefined) {
    ({ ticket: current } = await insertMessage(environment, current, {
      author: args.actor,
      body: args.body,
      kind: "message",
      visibility: "public",
    }));
  }
  await stopLease(environment, ticket._id);
  return await transition(environment, current, {
    meta: { actor: args.actor, type: "resolved" },
    patch: {
      category: "done",
      resolution: args.resolution,
      resolvedAt: environment.now,
      result: withoutNulls(args.result ?? {}),
      state,
    },
  });
}

/**
 * Finish a started ticket with a resolution and a typed result. `completed`
 * clears the blocks this ticket holds on others; other endings clear nothing.
 *
 * Args: `ticketId`, `actor`, `claimSeq` and `resolution`; optional `result`, `body`, `to` and `queue`.
 * Returns where the ticket is now.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 * @throws `SEALED` when the ticket is closed.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `UNKNOWN_FIELD`, `INVALID_FIELD`, `MISSING_FIELD`, `TOO_MANY_FIELDS`, `TOO_LONG` when `result` does not fit the queue's result fields; `completed` needs every required one.
 * @throws `TOO_LONG` when `body` is over the body limit.
 * @throws `MESSAGE_LIMIT` when `body` is given and the ticket already has `maxMessages` messages.
 * @throws `RATE_LIMITED` when `body` is given and `actor` is over the messages-per-minute limit; the error data carries `retryAt`.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not a done state.
 */
export const resolve = mutation({
  args: resolveArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertQueue(ticket, args.queue);
    assertNotSealed(ticket);
    await assertHolder(environment, ticket, {
      actor: args.actor,
      allowed: ["started"],
      claimSeq: args.claimSeq,
      verb: "resolve",
    });
    const state = await checkResolve(environment, ticket, args);
    const done = await finishResolved(environment, ticket, { args, state });
    await onBlockerEnded(environment, done);
    return moved(await afterEnd(environment, done));
  },
  returns: moveResult,
});

/** The patch that returns an ended ticket to unstarted, unassigned and without its resolution. */
function reopenPatch(ticket: Ticket, queue: Queue, to: string | undefined) {
  return {
    assigneeKind: undefined,
    assigneeRef: undefined,
    canceledAt: undefined,
    category: "unstarted" as const,
    claimSeq: ticket.claimSeq + 1,
    resolution: undefined,
    resolvedAt: undefined,
    result: undefined,
    state: landingState(queue, "unstarted", definedProps({ to })),
    waitingOn: undefined,
  };
}

/** Schedule the due timer again for a reopened ticket whose due time has not been breached. */
async function rearmDueTimer(
  environment: Environment,
  ticket: Ticket,
): Promise<void> {
  if (ticket.dueAt === undefined || ticket.dueBreachedAt !== undefined) return;
  await environment.ctx.scheduler.runAt(
    Math.max(ticket.dueAt, environment.now),
    internal.internal_mutations.dueTimer,
    { dueAt: ticket.dueAt, ticketId: ticket._id },
  );
}

/**
 * Reopen a done or canceled ticket before the seal. Requester, or a trusted host call.
 *
 * Args: `ticketId` and `actor`; optional `trusted`, `to` (an unstarted state) and `reason`.
 * Returns where the ticket is now.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_MOVE` when the ticket is not done or canceled.
 * @throws `NOT_REQUESTER` when `actor` is not the requester and the call is not `trusted`.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `TOO_MANY_OPEN` when the requester already has `maxOpenPerRequester` active tickets in the queue.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not an unstarted state.
 */
export const reopen = mutation({
  args: {
    actor: partyValidator,
    reason: v.optional(v.string()),
    ticketId: v.id("tickets"),
    to: v.optional(v.string()),
    trusted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    assertCategory(ticket, ENDED, "reopen");
    assertRequesterOrTrusted(ticket, args.actor, args.trusted);
    checkReason(environment, args.reason);
    const queue = await queueOf(environment, ticket.queue);
    await assertOpenRoom(environment, ticket.requesterRef, queue);
    const wasCompleted = isCompleted(ticket);
    const next = await transition(environment, ticket, {
      meta: definedProps({
        actor: args.actor,
        reason: args.reason,
        type: "reopened",
      }),
      patch: reopenPatch(ticket, queue, args.to),
    });
    if (wasCompleted) await onBlockerReopened(environment, ticket._id);
    await rearmDueTimer(environment, ticket);
    return moved(next);
  },
  returns: moveResult,
});

/**
 * Seal a done or canceled ticket now. A host move. Final.
 *
 * Args: `ticketId` and `actor`.
 * Returns where the ticket is now.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_MOVE` when the ticket is not done or canceled.
 */
export const close = mutation({
  args: { actor: partyValidator, ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    assertCategory(ticket, ENDED, "close");
    return moved(await seal(environment, ticket, args.actor));
  },
  returns: moveResult,
});

/**
 * Call a ticket off. No result. Requester, or a trusted host call.
 *
 * Args: `ticketId` and `actor`; optional `trusted`, `to` (a canceled state) and `reason`.
 * Returns where the ticket is now.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_MOVE` when the ticket is already done or canceled.
 * @throws `NOT_REQUESTER` when `actor` is not the requester and the call is not `trusted`.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `UNKNOWN_STATE`, `INVALID_TARGET` when `to` is not a state of the queue, or is not a canceled state.
 */
export const cancel = mutation({
  args: {
    actor: partyValidator,
    reason: v.optional(v.string()),
    ticketId: v.id("tickets"),
    to: v.optional(v.string()),
    trusted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    assertCategory(ticket, ACTIVE, "cancel");
    assertRequesterOrTrusted(ticket, args.actor, args.trusted);
    checkReason(environment, args.reason);
    const queue = await queueOf(environment, ticket.queue);
    const state = landingState(
      queue,
      "canceled",
      definedProps({ to: args.to }),
    );
    await stopLease(environment, ticket._id);
    const next = await transition(environment, ticket, {
      meta: definedProps({
        actor: args.actor,
        reason: args.reason,
        type: "canceled",
      }),
      patch: {
        canceledAt: environment.now,
        category: "canceled",
        state,
        waitingOn: undefined,
      },
    });
    await onBlockerEnded(environment, next);
    return moved(await afterEnd(environment, next));
  },
  returns: moveResult,
});

/**
 * Send a ticket to its queue's escalation queue. Holder, or a trusted host call.
 *
 * Args: `ticketId`, `actor` and `reason`; `claimSeq` or `trusted`.
 * Returns where the ticket is now: in the escalation queue, unstarted and unassigned.
 *
 * @throws `NOT_FOUND` when the ticket does not exist.
 * @throws `SEALED` when the ticket is closed.
 * @throws `INVALID_ARGUMENT` when `claimSeq` is missing on a call that is not `trusted`.
 * @throws `CLAIM_LOST` when `claimSeq` is stale or the lease has expired.
 * @throws `INVALID_MOVE` when the ticket is not in a category this verb accepts.
 * @throws `NOT_HOLDER` when `actor` does not hold the ticket.
 * @throws `TOO_LONG` when `reason` is over the string limit.
 * @throws `NO_ESCALATION` when the queue has no `escalateTo`.
 */
export const escalate = mutation({
  args: {
    actor: partyValidator,
    claimSeq: v.optional(v.number()),
    reason: v.string(),
    ticketId: v.id("tickets"),
    trusted: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    await assertHolderOrTrusted(environment, ticket, {
      allowed: ACTIVE,
      args,
      verb: "escalate",
    });
    checkReason(environment, args.reason);
    const next = await escalateTicket(environment, ticket, {
      actor: args.actor,
      reason: args.reason,
    });
    if (!next)
      throw ticketsError(
        "NO_ESCALATION",
        `queue "${ticket.queue}" has no escalateTo`,
      );
    return moved(next);
  },
  returns: moveResult,
});

const linkArgs = {
  actor: partyValidator,
  label: v.optional(v.string()),
  ref: v.optional(v.string()),
  refKind: v.optional(v.string()),
  relation: linkRelationValidator,
  ticketId: v.id("tickets"),
  toTicketId: v.optional(v.id("tickets")),
};

type LinkArgs = ObjectType<typeof linkArgs>;

/** The stored link these arguments describe, or null. */
async function findLink(environment: Environment, args: LinkArgs) {
  if (args.relation === "ref") {
    return await environment.ctx.db
      .query("links")
      .withIndex("by_ref", (q) =>
        q
          .eq("refKind", args.refKind)
          .eq("ref", args.ref)
          .eq("ticketId", args.ticketId),
      )
      .first();
  }
  return await environment.ctx.db
    .query("links")
    .withIndex("by_ticket", (q) =>
      q
        .eq("ticketId", args.ticketId)
        .eq("relation", args.relation)
        .eq("toTicketId", args.toTicketId),
    )
    .first();
}

/** Refuse a `refKind`, `ref` or `label` over the string limit. */
function checkLinkText(environment: Environment, args: LinkArgs): void {
  for (const [name, value] of [
    ["refKind", args.refKind],
    ["ref", args.ref],
    ["label", args.label],
  ] as const) {
    if (value !== undefined)
      assertLength(name, value, environment.limits.maxStringChars);
  }
}

/** Refuse a `ref` link without `refKind` and `ref` or with a `toTicketId`, and any other link without `toTicketId`. */
function checkLinkShape(args: LinkArgs): void {
  if (args.relation === "ref") {
    if (!args.refKind || !args.ref || args.toTicketId !== undefined) {
      throw ticketsError(
        "INVALID_ARGUMENT",
        "a ref link needs refKind and ref, and no toTicketId",
      );
    }
  } else if (args.toTicketId === undefined) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      `a ${args.relation} link needs toTicketId`,
    );
  }
}

/** Make `blocker` block `toTicketId`, and count the block while the blocker stays open. */
async function linkBlocker(
  environment: Environment,
  blocker: Ticket,
  { actor, toTicketId }: { actor: Party; toTicketId: Id<"tickets"> },
): Promise<Id<"links">> {
  const blocked = await loadTicket(environment, toTicketId);
  assertNotSealed(blocked);
  const added = await addBlocker(environment, blocked, {
    actor,
    blockerId: blocker._id,
    options: { isNew: false },
  });
  if (added.open)
    await environment.ctx.db.patch("tickets", blocked._id, {
      openBlockers: blocked.openBlockers + 1,
    });
  return added.linkId;
}

/** Insert a link that is not a block, after checking its other ticket exists and is not this one. */
async function insertLink(
  environment: Environment,
  ticket: Ticket,
  args: LinkArgs,
): Promise<Id<"links">> {
  if (args.toTicketId !== undefined) {
    if (args.toTicketId === ticket._id)
      throw ticketsError("INVALID_ARGUMENT", "a ticket cannot link to itself");
    await loadTicket(environment, args.toTicketId);
  }
  return await environment.ctx.db.insert(
    "links",
    definedProps({
      createdAt: environment.now,
      createdByRef: args.actor.ref,
      label: args.label,
      ref: args.ref,
      refKind: args.refKind,
      relation: args.relation,
      ticketId: ticket._id,
      toTicketId: args.toTicketId,
    }),
  );
}

/**
 * Link a ticket to another ticket (`blocks`, `duplicates`, `relates`) or to an
 * outside thing (`ref`, with your own `refKind`, for example `label` or `agentThread`).
 * For `blocks`, `ticketId` is the blocker and `toTicketId` the ticket that waits.
 *
 * Args: `ticketId`, `actor` and `relation`; `toTicketId`, or `refKind` and `ref`; optional `label`.
 * Returns the new link's id, or the existing link's id when the same link is already there.
 *
 * @throws `NOT_FOUND` when the ticket or `toTicketId` does not exist.
 * @throws `SEALED` when the ticket is closed, or for a `blocks` link the ticket that would wait is.
 * @throws `TOO_LONG` when `refKind`, `ref` or `label` is over the string limit.
 * @throws `INVALID_ARGUMENT` when a `ref` link lacks `refKind` or `ref` or has a `toTicketId`, another relation lacks `toTicketId`, a ticket links to itself, or the blocker of a `blocks` link ended without completing.
 * @throws `TOO_MANY_BLOCKERS`, `TOO_MANY_BLOCKED` when a blocker cap would be passed.
 * @throws `CYCLE`, `GRAPH_TOO_DEEP` when a `blocks` link would close a cycle (or make a ticket block itself), or the blocker chain is too long to check.
 */
export const link = mutation({
  args: linkArgs,
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const ticket = await loadTicket(environment, args.ticketId);
    assertNotSealed(ticket);
    checkLinkText(environment, args);
    const existing = await findLink(environment, args);
    checkLinkShape(args);
    if (existing) return existing._id;
    if (args.relation === "blocks" && args.toTicketId)
      return await linkBlocker(environment, ticket, {
        actor: args.actor,
        toTicketId: args.toTicketId,
      });
    return await insertLink(environment, ticket, args);
  },
  returns: v.id("links"),
});

/**
 * Remove a link. Removing a blocks link keeps the waiting ticket's counter exact.
 *
 * Args: `linkId`.
 * Returns null.
 *
 * @throws `NOT_FOUND` when the link does not exist.
 * @throws `SEALED` when the link's owner is closed (for a `blocks` link: when the waiting ticket is; a sealed blocker's link can still be removed, so its dependents can be freed).
 */
export const unlink = mutation({
  args: { linkId: v.id("links") },
  handler: async (ctx, args) => {
    const environment = await makeEnvironment(ctx);
    const row = await ctx.db.get("links", args.linkId);
    if (!row)
      throw ticketsError("NOT_FOUND", `link ${args.linkId} does not exist`);
    const touched =
      row.relation === "blocks" ? [row.toTicketId] : [row.ticketId];
    const tickets = await Promise.all(
      touched.map((id) =>
        id === undefined ? Promise.resolve(null) : ctx.db.get("tickets", id),
      ),
    );
    for (const ticket of tickets) {
      if (ticket) assertNotSealed(ticket);
    }
    await (row.relation === "blocks"
      ? removeBlocker(environment, row)
      : ctx.db.delete("links", row._id));
    return null;
  },
  returns: v.null(),
});
