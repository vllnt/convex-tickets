import type {
  NamedTableInfo,
  PaginationOptions,
  QueryInitializer,
} from "convex/server";
import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import type { Infer } from "convex/values";
import { v } from "convex/values";

import { definedProps } from "../shared.js";
import {
  categoryValidator,
  ticketsError,
  visibilityValidator,
} from "../shared.js";

import type { DataModel, Doc, Id } from "./_generated/dataModel.js";
import type { QueryCtx } from "./_generated/server.js";
import { query } from "./_generated/server.js";
import {
  linkView,
  messageView,
  queueView,
  ticketDetail,
  ticketView,
  transitionView,
} from "./validators.js";
import {
  toLinkView,
  toMessageView,
  toTicketView,
  toTransitionView,
} from "./views.js";

/** The number of recent messages `get` returns. Page the rest with `listMessages`. */
export const GET_MESSAGES = 20;
/** The number of links, and of blockers, `get` returns. */
export const GET_LINKS = 100;

/**
 * Refuse a page size Convex would reject with an uncoded error.
 *
 * @param paginationOpts - The caller's pagination options.
 * @throws `INVALID_ARGUMENT` when `numItems` is not an integer of 1 or more.
 */
function checkPageSize(paginationOpts: PaginationOptions): void {
  const { numItems } = paginationOpts;
  if (!Number.isInteger(numItems) || numItems < 1) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      `paginationOpts.numItems must be an integer of 1 or more, got ${String(numItems)}`,
    );
  }
}

/**
 * Read one ticket with its lease expiry, links, blockers and recent messages.
 * Internal notes are returned only for `view: "internal"`.
 *
 * Args: `ticketId`; `view` (`public` by default); `queue` (optional check that the ticket is in this queue).
 * Returns the ticket detail (the newest 20 messages, oldest first), or null when the ticket does not exist.
 *
 * @throws `WRONG_QUEUE` when `queue` is given and the ticket is in another queue.
 */
export const get = query({
  args: {
    queue: v.optional(v.string()),
    ticketId: v.id("tickets"),
    view: v.optional(visibilityValidator),
  },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get("tickets", args.ticketId);
    if (!ticket) return null;
    if (args.queue !== undefined && ticket.queue !== args.queue) {
      throw ticketsError(
        "WRONG_QUEUE",
        `the ticket is in queue "${ticket.queue}", not "${args.queue}"`,
      );
    }
    const [lease, links, blockerLinks, messages] = await detailRows(
      ctx,
      ticket._id,
      args.view,
    );
    return definedProps({
      blockers: await blockerViews(ctx, blockerLinks),
      leaseExpiresAt: lease?.expiresAt,
      links: links.map(toLinkView),
      messages: messages.reverse().map(toMessageView),
      ticket: toTicketView(ticket),
    });
  },
  returns: v.union(ticketDetail, v.null()),
});

/** Read the lease, the links, the blocks links into the ticket and the newest messages `view` may see. */
async function detailRows(
  ctx: QueryCtx,
  id: Id<"tickets">,
  view: "internal" | "public" | undefined,
) {
  return await Promise.all([
    ctx.db
      .query("leases")
      .withIndex("by_ticket", (q) => q.eq("ticketId", id))
      .unique(),
    ctx.db
      .query("links")
      .withIndex("by_ticket", (q) => q.eq("ticketId", id))
      .take(GET_LINKS),
    ctx.db
      .query("links")
      .withIndex("by_target", (q) =>
        q.eq("toTicketId", id).eq("relation", "blocks"),
      )
      .take(GET_LINKS),
    messagesFor(ctx, id, view).order("desc").take(GET_MESSAGES),
  ]);
}

/** The messages of ticket `id` that `view` may see: every message for `internal`, the public ones otherwise. */
function messagesFor(
  ctx: QueryCtx,
  id: Id<"tickets">,
  view: "internal" | "public" | undefined,
) {
  return view === "internal"
    ? ctx.db
        .query("messages")
        .withIndex("by_ticket_seq", (q) => q.eq("ticketId", id))
    : ctx.db
        .query("messages")
        .withIndex("by_ticket_visibility", (q) =>
          q.eq("ticketId", id).eq("visibility", "public"),
        );
}

