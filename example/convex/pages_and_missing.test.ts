import { componentsGeneric } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { ClaimResult } from "../../src/client/index.js";
import {
  defineQueue,
  isTicketsError,
  Tickets,
} from "../../src/client/index.js";
import { ticketTools } from "../../src/client/tools.js";
import { inOrder } from "../../src/shared.js";

import { components } from "./_generated/api.js";
import type { T } from "./harness_helper.js";
import {
  A,
  expectCode,
  HOUR,
  lab,
  LEAD,
  MINUTE,
  REQ,
  setup,
  syncLab,
} from "./harness_helper.js";

afterEach(() => {
  vi.useRealTimers();
});

function seqOf(claim: ClaimResult): number {
  if (!claim.ok) throw new Error(`claim refused: ${claim.reason}`);
  return claim.claimSeq;
}

const BAD_PAGE_SIZES = [0, -1, 1.5];

async function labTicket(t: T): Promise<string> {
  await syncLab(t);
  return await t.run(async (ctx) => {
    const id = await lab.open(ctx, {
      actor: LEAD,
      body: "first",
      queue: "people",
      title: "paged",
    });
    await lab.link(ctx, {
      actor: LEAD,
      ref: "vip",
      refKind: "label",
      relation: "ref",
      ticketId: id,
    });
    return id;
  });
}

describe("a page size that is not an integer of 1 or more is INVALID_ARGUMENT", () => {
  test.each(BAD_PAGE_SIZES)("list with numItems %s", async (numItems) => {
    const t = setup();
    await labTicket(t);
    await expectCode(
      t.run((ctx) =>
        lab.list(ctx, {
          filter: { by: "queue", queue: "people" },
          paginationOpts: { cursor: null, numItems },
        }),
      ),
      "INVALID_ARGUMENT",
    );
  });

  test.each(BAD_PAGE_SIZES)(
    "listMessages with numItems %s",
    async (numItems) => {
      const t = setup();
      const ticketId = await labTicket(t);
      await expectCode(
        t.run((ctx) =>
          lab.listMessages(ctx, {
            paginationOpts: { cursor: null, numItems },
            ticketId,
          }),
        ),
        "INVALID_ARGUMENT",
      );
    },
  );

  test.each(BAD_PAGE_SIZES)(
    "listTransitions with numItems %s",
    async (numItems) => {
      const t = setup();
      const ticketId = await labTicket(t);
      await expectCode(
        t.run((ctx) =>
          lab.listTransitions(ctx, {
            paginationOpts: { cursor: null, numItems },
            ticketId,
          }),
        ),
        "INVALID_ARGUMENT",
      );
    },
  );

  test.each(BAD_PAGE_SIZES)("listByRef with numItems %s", async (numItems) => {
    const t = setup();
    await labTicket(t);
    await expectCode(
      t.run((ctx) =>
        lab.listByRef(ctx, {
          paginationOpts: { cursor: null, numItems },
          ref: "vip",
          refKind: "label",
        }),
      ),
      "INVALID_ARGUMENT",
    );
  });

  test.each(BAD_PAGE_SIZES)(
    "the list tool with numItems %s, by queue and by search",
    async (numItems) => {
      const t = setup();
      await labTicket(t);
      const list = ticketTools(lab, { party: A }).list;
      await expectCode(
        t.run((ctx) =>
          list.handler(ctx, { by: "queue", numItems, value: "people" }),
        ),
        "INVALID_ARGUMENT",
      );
      await expectCode(
        t.run((ctx) =>
          list.handler(ctx, { by: "search", numItems, value: "paged" }),
        ),
        "INVALID_ARGUMENT",
      );
    },
  );

  test("a page size of 1 is accepted by every paginated read", async () => {
    const t = setup();
    const ticketId = await labTicket(t);
    const paginationOpts = { cursor: null, numItems: 1 };
    const [byQueue, messages, history, references] = await t.run(
      async (ctx) =>
        await Promise.all([
          lab.list(ctx, {
            filter: { by: "queue", queue: "people" },
            paginationOpts,
          }),
          lab.listMessages(ctx, { paginationOpts, ticketId }),
          lab.listTransitions(ctx, { paginationOpts, ticketId }),
          lab.listByRef(ctx, { paginationOpts, ref: "vip", refKind: "label" }),
        ]),
    );
    expect([
      byQueue.page.length,
      messages.page.length,
      history.page.length,
      references.page.length,
    ]).toEqual([1, 1, 1, 1]);
  });
});

