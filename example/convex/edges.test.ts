import { componentsGeneric } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { AnyQueue, ClaimResult } from "../../src/client/index.js";
import {
  defineQueue,
  isTicketsError,
  Tickets,
  // eslint-disable-next-line unicorn/prevent-abbreviations -- toQueueDef is the published name from the package entry
  toQueueDef,
} from "../../src/client/index.js";
import { ticketTools } from "../../src/client/tools.js";
import { inOrder } from "../../src/shared.js";

import { api, components, internal } from "./_generated/api.js";
import type { T } from "./harness_helper.js";
import {
  A,
  B,
  DAY,
  drain,
  events,
  expectCode,
  HOUR,
  lab,
  LEAD,
  MINUTE,
  setup,
  syncLab,
} from "./harness_helper.js";
import { parties, strictTickets, tickets } from "./tickets.js";

afterEach(() => {
  vi.useRealTimers();
});

function seqOf(claim: ClaimResult): number {
  if (!claim.ok) throw new Error(`claim refused: ${claim.reason}`);
  return claim.claimSeq;
}

function purgeRef() {
  const ref = componentsGeneric().strictTickets?.internal_mutations?.purge;
  if (!ref) throw new Error("the strictTickets mount has no purge function");
  return ref;
}

async function purgeAll(t: T, passes = 20): Promise<void> {
  const result = await t.mutation(purgeRef(), {});
  if (result.more && passes > 1) await purgeAll(t, passes - 1);
}

