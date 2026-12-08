import type { FunctionReturnType } from "convex/server";
import type { ObjectType, PropertyValidators } from "convex/values";
import { v } from "convex/values";

import type { ComponentApi } from "../component/_generated/component.js";
import type { Party, Visibility } from "../shared.js";
import {
  categoryValidator,
  definedProps,
  inOrder,
  partyValidator,
  resolutionValidator,
  scalarRecordValidator,
  visibilityValidator,
} from "../shared.js";

import type { ListFilter, TicketDetail, Tickets } from "./index.js";
import type { QueueMap, RunMutationCtx } from "./types.js";

/**
 * One tool definition: a name, a description for the model, Convex argument
 * validators and a handler. Adapt it to your agent framework or MCP server.
 */
// eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/consistent-type-definitions -- type parameter names ship in the published dist/client/tools.d.ts; this change renames nothing there; published interface (export ./tools); interface vs type alias is public
export interface TicketTool<A extends PropertyValidators, R> {
  /** Convex validators for the tool's arguments. The bound party is never one of them. */
  args: A;
  /** What the tool does and when to use it, written for the model. */
  description: string;
  /** Run the tool as the bound party. Throws the same coded errors as the matching `Tickets` method. */
  handler: (ctx: RunMutationCtx, args: ObjectType<A>) => Promise<R>;
  /** The tool name, as the model calls it. */
  name: string;
}

/** Who the tools act as. The party is bound by the host, never a tool argument. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (export ./tools); interface vs type alias is public
export interface ToolBinding {
  /** The party every tool acts as. */
  party: Party;
  /** `internal` lets this agent read internal notes. Default `public`. */
  view?: Visibility;
}

/** The names of the eight default tools. */
export const TOOL_NAMES = [
  "open",
  "list",
  "get",
  "claim",
  "reply",
  "requestInput",
  "handoff",
  "resolve",
] as const;

function tool<TArgs extends PropertyValidators, TResult>(
  about: Pick<TicketTool<TArgs, TResult>, "description" | "name">,
  args: TArgs,
  handler: TicketTool<TArgs, TResult>["handler"],
): TicketTool<TArgs, TResult> {
  return inOrder(
    {
      args,
      description: about.description,
      // Defined here so the function keeps the name `handler`, as on main.
      handler: async (ctx, toolArgs) => await handler(ctx, toolArgs),
      name: about.name,
    },
    ["name", "description", "args", "handler"],
  );
}

const openArgs = inOrder(
  {
    blockedBy: v.optional(v.array(v.string())),
    body: v.optional(v.string()),
    fields: v.optional(scalarRecordValidator),
    idempotencyKey: v.optional(v.string()),
    parentId: v.optional(v.string()),
    priority: v.optional(v.number()),
    queue: v.string(),
    subjectRef: v.optional(v.string()),
    title: v.string(),
    to: v.optional(v.string()),
  },
  [
    "queue",
    "title",
    "fields",
    "body",
    "to",
    "priority",
    "subjectRef",
    "parentId",
    "blockedBy",
    "idempotencyKey",
  ],
);

const listArgs = inOrder(
  {
    by: v.union(
      v.literal("queue"),
      v.literal("assignee"),
      v.literal("requester"),
      v.literal("subject"),
      v.literal("parent"),
      v.literal("search"),
    ),
    category: v.optional(categoryValidator),
    cursor: v.optional(v.union(v.string(), v.null())),
    numItems: v.optional(v.number()),
    queue: v.optional(v.string()),
    state: v.optional(v.string()),
    value: v.string(),
  },
  ["by", "value", "queue", "state", "category", "cursor", "numItems"],
);

const getArgs = { ticketId: v.string() };

const claimArgs = inOrder(
  { queue: v.optional(v.string()), ticketId: v.optional(v.string()) },
  ["ticketId", "queue"],
);

const replyArgs = inOrder(
  {
    body: v.string(),
    fields: v.optional(scalarRecordValidator),
    idempotencyKey: v.optional(v.string()),
    ticketId: v.string(),
    visibility: v.optional(visibilityValidator),
  },
  ["ticketId", "body", "visibility", "fields", "idempotencyKey"],
);

const requestInputArgs = inOrder(
  {
    body: v.string(),
    claimSeq: v.number(),
    fields: v.optional(v.array(v.string())),
    ticketId: v.string(),
  },
  ["ticketId", "claimSeq", "body", "fields"],
);

const handoffArgs = inOrder(
  {
    claimSeq: v.number(),
    fields: v.optional(scalarRecordValidator),
    reason: v.optional(v.string()),
    ticketId: v.string(),
    toParty: v.optional(partyValidator),
    toQueue: v.optional(v.string()),
  },
  ["ticketId", "claimSeq", "toQueue", "toParty", "reason", "fields"],
);

