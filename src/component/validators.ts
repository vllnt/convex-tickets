import type { Infer } from "convex/values";
import { v } from "convex/values";

import {
  categoryValidator,
  fieldTypeValidator,
  linkRelationValidator,
  messageKindValidator,
  partyKindValidator,
  resolutionValidator,
  scalarRecordValidator,
  transitionTypeValidator,
  visibilityValidator,
  waitingOnValidator,
  waitTargetValidator,
} from "../shared.js";

/** One named state of a queue. `on` only applies to waiting states. */
export const stateDefinitionValidator = v.object({
  category: categoryValidator,
  name: v.string(),
  on: v.optional(waitTargetValidator),
});
/** A named state: its name, category and optional wait target. */
export type StateDefinition = Infer<typeof stateDefinitionValidator>;

/** One declared ticket field or result field. `options` only applies to `enum`. */
export const fieldDefinitionValidator = v.object({
  key: v.string(),
  options: v.optional(v.array(v.string())),
  required: v.boolean(),
  type: fieldTypeValidator,
});
/** A declared field: its key, type, required flag and enum options. */
export type FieldDefinition = Infer<typeof fieldDefinitionValidator>;

/** A queue's policy, with every default already applied. */
export const policyValidator = v.object({
  dueInMs: v.optional(v.number()),
  escalateOnDue: v.optional(v.boolean()),
  escalateTo: v.optional(v.string()),
  leaseMs: v.union(v.number(), v.null()),
  maxHops: v.number(),
  maxMessages: v.number(),
  maxOpenPerRequester: v.number(),
  maxReturns: v.number(),
  reopenWindowMs: v.union(v.number(), v.null()),
});
/** A queue policy with every default applied. */
export type Policy = Infer<typeof policyValidator>;

/** A queue definition as the client sends it to `sync`. */
export const queueDefinitionValidator = v.object({
  fields: v.array(fieldDefinitionValidator),
  name: v.string(),
  policy: policyValidator,
  resultFields: v.array(fieldDefinitionValidator),
  states: v.array(stateDefinitionValidator),
});
/** A queue definition: name, states, fields, result fields and policy. */
export type QueueDefinition = Infer<typeof queueDefinitionValidator>;

/** Mount-wide limits, every key optional on input. */
export const limitsInputValidator = v.object({
  maxBlocked: v.optional(v.number()),
  maxBlockers: v.optional(v.number()),
  maxBodyChars: v.optional(v.number()),
  maxFields: v.optional(v.number()),
  maxGraphWalk: v.optional(v.number()),
  maxStringChars: v.optional(v.number()),
  messagesPerMinute: v.optional(v.number()),
  opensPerMinute: v.optional(v.number()),
});

/** Mount-wide limits with every key set. This is the stored form. */
export const limitsValidator = v.object({
  maxBlocked: v.number(),
  maxBlockers: v.number(),
  maxBodyChars: v.number(),
  maxFields: v.number(),
  maxGraphWalk: v.number(),
  maxStringChars: v.number(),
  messagesPerMinute: v.number(),
  opensPerMinute: v.number(),
});

/** The public shape of a ticket. */
export const ticketView = v.object({
  assigneeKind: v.optional(partyKindValidator),
  assigneeRef: v.optional(v.string()),
  canceledAt: v.optional(v.number()),
  category: categoryValidator,
  claimSeq: v.number(),
  closedAt: v.optional(v.number()),
  createdAt: v.number(),
  dueAt: v.optional(v.number()),
  dueBreachedAt: v.optional(v.number()),
  escalatedAt: v.optional(v.number()),
  fields: scalarRecordValidator,
  hopCount: v.number(),
  leaseExpiryCount: v.number(),
  messageCount: v.number(),
  openBlockers: v.number(),
  parentId: v.optional(v.id("tickets")),
  priority: v.number(),
  queue: v.string(),
  requesterKind: partyKindValidator,
  requesterRef: v.string(),
  resolution: v.optional(resolutionValidator),
  resolvedAt: v.optional(v.number()),
  result: v.optional(scalarRecordValidator),
  schemaVersion: v.number(),
  state: v.string(),
  subjectRef: v.optional(v.string()),
  ticketId: v.id("tickets"),
  title: v.string(),
  updatedAt: v.number(),
  waitingOn: v.optional(waitingOnValidator),
});

