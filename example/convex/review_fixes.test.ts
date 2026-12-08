/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";

import type { Limits, Party, QueueMap } from "../../src/client/index.js";
import {
  defineQueue,
  LIMIT_CEILINGS,
  Tickets,
} from "../../src/client/index.js";
import { definedProps, inOrder } from "../../src/shared.js";

import { components, internal } from "./_generated/api.js";
import type { T } from "./harness_helper.js";
import {
  A,
  B,
  C,
  drain,
  events,
  expectCode,
  HOUR,
  LEAD,
  MINUTE,
  REQ,
  setup,
  times,
} from "./harness_helper.js";

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Regression tests for one batch of review findings (A to L). Each describe
 * block names its finding. The lease timer chain tests (C) and the stale
 * lease-mode timer (B) read component tables, so they live in
 * `src/component/timers.test.ts`.
 */
const PAGE = { cursor: null, numItems: 100 };

function mount<TQueues extends QueueMap>(
  queues: TQueues,
  limits?: Partial<Limits>,
): Tickets<TQueues> {
  return new Tickets(components.tickets, {
    ...definedProps({ limits }),
    onEvent: internal.internal_mutations.recordOnly,
    queues,
  });
}

async function ready<TQueues extends QueueMap>(
  client: Tickets<TQueues>,
): Promise<T> {
  const t = setup();
  await t.run((ctx) => client.sync(ctx));
  return t;
}

async function take<TQueues extends QueueMap>(
  t: T,
  client: Tickets<TQueues>,
  { actor, ticketId }: { actor: Party; ticketId: string },
): Promise<number> {
  const result = await t.run((ctx) => client.claim(ctx, { actor, ticketId }));
  if (!result.ok)
    throw new Error(`claim of ${ticketId} refused: ${result.reason}`);
  return result.claimSeq;
}

async function ticketOf<TQueues extends QueueMap>(
  t: T,
  client: Tickets<TQueues>,
  ticketId: string,
) {
  const detail = await t.run((ctx) => client.get(ctx, { ticketId }));
  if (!detail) throw new Error(`ticket ${ticketId} is missing`);
  return detail;
}

async function history<TQueues extends QueueMap>(
  t: T,
  client: Tickets<TQueues>,
  ticketId: string,
) {
  const page = await t.run((ctx) =>
    client.listTransitions(ctx, { paginationOpts: PAGE, ticketId }),
  );
  return page.page;
}

async function typesOf<TQueues extends QueueMap>(
  t: T,
  client: Tickets<TQueues>,
  ticketId: string,
): Promise<string[]> {
  const rows = await history(t, client, ticketId);
  return rows.map((row) => row.type);
}

async function hookTypes(t: T, ticketId: string): Promise<string[]> {
  await drain(t);
  const sent = await events(t);
  return sent
    .filter((row) => row.ticketId === ticketId)
    .sort((x, y) => x.seq - y.seq)
    .map((row) => row.type);
}

describe("A: graph limits have ceilings, and lowering one never hides existing links", () => {
  const blocking = defineQueue({ policy: { leaseMs: null } });
  const wide = mount({ q: blocking });

  test("LIMIT_CEILINGS names the three graph limits at their defaults", () => {
    expect(LIMIT_CEILINGS).toEqual({
      maxBlocked: 100,
      maxBlockers: 20,
      maxGraphWalk: 200,
    });
  });

  test.each([
    ["maxBlockers", { maxBlockers: 21 }],
    ["maxBlocked", { maxBlocked: 101 }],
    ["maxGraphWalk", { maxGraphWalk: 201 }],
  ] as const)(
    "sync refuses %s above its ceiling with INVALID_ARGUMENT",
    async (_key, limits) => {
      const t = setup();
      const client = mount({ q: blocking }, limits);
      await expectCode(
        t.run((ctx) => client.sync(ctx)),
        "INVALID_ARGUMENT",
      );
    },
  );

  test("sync accepts every graph limit at its ceiling", async () => {
    const t = setup();
    const client = mount(
      { q: blocking },
      { maxBlocked: 100, maxBlockers: 20, maxGraphWalk: 200 },
    );
    expect(await t.run((ctx) => client.sync(ctx))).toEqual({
      created: ["q"],
      unchanged: [],
      updated: [],
    });
  });

  test("lowering maxBlocked after links exist still releases every dependent when the blocker completes", async () => {
    const t = await ready(wide);
    const narrow = mount({ q: blocking }, { maxBlocked: 2 });
    const blocker = await t.run((ctx) =>
      wide.open(ctx, { actor: LEAD, queue: "q", title: "blocker" }),
    );
    const dependents: string[] = [];
    for (const title of ["one", "two", "three"]) {
      dependents.push(
        await t.run((ctx) =>
          wide.open(ctx, {
            actor: LEAD,
            blockedBy: [blocker],
            queue: "q",
            title,
          }),
        ),
      );
    }
    await t.run((ctx) => narrow.sync(ctx));

    const extra = await t.run((ctx) =>
      narrow.open(ctx, { actor: LEAD, queue: "q", title: "extra" }),
    );
    await expectCode(
      t.run((ctx) =>
        narrow.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: blocker,
          toTicketId: extra,
        }),
      ),
      "TOO_MANY_BLOCKED",
    );

    const claimSeq = await take(t, narrow, { actor: A, ticketId: blocker });
    await t.run((ctx) =>
      narrow.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId: blocker,
      }),
    );
    for (const id of dependents) {
      const stored = await ticketOf(t, narrow, id);
      expect(stored.ticket.openBlockers, `dependent ${id}`).toBe(0);
    }
  });

  test("lowering maxBlockers after links exist does not let a cycle through, and new caps use the lower limit", async () => {
    const t = await ready(wide);
    const narrow = mount({ q: blocking }, { maxBlockers: 1 });
    const first = await t.run((ctx) =>
      wide.open(ctx, { actor: LEAD, queue: "q", title: "first" }),
    );
    const second = await t.run((ctx) =>
      wide.open(ctx, { actor: LEAD, queue: "q", title: "second" }),
    );
    const top = await t.run((ctx) =>
      wide.open(ctx, {
        actor: LEAD,
        blockedBy: [first, second],
        queue: "q",
        title: "top",
      }),
    );
    await t.run((ctx) => narrow.sync(ctx));

    await expectCode(
      t.run((ctx) =>
        narrow.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: top,
          toTicketId: second,
        }),
      ),
      "CYCLE",
    );
    const third = await t.run((ctx) =>
      narrow.open(ctx, { actor: LEAD, queue: "q", title: "third" }),
    );
    await expectCode(
      t.run((ctx) =>
        narrow.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: third,
          toTicketId: top,
        }),
      ),
      "TOO_MANY_BLOCKERS",
    );
  });
});