/** The blockers of a ticket, read through its blocks links. Links to deleted tickets are skipped. */
async function blockerViews(ctx: QueryCtx, blockerLinks: Doc<"links">[]) {
  const blockerRows = await Promise.all(
    blockerLinks.map((l) => ctx.db.get("tickets", l.ticketId)),
  );
  return blockerLinks.flatMap((l, index) => {
    const b = blockerRows[index];
    if (!b) return [];
    return [
      definedProps({
        category: b.category,
        completed: b.category === "done" && b.resolution === "completed",
        linkId: l._id,
        resolution: b.resolution,
        state: b.state,
        ticketId: b._id,
      }),
    ];
  });
}

const listFilter = v.union(
  v.object({
    by: v.literal("queue"),
    category: v.optional(categoryValidator),
    queue: v.string(),
    state: v.optional(v.string()),
  }),
  v.object({
    assigneeRef: v.string(),
    by: v.literal("assignee"),
    category: v.optional(categoryValidator),
  }),
  v.object({
    by: v.literal("requester"),
    category: v.optional(categoryValidator),
    requesterRef: v.string(),
  }),
  v.object({ by: v.literal("subject"), subjectRef: v.string() }),
  v.object({ by: v.literal("parent"), parentId: v.id("tickets") }),
);

/**
 * Page through tickets by queue (and state or category), assignee, requester,
 * subject or parent. Every branch reads one index range.
 *
 * Args: `filter` (`{ by: "queue", queue, state? or category? }`, `{ by: "assignee", assigneeRef, category? }`, `{ by: "requester", requesterRef, category? }`, `{ by: "subject", subjectRef }` or `{ by: "parent", parentId }`) and `paginationOpts`.
 * Returns one page of ticket views.
 *
 * @throws `INVALID_ARGUMENT` when a queue filter gives both `state` and `category`, or `paginationOpts.numItems` is not an integer of 1 or more.
 */
export const list = query({
  args: { filter: listFilter, paginationOpts: paginationOptsValidator },
  handler: async (ctx, { filter, paginationOpts }) => {
    checkPageSize(paginationOpts);
    const ranged = rangeOf(ctx.db.query("tickets"), filter);
    const page = await ranged.paginate(paginationOpts);
    return { ...page, page: page.page.map(toTicketView) };
  },
  returns: paginationResultValidator(ticketView),
});

type TicketsQuery = QueryInitializer<NamedTableInfo<DataModel, "tickets">>;
type ListFilter = Infer<typeof listFilter>;

/** The one index range a list filter reads. */
function rangeOf(tickets: TicketsQuery, filter: ListFilter) {
  switch (filter.by) {
    case "assignee": {
      const { assigneeRef, category } = filter;
      return tickets.withIndex("by_assignee", (q) =>
        category === undefined
          ? q.eq("assigneeRef", assigneeRef)
          : q.eq("assigneeRef", assigneeRef).eq("category", category),
      );
    }
    case "parent":
      return tickets.withIndex("by_parent", (q) =>
        q.eq("parentId", filter.parentId),
      );
    case "queue":
      return queueRange(tickets, filter);
    case "requester": {
      const { category, requesterRef } = filter;
      return tickets.withIndex("by_requester", (q) =>
        category === undefined
          ? q.eq("requesterRef", requesterRef)
          : q.eq("requesterRef", requesterRef).eq("category", category),
      );
    }
    case "subject":
      return tickets.withIndex("by_subject", (q) =>
        q.eq("subjectRef", filter.subjectRef),
      );
  }
}

/** The index range of a queue filter: by state, by category, or the whole queue. */
function queueRange(
  tickets: TicketsQuery,
  filter: Extract<ListFilter, { by: "queue" }>,
) {
  if (filter.state !== undefined && filter.category !== undefined) {
    throw ticketsError(
      "INVALID_ARGUMENT",
      "filter by state or by category, not both",
    );
  }
  const { category, queue, state } = filter;
  if (state !== undefined) {
    return tickets.withIndex("by_queue_state", (q) =>
      q.eq("queue", queue).eq("state", state),
    );
  }
  if (category !== undefined) {
    return tickets.withIndex("by_queue_category", (q) =>
      q.eq("queue", queue).eq("category", category),
    );
  }
  return tickets.withIndex("by_queue_state", (q) => q.eq("queue", queue));
}

