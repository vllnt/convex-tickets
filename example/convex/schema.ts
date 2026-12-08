import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import {
  categoryValidator,
  transitionTypeValidator,
} from "../../src/shared.js";

/** Host tables of the example app. The component's own tables live in its sandbox. */
export default defineSchema({
  /** Every hook event the app received, to show delivery and order. */
  ticketEvents: defineTable({
    actorRef: v.string(),
    assigneeRef: v.optional(v.string()),
    at: v.number(),
    blocked: v.boolean(),
    category: categoryValidator,
    mount: v.string(),
    queue: v.string(),
    seq: v.number(),
    state: v.string(),
    ticketId: v.string(),
    type: transitionTypeValidator,
  }).index("by_ticket", ["ticketId", "seq"]),
});