const leased = (leaseMs: null | number) =>
  mount({ q: defineQueue({ policy: { leaseMs } }) });

describe("B: a queue's lease mode cannot flip while a ticket is started", () => {
  test.each([
    ["a number to null", 300_000, null],
    ["null to a number", null, 300_000],
  ] as const)(
    "sync refuses to change leaseMs from %s while a ticket is started",
    async (_name, from, to) => {
      const before = leased(from);
      const t = await ready(before);
      const ticketId = await t.run((ctx) =>
        before.open(ctx, { actor: LEAD, queue: "q", title: "in work" }),
      );
      await take(t, before, { actor: A, ticketId });
      const after = leased(to);

      await expectCode(
        t.run((ctx) => after.sync(ctx)),
        "INVALID_QUEUE",
      );
      const result = await t.run((ctx) => before.getQueue(ctx, { name: "q" }));
      expect(result?.policy.leaseMs).toBe(from);
    },
  );

  test.each([
    ["a number to null", 300_000, null],
    ["null to a number", null, 300_000],
  ] as const)(
    "sync may change leaseMs from %s while no ticket is started",
    async (_name, from, to) => {
      const before = leased(from);
      const t = await ready(before);
      const ticketId = await t.run((ctx) =>
        before.open(ctx, { actor: LEAD, queue: "q", title: "was in work" }),
      );
      const claimSeq = await take(t, before, { actor: A, ticketId });
      await t.run((ctx) =>
        before.release(ctx, { actor: A, claimSeq, ticketId }),
      );
      const after = leased(to);

      expect(await t.run((ctx) => after.sync(ctx))).toEqual({
        created: [],
        unchanged: [],
        updated: ["q"],
      });
      const result = await t.run((ctx) => after.getQueue(ctx, { name: "q" }));
      expect(result?.policy.leaseMs).toBe(to);
      const claim = await t.run((ctx) =>
        after.claim(ctx, { actor: B, ticketId }),
      );
      expect(claim.ok && claim.leaseExpiresAt !== undefined).toBe(to !== null);
    },
  );

  test("a different lease length is not a flip and is allowed while a ticket is started", async () => {
    const before = leased(300_000);
    const t = await ready(before);
    const ticketId = await t.run((ctx) =>
      before.open(ctx, { actor: LEAD, queue: "q", title: "in work" }),
    );
    await take(t, before, { actor: A, ticketId });
    const after = leased(60_000);

    expect(await t.run((ctx) => after.sync(ctx))).toEqual({
      created: [],
      unchanged: [],
      updated: ["q"],
    });
  });
});

describe("D: field and result keys must be storable as record keys", () => {
  test.each(["prix€", "$total", "_x", "a\u007Fb"])(
    "sync refuses the field key %j with INVALID_QUEUE",
    async (key) => {
      const t = setup();
      const client = mount({
        q: defineQueue({ fields: { [key]: { type: "string" } } }),
      });
      await expectCode(
        t.run((ctx) => client.sync(ctx)),
        "INVALID_QUEUE",
      );
    },
  );

  test.each(["prix€", "$total", "_x", "a\u007Fb"])(
    "sync refuses the result key %j with INVALID_QUEUE",
    async (key) => {
      const t = setup();
      const client = mount({
        q: defineQueue({ result: { [key]: { type: "string" } } }),
      });
      await expectCode(
        t.run((ctx) => client.sync(ctx)),
        "INVALID_QUEUE",
      );
    },
  );

  test("keys such as order-id, with a space, or with a $ or _ after the first character are accepted and stored", async () => {
    const keyed = mount({
      q: defineQueue({
        fields: {
          "a b": { type: "number" },
          "order-id": { type: "string" },
          // eslint-disable-next-line @typescript-eslint/naming-convention -- the test needs a field key with a dollar sign and an underscore
          x$y_z: { type: "boolean" },
        },
        result: { "ref-id": { type: "string" } },
      }),
    });
    const t = await ready(keyed);
    const ticketId = await t.run((ctx) =>
      keyed.open(ctx, {
        actor: LEAD,
        // eslint-disable-next-line @typescript-eslint/naming-convention -- the test needs a field key with a dollar sign and an underscore
        fields: { "a b": 2, "order-id": "A-1", x$y_z: true },
        queue: "q",
        title: "keys",
      }),
    );
    const claimSeq = await take(t, keyed, { actor: A, ticketId });
    await t.run((ctx) =>
      keyed.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        result: { "ref-id": "R-1" },
        ticketId,
      }),
    );

    const { ticket } = await ticketOf(t, keyed, ticketId);
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the test needs a field key with a dollar sign and an underscore
    expect(ticket.fields).toEqual({ "a b": 2, "order-id": "A-1", x$y_z: true });
    expect(ticket.result).toEqual({ "ref-id": "R-1" });
  });
});