describe("the list tool's search size", () => {
  test("numItems above 100 is capped at 100", async () => {
    const t = setup();
    await syncLab(t);
    await t.run(async (ctx) => {
      for (const index of Array.from({ length: 101 }).keys()) {
        await lab.open(ctx, {
          actor: { kind: "human", ref: `user:${String(index)}` },
          queue: "people",
          title: "printer",
        });
      }
    });
    const list = ticketTools(lab, { party: A }).list;
    const capped = await t.run((ctx) =>
      list.handler(ctx, { by: "search", numItems: 500, value: "printer" }),
    );
    expect(capped.page).toHaveLength(100);
    expect(capped.isDone).toBe(true);
    const all = await t.run((ctx) =>
      list.handler(ctx, { by: "search", numItems: 100, value: "printer" }),
    );
    expect(all.page).toHaveLength(100);
  });
});

describe("listByRef across pages", () => {
  test("follows continueCursor until isDone and returns every link once", async () => {
    const t = setup();
    await syncLab(t);
    const ids = await t.run(async (ctx) => {
      const out: string[] = [];
      for (const index of Array.from({ length: 5 }).keys()) {
        const id = await lab.open(ctx, {
          actor: LEAD,
          queue: "people",
          title: `labelled ${String(index)}`,
        });
        await lab.link(ctx, {
          actor: LEAD,
          ref: "bulk",
          refKind: "label",
          relation: "ref",
          ticketId: id,
        });
        out.push(id);
      }
      return out;
    });
    const seen: string[] = [];
    let pages = 0;
    const readFrom = async (cursor: null | string): Promise<void> => {
      const page = await t.run((ctx) =>
        lab.listByRef(ctx, {
          paginationOpts: { cursor, numItems: 2 },
          ref: "bulk",
          refKind: "label",
        }),
      );
      pages += 1;
      expect(page.page.length).toBeLessThanOrEqual(2);
      seen.push(...page.page.map((link) => link.ticketId));
      if (!page.isDone) await readFrom(page.continueCursor);
    };
    await readFrom(null);
    expect(pages).toBeGreaterThan(1);
    expect(seen.sort()).toEqual([...ids].sort());
  });
});

describe("a malformed ticket id", () => {
  test("fails Convex argument validation, not with a coded error", async () => {
    const t = setup();
    await syncLab(t);
    for (const call of [
      t.run((ctx) => lab.get(ctx, { ticketId: "not-an-id" })),
      t.run((ctx) => lab.claim(ctx, { actor: A, ticketId: "not-an-id" })),
    ]) {
      const error: unknown = await call.catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(Error);
      expect(isTicketsError(error)).toBe(false);
      expect(String(error)).toContain(
        'Validator error: Expected ID for table "tickets"',
      );
    }
  });
});

describe("requestInput in a queue without a waiting state", () => {
  test("is NO_LANDING_STATE and leaves the ticket started", async () => {
    const t = setup();
    const noWait = new Tickets(components.tickets, {
      queues: {
        flat: defineQueue({
          states: inOrder(
            {
              doing: { category: "started" },
              done: { category: "done" },
              dropped: { category: "canceled" },
              open: { category: "unstarted" },
            } as const,
            ["open", "doing", "done", "dropped"],
          ),
        }),
      },
    });
    await t.run(async (ctx) => {
      await noWait.sync(ctx);
      const id = await noWait.open(ctx, {
        actor: REQ,
        queue: "flat",
        title: "no questions",
      });
      const seq = seqOf(await noWait.claim(ctx, { actor: A, ticketId: id }));
      await expectCode(
        noWait.requestInput(ctx, {
          actor: A,
          body: "which one?",
          claimSeq: seq,
          ticketId: id,
        }),
        "NO_LANDING_STATE",
      );
      const detail = await noWait.get(ctx, { ticketId: id });
      expect(detail?.ticket).toMatchObject({
        category: "started",
        state: "doing",
      });
    });
  });
});

function purgeRef() {
  const ref = componentsGeneric().strictTickets?.internal_mutations?.purge;
  if (!ref) throw new Error("the strictTickets mount has no purge function");
  return ref;
}

async function purgeAll(t: T, passes = 20): Promise<void> {
  const result = await t.mutation(purgeRef(), {});
  if (result.more && passes > 1) await purgeAll(t, passes - 1);
}