const resolveArgs = inOrder(
  {
    body: v.optional(v.string()),
    claimSeq: v.number(),
    resolution: resolutionValidator,
    result: v.optional(scalarRecordValidator),
    ticketId: v.string(),
  },
  ["ticketId", "claimSeq", "resolution", "result", "body"],
);

type Mutations = ComponentApi["mutations"];
type Queries = ComponentApi["queries"];

/** What the `list` tool returns: a page of tickets. A title search returns one page with `isDone: true`. */
export type ListToolResult =
  | FunctionReturnType<Queries["list"]>
  | {
      continueCursor: string;
      isDone: boolean;
      page: FunctionReturnType<Queries["search"]>;
    };

/** The eight default tools, keyed by name. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (export ./tools); interface vs type alias is public
export interface TicketTools {
  /** Claim a named ticket or the next one in a queue. */
  claim: TicketTool<typeof claimArgs, FunctionReturnType<Mutations["claim"]>>;
  /** Read one ticket. */
  get: TicketTool<typeof getArgs, null | TicketDetail>;
  /** Pass the ticket to another queue or party. */
  handoff: TicketTool<
    typeof handoffArgs,
    FunctionReturnType<Mutations["handoff"]>
  >;
  /** List tickets by queue, assignee, requester, subject or parent, or search titles. */
  list: TicketTool<typeof listArgs, ListToolResult>;
  /** Open a ticket in a queue. */
  open: TicketTool<typeof openArgs, FunctionReturnType<Mutations["open"]>>;
  /** Add a message or an internal note. */
  reply: TicketTool<typeof replyArgs, FunctionReturnType<Mutations["reply"]>>;
  /** Ask the requester for input. */
  requestInput: TicketTool<
    typeof requestInputArgs,
    FunctionReturnType<Mutations["requestInput"]>
  >;
  /** Finish the ticket with a resolution and a result. */
  resolve: TicketTool<
    typeof resolveArgs,
    FunctionReturnType<Mutations["resolve"]>
  >;
}

function toFilter(
  args: ObjectType<typeof listArgs> & {
    by: Exclude<ObjectType<typeof listArgs>["by"], "search">;
  },
): ListFilter {
  const { by, category, state, value } = args;
  if (by === "queue") {
    return definedProps({ by, category, queue: value, state });
  }
  if (by === "assignee") {
    return definedProps({ assigneeRef: value, by, category });
  }
  if (by === "requester") {
    return definedProps({ by, category, requesterRef: value });
  }
  if (by === "subject") return { by, subjectRef: value };
  return { by, parentId: value };
}

/**
 * Build the eight default agent tools for one bound party: open, list, get,
 * claim, reply, requestInput, handoff and resolve. Host moves (assign, close,
 * trusted overrides) are never included. Add move, hold, resume, release,
 * renew, cancel, reopen, escalate, link or unlink yourself when an agent needs
 * them.
 *
 * Each handler runs the matching mutation or query as the bound party, so it
 * throws the same coded errors. The `list` tool returns at most 100 tickets a
 * page (20 by default): a larger `numItems` is capped at 100, and a `numItems`
 * that is not an integer of 1 or more throws `INVALID_ARGUMENT`.
 *
 * @param tickets - The host's `Tickets` client.
 * @param binding - The party the tools act as, and the view it may read.
 * @returns The tools, keyed by name.
 * @example
 * import { ticketTools } from "@vllnt/convex-tickets/tools";
 * import { tickets } from "./tickets";
 *
 * const tools = ticketTools(tickets, { party: { ref: "agent:billing", kind: "agent" } });
 * await tools.claim.handler(ctx, { queue: "billing" });
 */
// eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in the published dist/client/tools.d.ts; this change renames nothing there
export function ticketTools<Q extends QueueMap>(
  tickets: Tickets<Q>,
  binding: ToolBinding,
): TicketTools {
  const bound: Bound<Q> = {
    actor: binding.party,
    tickets,
    view: binding.view ?? "public",
  };
  // Hosts get the tools in the TOOL_NAMES order (Object.keys), as on main.
  return inOrder(
    {
      claim: claimTool(bound),
      get: getTool(bound),
      handoff: handoffTool(bound),
      list: listTool(bound),
      open: openTool(bound),
      reply: replyTool(bound),
      requestInput: requestInputTool(bound),
      resolve: resolveTool(bound),
    },
    TOOL_NAMES,
  );
}

/** What every tool handler needs: the client, the bound party and the view it may read. */
type Bound<TQueues extends QueueMap> = {
  actor: Party;
  tickets: Tickets<TQueues>;
  view: Visibility;
};

function openTool<TQueues extends QueueMap>({
  actor,
  tickets,
}: Bound<TQueues>): TicketTools["open"] {
  return tool(
    {
      description:
        "Open a ticket in a queue with typed fields. Optionally as a child of another ticket (parentId) or blocked by other tickets (blockedBy). Returns the ticket id.",
      name: "open",
    },
    openArgs,
    async (ctx, args) =>
      await ctx.runMutation(tickets.component.mutations.open, {
        ...args,
        actor,
      }),
  );
}

