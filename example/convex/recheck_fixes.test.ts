import { afterEach, describe, expect, test, vi } from "vitest";

import type { ClaimResult } from "../../src/client/index.js";
import { defineQueue, Tickets } from "../../src/client/index.js";

import { components, internal } from "./_generated/api.js";
import {
  A,
  B,
  drain,
  events,
  expectCode,
  LEAD,
  REQ,
  setup,
  times,
} from "./harness_helper.js";

afterEach(() => {
  vi.useRealTimers();
});

function seqOf(claim: ClaimResult): number {
  if (!claim.ok) throw new Error(`claim refused: ${claim.reason}`);
  return claim.claimSeq;
}

describe("refused guardrail calls stay bounded", () => {
  test("retrying a refused ping-pong handoff 60 times records one trip and never lets the handoff through", async () => {
    const t = setup();
    const desk = new Tickets(components.tickets, {
      onEvent: internal.internal_mutations.recordOnly,
      queues: { q: defineQueue({ policy: { leaseMs: null, maxHops: 20 } }) },
    });
    const id = await t.run(async (ctx) => {
      await desk.sync(ctx);
      const ticketId = await desk.open(ctx, {
        actor: REQ,
        queue: "q",
        title: "bounce",
      });
      let seq = seqOf(await desk.claim(ctx, { actor: A, ticketId }));
      for (const [from, to] of [
        [A, B],
        [B, A],
        [A, B],
      ] as const) {
        const result = await desk.handoff(ctx, {
          actor: from,
          claimSeq: seq,
          ticketId,
          toParty: to,
        });
        if (!result.ok) throw new Error(result.reason);
        seq = result.claimSeq;
      }
      return { seq, ticketId };
    });
    const outcomes = new Set<string>();
    await times(60, async () => {
      const result = await t.run((ctx) =>
        desk.handoff(ctx, {
          actor: B,
          claimSeq: id.seq,
          ticketId: id.ticketId,
          toParty: A,
        }),
      );
      outcomes.add(result.ok ? "ok" : result.reason);
    });
    expect([...outcomes]).toEqual(["PING_PONG"]);
    const history = await t.run((ctx) =>
      desk.listTransitions(ctx, {
        paginationOpts: { cursor: null, numItems: 200 },
        ticketId: id.ticketId,
      }),
    );
    expect(
      history.page.filter((row) => row.type === "guardrail_tripped"),
    ).toHaveLength(1);
    await drain(t);
    const sent = await events(t);
    const tripEvents = sent.filter(
      (e) => e.ticketId === id.ticketId && e.type === "guardrail_tripped",
    );
    expect(tripEvents).toHaveLength(1);
  });

  test("a new trip is recorded again after real work happens on the ticket", async () => {
    const t = setup();
    const desk = new Tickets(components.tickets, {
      onEvent: internal.internal_mutations.recordOnly,
      queues: { q: defineQueue({ policy: { leaseMs: null, maxMessages: 1 } }) },
    });
    const ticketId = await t.run(async (ctx) => {
      await desk.sync(ctx);
      const id = await desk.open(ctx, {
        actor: REQ,
        body: "first",
        queue: "q",
        title: "chatty",
      });
      await desk.reply(ctx, { actor: REQ, body: "again", ticketId: id });
      await desk.reply(ctx, { actor: REQ, body: "and again", ticketId: id });
      await desk.claim(ctx, { actor: A, ticketId: id });
      await desk.reply(ctx, {
        actor: REQ,
        body: "after the claim",
        ticketId: id,
      });
      return id;
    });
    const history = await t.run((ctx) =>
      desk.listTransitions(ctx, {
        paginationOpts: { cursor: null, numItems: 50 },
        ticketId,
      }),
    );
    expect(history.page.map((row) => row.type)).toEqual([
      "opened",
      "guardrail_tripped",
      "claimed",
      "guardrail_tripped",
    ]);
  });
});

test("interleaved refusals of different kinds record each kind once until real work happens", async () => {
  const t = setup();
  const desk = new Tickets(components.tickets, {
    onEvent: internal.internal_mutations.recordOnly,
    queues: { q: defineQueue({ policy: { leaseMs: null, maxMessages: 1 } }) },
  });
  const ticketId = await t.run(async (ctx) => {
    await desk.sync(ctx);
    const id = await desk.open(ctx, {
      actor: REQ,
      body: "first",
      queue: "q",
      title: "both",
    });
    let seq = seqOf(await desk.claim(ctx, { actor: A, ticketId: id }));
    for (const [from, to] of [
      [A, B],
      [B, A],
      [A, B],
    ] as const) {
      const result = await desk.handoff(ctx, {
        actor: from,
        claimSeq: seq,
        ticketId: id,
        toParty: to,
      });
      if (!result.ok) throw new Error(result.reason);
      seq = result.claimSeq;
    }
    for (const round of Array.from({ length: 3 }).keys()) {
      const reply = await desk.reply(ctx, {
        actor: REQ,
        body: `again ${round}`,
        ticketId: id,
      });
      expect(reply.ok).toBe(false);
      const handoff = await desk.handoff(ctx, {
        actor: B,
        claimSeq: seq,
        ticketId: id,
        toParty: A,
      });
      expect(handoff.ok).toBe(false);
    }
    return id;
  });
  const history = await t.run((ctx) =>
    desk.listTransitions(ctx, {
      paginationOpts: { cursor: null, numItems: 50 },
      ticketId,
    }),
  );
  const trips = history.page
    .filter((row) => row.type === "guardrail_tripped")
    .map((row) => row.reason?.split(":")[0]);
  expect(trips).toEqual(["MESSAGE_LIMIT", "PING_PONG"]);
});