/**
 * Full-text search over titles, optionally inside one queue and category.
 *
 * Args: `text`; optional `queue` and `category`; `limit` (default 20).
 * Returns up to `limit` matching ticket views.
 *
 * @throws `INVALID_ARGUMENT` when `limit` is not an integer from 1 to 100.
 */
export const search = query({
  args: {
    category: v.optional(categoryValidator),
    limit: v.optional(v.number()),
    queue: v.optional(v.string()),
    text: v.string(),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw ticketsError(
        "INVALID_ARGUMENT",
        "limit must be an integer from 1 to 100",
      );
    }
    const rows: Doc<"tickets">[] = await ctx.db
      .query("tickets")
      .withSearchIndex("search_title", (q) => {
        const base = q.search("title", args.text);
        const inQueue =
          args.queue === undefined ? base : base.eq("queue", args.queue);
        return args.category === undefined
          ? inQueue
          : inQueue.eq("category", args.category);
      })
      .take(limit);
    return rows.map(toTicketView);
  },
  returns: v.array(ticketView),
});

/**
 * Page through a ticket's thread, oldest first. Internal notes only for `view: "internal"`.
 *
 * Args: `ticketId`; `view` (`public` by default); `paginationOpts`.
 * Returns one page of message views.
 *
 * @throws `INVALID_ARGUMENT` when `paginationOpts.numItems` is not an integer of 1 or more.
 */
export const listMessages = query({
  args: {
    paginationOpts: paginationOptsValidator,
    ticketId: v.id("tickets"),
    view: v.optional(visibilityValidator),
  },
  handler: async (ctx, args) => {
    checkPageSize(args.paginationOpts);
    const id = args.ticketId;
    const ranged =
      args.view === "internal"
        ? ctx.db
            .query("messages")
            .withIndex("by_ticket_seq", (q) => q.eq("ticketId", id))
        : ctx.db
            .query("messages")
            .withIndex("by_ticket_visibility", (q) =>
              q.eq("ticketId", id).eq("visibility", "public"),
            );
    const page = await ranged.paginate(args.paginationOpts);
    return { ...page, page: page.page.map(toMessageView) };
  },
  returns: paginationResultValidator(messageView),
});

/**
 * Page through a ticket's history, oldest first.
 *
 * Args: `ticketId` and `paginationOpts`.
 * Returns one page of transition views.
 *
 * @throws `INVALID_ARGUMENT` when `paginationOpts.numItems` is not an integer of 1 or more.
 */
export const listTransitions = query({
  args: { paginationOpts: paginationOptsValidator, ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    checkPageSize(args.paginationOpts);
    const page = await ctx.db
      .query("transitions")
      .withIndex("by_ticket_seq", (q) => q.eq("ticketId", args.ticketId))
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map(toTransitionView) };
  },
  returns: paginationResultValidator(transitionView),
});

/**
 * Every link to one outside thing, such as "which ticket belongs to this agent thread" or "every ticket with this label".
 *
 * Args: `refKind`, `ref` and `paginationOpts`.
 * Returns one page of link views.
 *
 * @throws `INVALID_ARGUMENT` when `paginationOpts.numItems` is not an integer of 1 or more.
 */
export const listByRef = query({
  args: {
    paginationOpts: paginationOptsValidator,
    ref: v.string(),
    refKind: v.string(),
  },
  handler: async (ctx, args) => {
    checkPageSize(args.paginationOpts);
    const page = await ctx.db
      .query("links")
      .withIndex("by_ref", (q) =>
        q.eq("refKind", args.refKind).eq("ref", args.ref),
      )
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map(toLinkView) };
  },
  returns: paginationResultValidator(linkView),
});

/**
 * Read one synced queue definition, or null.
 *
 * Args: `name`, the queue name.
 * Returns the queue's states, fields, result fields, policy, schema version and update time, or null before `sync`. Throws no coded error.
 */
export const getQueue = query({
  args: { name: v.string() },
  handler: async (ctx, args) => {
    const queue = await ctx.db
      .query("queues")
      .withIndex("by_name", (q) => q.eq("name", args.name))
      .unique();
    if (!queue) return null;
    return {
      fields: queue.fields,
      name: queue.name,
      policy: queue.policy,
      resultFields: queue.resultFields,
      schemaVersion: queue.schemaVersion,
      states: queue.states,
      updatedAt: queue.updatedAt,
    };
  },
  returns: v.union(queueView, v.null()),
});