async function trips(t: T, ticketId: string): Promise<number> {
  const types = await hookTypes(t, ticketId);
  return types.filter((type) => type === "guardrail_tripped").length;
}

describe("E: a guardrail trip that does not escalate is recorded", () => {
  const rails = mount(
    inOrder(
      {
        bare: defineQueue({ policy: { leaseMs: null } }),
        desk: defineQueue({
          policy: { leaseMs: null, maxHops: 1, maxMessages: 2 },
        }),
        guarded: defineQueue({
          policy: {
            escalateTo: "desk",
            leaseMs: null,
            maxHops: 1,
            maxMessages: 2,
          },
        }),
        small: defineQueue({ policy: { leaseMs: null, maxMessages: 2 } }),
        tight: defineQueue({ policy: { leaseMs: null, maxHops: 1 } }),
      },
      ["bare", "tight", "small", "guarded", "desk"],
    ),
  );

  test("HOP_LIMIT without an escalation target writes one guardrail_tripped transition and changes nothing else", async () => {
    const t = await ready(rails);
    const ticketId = await t.run((ctx) =>
      rails.open(ctx, { actor: REQ, queue: "tight", title: "hops" }),
    );
    const first = await take(t, rails, { actor: A, ticketId });
    await t.run((ctx) =>
      rails.handoff(ctx, { actor: A, claimSeq: first, ticketId, toParty: B }),
    );
    const stored = await ticketOf(t, rails, ticketId);
    const before = stored.ticket;

    const refused = await t.run((ctx) =>
      rails.handoff(ctx, {
        actor: B,
        claimSeq: before.claimSeq,
        ticketId,
        toParty: C,
      }),
    );

    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "HOP_LIMIT",
    });
    const stored2 = await ticketOf(t, rails, ticketId);
    const after = stored2.ticket;
    expect(after).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq: before.claimSeq,
      hopCount: 1,
      queue: "tight",
    });
    const rows = await history(t, rails, ticketId);
    expect(rows.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "handed_off",
      "guardrail_tripped",
    ]);
    expect(rows.at(-1)).toMatchObject({
      actorRef: B.ref,
      fromState: "working",
      toState: "working",
    });
    expect(rows.at(-1)?.reason).toMatch(/^HOP_LIMIT: /);
    expect(await trips(t, ticketId)).toBe(1);
  });

  test("PING_PONG without an escalation target writes one guardrail_tripped transition and changes nothing else", async () => {
    const t = await ready(rails);
    const ticketId = await t.run((ctx) =>
      rails.open(ctx, { actor: REQ, queue: "bare", title: "ping" }),
    );
    let claimSeq = await take(t, rails, { actor: A, ticketId });
    const route: [Party, Party][] = [
      [A, B],
      [B, A],
      [A, B],
    ];
    for (const [from, to] of route) {
      const result = await t.run((ctx) =>
        rails.handoff(ctx, { actor: from, claimSeq, ticketId, toParty: to }),
      );
      if (!result.ok) throw new Error(`handoff refused: ${result.reason}`);
      claimSeq = result.claimSeq;
    }

    const refused = await t.run((ctx) =>
      rails.handoff(ctx, { actor: B, claimSeq, ticketId, toParty: A }),
    );

    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "PING_PONG",
    });
    const stored = await ticketOf(t, rails, ticketId);
    expect(stored.ticket).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq,
      hopCount: 3,
    });
    const rows = await history(t, rails, ticketId);
    expect(rows.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "handed_off",
      "handed_off",
      "handed_off",
      "guardrail_tripped",
    ]);
    expect(rows.at(-1)?.reason).toMatch(/^PING_PONG: /);
    expect(await trips(t, ticketId)).toBe(1);
  });

  test("MESSAGE_LIMIT in reply without an escalation target writes one guardrail_tripped transition", async () => {
    const t = await ready(rails);
    const ticketId = await t.run((ctx) =>
      rails.open(ctx, { actor: REQ, queue: "small", title: "chatter" }),
    );
    for (const body of ["one", "two"]) {
      await t.run((ctx) => rails.reply(ctx, { actor: REQ, body, ticketId }));
    }

    const refused = await t.run((ctx) =>
      rails.reply(ctx, { actor: REQ, body: "three", ticketId }),
    );

    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    const stored = await ticketOf(t, rails, ticketId);
    expect(stored.ticket).toMatchObject({
      category: "unstarted",
      claimSeq: 0,
      messageCount: 2,
      queue: "small",
    });
    const rows = await history(t, rails, ticketId);
    expect(rows.map((row) => row.type)).toEqual([
      "opened",
      "guardrail_tripped",
    ]);
    expect(rows.at(-1)).toMatchObject({ actorRef: REQ.ref });
    expect(rows.at(-1)?.reason).toMatch(/^MESSAGE_LIMIT: /);
    expect(await trips(t, ticketId)).toBe(1);
  });

  test("a trip that escalates keeps the single escalated transition, and a second trip on the escalated ticket is recorded", async () => {
    const t = await ready(rails);
    const ticketId = await t.run((ctx) =>
      rails.open(ctx, { actor: REQ, queue: "guarded", title: "hops twice" }),
    );
    const first = await take(t, rails, { actor: A, ticketId });
    const moved = await t.run((ctx) =>
      rails.handoff(ctx, { actor: A, claimSeq: first, ticketId, toParty: B }),
    );
    if (!moved.ok) throw new Error(`handoff refused: ${moved.reason}`);

    const escalating = await t.run((ctx) =>
      rails.handoff(ctx, {
        actor: B,
        claimSeq: moved.claimSeq,
        ticketId,
        toParty: C,
      }),
    );
    expect(escalating).toEqual({
      escalated: true,
      ok: false,
      reason: "HOP_LIMIT",
    });
    expect(await typesOf(t, rails, ticketId)).toEqual([
      "opened",
      "claimed",
      "handed_off",
      "escalated",
    ]);

    const second = await take(t, rails, { actor: C, ticketId });
    const again = await t.run((ctx) =>
      rails.handoff(ctx, { actor: C, claimSeq: second, ticketId, toParty: A }),
    );
    expect(again).toEqual({ escalated: false, ok: false, reason: "HOP_LIMIT" });
    expect(await typesOf(t, rails, ticketId)).toEqual([
      "opened",
      "claimed",
      "handed_off",
      "escalated",
      "claimed",
      "guardrail_tripped",
    ]);
    const stored = await ticketOf(t, rails, ticketId);
    expect(stored.ticket).toMatchObject({
      assigneeRef: C.ref,
      category: "started",
      claimSeq: second,
      queue: "desk",
    });
    expect(await trips(t, ticketId)).toBe(1);
  });

  test("a message cap that escalates keeps the single escalated transition, and the next trip on the escalated ticket is recorded", async () => {
    const t = await ready(rails);
    const ticketId = await t.run((ctx) =>
      rails.open(ctx, { actor: REQ, queue: "guarded", title: "chatter" }),
    );
    for (const body of ["one", "two"]) {
      await t.run((ctx) => rails.reply(ctx, { actor: REQ, body, ticketId }));
    }

    const escalating = await t.run((ctx) =>
      rails.reply(ctx, { actor: REQ, body: "three", ticketId }),
    );
    expect(escalating).toEqual({
      escalated: true,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    expect(await typesOf(t, rails, ticketId)).toEqual(["opened", "escalated"]);

    const again = await t.run((ctx) =>
      rails.reply(ctx, { actor: REQ, body: "four", ticketId }),
    );
    expect(again).toEqual({
      escalated: false,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    expect(await typesOf(t, rails, ticketId)).toEqual([
      "opened",
      "escalated",
      "guardrail_tripped",
    ]);
    expect(await trips(t, ticketId)).toBe(1);
  });

  test("a message cap reached on an ended ticket cannot escalate it and is recorded", async () => {
    const t = await ready(rails);
    const ticketId = await t.run((ctx) =>
      rails.open(ctx, {
        actor: REQ,
        queue: "guarded",
        title: "finished chatter",
      }),
    );
    for (const body of ["one", "two"]) {
      await t.run((ctx) => rails.reply(ctx, { actor: REQ, body, ticketId }));
    }
    const claimSeq = await take(t, rails, { actor: A, ticketId });
    await t.run((ctx) =>
      rails.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );

    const refused = await t.run((ctx) =>
      rails.reply(ctx, { actor: REQ, body: "after the end", ticketId }),
    );

    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    expect(await typesOf(t, rails, ticketId)).toEqual([
      "opened",
      "claimed",
      "resolved",
      "guardrail_tripped",
    ]);
    const stored = await ticketOf(t, rails, ticketId);
    expect(stored.ticket).toMatchObject({
      category: "done",
      claimSeq,
      queue: "guarded",
    });
  });
});

describe("F: a blocker that already ended without completing is refused", () => {
  const flow = mount({
    q: defineQueue({ policy: { leaseMs: null, reopenWindowMs: null } }),
  });
  const ENDINGS = ["failed", "rejected", "canceled"] as const;

  async function openOne(t: T, title: string): Promise<string> {
    return await t.run((ctx) =>
      flow.open(ctx, { actor: LEAD, queue: "q", title }),
    );
  }

  async function end(
    t: T,
    ticketId: string,
    how: "completed" | (typeof ENDINGS)[number],
  ): Promise<void> {
    if (how === "canceled") {
      await t.run((ctx) => flow.cancel(ctx, { actor: LEAD, ticketId }));
      return;
    }
    const claimSeq = await take(t, flow, { actor: B, ticketId });
    await t.run((ctx) =>
      flow.resolve(ctx, { actor: B, claimSeq, resolution: how, ticketId }),
    );
  }

  test.each(ENDINGS)(
    "hold refuses a blocker that ended as %s with INVALID_ARGUMENT and changes nothing",
    async (how) => {
      const t = await ready(flow);
      const holder = await openOne(t, "holder");
      const claimSeq = await take(t, flow, { actor: A, ticketId: holder });
      const dead = await openOne(t, "dead");
      await end(t, dead, how);

      await expectCode(
        t.run((ctx) =>
          flow.hold(ctx, {
            actor: A,
            blockers: [dead],
            claimSeq,
            ticketId: holder,
          }),
        ),
        "INVALID_ARGUMENT",
      );

      const view = await ticketOf(t, flow, holder);
      expect(view.ticket).toMatchObject({
        category: "started",
        openBlockers: 0,
      });
      expect(view.blockers).toEqual([]);
    },
  );

  test.each(ENDINGS)(
    "link blocks refuses a blocker that ended as %s with INVALID_ARGUMENT and changes nothing",
    async (how) => {
      const t = await ready(flow);
      const dependent = await openOne(t, "dependent");
      const dead = await openOne(t, "dead");
      await end(t, dead, how);

      await expectCode(
        t.run((ctx) =>
          flow.link(ctx, {
            actor: LEAD,
            relation: "blocks",
            ticketId: dead,
            toTicketId: dependent,
          }),
        ),
        "INVALID_ARGUMENT",
      );

      const view = await ticketOf(t, flow, dependent);
      expect(view.ticket.openBlockers).toBe(0);
      expect(view.blockers).toEqual([]);
    },
  );

  test("open with blockedBy refuses a blocker that already failed, since all three paths share one check", async () => {
    const t = await ready(flow);
    const dead = await openOne(t, "dead");
    await end(t, dead, "failed");

    await expectCode(
      t.run((ctx) =>
        flow.open(ctx, {
          actor: LEAD,
          blockedBy: [dead],
          queue: "q",
          title: "late",
        }),
      ),
      "INVALID_ARGUMENT",
    );
  });

  test("a completed blocker is still accepted by hold and by link, and counts as not open", async () => {
    const t = await ready(flow);
    const holder = await openOne(t, "holder");
    const claimSeq = await take(t, flow, { actor: A, ticketId: holder });
    const finished = await openOne(t, "finished");
    await end(t, finished, "completed");
    const pending = await openOne(t, "pending");

    await t.run((ctx) =>
      flow.hold(ctx, {
        actor: A,
        blockers: [finished, pending],
        claimSeq,
        ticketId: holder,
      }),
    );
    const stored = await ticketOf(t, flow, holder);
    expect(stored.ticket).toMatchObject({
      category: "waiting",
      openBlockers: 1,
      waitingOn: "blockers",
    });

    const dependent = await openOne(t, "dependent");
    await t.run((ctx) =>
      flow.link(ctx, {
        actor: LEAD,
        relation: "blocks",
        ticketId: finished,
        toTicketId: dependent,
      }),
    );
    const view = await ticketOf(t, flow, dependent);
    expect(view.ticket.openBlockers).toBe(0);
    expect(view.blockers).toMatchObject([
      { completed: true, ticketId: finished },
    ]);
  });
});

describe("G: reopen respects the open cap", () => {
  const capped = mount({
    q: defineQueue({
      policy: { leaseMs: null, maxOpenPerRequester: 2, reopenWindowMs: null },
    }),
  });

  test("reopen is allowed up to maxOpenPerRequester active tickets and refused past it, for the ticket's requester", async () => {
    const t = await ready(capped);
    const openOne = (title: string) =>
      t.run((ctx) => capped.open(ctx, { actor: REQ, queue: "q", title }));
    const cancel = (ticketId: string) =>
      t.run((ctx) => capped.cancel(ctx, { actor: REQ, ticketId }));
    const first = await openOne("first");
    const second = await openOne("second");
    await cancel(first);
    await cancel(second);
    const third = await openOne("third");

    await t.run((ctx) => capped.reopen(ctx, { actor: REQ, ticketId: first }));
    const stored = await ticketOf(t, capped, first);
    expect(stored.ticket.category).toBe("unstarted");

    await expectCode(
      t.run((ctx) =>
        capped.reopen(ctx, { actor: LEAD, ticketId: second, trusted: true }),
      ),
      "TOO_MANY_OPEN",
    );
    const stored2 = await ticketOf(t, capped, second);
    expect(stored2.ticket).toMatchObject({
      category: "canceled",
      claimSeq: 0,
    });
    expect(await typesOf(t, capped, second)).toEqual(["opened", "canceled"]);

    await cancel(third);
    await t.run((ctx) => capped.reopen(ctx, { actor: REQ, ticketId: second }));
    const stored3 = await ticketOf(t, capped, second);
    expect(stored3.ticket.category).toBe("unstarted");
  });
});

describe("H: reopen sets the due timer again", () => {
  const timed = mount({
    q: defineQueue({ policy: { dueInMs: HOUR, leaseMs: null } }),
  });

  async function resolved(t: T): Promise<string> {
    const ticketId = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "q", title: "due soon" }),
    );
    const claimSeq = await take(t, timed, { actor: A, ticketId });
    await t.run((ctx) =>
      timed.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    return ticketId;
  }

  test("a ticket resolved before its due time and reopened after it breaches once", async () => {
    const t = await ready(timed);
    const ticketId = await resolved(t);
    await drain(t, HOUR + MINUTE);
    const stored = await ticketOf(t, timed, ticketId);
    expect(stored.ticket.dueBreachedAt).toBeUndefined();

    await t.run((ctx) => timed.reopen(ctx, { actor: REQ, ticketId }));
    await drain(t);

    const stored2 = await ticketOf(t, timed, ticketId);
    expect(stored2.ticket.dueBreachedAt).toBeDefined();
    const types = await typesOf(t, timed, ticketId);
    expect(types.filter((type) => type === "due_breached")).toHaveLength(1);
    const types2 = await hookTypes(t, ticketId);
    expect(types2.filter((type) => type === "due_breached")).toHaveLength(1);
  });

  test("a ticket reopened before its due time breaches once, when the time comes", async () => {
    const t = await ready(timed);
    const ticketId = await resolved(t);
    await t.run((ctx) => timed.reopen(ctx, { actor: REQ, ticketId }));
    await drain(t, 30 * MINUTE);
    expect(await typesOf(t, timed, ticketId)).not.toContain("due_breached");

    await drain(t, 31 * MINUTE);

    const types = await typesOf(t, timed, ticketId);
    expect(types.filter((type) => type === "due_breached")).toHaveLength(1);
    const types2 = await hookTypes(t, ticketId);
    expect(types2.filter((type) => type === "due_breached")).toHaveLength(1);
  });

  test("a ticket that already breached does not breach again when it is canceled and reopened", async () => {
    const t = await ready(timed);
    const ticketId = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "q", title: "late" }),
    );
    await drain(t, HOUR + MINUTE);
    await t.run((ctx) => timed.cancel(ctx, { actor: REQ, ticketId }));
    await t.run((ctx) => timed.reopen(ctx, { actor: REQ, ticketId }));
    await drain(t, HOUR);

    const types = await typesOf(t, timed, ticketId);
    expect(types.filter((type) => type === "due_breached")).toHaveLength(1);
  });
});