async function listTickets<TQueues extends QueueMap>(
  { tickets }: Bound<TQueues>,
  ctx: RunMutationCtx,
  args: ObjectType<typeof listArgs>,
): Promise<ListToolResult> {
  const numItems = Math.min(args.numItems ?? 20, 100);
  if (args.by === "search") {
    const page = await ctx.runQuery(
      tickets.component.queries.search,
      definedProps({
        category: args.category,
        limit: numItems,
        queue: args.queue,
        text: args.value,
      }),
    );
    // eslint-disable-next-line perfectionist/sort-objects -- the host gets this page with main's key order (Object.keys, JSON)
    return { page, isDone: true, continueCursor: "" };
  }
  return await tickets.list(ctx, {
    filter: toFilter({ ...args, by: args.by }),
    // eslint-disable-next-line unicorn/no-null -- Convex pagination takes a null cursor for the first page
    paginationOpts: { cursor: args.cursor ?? null, numItems },
  });
}

function listTool<TQueues extends QueueMap>(
  bound: Bound<TQueues>,
): TicketTools["list"] {
  return tool(
    {
      description:
        "List tickets by queue (optionally one state or category), by assignee, by requester, by subject or by parent ticket, or search titles (by: search, value: the text, optional queue and category). Paginated: pass the returned continueCursor as cursor.",
      name: "list",
    },
    listArgs,
    async (ctx, args) => await listTickets(bound, ctx, args),
  );
}

function getTool<TQueues extends QueueMap>({
  tickets,
  view,
}: Bound<TQueues>): TicketTools["get"] {
  return tool(
    {
      description:
        "Read one ticket: state, category, fields, result, links, blockers and recent messages. Note your claimSeq from claim; every write needs it.",
      name: "get",
    },
    getArgs,
    async (ctx, args) =>
      await tickets.get(ctx, { ticketId: args.ticketId, view }),
  );
}

function claimTool<TQueues extends QueueMap>({
  actor,
  tickets,
}: Bound<TQueues>): TicketTools["claim"] {
  return tool(
    {
      description:
        "Take a named ticket, or the next claimable one in a queue. Returns ok with a claimSeq, or a reason: TAKEN, BLOCKED, RESERVED, EMPTY or NOT_CLAIMABLE.",
      name: "claim",
    },
    claimArgs,
    async (ctx, args) =>
      await ctx.runMutation(
        tickets.component.mutations.claim,
        definedProps({ actor, queue: args.queue, ticketId: args.ticketId }),
      ),
  );
}

function replyTool<TQueues extends QueueMap>({
  actor,
  tickets,
}: Bound<TQueues>): TicketTools["reply"] {
  return tool(
    {
      description:
        "Add a public message for the requester, or an internal note (visibility: internal) for the parties doing the work. As the requester of a ticket waiting on you, supply the requested fields.",
      name: "reply",
    },
    replyArgs,
    async (ctx, args) =>
      await ctx.runMutation(tickets.component.mutations.reply, {
        ...args,
        actor,
      }),
  );
}

function requestInputTool<TQueues extends QueueMap>({
  actor,
  tickets,
}: Bound<TQueues>): TicketTools["requestInput"] {
  return tool(
    {
      description:
        "As the holder, ask the requester a question and name the queue fields you need. The ticket waits on the requester until they reply.",
      name: "requestInput",
    },
    requestInputArgs,
    async (ctx, args) =>
      await ctx.runMutation(tickets.component.mutations.requestInput, {
        ...args,
        actor,
      }),
  );
}

function handoffTool<TQueues extends QueueMap>({
  actor,
  tickets,
}: Bound<TQueues>): TicketTools["handoff"] {
  return tool(
    {
      description:
        "As the holder, pass the ticket to another queue (toQueue) or a named party (toParty), with a reason. Refused with HOP_LIMIT or PING_PONG when it has bounced too often; the ticket then escalates if its queue has an escalation target.",
      name: "handoff",
    },
    handoffArgs,
    async (ctx, args) =>
      await ctx.runMutation(tickets.component.mutations.handoff, {
        ...args,
        actor,
      }),
  );
}

function resolveTool<TQueues extends QueueMap>({
  actor,
  tickets,
}: Bound<TQueues>): TicketTools["resolve"] {
  return tool(
    {
      description:
        "As the holder, finish the ticket as completed, failed or rejected, with a result that matches the queue. The requester reads the result as data.",
      name: "resolve",
    },
    resolveArgs,
    async (ctx, args) =>
      await ctx.runMutation(tickets.component.mutations.resolve, {
        ...args,
        actor,
      }),
  );
}
