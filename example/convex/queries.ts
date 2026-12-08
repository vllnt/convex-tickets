import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import { definedProps } from "../../src/shared.js";

import { query } from "./_generated/server.js";
import { tickets } from "./tickets.js";

/** Human queue. What an approver's screen lists: unstarted work in `approvals`. Reactive. */
export const approvalsInbox = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    args,
  ): Promise<{ amount: number; ticketId: string; title: string }[]> => {
    const page = await tickets.list(ctx, {
      filter: { by: "queue", category: "unstarted", queue: "approvals" },
      paginationOpts: args.paginationOpts,
    });
    return page.page.flatMap((t) =>
      tickets.isIn(t, "approvals")
        ? [
            {
              amount: t.fields.amount ?? 0,
              ticketId: t.ticketId,
              title: t.title,
            },
          ]
        : [],
    );
  },
  returns: v.array(
    v.object({ amount: v.number(), ticketId: v.string(), title: v.string() }),
  ),
});

/** The support agent reads the outcome as data. */
export const refundOutcome = query({
  args: { ticketId: v.string() },
  handler: async (
    ctx,
    args,
  ): Promise<null | {
    refunded?: boolean;
    refundId?: string;
    state: string;
  }> => {
    const detail = await tickets.get(ctx, { ticketId: args.ticketId });
    if (!detail || !tickets.isIn(detail.ticket, "billing")) return null;
    const result = detail.ticket.result;
    return {
      ...definedProps({
        refunded: result?.refunded ?? undefined,
        refundId: result?.refundId ?? undefined,
      }),
      state: detail.ticket.state,
    };
  },
  returns: v.union(
    v.object({
      refunded: v.optional(v.boolean()),
      refundId: v.optional(v.string()),
      state: v.string(),
    }),
    v.null(),
  ),
});