describe("I: resolve with a body and requestInput count as messages", () => {
  const capped = mount({
    q: defineQueue({ policy: { leaseMs: null, maxMessages: 1 } }),
  });
  const metered = mount(
    { q: defineQueue({ policy: { leaseMs: null } }) },
    { messagesPerMinute: 2 },
  );

  test("resolve with a body below maxMessages adds the message", async () => {
    const t = await ready(capped);
    const ticketId = await t.run((ctx) =>
      capped.open(ctx, { actor: REQ, queue: "q", title: "room" }),
    );
    const claimSeq = await take(t, capped, { actor: A, ticketId });

    await t.run((ctx) =>
      capped.resolve(ctx, {
        actor: A,
        body: "all done",
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );

    const view = await ticketOf(t, capped, ticketId);
    expect(view.ticket).toMatchObject({ category: "done", messageCount: 1 });
    expect(view.messages.map((m) => m.body)).toEqual(["all done"]);
  });

  test("resolve with a body at maxMessages throws MESSAGE_LIMIT and changes nothing; without a body it resolves", async () => {
    const t = await ready(capped);
    const ticketId = await t.run((ctx) =>
      capped.open(ctx, { actor: REQ, queue: "q", title: "full" }),
    );
    const claimSeq = await take(t, capped, { actor: A, ticketId });
    await t.run((ctx) =>
      capped.reply(ctx, { actor: REQ, body: "fills the thread", ticketId }),
    );

    await expectCode(
      t.run((ctx) =>
        capped.resolve(ctx, {
          actor: A,
          body: "one too many",
          claimSeq,
          resolution: "completed",
          ticketId,
        }),
      ),
      "MESSAGE_LIMIT",
    );

    const view = await ticketOf(t, capped, ticketId);
    expect(view.ticket).toMatchObject({ category: "started", messageCount: 1 });
    expect(view.messages.map((m) => m.body)).toEqual(["fills the thread"]);
    expect(await typesOf(t, capped, ticketId)).toEqual(["opened", "claimed"]);

    await t.run((ctx) =>
      capped.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    const stored = await ticketOf(t, capped, ticketId);
    expect(stored.ticket.category).toBe("done");
  });

  test("resolve with a body takes a token of the party's message rate limit, and RATE_LIMITED changes nothing", async () => {
    const t = await ready(metered);
    const ids: string[] = [];
    for (const title of ["one", "two", "three"]) {
      ids.push(
        await t.run((ctx) =>
          metered.open(ctx, { actor: REQ, queue: "q", title }),
        ),
      );
    }
    const seqs: number[] = [];
    for (const id of ids)
      seqs.push(await take(t, metered, { actor: A, ticketId: id }));
    const [one, two, three] = ids;
    const [seqOne, seqTwo, seqThree] = seqs;
    if (one === undefined || two === undefined || three === undefined)
      throw new Error("missing tickets");
    if (seqOne === undefined || seqTwo === undefined || seqThree === undefined)
      throw new Error("missing claims");
    await t.run((ctx) =>
      metered.resolve(ctx, {
        actor: A,
        body: "first",
        claimSeq: seqOne,
        resolution: "completed",
        ticketId: one,
      }),
    );
    await t.run((ctx) =>
      metered.resolve(ctx, {
        actor: A,
        body: "second",
        claimSeq: seqTwo,
        resolution: "completed",
        ticketId: two,
      }),
    );

    await expectCode(
      t.run((ctx) =>
        metered.resolve(ctx, {
          actor: A,
          body: "third",
          claimSeq: seqThree,
          resolution: "completed",
          ticketId: three,
        }),
      ),
      "RATE_LIMITED",
    );

    const stored = await ticketOf(t, metered, three);
    expect(stored.ticket).toMatchObject({
      category: "started",
      messageCount: 0,
    });
    await t.run((ctx) =>
      metered.resolve(ctx, {
        actor: A,
        claimSeq: seqThree,
        resolution: "completed",
        ticketId: three,
      }),
    );
    const stored2 = await ticketOf(t, metered, three);
    expect(stored2.ticket.category).toBe("done");
  });

  test("requestInput takes a token of the party's message rate limit, and RATE_LIMITED changes nothing", async () => {
    const t = await ready(metered);
    const ids: string[] = [];
    for (const title of ["one", "two", "three"]) {
      ids.push(
        await t.run((ctx) =>
          metered.open(ctx, { actor: REQ, queue: "q", title }),
        ),
      );
    }
    const seqs: number[] = [];
    for (const id of ids)
      seqs.push(await take(t, metered, { actor: A, ticketId: id }));
    const [one, two, three] = ids;
    const [seqOne, seqTwo, seqThree] = seqs;
    if (one === undefined || two === undefined || three === undefined)
      throw new Error("missing tickets");
    if (seqOne === undefined || seqTwo === undefined || seqThree === undefined)
      throw new Error("missing claims");
    await t.run((ctx) =>
      metered.requestInput(ctx, {
        actor: A,
        body: "which one?",
        claimSeq: seqOne,
        ticketId: one,
      }),
    );
    await t.run((ctx) =>
      metered.requestInput(ctx, {
        actor: A,
        body: "which two?",
        claimSeq: seqTwo,
        ticketId: two,
      }),
    );

    await expectCode(
      t.run((ctx) =>
        metered.requestInput(ctx, {
          actor: A,
          body: "which three?",
          claimSeq: seqThree,
          ticketId: three,
        }),
      ),
      "RATE_LIMITED",
    );

    const stored = await ticketOf(t, metered, three);
    expect(stored.ticket).toMatchObject({
      category: "started",
      messageCount: 0,
    });
  });
});

describe("J: links on sealed tickets", () => {
  const sealing = mount(
    inOrder(
      {
        gone: defineQueue({ policy: { leaseMs: null, reopenWindowMs: 0 } }),
        live: defineQueue({ policy: { leaseMs: null, reopenWindowMs: null } }),
      },
      ["live", "gone"],
    ),
  );

  const openLive = (t: T, title: string): Promise<string> =>
    t.run((ctx) => sealing.open(ctx, { actor: LEAD, queue: "live", title }));
  const openGone = (t: T, title: string): Promise<string> =>
    t.run((ctx) => sealing.open(ctx, { actor: LEAD, queue: "gone", title }));
  const sealByCancel = async (t: T, ticketId: string): Promise<void> => {
    await t.run((ctx) => sealing.cancel(ctx, { actor: LEAD, ticketId }));
    const stored = await ticketOf(t, sealing, ticketId);
    expect(stored.ticket.closedAt).toBeDefined();
  };
  const sealByCompleting = async (t: T, ticketId: string): Promise<void> => {
    const claimSeq = await take(t, sealing, { actor: A, ticketId });
    await t.run((ctx) =>
      sealing.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    const stored = await ticketOf(t, sealing, ticketId);
    expect(stored.ticket.closedAt).toBeDefined();
  };

  test.each(["relates", "duplicates"] as const)(
    "link %s from a sealed ticket is SEALED, and to a sealed target stays allowed",
    async (relation) => {
      const t = await ready(sealing);
      const sealed = await openGone(t, "sealed");
      await sealByCancel(t, sealed);
      const active = await openLive(t, "active");

      await expectCode(
        t.run((ctx) =>
          sealing.link(ctx, {
            actor: LEAD,
            relation,
            ticketId: sealed,
            toTicketId: active,
          }),
        ),
        "SEALED",
      );
      await t.run((ctx) =>
        sealing.link(ctx, {
          actor: LEAD,
          relation,
          ticketId: active,
          toTicketId: sealed,
        }),
      );
      const stored = await ticketOf(t, sealing, active);
      expect(stored.links).toMatchObject([{ relation, toTicketId: sealed }]);
    },
  );

  test("link blocks from a sealed blocker is SEALED, and nothing is linked", async () => {
    const t = await ready(sealing);
    const blocker = await openGone(t, "blocker");
    await sealByCompleting(t, blocker);
    const dependent = await openLive(t, "dependent");

    await expectCode(
      t.run((ctx) =>
        sealing.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: blocker,
          toTicketId: dependent,
        }),
      ),
      "SEALED",
    );

    const view = await ticketOf(t, sealing, dependent);
    expect(view.blockers).toEqual([]);
    expect(view.ticket.openBlockers).toBe(0);
  });

  test("link blocks to a sealed dependent is SEALED", async () => {
    const t = await ready(sealing);
    const blocker = await openLive(t, "blocker");
    const dependent = await openGone(t, "dependent");
    await sealByCancel(t, dependent);

    await expectCode(
      t.run((ctx) =>
        sealing.link(ctx, {
          actor: LEAD,
          relation: "blocks",
          ticketId: blocker,
          toTicketId: dependent,
        }),
      ),
      "SEALED",
    );
  });

  test("unlink of a plain link is SEALED once its owner ticket is sealed, and the link stays", async () => {
    const t = await ready(sealing);
    const owner = await openGone(t, "owner");
    const other = await openLive(t, "other");
    const linkId = await t.run((ctx) =>
      sealing.link(ctx, {
        actor: LEAD,
        relation: "relates",
        ticketId: owner,
        toTicketId: other,
      }),
    );
    await sealByCancel(t, owner);

    await expectCode(
      t.run((ctx) => sealing.unlink(ctx, { linkId })),
      "SEALED",
    );
    const stored = await ticketOf(t, sealing, owner);
    expect(stored.links).toMatchObject([{ linkId }]);
  });

  test("unlink of a blocks link still works once the blocker is sealed, so the dependent is not stuck", async () => {
    const t = await ready(sealing);
    const blocker = await openGone(t, "blocker");
    const dependent = await openLive(t, "dependent");
    const linkId = await t.run((ctx) =>
      sealing.link(ctx, {
        actor: LEAD,
        relation: "blocks",
        ticketId: blocker,
        toTicketId: dependent,
      }),
    );
    await sealByCompleting(t, blocker);

    await t.run((ctx) => sealing.unlink(ctx, { linkId }));
    const stored = await ticketOf(t, sealing, dependent);
    expect(stored.blockers).toEqual([]);
  });

  test("unlink of a blocks link is SEALED once the dependent is sealed", async () => {
    const t = await ready(sealing);
    const blocker = await openLive(t, "blocker");
    const dependent = await openGone(t, "dependent");
    const linkId = await t.run((ctx) =>
      sealing.link(ctx, {
        actor: LEAD,
        relation: "blocks",
        ticketId: blocker,
        toTicketId: dependent,
      }),
    );
    await sealByCancel(t, dependent);

    await expectCode(
      t.run((ctx) => sealing.unlink(ctx, { linkId })),
      "SEALED",
    );
    const stored = await ticketOf(t, sealing, blocker);
    expect(stored.links).toMatchObject([{ linkId }]);
  });

  test("unlink still removes links between active tickets", async () => {
    const t = await ready(sealing);
    const blocker = await openLive(t, "blocker");
    const dependent = await openLive(t, "dependent");
    const linkId = await t.run((ctx) =>
      sealing.link(ctx, {
        actor: LEAD,
        relation: "blocks",
        ticketId: blocker,
        toTicketId: dependent,
      }),
    );

    await t.run((ctx) => sealing.unlink(ctx, { linkId }));

    const stored = await ticketOf(t, sealing, dependent);
    expect(stored.blockers).toEqual([]);
  });
});

describe("K: the client refuses a value it cannot store", () => {
  const typed = mount({
    q: defineQueue({
      fields: { amount: { type: "number" }, note: { type: "string" } },
    }),
  });

  test.each<[string, unknown]>([
    ["an array", ["a"]],
    ["a nested object", { nested: 1 }],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["NaN", Number.NaN],
  ])(
    "open refuses %s with INVALID_FIELD and writes no ticket",
    async (_what, value) => {
      const t = await ready(typed);
      const fields = { amount: 1 };
      Object.assign(fields, { note: value });

      await expectCode(
        t.run((ctx) =>
          typed.open(ctx, {
            actor: LEAD,
            fields,
            queue: "q",
            title: "smuggled",
          }),
        ),
        "INVALID_FIELD",
      );

      const listed = await t.run((ctx) =>
        typed.list(ctx, {
          filter: { by: "queue", queue: "q" },
          paginationOpts: PAGE,
        }),
      );
      expect(listed.page).toEqual([]);
    },
  );

  test("a key left undefined is still dropped, as an unset optional field", async () => {
    const t = await ready(typed);
    const ticketId = await t.run((ctx) =>
      typed.open(ctx, {
        actor: LEAD,
        // @ts-expect-error -- a caller built without exactOptionalPropertyTypes can pass undefined; the client must drop it
        fields: { amount: 1, note: undefined },
        queue: "q",
        title: "partial",
      }),
    );

    const stored = await ticketOf(t, typed, ticketId);
    expect(stored.ticket.fields).toEqual({
      amount: 1,
    });
  });
});

describe("L: automatic escalation happens once", () => {
  test("lease expiry escalates a ticket once, then returns it to the queue it is in", async () => {
    const loop = mount({
      ping: defineQueue({ policy: { escalateTo: "pong", maxReturns: 1 } }),
      pong: defineQueue({ policy: { escalateTo: "ping", maxReturns: 1 } }),
    });
    const t = await ready(loop);
    const ticketId = await t.run((ctx) =>
      loop.open(ctx, { actor: REQ, queue: "ping", title: "crash loop" }),
    );

    await times(3, async () => {
      await take(t, loop, { actor: A, ticketId });
      await drain(t, 5 * MINUTE);
    });

    expect(await typesOf(t, loop, ticketId)).toEqual([
      "opened",
      "claimed",
      "escalated",
      "claimed",
      "lease_expired",
      "claimed",
      "lease_expired",
    ]);
    const stored = await ticketOf(t, loop, ticketId);
    expect(stored.ticket).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 3,
      queue: "pong",
    });
  });

  test("a due time on an already escalated ticket emits due_breached and does not escalate again", async () => {
    const dueLoop = mount(
      inOrder(
        {
          back: defineQueue({
            policy: { escalateOnDue: true, escalateTo: "front", leaseMs: null },
          }),
          front: defineQueue({
            policy: { dueInMs: HOUR, escalateTo: "back", leaseMs: null },
          }),
        },
        ["front", "back"],
      ),
    );
    const t = await ready(dueLoop);
    const ticketId = await t.run((ctx) =>
      dueLoop.open(ctx, { actor: REQ, queue: "front", title: "slow" }),
    );
    await t.run((ctx) =>
      dueLoop.escalate(ctx, {
        actor: LEAD,
        reason: "by hand",
        ticketId,
        trusted: true,
      }),
    );

    await drain(t, HOUR + MINUTE);

    expect(await typesOf(t, dueLoop, ticketId)).toEqual([
      "opened",
      "escalated",
      "due_breached",
    ]);
    const stored = await ticketOf(t, dueLoop, ticketId);
    expect(stored.ticket).toMatchObject({
      category: "unstarted",
      queue: "back",
    });
  });

  test("the explicit escalate mutation still works on an already escalated ticket", async () => {
    const dueLoop = mount(
      inOrder(
        {
          back: defineQueue({ policy: { escalateTo: "front", leaseMs: null } }),
          front: defineQueue({ policy: { escalateTo: "back", leaseMs: null } }),
        },
        ["front", "back"],
      ),
    );
    const t = await ready(dueLoop);
    const ticketId = await t.run((ctx) =>
      dueLoop.open(ctx, { actor: REQ, queue: "front", title: "bounced" }),
    );

    await t.run((ctx) =>
      dueLoop.escalate(ctx, {
        actor: LEAD,
        reason: "first",
        ticketId,
        trusted: true,
      }),
    );
    await t.run((ctx) =>
      dueLoop.escalate(ctx, {
        actor: LEAD,
        reason: "second",
        ticketId,
        trusted: true,
      }),
    );

    expect(await typesOf(t, dueLoop, ticketId)).toEqual([
      "opened",
      "escalated",
      "escalated",
    ]);
    const stored = await ticketOf(t, dueLoop, ticketId);
    expect(stored.ticket.queue).toBe("front");
  });
});
