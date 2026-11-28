import { componentsGeneric } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Tickets, defineQueue, isTicketsError } from "../../src/client/index.js";
import type { ClaimResult } from "../../src/client/index.js";
import { ticketTools } from "../../src/client/tools.js";
import { components } from "./_generated/api.js";
import { A, HOUR, LEAD, MINUTE, REQ, expectCode, lab, setup, syncLab } from "./harness.helper.js";
import type { T } from "./harness.helper.js";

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
    const id = await lab.open(ctx, { queue: "people", actor: LEAD, title: "paged", body: "first" });
    await lab.link(ctx, { ticketId: id, actor: LEAD, relation: "ref", refKind: "label", ref: "vip" });
    return id;
  });
}

describe("a page size that is not an integer of 1 or more is INVALID_ARGUMENT", () => {
  test.each(BAD_PAGE_SIZES)("list with numItems %s", async (numItems) => {
    const t = setup();
    await labTicket(t);
    await expectCode(
      t.run((ctx) => lab.list(ctx, { filter: { by: "queue", queue: "people" }, paginationOpts: { cursor: null, numItems } })),
      "INVALID_ARGUMENT",
    );
  });

  test.each(BAD_PAGE_SIZES)("listMessages with numItems %s", async (numItems) => {
    const t = setup();
    const ticketId = await labTicket(t);
    await expectCode(
      t.run((ctx) => lab.listMessages(ctx, { ticketId, paginationOpts: { cursor: null, numItems } })),
      "INVALID_ARGUMENT",
    );
  });

  test.each(BAD_PAGE_SIZES)("listTransitions with numItems %s", async (numItems) => {
    const t = setup();
    const ticketId = await labTicket(t);
    await expectCode(
      t.run((ctx) => lab.listTransitions(ctx, { ticketId, paginationOpts: { cursor: null, numItems } })),
      "INVALID_ARGUMENT",
    );
  });

  test.each(BAD_PAGE_SIZES)("listByRef with numItems %s", async (numItems) => {
    const t = setup();
    await labTicket(t);
    await expectCode(
      t.run((ctx) => lab.listByRef(ctx, { refKind: "label", ref: "vip", paginationOpts: { cursor: null, numItems } })),
      "INVALID_ARGUMENT",
    );
  });

  test.each(BAD_PAGE_SIZES)("the list tool with numItems %s, by queue and by search", async (numItems) => {
    const t = setup();
    await labTicket(t);
    const list = ticketTools(lab, { party: A }).list;
    await expectCode(t.run((ctx) => list.handler(ctx, { by: "queue", value: "people", numItems })), "INVALID_ARGUMENT");
    await expectCode(t.run((ctx) => list.handler(ctx, { by: "search", value: "paged", numItems })), "INVALID_ARGUMENT");
  });

  test("a page size of 1 is accepted by every paginated read", async () => {
    const t = setup();
    const ticketId = await labTicket(t);
    const paginationOpts = { cursor: null, numItems: 1 };
    const [byQueue, messages, history, refs] = await t.run(async (ctx) =>
      await Promise.all([
        lab.list(ctx, { filter: { by: "queue", queue: "people" }, paginationOpts }),
        lab.listMessages(ctx, { ticketId, paginationOpts }),
        lab.listTransitions(ctx, { ticketId, paginationOpts }),
        lab.listByRef(ctx, { refKind: "label", ref: "vip", paginationOpts }),
      ]),
    );
    expect([byQueue.page.length, messages.page.length, history.page.length, refs.page.length]).toEqual([1, 1, 1, 1]);
  });
});