describe("a ticket deleted by the retention purge", () => {
  test("is NOT_FOUND as a blocker and on reply, renew and cancel", async () => {
    const t = setup();
    const short = new Tickets(components.strictTickets, {
      queues: { jobs: defineQueue({ policy: { reopenWindowMs: 0 } }) },
      retentionMs: HOUR,
    });
    const { gone, held, live } = await t.run(async (ctx) => {
      await short.sync(ctx);
      const goneId = await short.open(ctx, {
        actor: LEAD,
        queue: "jobs",
        title: "purged",
      });
      await short.cancel(ctx, { actor: LEAD, ticketId: goneId });
      const liveId = await short.open(ctx, {
        actor: LEAD,
        queue: "jobs",
        title: "live",
      });
      const heldId = await short.open(ctx, {
        actor: LEAD,
        queue: "jobs",
        title: "held",
      });
      return { gone: goneId, held: heldId, live: liveId };
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    expect(await t.run((ctx) => short.get(ctx, { ticketId: gone }))).toBeNull();
    const heldSeq = seqOf(
      await t.run((ctx) => short.claim(ctx, { actor: A, ticketId: held })),
    );

    await expectCode(
      t.run((ctx) =>
        short.open(ctx, {
          actor: LEAD,
          blockedBy: [gone],
          queue: "jobs",
          title: "after",
        }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) =>
        short.hold(ctx, {
          actor: A,
          blockers: [gone],
          claimSeq: heldSeq,
          ticketId: held,
          waitingOn: "blockers",
        }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) =>
        short.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: gone,
          toTicketId: live,
        }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) =>
        short.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: live,
          toTicketId: gone,
        }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) =>
        short.link(ctx, {
          actor: LEAD,
          relation: "relates",
          ticketId: live,
          toTicketId: gone,
        }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) =>
        short.reply(ctx, { actor: LEAD, body: "anyone?", ticketId: gone }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) =>
        short.renew(ctx, { actor: A, claimSeq: 0, ticketId: gone }),
      ),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) => short.cancel(ctx, { actor: LEAD, ticketId: gone })),
      "NOT_FOUND",
    );

    const heldNow = await t.run((ctx) => short.get(ctx, { ticketId: held }));
    expect(heldNow?.ticket).toMatchObject({
      category: "started",
      openBlockers: 0,
    });
  });
});

describe("retention and blockers", () => {
  test("purging a blocker that never completed frees its live dependent with an unblocked transition", async () => {
    const t = setup();
    const mixed = new Tickets(components.strictTickets, {
      queues: {
        gone: defineQueue({ policy: { reopenWindowMs: 0 } }),
        stays: defineQueue({ policy: { reopenWindowMs: null } }),
      },
      retentionMs: HOUR,
    });
    const dependent = await t.run(async (ctx) => {
      await mixed.sync(ctx);
      const blocker = await mixed.open(ctx, {
        actor: LEAD,
        queue: "gone",
        title: "will be dropped",
      });
      const id = await mixed.open(ctx, {
        actor: LEAD,
        blockedBy: [blocker],
        queue: "stays",
        title: "waits",
      });
      await mixed.cancel(ctx, { actor: LEAD, ticketId: blocker });
      return id;
    });
    const before = await t.run((ctx) =>
      mixed.get(ctx, { ticketId: dependent }),
    );
    expect(before?.ticket).toMatchObject({
      category: "unstarted",
      openBlockers: 1,
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    const after = await t.run((ctx) => mixed.get(ctx, { ticketId: dependent }));
    expect(after?.ticket).toMatchObject({
      category: "unstarted",
      openBlockers: 0,
    });
    expect(after?.blockers).toEqual([]);
    const history = await t.run((ctx) =>
      mixed.listTransitions(ctx, {
        paginationOpts: { cursor: null, numItems: 20 },
        ticketId: dependent,
      }),
    );
    expect(history.page.map((row) => row.type)).toEqual([
      "opened",
      "blocker_failed",
      "unblocked",
    ]);
  });

  test("a ticket in a queue that never seals on its own is purged once a host close seals it", async () => {
    const t = setup();
    const keep = new Tickets(components.strictTickets, {
      queues: { forever: defineQueue({ policy: { reopenWindowMs: null } }) },
      retentionMs: HOUR,
    });
    const id = await t.run(async (ctx) => {
      await keep.sync(ctx);
      const ticketId = await keep.open(ctx, {
        actor: LEAD,
        queue: "forever",
        title: "kept until closed",
      });
      await keep.cancel(ctx, { actor: LEAD, ticketId });
      return ticketId;
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    expect(await t.mutation(purgeRef(), {})).toEqual({
      deleted: 0,
      more: false,
    });
    await t.run((ctx) => keep.close(ctx, { actor: LEAD, ticketId: id }));
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    expect(await t.run((ctx) => keep.get(ctx, { ticketId: id }))).toBeNull();
  });
});