describe("the example agent and inbox on unusual tickets", () => {
  test("the billing agent leaves a refund alone when its claim is refused because the refund is blocked", async () => {
    const t = setup();
    await t.mutation(internal.internal_mutations.syncTickets, {});
    const refundId = await t.mutation(api.mutations.openRefund, {
      amount: 3,
      conversationId: "blocked",
      currency: "EUR",
      customerRef: "customer:9",
    });
    await t.run(async (ctx) => {
      const blockerId = await tickets.open(ctx, {
        actor: parties.lead,
        fields: { amount: 1 },
        queue: "approvals",
        title: "first",
      });
      await tickets.link(ctx, {
        actor: parties.lead,
        relation: "blocks",
        ticketId: blockerId,
        toTicketId: refundId,
      });
    });
    await t.mutation(internal.internal_mutations.runBillingAgent, {
      ticketId: refundId,
    });
    const detail = await t.run((ctx) =>
      tickets.get(ctx, { ticketId: refundId }),
    );
    expect(detail?.ticket).toMatchObject({
      category: "unstarted",
      openBlockers: 1,
    });
    expect(detail?.ticket.assigneeRef).toBeUndefined();
  });

  test("a refund handed in without an amount or currency asks for an approval of 0", async () => {
    const t = setup();
    await t.mutation(internal.internal_mutations.syncTickets, {});
    const ticketId = await t.run(async (ctx) => {
      const id = await tickets.open(ctx, {
        actor: parties.lead,
        queue: "eng",
        title: "customer wants money back",
      });
      const seq = seqOf(
        await tickets.claim(ctx, { actor: parties.coder, ticketId: id }),
      );
      await tickets.handoff(ctx, {
        actor: parties.coder,
        claimSeq: seq,
        fields: { orderId: "C-1" },
        ticketId: id,
        toQueue: "billing",
      });
      return id;
    });
    expect(await t.query(api.queries.refundOutcome, { ticketId })).toEqual({
      refunded: undefined,
      refundId: undefined,
      state: "open",
    });
    await drain(t);
    const inbox = await t.query(api.queries.approvalsInbox, {
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(inbox).toEqual([
      expect.objectContaining({ amount: 0, title: "Approve a refund of 0 " }),
    ]);
  });

  test("the approvals inbox shows 0 for a ticket handed in without an amount", async () => {
    const t = setup();
    await t.mutation(internal.internal_mutations.syncTickets, {});
    await t.run(async (ctx) => {
      const id = await tickets.open(ctx, {
        actor: parties.lead,
        queue: "eng",
        title: "approve this",
      });
      const seq = seqOf(
        await tickets.claim(ctx, { actor: parties.coder, ticketId: id }),
      );
      await tickets.handoff(ctx, {
        actor: parties.coder,
        claimSeq: seq,
        ticketId: id,
        toQueue: "approvals",
      });
    });
    const inbox = await t.query(api.queries.approvalsInbox, {
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(inbox).toEqual([
      expect.objectContaining({ amount: 0, title: "approve this" }),
    ]);
  });

  test("the approvals inbox skips a ticket whose fields do not fit the app's queue definition", async () => {
    const t = setup();
    const stale = new Tickets(components.tickets, {
      queues: {
        approvals: defineQueue({ fields: { amount: { type: "string" } } }),
      },
    });
    await t.run(async (ctx) => {
      await stale.sync(ctx);
      await stale.open(ctx, {
        actor: LEAD,
        fields: { amount: "lots" },
        queue: "approvals",
        title: "typed by an older deploy",
      });
    });
    const inbox = await t.query(api.queries.approvalsInbox, {
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(inbox).toEqual([]);
  });
});

describe("the list tool's title search", () => {
  test("by: search finds tickets by title words, in one queue and category when given", async () => {
    const t = setup();
    await syncLab(t);
    await t.run(async (ctx) => {
      await lab.open(ctx, {
        actor: LEAD,
        queue: "people",
        title: "printer on fire",
      });
      await lab.open(ctx, {
        actor: LEAD,
        queue: "humans",
        title: "printer jammed",
      });
      await lab.open(ctx, {
        actor: LEAD,
        queue: "people",
        title: "coffee machine",
      });
    });
    const list = ticketTools(lab, { party: A }).list;
    const all = await t.run((ctx) =>
      list.handler(ctx, { by: "search", value: "printer" }),
    );
    expect(all.isDone).toBe(true);
    expect(all.continueCursor).toBe("");
    expect(all.page.map((row) => row.title).sort()).toEqual([
      "printer jammed",
      "printer on fire",
    ]);
    const one = await t.run((ctx) =>
      list.handler(ctx, {
        by: "search",
        category: "unstarted",
        numItems: 500,
        queue: "people",
        value: "printer",
      }),
    );
    expect(one.page.map((row) => row.title)).toEqual(["printer on fire"]);
  });
});

describe("a mount without a hook", () => {
  test("transitions still record history, and nothing is scheduled for the host", async () => {
    const t = setup();
    const quiet = new Tickets(components.tickets, {
      queues: { q: defineQueue({}) },
    });
    const ticketId = await t.run(async (ctx) => {
      await quiet.sync(ctx);
      const id = await quiet.open(ctx, {
        actor: LEAD,
        queue: "q",
        title: "silent",
      });
      await quiet.claim(ctx, { actor: A, ticketId: id });
      return id;
    });
    await drain(t);
    expect(await events(t)).toEqual([]);
    const history = await t.run((ctx) =>
      quiet.listTransitions(ctx, {
        paginationOpts: { cursor: null, numItems: 10 },
        ticketId,
      }),
    );
    expect(history.page.map((row) => row.type)).toEqual(["opened", "claimed"]);
  });
});

describe("configuration edges", () => {
  test("before any sync a mount has no queues, so open is UNKNOWN_QUEUE", async () => {
    const t = setup();
    await expectCode(
      t.run((ctx) =>
        strictTickets.open(ctx, {
          actor: LEAD,
          queue: "jobs",
          title: "too early",
        }),
      ),
      "UNKNOWN_QUEUE",
    );
  });

  test("hold is NO_LANDING_STATE in a queue whose only waiting state waits on the requester", async () => {
    const t = setup();
    const askOnly = new Tickets(components.tickets, {
      queues: {
        ask: defineQueue({
          states: inOrder(
            {
              asked: { category: "waiting", on: "requester" },
              doing: { category: "started" },
              done: { category: "done" },
              dropped: { category: "canceled" },
              open: { category: "unstarted" },
            } as const,
            ["open", "doing", "asked", "done", "dropped"],
          ),
        }),
      },
    });
    await t.run(async (ctx) => {
      await askOnly.sync(ctx);
      const id = await askOnly.open(ctx, {
        actor: LEAD,
        queue: "ask",
        title: "x",
      });
      const seq = seqOf(await askOnly.claim(ctx, { actor: A, ticketId: id }));
      await expectCode(
        askOnly.hold(ctx, {
          actor: A,
          claimSeq: seq,
          ticketId: id,
          waitingOn: "external",
        }),
        "NO_LANDING_STATE",
      );
    });
  });
});

describe("queue definitions", () => {
  test("states given as an array are refused with INVALID_QUEUE instead of becoming states named 0, 1, 2", () => {
    const error: unknown = (() => {
      try {
        const definition: AnyQueue = {};
        Reflect.set(definition, "states", [
          { category: "unstarted" },
          { category: "started" },
        ]);
        toQueueDef("arr", definition);
        return;
      } catch (error_: unknown) {
        return error_;
      }
    })();
    expect(isTicketsError(error, "INVALID_QUEUE")).toBe(true);
    expect(String(error)).toContain("not an array");
  });
});

describe("retention edges", () => {
  test("a due timer for a ticket the purge already deleted does nothing", async () => {
    const t = setup();
    const due = new Tickets(components.strictTickets, {
      queues: {
        due: defineQueue({ policy: { dueInMs: 2 * DAY, reopenWindowMs: 0 } }),
      },
      retentionMs: HOUR,
    });
    const ticketId = await t.run(async (ctx) => {
      await due.sync(ctx);
      const id = await due.open(ctx, {
        actor: LEAD,
        queue: "due",
        title: "gone before due",
      });
      await due.cancel(ctx, { actor: LEAD, ticketId: id });
      return id;
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    expect(await t.run((ctx) => due.get(ctx, { ticketId }))).toBeNull();
    await drain(t, 2 * DAY);
    expect(await t.run((ctx) => due.get(ctx, { ticketId }))).toBeNull();
  });

  test("purging a blocker drops its link to a sealed dependent and the links other tickets made to it", async () => {
    const t = setup();
    const keep = new Tickets(components.strictTickets, {
      queues: {
        jobs: defineQueue({ policy: { reopenWindowMs: 0 } }),
        open: defineQueue({ policy: { reopenWindowMs: null } }),
      },
      retentionMs: HOUR,
    });
    const ids = await t.run(async (ctx) => {
      await keep.sync(ctx);
      const blocker = await keep.open(ctx, {
        actor: LEAD,
        queue: "jobs",
        title: "blocker",
      });
      const dependent = await keep.open(ctx, {
        actor: LEAD,
        blockedBy: [blocker],
        queue: "jobs",
        title: "dependent",
      });
      const watcher = await keep.open(ctx, {
        actor: LEAD,
        queue: "open",
        title: "watcher",
      });
      await keep.link(ctx, {
        actor: LEAD,
        relation: "relates",
        ticketId: watcher,
        toTicketId: blocker,
      });
      const seq = seqOf(await keep.claim(ctx, { actor: A, ticketId: blocker }));
      await keep.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        queue: "jobs",
        resolution: "completed",
        ticketId: blocker,
      });
      return { blocker, dependent, watcher };
    });
    vi.advanceTimersByTime(MINUTE);
    await t.run(async (ctx) => {
      const seq = seqOf(
        await keep.claim(ctx, { actor: B, ticketId: ids.dependent }),
      );
      await keep.resolve(ctx, {
        actor: B,
        claimSeq: seq,
        queue: "jobs",
        resolution: "completed",
        ticketId: ids.dependent,
      });
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    const first = await t.mutation(purgeRef(), {});
    expect(first.more).toBe(true);
    expect(
      await t.run((ctx) => keep.get(ctx, { ticketId: ids.blocker })),
    ).toBeNull();
    const dependent = await t.run((ctx) =>
      keep.get(ctx, { ticketId: ids.dependent }),
    );
    expect(dependent?.ticket).toMatchObject({
      category: "done",
      openBlockers: 0,
    });
    expect(dependent?.blockers).toEqual([]);
    const watcher = await t.run((ctx) =>
      keep.get(ctx, { ticketId: ids.watcher }),
    );
    expect(watcher?.links).toEqual([]);
    await purgeAll(t);
    expect(
      await t.run((ctx) => keep.get(ctx, { ticketId: ids.dependent })),
    ).toBeNull();
    expect(
      await t.run((ctx) => keep.get(ctx, { ticketId: ids.watcher })),
    ).not.toBeNull();
  });
});