describe("the list tool's search size", () => {
  test("numItems above 100 is capped at 100", async () => {
    const t = setup();
    await syncLab(t);
    await t.run(async (ctx) => {
      for (let i = 0; i < 101; i += 1) {
        await lab.open(ctx, { queue: "people", actor: { ref: `user:${String(i)}`, kind: "human" }, title: "printer" });
      }
    });
    const list = ticketTools(lab, { party: A }).list;
    const capped = await t.run((ctx) => list.handler(ctx, { by: "search", value: "printer", numItems: 500 }));
    expect(capped.page).toHaveLength(100);
    expect(capped.isDone).toBe(true);
    const all = await t.run((ctx) => list.handler(ctx, { by: "search", value: "printer", numItems: 100 }));
    expect(all.page).toHaveLength(100);
  });
});

describe("listByRef across pages", () => {
  test("follows continueCursor until isDone and returns every link once", async () => {
    const t = setup();
    await syncLab(t);
    const ids = await t.run(async (ctx) => {
      const out: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const id = await lab.open(ctx, { queue: "people", actor: LEAD, title: `labelled ${String(i)}` });
        await lab.link(ctx, { ticketId: id, actor: LEAD, relation: "ref", refKind: "label", ref: "bulk" });
        out.push(id);
      }
      return out;
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await t.run((ctx) => lab.listByRef(ctx, { refKind: "label", ref: "bulk", paginationOpts: { cursor, numItems: 2 } }));
      pages += 1;
      expect(page.page.length).toBeLessThanOrEqual(2);
      seen.push(...page.page.map((link) => link.ticketId));
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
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
      t.run((ctx) => lab.claim(ctx, { ticketId: "not-an-id", actor: A })),
    ]) {
      const error: unknown = await call.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(isTicketsError(error)).toBe(false);
      expect(String(error)).toContain('Validator error: Expected ID for table "tickets"');
    }
  });
});

describe("requestInput in a queue without a waiting state", () => {
  test("is NO_LANDING_STATE and leaves the ticket started", async () => {
    const t = setup();
    const noWait = new Tickets(components.tickets, {
      queues: {
        flat: defineQueue({
          states: {
            open: { category: "unstarted" },
            doing: { category: "started" },
            done: { category: "done" },
            dropped: { category: "canceled" },
          },
        }),
      },
    });
    await t.run(async (ctx) => {
      await noWait.sync(ctx);
      const id = await noWait.open(ctx, { queue: "flat", actor: REQ, title: "no questions" });
      const seq = seqOf(await noWait.claim(ctx, { ticketId: id, actor: A }));
      await expectCode(noWait.requestInput(ctx, { ticketId: id, actor: A, claimSeq: seq, body: "which one?" }), "NO_LANDING_STATE");
      const detail = await noWait.get(ctx, { ticketId: id });
      expect(detail?.ticket).toMatchObject({ state: "doing", category: "started" });
    });
  });
});

function purgeRef() {
  const ref = componentsGeneric().strictTickets?.internal_mutations?.purge;
  if (!ref) throw new Error("the strictTickets mount has no purge function");
  return ref;
}

async function purgeAll(t: T): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    const result = await t.mutation(purgeRef(), {});
    if (!result.more) return;
  }
}