/** The public shape of a message. */
export const messageView = v.object({
  authorKind: partyKindValidator,
  authorRef: v.string(),
  body: v.string(),
  createdAt: v.number(),
  data: v.optional(scalarRecordValidator),
  kind: messageKindValidator,
  messageId: v.id("messages"),
  requestedFields: v.optional(v.array(v.string())),
  seq: v.number(),
  ticketId: v.id("tickets"),
  visibility: visibilityValidator,
});

/** The public shape of a link. */
export const linkView = v.object({
  createdAt: v.number(),
  createdByRef: v.string(),
  label: v.optional(v.string()),
  linkId: v.id("links"),
  ref: v.optional(v.string()),
  refKind: v.optional(v.string()),
  relation: linkRelationValidator,
  ticketId: v.id("tickets"),
  toTicketId: v.optional(v.id("tickets")),
});

/** The public shape of a history entry. */
export const transitionView = v.object({
  actorKind: partyKindValidator,
  actorRef: v.string(),
  at: v.number(),
  fromAssigneeRef: v.optional(v.string()),
  fromCategory: v.optional(categoryValidator),
  fromQueue: v.optional(v.string()),
  fromState: v.optional(v.string()),
  reason: v.optional(v.string()),
  seq: v.number(),
  ticketId: v.id("tickets"),
  toAssigneeRef: v.optional(v.string()),
  toCategory: categoryValidator,
  toQueue: v.optional(v.string()),
  toState: v.string(),
  type: transitionTypeValidator,
});

/** A blocker of a ticket, as `get` returns it. */
export const blockerView = v.object({
  category: categoryValidator,
  completed: v.boolean(),
  linkId: v.id("links"),
  resolution: v.optional(resolutionValidator),
  state: v.string(),
  ticketId: v.id("tickets"),
});

/** What `get` returns: the ticket, its lease expiry, links, blockers and recent messages. */
export const ticketDetail = v.object({
  blockers: v.array(blockerView),
  leaseExpiresAt: v.optional(v.number()),
  links: v.array(linkView),
  messages: v.array(messageView),
  ticket: ticketView,
});

/** The public shape of a stored queue definition. */
export const queueView = v.object({
  fields: v.array(fieldDefinitionValidator),
  name: v.string(),
  policy: policyValidator,
  resultFields: v.array(fieldDefinitionValidator),
  schemaVersion: v.number(),
  states: v.array(stateDefinitionValidator),
  updatedAt: v.number(),
});

/** Every claim outcome. Losing a race is a result, not an error. */
export const claimResult = v.union(
  v.object({
    claimSeq: v.number(),
    leaseExpiresAt: v.optional(v.number()),
    ok: v.literal(true),
    state: v.string(),
    ticketId: v.id("tickets"),
  }),
  v.object({
    ok: v.literal(false),
    reason: v.union(
      v.literal("TAKEN"),
      v.literal("BLOCKED"),
      v.literal("RESERVED"),
      v.literal("EMPTY"),
      v.literal("NOT_CLAIMABLE"),
    ),
    ticketId: v.optional(v.id("tickets")),
  }),
);

/** Every reply outcome. A full thread is a result (`MESSAGE_LIMIT`), not an error. */
export const replyResult = v.union(
  v.object({
    duplicate: v.boolean(),
    messageId: v.id("messages"),
    ok: v.literal(true),
    resumed: v.boolean(),
  }),
  v.object({
    escalated: v.boolean(),
    ok: v.literal(false),
    reason: v.literal("MESSAGE_LIMIT"),
  }),
);

/** Every handoff outcome. Hitting the hop limit or a ping-pong is a result, not an error. */
export const handoffResult = v.union(
  v.object({
    claimSeq: v.number(),
    ok: v.literal(true),
    queue: v.string(),
    state: v.string(),
  }),
  v.object({
    escalated: v.boolean(),
    ok: v.literal(false),
    reason: v.union(v.literal("HOP_LIMIT"), v.literal("PING_PONG")),
  }),
);

/** The state a move left the ticket in. */
export const moveResult = v.object({
  category: categoryValidator,
  claimSeq: v.number(),
  queue: v.string(),
  state: v.string(),
});