const sealing = (): Tickets<{
  jobs: ReturnType<typeof defineQueue>;
  open: ReturnType<typeof defineQueue>;
}> =>
  new Tickets(components.strictTickets, {
    queues: {
      jobs: defineQueue({ policy: { reopenWindowMs: 0 } }),
      open: defineQueue({ policy: { reopenWindowMs: null } }),
    },
  });

describe("blockers on sealed tickets", () => {
  test("a dependent can still drop a link to a blocker that failed and sealed, and becomes claimable", async () => {
    const t = setup();
    const q = sealing();
    await t.run(async (ctx) => {
      await q.sync(ctx);
      const blocker = await q.open(ctx, {
        actor: LEAD,
        queue: "jobs",
        title: "blocker",
      });
      const dependent = await q.open(ctx, {
        actor: LEAD,
        blockedBy: [blocker],
        queue: "open",
        title: "dependent",
      });
      const seq = seqOf(await q.claim(ctx, { actor: A, ticketId: blocker }));
      await q.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        queue: "jobs",
        resolution: "failed",
        ticketId: blocker,
      });
      const detail = await q.get(ctx, { ticketId: dependent });
      const link = detail?.blockers[0];
      if (!link) throw new Error("the dependent lost its blocker link");
      await q.unlink(ctx, { linkId: link.linkId });
      const claim = await q.claim(ctx, { actor: B, ticketId: dependent });
      expect(claim.ok).toBe(true);
    });
  });

  test("open with blockedBy and hold refuse a sealed blocker with SEALED, as link does", async () => {
    const t = setup();
    const q = sealing();
    await t.run(async (ctx) => {
      await q.sync(ctx);
      const done = await q.open(ctx, {
        actor: LEAD,
        queue: "jobs",
        title: "done",
      });
      const seq = seqOf(await q.claim(ctx, { actor: A, ticketId: done }));
      await q.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        queue: "jobs",
        resolution: "completed",
        ticketId: done,
      });
      await expectCode(
        q.open(ctx, {
          actor: LEAD,
          blockedBy: [done],
          queue: "open",
          title: "late",
        }),
        "SEALED",
      );
      const holder = await q.open(ctx, {
        actor: LEAD,
        queue: "open",
        title: "holder",
      });
      const holderSeq = seqOf(
        await q.claim(ctx, { actor: B, ticketId: holder }),
      );
      await expectCode(
        q.hold(ctx, {
          actor: B,
          blockers: [done],
          claimSeq: holderSeq,
          ticketId: holder,
        }),
        "SEALED",
      );
      await expectCode(
        q.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: done,
          toTicketId: holder,
        }),
        "SEALED",
      );
    });
  });

  test("unlinking a blocks link whose dependent is sealed is still SEALED", async () => {
    const t = setup();
    const q = sealing();
    await t.run(async (ctx) => {
      await q.sync(ctx);
      const blocker = await q.open(ctx, {
        actor: LEAD,
        queue: "open",
        title: "blocker",
      });
      const dependent = await q.open(ctx, {
        actor: LEAD,
        blockedBy: [blocker],
        queue: "jobs",
        title: "dependent",
      });
      await q.cancel(ctx, { actor: LEAD, ticketId: dependent });
      const detail = await q.get(ctx, { ticketId: dependent });
      const link = detail?.blockers[0];
      if (!link) throw new Error("no blocker link");
      await expectCode(q.unlink(ctx, { linkId: link.linkId }), "SEALED");
    });
  });
});

describe("field key length", () => {
  test("a field key of 1024 characters is accepted and one of 1025 is refused with INVALID_QUEUE", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      const ok = new Tickets(components.tickets, {
        queues: {
          q: defineQueue({
            fields: { ["k".repeat(1024)]: { type: "string" } },
          }),
        },
      });
      await ok.sync(ctx);
      const long = new Tickets(components.strictTickets, {
        queues: {
          q: defineQueue({
            fields: { ["k".repeat(1025)]: { type: "string" } },
          }),
        },
      });
      await expectCode(long.sync(ctx), "INVALID_QUEUE");
    });
  });
});