describe("a ticket deleted by the retention purge", () => {
  test("is NOT_FOUND as a blocker and on reply, renew and cancel", async () => {
    const t = setup();
    const short = new Tickets(components.strictTickets, {
      queues: { jobs: defineQueue({ policy: { reopenWindowMs: 0 } }) },
      retentionMs: HOUR,
    });
    const { gone, live, held } = await t.run(async (ctx) => {
      await short.sync(ctx);
      const goneId = await short.open(ctx, { queue: "jobs", actor: LEAD, title: "purged" });
      await short.cancel(ctx, { ticketId: goneId, actor: LEAD });
      const liveId = await short.open(ctx, { queue: "jobs", actor: LEAD, title: "live" });
      const heldId = await short.open(ctx, { queue: "jobs", actor: LEAD, title: "held" });
      return { gone: goneId, live: liveId, held: heldId };
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    expect(await t.run((ctx) => short.get(ctx, { ticketId: gone }))).toBeNull();
    const heldSeq = seqOf(await t.run((ctx) => short.claim(ctx, { ticketId: held, actor: A })));

    await expectCode(
      t.run((ctx) => short.open(ctx, { queue: "jobs", actor: LEAD, title: "after", blockedBy: [gone] })),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) => short.hold(ctx, { ticketId: held, actor: A, claimSeq: heldSeq, waitingOn: "blockers", blockers: [gone] })),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) => short.link(ctx, { ticketId: gone, actor: LEAD, relation: "blocks", toTicketId: live })),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) => short.link(ctx, { ticketId: live, actor: LEAD, relation: "blocks", toTicketId: gone })),
      "NOT_FOUND",
    );
    await expectCode(
      t.run((ctx) => short.link(ctx, { ticketId: live, actor: LEAD, relation: "relates", toTicketId: gone })),
      "NOT_FOUND",
    );
    await expectCode(t.run((ctx) => short.reply(ctx, { ticketId: gone, actor: LEAD, body: "anyone?" })), "NOT_FOUND");
    await expectCode(t.run((ctx) => short.renew(ctx, { ticketId: gone, actor: A, claimSeq: 0 })), "NOT_FOUND");
    await expectCode(t.run((ctx) => short.cancel(ctx, { ticketId: gone, actor: LEAD })), "NOT_FOUND");

    const heldNow = await t.run((ctx) => short.get(ctx, { ticketId: held }));
    expect(heldNow?.ticket).toMatchObject({ category: "started", openBlockers: 0 });
  });
});

describe("retention and blockers", () => {
  test("purging a blocker that never completed frees its live dependent with an unblocked transition", async () => {
    const t = setup();
    const mixed = new Tickets(components.strictTickets, {
      queues: { gone: defineQueue({ policy: { reopenWindowMs: 0 } }), stays: defineQueue({ policy: { reopenWindowMs: null } }) },
      retentionMs: HOUR,
    });
    const dependent = await t.run(async (ctx) => {
      await mixed.sync(ctx);
      const blocker = await mixed.open(ctx, { queue: "gone", actor: LEAD, title: "will be dropped" });
      const id = await mixed.open(ctx, { queue: "stays", actor: LEAD, title: "waits", blockedBy: [blocker] });
      await mixed.cancel(ctx, { ticketId: blocker, actor: LEAD });
      return id;
    });
    const before = await t.run((ctx) => mixed.get(ctx, { ticketId: dependent }));
    expect(before?.ticket).toMatchObject({ category: "unstarted", openBlockers: 1 });
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    const after = await t.run((ctx) => mixed.get(ctx, { ticketId: dependent }));
    expect(after?.ticket).toMatchObject({ category: "unstarted", openBlockers: 0 });
    expect(after?.blockers).toEqual([]);
    const history = await t.run((ctx) =>
      mixed.listTransitions(ctx, { ticketId: dependent, paginationOpts: { cursor: null, numItems: 20 } }),
    );
    expect(history.page.map((row) => row.type)).toEqual(["opened", "blocker_failed", "unblocked"]);
  });

  test("a ticket in a queue that never seals on its own is purged once a host close seals it", async () => {
    const t = setup();
    const keep = new Tickets(components.strictTickets, {
      queues: { forever: defineQueue({ policy: { reopenWindowMs: null } }) },
      retentionMs: HOUR,
    });
    const id = await t.run(async (ctx) => {
      await keep.sync(ctx);
      const ticketId = await keep.open(ctx, { queue: "forever", actor: LEAD, title: "kept until closed" });
      await keep.cancel(ctx, { ticketId, actor: LEAD });
      return ticketId;
    });
    vi.advanceTimersByTime(HOUR + MINUTE);
    expect(await t.mutation(purgeRef(), {})).toEqual({ deleted: 0, more: false });
    await t.run((ctx) => keep.close(ctx, { ticketId: id, actor: LEAD }));
    vi.advanceTimersByTime(HOUR + MINUTE);
    await purgeAll(t);
    expect(await t.run((ctx) => keep.get(ctx, { ticketId: id }))).toBeNull();
  });
});
