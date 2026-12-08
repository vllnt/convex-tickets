import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import {
  categoryValidator,
  linkRelationValidator,
  messageKindValidator,
  partyKindValidator,
  resolutionValidator,
  scalarRecordValidator,
  transitionTypeValidator,
  visibilityValidator,
  waitingOnValidator,
} from "../shared.js";

import {
  fieldDefinitionValidator,
  limitsValidator,
  policyValidator,
  stateDefinitionValidator,
} from "./validators.js";

/**
 * The component's tables: `queues`, `tickets`, `leases`, `messages`, `links`,
 * `transitions` and `config`. The host never reads them directly: it goes
 * through the component's queries and mutations.
 */
export default defineSchema({
  /** The mount config, one row: the host hook's function handle, the retention period and the limits. */
  config: defineTable({
    limits: limitsValidator,
    onEventHandle: v.optional(v.string()),
    retentionMs: v.optional(v.number()),
  }),

  /** The live lease of a started ticket in a queue with leases. */
  leases: defineTable({
    claimSeq: v.number(),
    expiresAt: v.number(),
    partyRef: v.string(),
    ticketId: v.id("tickets"),
  }).index("by_ticket", ["ticketId"]),

  /** Links between tickets (`blocks`, `duplicates`, `relates`) and to outside records (`ref`). */
  links: defineTable({
    createdAt: v.number(),
    createdByRef: v.string(),
    label: v.optional(v.string()),
    ref: v.optional(v.string()),
    refKind: v.optional(v.string()),
    relation: linkRelationValidator,
    ticketId: v.id("tickets"),
    toTicketId: v.optional(v.id("tickets")),
  })
    .index("by_ticket", ["ticketId", "relation", "toTicketId"])
    .index("by_target", ["toTicketId", "relation"])
    .index("by_ref", ["refKind", "ref", "ticketId"]),

  /** A ticket's thread, numbered per ticket by `seq`. */
  messages: defineTable({
    authorKind: partyKindValidator,
    authorRef: v.string(),
    body: v.string(),
    createdAt: v.number(),
    data: v.optional(scalarRecordValidator),
    idempotencyKey: v.optional(v.string()),
    kind: messageKindValidator,
    requestedFields: v.optional(v.array(v.string())),
    seq: v.number(),
    ticketId: v.id("tickets"),
    visibility: visibilityValidator,
  })
    .index("by_ticket_seq", ["ticketId", "seq"])
    .index("by_ticket_visibility", ["ticketId", "visibility", "seq"])
    .index("by_ticket_key", ["ticketId", "idempotencyKey"]),

  /** One row per synced queue: states, declared fields, result fields, policy and schema version. */
  queues: defineTable({
    fields: v.array(fieldDefinitionValidator),
    name: v.string(),
    policy: policyValidator,
    resultFields: v.array(fieldDefinitionValidator),
    schemaVersion: v.number(),
    states: v.array(stateDefinitionValidator),
    updatedAt: v.number(),
  }).index("by_name", ["name"]),

  /** One row per ticket. The indexes serve claiming, the list filters, idempotent opens, retention and title search. */
  tickets: defineTable({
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
    idempotencyKey: v.optional(v.string()),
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
    title: v.string(),
    transitionCount: v.number(),
    updatedAt: v.number(),
    waitingOn: v.optional(waitingOnValidator),
  })
    .index("by_queue_category", [
      "queue",
      "category",
      "openBlockers",
      "assigneeRef",
      "priority",
    ])
    .index("by_queue_state", ["queue", "state", "priority"])
    .index("by_assignee", ["assigneeRef", "category"])
    .index("by_requester", ["requesterRef", "category"])
    .index("by_requester_queue", ["requesterRef", "queue", "category"])
    .index("by_subject", ["subjectRef"])
    .index("by_parent", ["parentId"])
    .index("by_requester_key", ["requesterRef", "idempotencyKey"])
    .index("by_closed", ["closedAt"])
    .searchIndex("search_title", {
      filterFields: ["queue", "category"],
      searchField: "title",
    }),

  /** A ticket's append-only history, numbered per ticket by `seq`. */
  transitions: defineTable({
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
  }).index("by_ticket_seq", ["ticketId", "seq"]),
});
