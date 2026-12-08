/// <reference types="vite/client" />
import { componentsGeneric } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import type {
  Category,
  ClaimResult,
  HandoffResult,
  Party,
  RunMutationCtx,
  StatesSpec,
  TicketDetail,
  TicketView,
  TransitionType,
} from "../../src/client/index.js";
import {
  defineQueue,
  isTicketsError,
  SYSTEM_PARTY,
  Tickets,
} from "../../src/client/index.js";
import { deskQueue } from "../../src/client/presets.js";
import crons, { PURGE_INTERVAL } from "../../src/component/crons.js";
import { definedProps, inOrder } from "../../src/shared.js";

import { components, internal } from "./_generated/api.js";
import type { T } from "./harness_helper.js";
import {
  A,
  B,
  C,
  DAY,
  drain,
  events,
  expectCode,
  HOUR,
  HUMAN,
  lab,
  LEAD,
  MINUTE,
  REQ,
  setup,
  syncLab,
} from "./harness_helper.js";
import { strictTickets } from "./tickets.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const D: Party = { kind: "agent", ref: "agent:d" };
const CODER: Party = { kind: "agent", ref: "agent:coder" };
const api = lab.component.mutations;

type Row = Awaited<ReturnType<typeof lab.listTransitions>>["page"][number];

async function detailOf(t: T, ticketId: string): Promise<TicketDetail> {
  const detail = await t.run((ctx) =>
    lab.get(ctx, { ticketId, view: "internal" }),
  );
  if (!detail) throw new Error(`ticket ${ticketId} does not exist`);
  return detail;
}

async function ticketOf(t: T, ticketId: string): Promise<TicketView> {
  const current = await detailOf(t, ticketId);
  return current.ticket;
}

async function leaseOf(t: T, ticketId: string): Promise<number> {
  const current = await detailOf(t, ticketId);
  const expiresAt = current.leaseExpiresAt;
  if (expiresAt === undefined)
    throw new Error(`ticket ${ticketId} has no lease`);
  return expiresAt;
}

async function historyOf(t: T, ticketId: string): Promise<Row[]> {
  const result = await t.run((ctx) =>
    lab.listTransitions(ctx, {
      paginationOpts: { cursor: null, numItems: 200 },
      ticketId,
    }),
  );
  return result.page;
}

async function typesOf(t: T, ticketId: string): Promise<TransitionType[]> {
  const rows = await historyOf(t, ticketId);
  return rows.map((row) => row.type);
}

async function eventTypes(t: T, ticketId: string): Promise<string[]> {
  const sent = await events(t);
  const rows = sent.filter((e) => e.ticketId === ticketId);
  return rows.sort((a, b) => a.seq - b.seq).map((e) => e.type);
}

function count(types: readonly string[], type: string): number {
  return types.filter((candidate) => candidate === type).length;
}

function claimedSeq(result: ClaimResult): number {
  if (!result.ok) throw new Error(`claim refused: ${result.reason}`);
  return result.claimSeq;
}

function acceptedSeq(result: HandoffResult): number {
  if (!result.ok) throw new Error(`handoff refused: ${result.reason}`);
  return result.claimSeq;
}

function refusalOf(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "ok" in value &&
    value.ok === false &&
    "reason" in value
  ) {
    return typeof value.reason === "string" ? value.reason : undefined;
  }
  return undefined;
}

/** `ok`, the `reason` of an `ok: false` result, or the code of a thrown tickets error. */
async function outcomeOf(run: Promise<unknown>): Promise<string> {
  try {
    return refusalOf(await run) ?? "ok";
  } catch (error) {
    if (isTicketsError(error)) return error.data.code;
    throw error;
  }
}

async function claim(
  t: T,
  ticketId: string,
  actor: Party = A,
): Promise<number> {
  return claimedSeq(await t.run((ctx) => lab.claim(ctx, { actor, ticketId })));
}

async function openAgent(t: T, priority?: number): Promise<string> {
  return await t.run((ctx) =>
    lab.open(ctx, {
      actor: REQ,
      fields: { amount: 5 },
      ...definedProps({ priority }),
      queue: "agent",
      title: "Refund",
    }),
  );
}

async function openPeople(t: T): Promise<string> {
  return await t.run((ctx) =>
    lab.open(ctx, { actor: REQ, queue: "people", title: "Triage" }),
  );
}

async function startedAgent(
  t: T,
  holder: Party = A,
): Promise<{ id: string; seq: number }> {
  const id = await openAgent(t);
  return { id, seq: await claim(t, id, holder) };
}

async function startedPeople(
  t: T,
  holder: Party = A,
): Promise<{ id: string; seq: number }> {
  const id = await openPeople(t);
  return { id, seq: await claim(t, id, holder) };
}

async function waitingAgent(t: T): Promise<{ id: string; seq: number }> {
  const { id, seq } = await startedAgent(t);
  await t.run((ctx) =>
    lab.requestInput(ctx, {
      actor: A,
      body: "Which order?",
      claimSeq: seq,
      fields: ["note"],
      queue: "agent",
      ticketId: id,
    }),
  );
  return { id, seq };
}

async function resolvedAgent(t: T): Promise<{ id: string; seq: number }> {
  const { id, seq } = await startedAgent(t);
  await t.run((ctx) =>
    lab.resolve(ctx, {
      actor: A,
      claimSeq: seq,
      queue: "agent",
      resolution: "completed",
      result: { ok: true, ref: "re_1" },
      ticketId: id,
    }),
  );
  return { id, seq };
}

const guard = new Tickets(components.tickets, {
  onEvent: internal.internal_mutations.recordOnly,
  queues: inOrder(
    {
      humans: defineQueue(
        deskQueue({ policy: { escalateTo: "leads", maxHops: 1 } }),
      ),
      leads: defineQueue(deskQueue()),
      qa: defineQueue({ policy: { escalateTo: "humans", leaseMs: null } }),
      qb: defineQueue({ policy: { escalateTo: "humans", leaseMs: null } }),
      relay: defineQueue({ policy: { escalateTo: "humans", leaseMs: null } }),
      solo: defineQueue({ policy: { leaseMs: null, maxHops: 1 } }),
      work: defineQueue({
        policy: { escalateTo: "humans", leaseMs: null, maxHops: 2 },
      }),
    },
    ["work", "relay", "qa", "qb", "solo", "humans", "leads"],
  ),
});

async function passTo(
  t: T,
  ticketId: string,
  { claimSeq, from, to }: { claimSeq: number; from: Party; to: Party },
): Promise<HandoffResult> {
  return await t.run((ctx) =>
    guard.handoff(ctx, { actor: from, claimSeq, ticketId, toParty: to }),
  );
}

async function openWork(t: T): Promise<string> {
  return await t.run((ctx) =>
    guard.open(ctx, { actor: REQ, priority: 3, queue: "work", title: "baton" }),
  );
}

/** Pass a `work` ticket A to B to C, then let D's handoff trip the hop limit: it ends escalated in `humans`. */
async function hopOut(t: T): Promise<{ id: string; seq: number }> {
  const id = await openWork(t);
  const first = acceptedSeq(
    await passTo(t, id, { claimSeq: await claim(t, id, A), from: A, to: B }),
  );
  const second = acceptedSeq(
    await passTo(t, id, { claimSeq: first, from: B, to: C }),
  );
  expect(await passTo(t, id, { claimSeq: second, from: C, to: D })).toEqual({
    escalated: true,
    ok: false,
    reason: "HOP_LIMIT",
  });
  return { id, seq: second + 1 };
}

const timed = new Tickets(components.tickets, {
  onEvent: internal.internal_mutations.recordOnly,
  queues: inOrder(
    {
      bare: defineQueue({
        policy: { dueInMs: HOUR, escalateOnDue: true, leaseMs: null },
      }),
      humans: defineQueue(deskQueue()),
      rush: defineQueue({
        policy: {
          dueInMs: HOUR,
          escalateOnDue: true,
          escalateTo: "humans",
          leaseMs: null,
        },
      }),
      watch: defineQueue({
        policy: { dueInMs: HOUR, escalateTo: "humans", leaseMs: null },
      }),
    },
    ["watch", "rush", "bare", "humans"],
  ),
});

const reports = new Tickets(components.tickets, {
  onEvent: internal.internal_mutations.recordOnly,
  queues: {
    reports: defineQueue({
      fields: {
        reason: {
          options: ["cheating", "abuse", "spam"],
          required: true,
          type: "enum",
        },
      },
      policy: { leaseMs: null },
      result: {
        action: {
          options: ["none", "warning", "ban"],
          required: true,
          type: "enum",
        },
      },
      states: inOrder(
        {
          actioned: { category: "done" },
          dismissed: { category: "done" },
          // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
          need_info: { category: "waiting", on: "requester" },
          new: { category: "unstarted" },
          reviewing: { category: "started" },
          withdrawn: { category: "canceled" },
        } as const,
        ["new", "reviewing", "need_info", "actioned", "dismissed", "withdrawn"],
      ),
    }),
  },
});

async function openReport(t: T): Promise<string> {
  return await t.run((ctx) =>
    reports.open(ctx, {
      actor: REQ,
      fields: { reason: "cheating" },
      queue: "reports",
      title: "Cheater",
    }),
  );
}

async function resolvedReport(t: T): Promise<{ id: string; seq: number }> {
  const id = await openReport(t);
  const seq = await claim(t, id, A);
  await t.run((ctx) =>
    reports.resolve(ctx, {
      actor: A,
      claimSeq: seq,
      queue: "reports",
      resolution: "completed",
      result: { action: "ban" },
      ticketId: id,
    }),
  );
  return { id, seq };
}

describe("handoff", () => {
  test("a handoff to another queue lands unstarted with no holder and raises claimSeq and hopCount", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    const result = await t.run((ctx) =>
      lab.handoff(ctx, {
        actor: A,
        claimSeq: seq,
        reason: "needs a person",
        ticketId: id,
        toQueue: "people",
      }),
    );
    expect(result).toEqual({
      claimSeq: seq + 1,
      ok: true,
      queue: "people",
      state: "open",
    });
    const detail = await detailOf(t, id);
    expect(detail.ticket).toMatchObject({
      category: "unstarted",
      claimSeq: seq + 1,
      hopCount: 1,
      queue: "people",
      state: "open",
    });
    expect(detail.ticket.assigneeRef).toBeUndefined();
    expect(detail.leaseExpiresAt).toBeUndefined();
    const rows = await historyOf(t, id);
    const last = rows.at(-1);
    expect(last).toMatchObject({
      actorRef: A.ref,
      fromAssigneeRef: A.ref,
      fromQueue: "agent",
      reason: "needs a person",
      toQueue: "people",
      type: "handed_off",
    });
    expect(last?.toAssigneeRef).toBeUndefined();
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq: seq, ticketId: id })),
      "CLAIM_LOST",
    );
    expect(await claim(t, id, B)).toBe(seq + 2);
  });

  test("a handoff to a named party keeps the ticket started for that party with a new claimSeq and a new lease", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    const claimedLease = await leaseOf(t, id);
    await drain(t, MINUTE);
    const result = await t.run((ctx) =>
      lab.handoff(ctx, {
        actor: A,
        claimSeq: seq,
        reason: "your turn",
        ticketId: id,
        toParty: B,
      }),
    );
    expect(result).toEqual({
      claimSeq: seq + 1,
      ok: true,
      queue: "agent",
      state: "working",
    });
    const detail = await detailOf(t, id);
    expect(detail.ticket).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq: seq + 1,
      hopCount: 1,
    });
    expect(detail.leaseExpiresAt).toBeGreaterThanOrEqual(claimedLease + MINUTE);
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      fromAssigneeRef: A.ref,
      toAssigneeRef: B.ref,
      type: "handed_off",
    });
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq: seq, ticketId: id })),
      "CLAIM_LOST",
    );
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: B, claimSeq: seq, ticketId: id })),
      "CLAIM_LOST",
    );
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: seq,
          queue: "agent",
          resolution: "failed",
          ticketId: id,
        }),
      ),
      "CLAIM_LOST",
    );
    const renewed = await t.run((ctx) =>
      lab.renew(ctx, { actor: B, claimSeq: seq + 1, ticketId: id }),
    );
    expect(renewed.expiresAt).toBeGreaterThan(detail.leaseExpiresAt ?? 0);
  });

  test("the lease of the new holder runs from the handoff and the old holder's timer does not end it", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await drain(t, MINUTE);
    await t.run((ctx) =>
      lab.handoff(ctx, { actor: A, claimSeq: seq, ticketId: id, toParty: B }),
    );
    await drain(t, 4 * MINUTE + 30_000);
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
    });
    expect(await typesOf(t, id)).not.toContain("lease_expired");
    await drain(t, MINUTE);
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
    });
    expect(count(await typesOf(t, id), "lease_expired")).toBe(1);
  });

  test("a handoff to a named party in a queue without a lease writes no lease and the party keeps the ticket for days", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedPeople(t);
    const result = await t.run((ctx) =>
      lab.handoff(ctx, { actor: A, claimSeq: seq, ticketId: id, toParty: B }),
    );
    expect(result).toEqual({
      claimSeq: seq + 1,
      ok: true,
      queue: "people",
      state: "working",
    });
    await drain(t, 30 * DAY);
    const detail = await detailOf(t, id);
    expect(detail.leaseExpiresAt).toBeUndefined();
    expect(detail.ticket).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq: seq + 1,
    });
    expect(await typesOf(t, id)).not.toContain("lease_expired");
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq: seq, ticketId: id })),
      "CLAIM_LOST",
    );
    expect(
      await t.run((ctx) =>
        lab.renew(ctx, { actor: B, claimSeq: seq + 1, ticketId: id }),
      ),
    ).toEqual({ expiresAt: null });
  });

  test("a handoff to a party in another queue lands on that queue's first started state", async () => {
    const t = setup();
    await syncLab(t);
    const toProject = await startedAgent(t);
    const projectResult = await t.run((ctx) =>
      lab.handoff(ctx, {
        actor: A,
        claimSeq: toProject.seq,
        ticketId: toProject.id,
        toParty: B,
        toQueue: "proj",
      }),
    );
    expect(projectResult).toEqual({
      claimSeq: toProject.seq + 1,
      ok: true,
      queue: "proj",
      state: "in_progress",
    });
    expect(await ticketOf(t, toProject.id)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      hopCount: 1,
      queue: "proj",
    });

    const toDesk = await startedAgent(t);
    const deskResult = await t.run((ctx) =>
      lab.handoff(ctx, {
        actor: A,
        claimSeq: toDesk.seq,
        ticketId: toDesk.id,
        toParty: HUMAN,
        toQueue: "humans",
      }),
    );
    expect(deskResult).toEqual({
      claimSeq: toDesk.seq + 1,
      ok: true,
      queue: "humans",
      state: "open",
    });
    const desk = await detailOf(t, toDesk.id);
    expect(desk.ticket).toMatchObject({
      assigneeRef: HUMAN.ref,
      category: "started",
      queue: "humans",
    });
    expect(desk.leaseExpiresAt).toBeUndefined();
  });

  test("a handoff needs toQueue or toParty", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.handoff(ctx, { actor: A, claimSeq: seq, ticketId: id }),
      ),
      "INVALID_ARGUMENT",
    );
    expect(await ticketOf(t, id)).toMatchObject({
      category: "started",
      claimSeq: seq,
      hopCount: 0,
    });
  });

  test("a handoff is refused with INVALID_MOVE unless the ticket is started", async () => {
    const t = setup();
    await syncLab(t);
    const unstarted = await openAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.handoff(ctx, {
          actor: A,
          claimSeq: 0,
          ticketId: unstarted,
          toQueue: "people",
        }),
      ),
      "INVALID_MOVE",
    );
    const waiting = await waitingAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.handoff(ctx, {
          actor: A,
          claimSeq: waiting.seq,
          ticketId: waiting.id,
          toQueue: "people",
        }),
      ),
      "INVALID_MOVE",
    );
    const done = await resolvedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.handoff(ctx, {
          actor: A,
          claimSeq: done.seq,
          ticketId: done.id,
          toQueue: "people",
        }),
      ),
      "INVALID_MOVE",
    );
  });

  test("a handoff is refused unless the caller holds the ticket with the current claimSeq", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.handoff(ctx, {
          actor: B,
          claimSeq: seq,
          ticketId: id,
          toQueue: "people",
        }),
      ),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        lab.handoff(ctx, {
          actor: A,
          claimSeq: seq + 1,
          ticketId: id,
          toQueue: "people",
        }),
      ),
      "CLAIM_LOST",
    );
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      hopCount: 0,
    });
  });

  test("handoff fields are checked against the target queue and a refused handoff changes nothing", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    const before = await detailOf(t, id);
    await expectCode(
      t.run((ctx) =>
        ctx.runMutation(api.handoff, {
          actor: A,
          claimSeq: seq,
          fields: { amount: 7 },
          ticketId: id,
          toQueue: "proj",
        }),
      ),
      "UNKNOWN_FIELD",
    );
    await expectCode(
      t.run((ctx) =>
        ctx.runMutation(api.handoff, {
          actor: A,
          claimSeq: seq,
          fields: { estimate: "big" },
          ticketId: id,
          toQueue: "proj",
        }),
      ),
      "INVALID_FIELD",
    );
    expect(await detailOf(t, id)).toEqual(before);

    await t.run((ctx) =>
      lab.handoff(ctx, {
        actor: A,
        claimSeq: seq,
        fields: { estimate: 8 },
        ticketId: id,
        toQueue: "proj",
      }),
    );
    const stored = await ticketOf(t, id);
    expect(stored.fields).toEqual({ amount: 5, estimate: 8 });
  });

  test("a handoff within a queue merges fields and null clears an optional one", async () => {
    const t = setup();
    await syncLab(t);
    const id = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        fields: { amount: 5, note: "first" },
        queue: "agent",
        title: "Refund",
      }),
    );
    const seq = await claim(t, id);
    const next = await t.run((ctx) =>
      lab.handoff(ctx, {
        actor: A,
        claimSeq: seq,
        fields: { currency: "EUR", note: null },
        ticketId: id,
        toParty: B,
        toQueue: "agent",
      }),
    );
    expect(next.ok).toBe(true);
    const stored = await ticketOf(t, id);
    expect(stored.fields).toEqual({
      amount: 5,
      currency: "EUR",
    });
  });

  test("the handoff that brings hopCount up to maxHops is allowed and the next one returns HOP_LIMIT and escalates", async () => {
    const t = setup();
    await t.run((ctx) => guard.sync(ctx));
    const id = await openWork(t);
    const first = acceptedSeq(
      await passTo(t, id, { claimSeq: await claim(t, id, A), from: A, to: B }),
    );
    const second = acceptedSeq(
      await passTo(t, id, { claimSeq: first, from: B, to: C }),
    );
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: C.ref,
      category: "started",
      hopCount: 2,
      queue: "work",
    });

    const refusedAt = Date.now();
    const refused = await passTo(t, id, { claimSeq: second, from: C, to: D });
    expect(refused).toEqual({
      escalated: true,
      ok: false,
      reason: "HOP_LIMIT",
    });
    const ticket = await ticketOf(t, id);
    expect(ticket).toMatchObject({
      category: "unstarted",
      claimSeq: second + 1,
      hopCount: 2,
      priority: 2,
      queue: "humans",
      state: "new",
    });
    expect(ticket.escalatedAt).toBeGreaterThanOrEqual(refusedAt);
    expect(ticket.escalatedAt).toBeLessThanOrEqual(refusedAt + 1000);
    expect(ticket.assigneeRef).toBeUndefined();
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: SYSTEM_PARTY.ref,
      fromQueue: "work",
      reason: "handoff refused: HOP_LIMIT",
      toQueue: "humans",
      type: "escalated",
    });
    await expectCode(
      t.run((ctx) =>
        lab.renew(ctx, { actor: C, claimSeq: second, ticketId: id }),
      ),
      "CLAIM_LOST",
    );
  });

  test("two parties passing a ticket back and forth trip PING_PONG and the ticket lands in the escalation queue", async () => {
    const t = setup();
    await t.run((ctx) => guard.sync(ctx));
    const id = await t.run((ctx) =>
      guard.open(ctx, { actor: REQ, queue: "relay", title: "baton" }),
    );
    let seq = await claim(t, id, A);
    seq = acceptedSeq(await passTo(t, id, { claimSeq: seq, from: A, to: B }));
    seq = acceptedSeq(await passTo(t, id, { claimSeq: seq, from: B, to: A }));
    seq = acceptedSeq(await passTo(t, id, { claimSeq: seq, from: A, to: B }));
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      hopCount: 3,
      queue: "relay",
    });

    const refused = await passTo(t, id, { claimSeq: seq, from: B, to: A });
    expect(refused).toEqual({
      escalated: true,
      ok: false,
      reason: "PING_PONG",
    });
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      hopCount: 3,
      queue: "humans",
      state: "new",
    });
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      reason: "handoff refused: PING_PONG",
      type: "escalated",
    });
  });

  test("a ticket passed between two queues trips PING_PONG on the fourth pass", async () => {
    const t = setup();
    await t.run((ctx) => guard.sync(ctx));
    const id = await t.run((ctx) =>
      guard.open(ctx, { actor: REQ, queue: "qa", title: "baton" }),
    );
    const passFrom = async (from: Party, queue: "qa" | "qb") => {
      const seq = await claim(t, id, from);
      return await t.run((ctx) =>
        guard.handoff(ctx, {
          actor: from,
          claimSeq: seq,
          ticketId: id,
          toQueue: queue,
        }),
      );
    };
    acceptedSeq(await passFrom(A, "qb"));
    acceptedSeq(await passFrom(B, "qa"));
    acceptedSeq(await passFrom(C, "qb"));
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      hopCount: 3,
      queue: "qb",
    });
    expect(await passFrom(D, "qa")).toEqual({
      escalated: true,
      ok: false,
      reason: "PING_PONG",
    });
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      hopCount: 3,
      queue: "humans",
    });
  });

  test("a refusal on an already escalated ticket does not escalate again", async () => {
    const t = setup();
    await t.run((ctx) => guard.sync(ctx));
    const { id } = await hopOut(t);
    const seq = await claim(t, id, HUMAN);
    const again = await t.run((ctx) =>
      guard.handoff(ctx, {
        actor: HUMAN,
        claimSeq: seq,
        ticketId: id,
        toParty: C,
      }),
    );
    expect(again).toEqual({ escalated: false, ok: false, reason: "HOP_LIMIT" });
    expect(count(await typesOf(t, id), "escalated")).toBe(1);
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: HUMAN.ref,
      category: "started",
      claimSeq: seq,
      queue: "humans",
    });
  });

  test("a queue without escalateTo refuses at the hop limit with escalated false and the holder keeps the ticket", async () => {
    const t = setup();
    await t.run((ctx) => guard.sync(ctx));
    const id = await t.run((ctx) =>
      guard.open(ctx, { actor: REQ, queue: "solo", title: "baton" }),
    );
    const seq = acceptedSeq(
      await passTo(t, id, { claimSeq: await claim(t, id, A), from: A, to: B }),
    );
    const refused = await passTo(t, id, { claimSeq: seq, from: B, to: C });
    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "HOP_LIMIT",
    });
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq: seq,
      hopCount: 1,
      queue: "solo",
    });
    expect(await typesOf(t, id)).not.toContain("escalated");
  });
});

describe("escalate", () => {
  test.each([
    [4, 3],
    [2, 1],
    [1, 0],
    [0, 0],
  ])(
    "escalating a priority %i ticket leaves it at priority %i",
    async (from, to) => {
      const t = setup();
      await syncLab(t);
      const id = await openAgent(t, from);
      const seq = await claim(t, id);
      await t.run((ctx) =>
        lab.escalate(ctx, {
          actor: A,
          claimSeq: seq,
          reason: "stuck",
          ticketId: id,
        }),
      );
      const stored = await ticketOf(t, id);
      expect(stored.priority).toBe(to);
    },
  );

  test("a holder's escalation lands in the escalation queue, stamps escalatedAt, clears the holder and stops the lease", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    const escalatedAt = Date.now();
    const result = await t.run((ctx) =>
      lab.escalate(ctx, {
        actor: A,
        claimSeq: seq,
        reason: "needs a lead",
        ticketId: id,
      }),
    );
    expect(result).toEqual({
      category: "unstarted",
      claimSeq: seq + 1,
      queue: "humans",
      state: "new",
    });
    const detail = await detailOf(t, id);
    expect(detail.ticket.escalatedAt).toBeGreaterThanOrEqual(escalatedAt);
    expect(detail.ticket.escalatedAt).toBeLessThanOrEqual(escalatedAt + 1000);
    expect(detail.ticket.assigneeRef).toBeUndefined();
    expect(detail.leaseExpiresAt).toBeUndefined();
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: A.ref,
      fromQueue: "agent",
      reason: "needs a lead",
      toQueue: "humans",
      type: "escalated",
    });
    await drain(t, 10 * MINUTE);
    expect(await typesOf(t, id)).not.toContain("lease_expired");
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      queue: "humans",
    });
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq: seq, ticketId: id })),
      "CLAIM_LOST",
    );
  });

  test("a trusted caller may escalate an unstarted ticket nobody holds", async () => {
    const t = setup();
    await syncLab(t);
    const id = await openAgent(t, 3);
    const result = await t.run((ctx) =>
      lab.escalate(ctx, {
        actor: LEAD,
        reason: "VIP",
        ticketId: id,
        trusted: true,
      }),
    );
    expect(result).toMatchObject({
      category: "unstarted",
      queue: "humans",
      state: "new",
    });
    expect(await ticketOf(t, id)).toMatchObject({
      priority: 2,
      queue: "humans",
    });
  });

  test("an untrusted party cannot escalate an unstarted ticket", async () => {
    const t = setup();
    await syncLab(t);
    const id = await openAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.escalate(ctx, {
          actor: REQ,
          claimSeq: 0,
          reason: "now",
          ticketId: id,
        }),
      ),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        lab.escalate(ctx, { actor: REQ, reason: "now", ticketId: id }),
      ),
      "INVALID_ARGUMENT",
    );
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      claimSeq: 0,
      queue: "agent",
    });
  });

  test("escalate by a party that is not the holder gets NOT_HOLDER and a stale claimSeq gets CLAIM_LOST", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.escalate(ctx, {
          actor: B,
          claimSeq: seq,
          reason: "x",
          ticketId: id,
        }),
      ),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        lab.escalate(ctx, {
          actor: A,
          claimSeq: seq + 1,
          reason: "x",
          ticketId: id,
        }),
      ),
      "CLAIM_LOST",
    );
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      queue: "agent",
    });
  });

  test("a queue without escalateTo refuses escalate with NO_ESCALATION and the ticket stays put", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedPeople(t);
    const before = await detailOf(t, id);
    await expectCode(
      t.run((ctx) =>
        lab.escalate(ctx, {
          actor: A,
          claimSeq: seq,
          reason: "x",
          ticketId: id,
        }),
      ),
      "NO_ESCALATION",
    );
    await expectCode(
      t.run((ctx) =>
        lab.escalate(ctx, {
          actor: LEAD,
          reason: "x",
          ticketId: id,
          trusted: true,
        }),
      ),
      "NO_ESCALATION",
    );
    expect(await detailOf(t, id)).toEqual(before);
  });

  test("an escalation is exempt from the hop limit", async () => {
    const t = setup();
    await t.run((ctx) => guard.sync(ctx));
    const id = await openWork(t);
    const first = acceptedSeq(
      await passTo(t, id, { claimSeq: await claim(t, id, A), from: A, to: B }),
    );
    const second = acceptedSeq(
      await passTo(t, id, { claimSeq: first, from: B, to: C }),
    );
    expect(await ticketOf(t, id)).toMatchObject({ hopCount: 2 });
    const result = await t.run((ctx) =>
      guard.escalate(ctx, {
        actor: C,
        claimSeq: second,
        reason: "stuck",
        ticketId: id,
      }),
    );
    expect(result).toMatchObject({ category: "unstarted", queue: "humans" });
    expect(await ticketOf(t, id)).toMatchObject({
      hopCount: 2,
      queue: "humans",
    });
  });
});

describe("due time", () => {
  test("due_breached fires once at dueAt and not again", async () => {
    const t = setup();
    await t.run((ctx) => timed.sync(ctx));
    const openedAt = Date.now();
    const id = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "watch", title: "slow" }),
    );
    const { dueAt } = await ticketOf(t, id);
    expect(dueAt).toBeGreaterThanOrEqual(openedAt + HOUR);
    expect(dueAt).toBeLessThanOrEqual(openedAt + HOUR + 1000);

    await drain(t, HOUR - 5 * MINUTE);
    const stored = await ticketOf(t, id);
    expect(stored.dueBreachedAt).toBeUndefined();
    expect(count(await typesOf(t, id), "due_breached")).toBe(0);

    await drain(t, 10 * MINUTE);
    const ticket = await ticketOf(t, id);
    expect(ticket.dueBreachedAt).toBeGreaterThanOrEqual(openedAt + HOUR);
    expect(ticket).toMatchObject({ category: "unstarted", queue: "watch" });
    expect(count(await typesOf(t, id), "due_breached")).toBe(1);
    expect(count(await eventTypes(t, id), "due_breached")).toBe(1);

    await drain(t, 3 * DAY);
    expect(count(await typesOf(t, id), "due_breached")).toBe(1);
    expect(count(await eventTypes(t, id), "due_breached")).toBe(1);
  });

  test("with escalateOnDue the ticket escalates at dueAt and the old holder's claim is lost", async () => {
    const t = setup();
    await t.run((ctx) => timed.sync(ctx));
    const openedAt = Date.now();
    const id = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "rush", title: "urgent" }),
    );
    const seq = await claim(t, id, A);
    await drain(t, HOUR + MINUTE);
    const ticket = await ticketOf(t, id);
    expect(ticket).toMatchObject({
      category: "unstarted",
      claimSeq: seq + 1,
      queue: "humans",
      state: "new",
    });
    expect(ticket.escalatedAt).toBeGreaterThanOrEqual(openedAt + HOUR);
    expect(ticket.assigneeRef).toBeUndefined();
    expect(await typesOf(t, id)).toEqual([
      "opened",
      "claimed",
      "due_breached",
      "escalated",
    ]);
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq: seq, ticketId: id })),
      "CLAIM_LOST",
    );
  });

  test("escalateOnDue without an escalateTo queue records the breach and leaves the ticket in place", async () => {
    const t = setup();
    await t.run((ctx) => timed.sync(ctx));
    const id = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "bare", title: "late" }),
    );
    await drain(t, HOUR + MINUTE);
    expect(await ticketOf(t, id)).toMatchObject({
      category: "unstarted",
      queue: "bare",
    });
    expect(await typesOf(t, id)).toEqual(["opened", "due_breached"]);
  });

  test("a ticket resolved before dueAt never breaches", async () => {
    const t = setup();
    await t.run((ctx) => timed.sync(ctx));
    const id = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "watch", title: "quick" }),
    );
    const seq = await claim(t, id, A);
    await t.run((ctx) =>
      timed.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        queue: "watch",
        resolution: "completed",
        ticketId: id,
      }),
    );
    await drain(t, 2 * HOUR);
    const ticket = await ticketOf(t, id);
    expect(ticket.category).toBe("done");
    expect(ticket.dueBreachedAt).toBeUndefined();
    expect(await typesOf(t, id)).not.toContain("due_breached");
  });

  test("a ticket canceled before dueAt never breaches", async () => {
    const t = setup();
    await t.run((ctx) => timed.sync(ctx));
    const id = await t.run((ctx) =>
      timed.open(ctx, { actor: REQ, queue: "rush", title: "dropped" }),
    );
    await t.run((ctx) => timed.cancel(ctx, { actor: REQ, ticketId: id }));
    await drain(t, 2 * HOUR);
    expect(await ticketOf(t, id)).toMatchObject({
      category: "canceled",
      queue: "rush",
    });
    expect(await typesOf(t, id)).toEqual(["opened", "canceled"]);
  });
});

describe("resolve", () => {
  test("resolve is refused with INVALID_MOVE unless the ticket is started", async () => {
    const t = setup();
    await syncLab(t);
    const unstarted = await openAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: 0,
          resolution: "failed",
          ticketId: unstarted,
        }),
      ),
      "INVALID_MOVE",
    );
    const waiting = await waitingAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: waiting.seq,
          resolution: "failed",
          ticketId: waiting.id,
        }),
      ),
      "INVALID_MOVE",
    );
    const done = await resolvedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: done.seq,
          resolution: "failed",
          ticketId: done.id,
        }),
      ),
      "INVALID_MOVE",
    );
  });

  test("resolve needs the holder with the current claimSeq", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    const result = { ok: true };
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: B,
          claimSeq: seq,
          resolution: "completed",
          result,
          ticketId: id,
        }),
      ),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: seq + 1,
          resolution: "completed",
          result,
          ticketId: id,
        }),
      ),
      "CLAIM_LOST",
    );
    expect(await ticketOf(t, id)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      claimSeq: seq,
    });
  });

  test("a completed resolution needs every required result key and then lands in the first done state", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: seq,
          resolution: "completed",
          ticketId: id,
        }),
      ),
      "MISSING_FIELD",
    );
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: seq,
          resolution: "completed",
          result: { ref: "re_1" },
          ticketId: id,
        }),
      ),
      "MISSING_FIELD",
    );
    expect(await ticketOf(t, id)).toMatchObject({ category: "started" });

    const landed = await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        resolution: "completed",
        result: { ok: true },
        ticketId: id,
      }),
    );
    expect(landed).toEqual({
      category: "done",
      claimSeq: seq,
      queue: "agent",
      state: "resolved",
    });
    const ticket = await ticketOf(t, id);
    expect(ticket).toMatchObject({
      resolution: "completed",
      result: { ok: true },
    });
    expect(ticket.resolvedAt).toBeDefined();
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: A.ref,
      type: "resolved",
    });
  });

  test.each(["failed", "rejected"] as const)(
    "a %s resolution may omit the result",
    async (resolution) => {
      const t = setup();
      await syncLab(t);
      const { id, seq } = await startedAgent(t);
      await t.run((ctx) =>
        lab.resolve(ctx, { actor: A, claimSeq: seq, resolution, ticketId: id }),
      );
      const ticket = await ticketOf(t, id);
      expect(ticket).toMatchObject({ category: "done", resolution });
      expect(Object.keys(ticket.result ?? {})).toEqual([]);
    },
  );

  test("a result key the queue does not declare gets UNKNOWN_FIELD and a wrongly typed one INVALID_FIELD", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    const before = await detailOf(t, id);
    const resolve = async (
      resolution: "completed" | "failed",
      result: Record<string, boolean | number | string>,
    ) =>
      await t.run((ctx) =>
        ctx.runMutation(api.resolve, {
          actor: A,
          claimSeq: seq,
          resolution,
          result,
          ticketId: id,
        }),
      );
    await expectCode(
      resolve("completed", { bogus: 1, ok: true }),
      "UNKNOWN_FIELD",
    );
    await expectCode(resolve("failed", { bogus: 1 }), "UNKNOWN_FIELD");
    await expectCode(resolve("completed", { ok: "yes" }), "INVALID_FIELD");
    await expectCode(resolve("failed", { ok: "yes" }), "INVALID_FIELD");
    await expectCode(resolve("failed", { ref: 7 }), "INVALID_FIELD");
    expect(await detailOf(t, id)).toEqual(before);
  });

  test("resolve to a named done state lands there and a state that is not done is refused", async () => {
    const t = setup();
    await t.run((ctx) => reports.sync(ctx));
    const id = await openReport(t);
    const seq = await claim(t, id, A);
    const resolve = async (to: "dismissed" | "new" | "reviewing") =>
      await t.run((ctx) =>
        reports.resolve(ctx, {
          actor: A,
          claimSeq: seq,
          queue: "reports",
          resolution: "completed",
          result: { action: "warning" },
          ticketId: id,
          to,
        }),
      );
    await expectCode(resolve("new"), "INVALID_TARGET");
    await expectCode(resolve("reviewing"), "INVALID_TARGET");
    await expectCode(
      t.run((ctx) =>
        ctx.runMutation(api.resolve, {
          actor: A,
          claimSeq: seq,
          resolution: "failed",
          ticketId: id,
          to: "nowhere",
        }),
      ),
      "UNKNOWN_STATE",
    );
    expect(await ticketOf(t, id)).toMatchObject({ category: "started" });
    expect(await resolve("dismissed")).toEqual({
      category: "done",
      claimSeq: seq,
      queue: "reports",
      state: "dismissed",
    });
  });

  test("resolve without a target lands in the queue's first done state", async () => {
    const t = setup();
    await t.run((ctx) => reports.sync(ctx));
    const { id } = await resolvedReport(t);
    expect(await ticketOf(t, id)).toMatchObject({
      category: "done",
      result: { action: "ban" },
      state: "actioned",
    });
  });

  test("resolve with a body adds a public message written by the holder", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        body: "Refund sent",
        claimSeq: seq,
        resolution: "completed",
        result: { ok: true },
        ticketId: id,
      }),
    );
    const detail = await detailOf(t, id);
    expect(detail.ticket.messageCount).toBe(1);
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({
      authorRef: A.ref,
      body: "Refund sent",
      kind: "message",
      visibility: "public",
    });
    const publicView = await t.run((ctx) => lab.get(ctx, { ticketId: id }));
    expect(publicView?.messages.map((m) => m.body)).toEqual(["Refund sent"]);
  });

  test("resolve typed for another queue gets WRONG_QUEUE", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    await expectCode(
      t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: seq,
          queue: "people",
          resolution: "failed",
          ticketId: id,
        }),
      ),
      "WRONG_QUEUE",
    );
    expect(await ticketOf(t, id)).toMatchObject({
      category: "started",
      queue: "agent",
    });
  });

  test("resolve stops the lease so no lease_expired follows", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await startedAgent(t);
    expect(await leaseOf(t, id)).toBeGreaterThan(Date.now());
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        resolution: "failed",
        ticketId: id,
      }),
    );
    const current = await detailOf(t, id);
    expect(current.leaseExpiresAt).toBeUndefined();
    await drain(t, 10 * MINUTE);
    expect(await typesOf(t, id)).toEqual(["opened", "claimed", "resolved"]);
    expect(await ticketOf(t, id)).toMatchObject({ category: "done" });
  });
});

describe("reopen", () => {
  test("only the requester or a trusted caller may reopen", async () => {
    const t = setup();
    await syncLab(t);
    const first = await resolvedAgent(t);
    await expectCode(
      t.run((ctx) => lab.reopen(ctx, { actor: B, ticketId: first.id })),
      "NOT_REQUESTER",
    );
    await expectCode(
      t.run((ctx) => lab.reopen(ctx, { actor: A, ticketId: first.id })),
      "NOT_REQUESTER",
    );
    expect(await ticketOf(t, first.id)).toMatchObject({ category: "done" });
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: first.id }));
    expect(await ticketOf(t, first.id)).toMatchObject({
      category: "unstarted",
    });

    const second = await resolvedAgent(t);
    await t.run((ctx) =>
      lab.reopen(ctx, { actor: LEAD, ticketId: second.id, trusted: true }),
    );
    expect(await ticketOf(t, second.id)).toMatchObject({
      category: "unstarted",
    });
  });

  test("reopening a done ticket lands it unstarted and clears resolution, result, holder and resolvedAt", async () => {
    const t = setup();
    await syncLab(t);
    const { id, seq } = await resolvedAgent(t);
    const result = await t.run((ctx) =>
      lab.reopen(ctx, { actor: REQ, reason: "not fixed", ticketId: id }),
    );
    expect(result).toEqual({
      category: "unstarted",
      claimSeq: seq + 1,
      queue: "agent",
      state: "open",
    });
    const ticket = await ticketOf(t, id);
    expect(ticket).toMatchObject({ claimSeq: seq + 1, fields: { amount: 5 } });
    expect(ticket.resolution).toBeUndefined();
    expect(ticket.result).toBeUndefined();
    expect(ticket.assigneeRef).toBeUndefined();
    expect(ticket.resolvedAt).toBeUndefined();
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: REQ.ref,
      reason: "not fixed",
      type: "reopened",
    });
    expect(await claim(t, id, B)).toBe(seq + 2);
  });

  test("reopening a canceled ticket lands it unstarted and clears canceledAt", async () => {
    const t = setup();
    await syncLab(t);
    const id = await openAgent(t);
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: id }));
    const stored = await ticketOf(t, id);
    expect(stored.canceledAt).toBeDefined();
    const result = await t.run((ctx) =>
      lab.reopen(ctx, { actor: REQ, ticketId: id }),
    );
    expect(result).toEqual({
      category: "unstarted",
      claimSeq: 1,
      queue: "agent",
      state: "open",
    });
    const stored2 = await ticketOf(t, id);
    expect(stored2.canceledAt).toBeUndefined();
  });

  test("reopen can name an unstarted state and refuses any other", async () => {
    const t = setup();
    await syncLab(t);
    const id = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "proj", title: "Ship it" }),
    );
    const seq = await claim(t, id, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        resolution: "completed",
        ticketId: id,
      }),
    );
    await expectCode(
      t.run((ctx) =>
        lab.reopen(ctx, { actor: REQ, ticketId: id, to: "backlog" }),
      ),
      "INVALID_TARGET",
    );
    await expectCode(
      t.run((ctx) =>
        lab.reopen(ctx, { actor: REQ, ticketId: id, to: "in_progress" }),
      ),
      "INVALID_TARGET",
    );
    expect(await ticketOf(t, id)).toMatchObject({ category: "done" });
    const result = await t.run((ctx) =>
      lab.reopen(ctx, { actor: REQ, ticketId: id, to: "todo" }),
    );
    expect(result).toMatchObject({ category: "unstarted", state: "todo" });
  });

  test("reopen is allowed just before the window ends and SEALED after it, for the requester and a trusted caller", async () => {
    const t = setup();
    await syncLab(t);
    const early = await resolvedAgent(t);
    const late = await resolvedAgent(t);
    await drain(t, 7 * DAY - HOUR);
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: early.id }));
    expect(await ticketOf(t, early.id)).toMatchObject({
      category: "unstarted",
    });

    await drain(t, 2 * HOUR);
    const stored = await ticketOf(t, late.id);
    expect(stored.closedAt).toBeDefined();
    await expectCode(
      t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: late.id })),
      "SEALED",
    );
    await expectCode(
      t.run((ctx) =>
        lab.reopen(ctx, { actor: LEAD, ticketId: late.id, trusted: true }),
      ),
      "SEALED",
    );
  });

  test("reopen is refused with INVALID_MOVE on an unstarted, started or waiting ticket", async () => {
    const t = setup();
    await syncLab(t);
    const unstarted = await openAgent(t);
    const started = await startedAgent(t);
    const waiting = await waitingAgent(t);
    for (const id of [unstarted, started.id, waiting.id]) {
      await expectCode(
        t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: id })),
        "INVALID_MOVE",
      );
      await expectCode(
        t.run((ctx) =>
          lab.reopen(ctx, { actor: LEAD, ticketId: id, trusted: true }),
        ),
        "INVALID_MOVE",
      );
    }
  });

  test("a plain reply by the requester on a done or canceled ticket adds a message and never reopens it", async () => {
    const t = setup();
    await syncLab(t);
    const done = await resolvedAgent(t);
    const reply = await t.run((ctx) =>
      lab.reply(ctx, { actor: REQ, body: "thanks!", ticketId: done.id }),
    );
    expect(reply).toMatchObject({ duplicate: false, ok: true, resumed: false });
    expect(await ticketOf(t, done.id)).toMatchObject({
      category: "done",
      claimSeq: done.seq,
      messageCount: 1,
    });
    expect(await typesOf(t, done.id)).not.toContain("reopened");

    const canceled = await openAgent(t);
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: canceled }));
    await t.run((ctx) =>
      lab.reply(ctx, { actor: REQ, body: "never mind", ticketId: canceled }),
    );
    expect(await ticketOf(t, canceled)).toMatchObject({
      category: "canceled",
      messageCount: 1,
    });
    expect(await typesOf(t, canceled)).toEqual(["opened", "canceled"]);
  });

  test("reopening a completed blocker makes its dependent blocked again and completing it again frees it", async () => {
    const t = setup();
    await syncLab(t);
    const blocker = await openPeople(t);
    const dependent = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        blockedBy: [blocker],
        queue: "people",
        title: "Waits",
      }),
    );
    const stored = await ticketOf(t, dependent);
    expect(stored.openBlockers).toBe(1);
    const complete = async () => {
      const seq = await claim(t, blocker, A);
      await t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq: seq,
          resolution: "completed",
          ticketId: blocker,
        }),
      );
    };
    await complete();
    const stored2 = await ticketOf(t, dependent);
    expect(stored2.openBlockers).toBe(0);
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: blocker }));
    const stored3 = await ticketOf(t, dependent);
    expect(stored3.openBlockers).toBe(1);
    await complete();
    const stored4 = await ticketOf(t, dependent);
    expect(stored4.openBlockers).toBe(0);
  });
});

describe("cancel", () => {
  test("the requester and a trusted caller may cancel and any other party gets NOT_REQUESTER", async () => {
    const t = setup();
    await syncLab(t);
    const id = await openAgent(t);
    await expectCode(
      t.run((ctx) => lab.cancel(ctx, { actor: B, ticketId: id })),
      "NOT_REQUESTER",
    );
    const held = await startedAgent(t);
    await expectCode(
      t.run((ctx) => lab.cancel(ctx, { actor: A, ticketId: held.id })),
      "NOT_REQUESTER",
    );
    expect(await ticketOf(t, held.id)).toMatchObject({ category: "started" });

    const result = await t.run((ctx) =>
      lab.cancel(ctx, { actor: REQ, ticketId: id }),
    );
    expect(result).toEqual({
      category: "canceled",
      claimSeq: 0,
      queue: "agent",
      state: "canceled",
    });
    await t.run((ctx) =>
      lab.cancel(ctx, { actor: LEAD, ticketId: held.id, trusted: true }),
    );
    expect(await ticketOf(t, held.id)).toMatchObject({ category: "canceled" });
  });

  test("a canceled ticket carries no resolution and no result, stamps canceledAt and stops the lease", async () => {
    const t = setup();
    await syncLab(t);
    const { id } = await startedAgent(t);
    await t.run((ctx) =>
      lab.cancel(ctx, { actor: REQ, reason: "no longer needed", ticketId: id }),
    );
    const detail = await detailOf(t, id);
    expect(detail.ticket).toMatchObject({
      category: "canceled",
      state: "canceled",
    });
    expect(detail.ticket.resolution).toBeUndefined();
    expect(detail.ticket.result).toBeUndefined();
    expect(detail.ticket.resolvedAt).toBeUndefined();
    expect(detail.ticket.canceledAt).toBeDefined();
    expect(detail.leaseExpiresAt).toBeUndefined();
    await drain(t, 10 * MINUTE);
    expect(await typesOf(t, id)).toEqual(["opened", "claimed", "canceled"]);
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: REQ.ref,
      reason: "no longer needed",
    });
  });

  test("cancel can name a canceled state and refuses any other", async () => {
    const t = setup();
    await t.run((ctx) => reports.sync(ctx));
    const id = await openReport(t);
    await expectCode(
      t.run((ctx) =>
        reports.cancel(ctx, { actor: REQ, ticketId: id, to: "dismissed" }),
      ),
      "INVALID_TARGET",
    );
    const result = await t.run((ctx) =>
      reports.cancel(ctx, { actor: REQ, ticketId: id, to: "withdrawn" }),
    );
    expect(result).toMatchObject({ category: "canceled", state: "withdrawn" });
  });

  test("cancel is refused with INVALID_MOVE on a done or canceled ticket", async () => {
    const t = setup();
    await syncLab(t);
    const done = await resolvedAgent(t);
    await expectCode(
      t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: done.id })),
      "INVALID_MOVE",
    );
    const canceled = await openAgent(t);
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: canceled }));
    await expectCode(
      t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: canceled })),
      "INVALID_MOVE",
    );
  });

  test("a canceled ticket can be reopened before the seal and not after", async () => {
    const t = setup();
    await syncLab(t);
    const early = await openAgent(t);
    const late = await openAgent(t);
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: early }));
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: late }));
    await drain(t, 6 * DAY);
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: early }));
    expect(await ticketOf(t, early)).toMatchObject({ category: "unstarted" });
    await drain(t, 2 * DAY);
    const stored = await ticketOf(t, late);
    expect(stored.closedAt).toBeDefined();
    await expectCode(
      t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: late })),
      "SEALED",
    );
  });
});

describe("seal", () => {
  test("a done ticket is not sealed before its reopen window ends and the system seals it after", async () => {
    const t = setup();
    await syncLab(t);
    const { id } = await resolvedAgent(t);
    await drain(t, 7 * DAY - HOUR);
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeUndefined();
    expect(await typesOf(t, id)).not.toContain("closed");

    await drain(t, 2 * HOUR);
    const ticket = await ticketOf(t, id);
    expect(ticket.closedAt).toBeGreaterThanOrEqual(
      (ticket.resolvedAt ?? 0) + 7 * DAY,
    );
    expect(ticket.category).toBe("done");
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: SYSTEM_PARTY.ref,
      fromCategory: "done",
      toCategory: "done",
      type: "closed",
    });
    expect(count(await eventTypes(t, id), "closed")).toBe(1);
  });

  test("a canceled ticket is sealed by the timer at the end of its window", async () => {
    const t = setup();
    await syncLab(t);
    const id = await openAgent(t);
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: id }));
    await drain(t, 7 * DAY - HOUR);
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeUndefined();
    await drain(t, 2 * HOUR);
    const stored2 = await ticketOf(t, id);
    expect(stored2.closedAt).toBeDefined();
    expect(await typesOf(t, id)).toEqual(["opened", "canceled", "closed"]);
  });

  test("a ticket reopened inside the window is not sealed by the old timer", async () => {
    const t = setup();
    await syncLab(t);
    const { id } = await resolvedAgent(t);
    await drain(t, 3 * DAY);
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: id }));
    await drain(t, 5 * DAY);
    const ticket = await ticketOf(t, id);
    expect(ticket.closedAt).toBeUndefined();
    expect(ticket.category).toBe("unstarted");
    expect(await typesOf(t, id)).not.toContain("closed");
  });

  test("resolving a reopened ticket again starts a new window that ends later than the old one", async () => {
    const t = setup();
    await syncLab(t);
    const { id } = await resolvedAgent(t);
    await drain(t, 3 * DAY);
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: id }));
    const seq = await claim(t, id, B);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: B,
        claimSeq: seq,
        resolution: "completed",
        result: { ok: true },
        ticketId: id,
      }),
    );
    await drain(t, 5 * DAY);
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeUndefined();
    await drain(t, 3 * DAY);
    const stored2 = await ticketOf(t, id);
    expect(stored2.closedAt).toBeDefined();
    expect(count(await typesOf(t, id), "closed")).toBe(1);
  });

  test("moving a done ticket to another done state still ends in a seal at the window end", async () => {
    const t = setup();
    await t.run((ctx) => reports.sync(ctx));
    const { id } = await resolvedReport(t);
    await drain(t, DAY);
    await t.run((ctx) =>
      reports.move(ctx, {
        actor: LEAD,
        queue: "reports",
        ticketId: id,
        to: "dismissed",
      }),
    );
    expect(await ticketOf(t, id)).toMatchObject({
      category: "done",
      state: "dismissed",
    });
    await drain(t, 8 * DAY);
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeDefined();
    expect(count(await typesOf(t, id), "closed")).toBe(1);
  });

  test("a queue with reopenWindowMs 0 seals at once on resolve and on cancel", async () => {
    const t = setup();
    await syncLab(t);
    const id = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "instant", title: "now" }),
    );
    const seq = await claim(t, id, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        resolution: "completed",
        ticketId: id,
      }),
    );
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeDefined();
    expect(await typesOf(t, id)).toEqual([
      "opened",
      "claimed",
      "resolved",
      "closed",
    ]);
    const rows = await historyOf(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: SYSTEM_PARTY.ref,
    });
    await expectCode(
      t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: id })),
      "SEALED",
    );

    const canceled = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "instant", title: "never" }),
    );
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: canceled }));
    const stored2 = await ticketOf(t, canceled);
    expect(stored2.closedAt).toBeDefined();
    expect(await typesOf(t, canceled)).toEqual([
      "opened",
      "canceled",
      "closed",
    ]);
  });

  test("a queue with reopenWindowMs null never seals and its done tickets stay reopenable", async () => {
    const t = setup();
    await syncLab(t);
    const id = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "proj", title: "Ship it" }),
    );
    const seq = await claim(t, id, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        resolution: "completed",
        ticketId: id,
      }),
    );
    await drain(t, 365 * DAY);
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeUndefined();
    expect(await typesOf(t, id)).not.toContain("closed");
    await t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: id }));
    expect(await ticketOf(t, id)).toMatchObject({ category: "unstarted" });
  });

  test("close seals a done or canceled ticket now as a host move and the old timer adds no second close", async () => {
    const t = setup();
    await syncLab(t);
    const done = await resolvedAgent(t);
    const canceled = await openAgent(t);
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: canceled }));
    for (const id of [done.id, canceled]) {
      const result = await t.run((ctx) =>
        lab.close(ctx, { actor: LEAD, ticketId: id }),
      );
      const stored = await ticketOf(t, id);
      expect(result.category).toBe(stored.category);
      const stored2 = await ticketOf(t, id);
      expect(stored2.closedAt).toBeDefined();
      const rows = await historyOf(t, id);
      expect(rows.at(-1)).toMatchObject({
        actorRef: LEAD.ref,
        type: "closed",
      });
    }
    await drain(t, 8 * DAY);
    expect(count(await typesOf(t, done.id), "closed")).toBe(1);
    expect(count(await typesOf(t, canceled), "closed")).toBe(1);
  });

  test("close is refused with INVALID_MOVE on an unstarted, started or waiting ticket and with SEALED on a sealed one", async () => {
    const t = setup();
    await syncLab(t);
    const unstarted = await openAgent(t);
    const started = await startedAgent(t);
    const waiting = await waitingAgent(t);
    for (const id of [unstarted, started.id, waiting.id]) {
      await expectCode(
        t.run((ctx) => lab.close(ctx, { actor: LEAD, ticketId: id })),
        "INVALID_MOVE",
      );
    }
    expect(await ticketOf(t, started.id)).toMatchObject({
      category: "started",
    });
    const done = await resolvedAgent(t);
    await t.run((ctx) => lab.close(ctx, { actor: LEAD, ticketId: done.id }));
    await expectCode(
      t.run((ctx) => lab.close(ctx, { actor: LEAD, ticketId: done.id })),
      "SEALED",
    );
  });

  test("every write on a sealed ticket gets SEALED", async () => {
    const t = setup();
    await syncLab(t);
    const id = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "instant", title: "sealed" }),
    );
    const seq = await claim(t, id, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        resolution: "completed",
        ticketId: id,
      }),
    );
    const before = await detailOf(t, id);
    expect(before.ticket.closedAt).toBeDefined();

    const attempts: Record<string, () => Promise<unknown>> = {
      assign: () =>
        t.run((ctx) =>
          lab.assign(ctx, { actor: LEAD, assignee: B, ticketId: id }),
        ),
      cancel: () =>
        t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: id })),
      close: () =>
        t.run((ctx) => lab.close(ctx, { actor: LEAD, ticketId: id })),
      escalate: () =>
        t.run((ctx) =>
          lab.escalate(ctx, {
            actor: LEAD,
            reason: "late",
            ticketId: id,
            trusted: true,
          }),
        ),
      handoff: () =>
        t.run((ctx) =>
          lab.handoff(ctx, {
            actor: A,
            claimSeq: seq,
            ticketId: id,
            toParty: B,
          }),
        ),
      hold: () =>
        t.run((ctx) =>
          lab.hold(ctx, {
            actor: A,
            claimSeq: seq,
            ticketId: id,
            waitingOn: "external",
          }),
        ),
      link: () =>
        t.run((ctx) =>
          lab.link(ctx, {
            actor: A,
            ref: "vip",
            refKind: "label",
            relation: "ref",
            ticketId: id,
          }),
        ),
      move: () =>
        t.run((ctx) =>
          lab.move(ctx, {
            actor: LEAD,
            ticketId: id,
            to: "resolved",
            trusted: true,
          }),
        ),
      release: () =>
        t.run((ctx) =>
          lab.release(ctx, { actor: A, claimSeq: seq, ticketId: id }),
        ),
      renew: () =>
        t.run((ctx) =>
          lab.renew(ctx, { actor: A, claimSeq: seq, ticketId: id }),
        ),
      reopen: () =>
        t.run((ctx) => lab.reopen(ctx, { actor: REQ, ticketId: id })),
      reply: () =>
        t.run((ctx) =>
          lab.reply(ctx, { actor: REQ, body: "hello", ticketId: id }),
        ),
      requestInput: () =>
        t.run((ctx) =>
          lab.requestInput(ctx, {
            actor: A,
            body: "more?",
            claimSeq: seq,
            ticketId: id,
          }),
        ),
      resolve: () =>
        t.run((ctx) =>
          lab.resolve(ctx, {
            actor: A,
            claimSeq: seq,
            resolution: "failed",
            ticketId: id,
          }),
        ),
      resume: () =>
        t.run((ctx) =>
          lab.resume(ctx, { actor: A, claimSeq: seq, ticketId: id }),
        ),
    };
    const outcomes: Record<string, string> = {};
    for (const [name, attempt] of Object.entries(attempts))
      outcomes[name] = await outcomeOf(attempt());
    expect(outcomes).toEqual(
      Object.fromEntries(Object.keys(attempts).map((name) => [name, "SEALED"])),
    );
    expect(
      await outcomeOf(
        t.run((ctx) => lab.claim(ctx, { actor: B, ticketId: id })),
      ),
    ).not.toBe("ok");
    expect(await detailOf(t, id)).toEqual(before);
  });
});

const CUSTOM_STATES = inOrder(
  {
    doing: { category: "started" },
    dropped: { category: "canceled" },
    duplicate: { category: "canceled" },
    merged: { category: "done" },
    // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
    need_info: { category: "waiting", on: "requester" },
    // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
    need_more: { category: "waiting", on: "requester" },
    // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
    on_hold: { category: "waiting", on: "external" },
    parked: { category: "waiting", on: "external" },
    ready: { category: "unstarted" },
    review: { category: "started" },
    shipped: { category: "done" },
    todo: { category: "unstarted" },
    triage: { category: "backlog" },
  },
  [
    "triage",
    "todo",
    "ready",
    "doing",
    "review",
    "need_info",
    "need_more",
    "parked",
    "on_hold",
    "shipped",
    "merged",
    "dropped",
    "duplicate",
  ],
) satisfies StatesSpec;

const MATRIX_POLICY = { escalateTo: "esc", maxOpenPerRequester: 1000 } as const;

const matrix = new Tickets(components.tickets, {
  limits: { messagesPerMinute: 100_000, opensPerMinute: 100_000 },
  onEvent: internal.internal_mutations.recordOnly,
  queues: inOrder(
    {
      esc: defineQueue({ policy: { leaseMs: null } }),
      leaseCustom: defineQueue({
        policy: { ...MATRIX_POLICY, leaseMs: 5 * MINUTE },
        states: CUSTOM_STATES,
      }),
      leaseDefault: defineQueue({
        policy: { ...MATRIX_POLICY, leaseMs: 5 * MINUTE },
      }),
      noLeaseCustom: defineQueue({
        policy: { ...MATRIX_POLICY, leaseMs: null },
        states: CUSTOM_STATES,
      }),
      noLeaseDefault: defineQueue({
        policy: { ...MATRIX_POLICY, leaseMs: null },
      }),
    },
    ["leaseDefault", "noLeaseDefault", "leaseCustom", "noLeaseCustom", "esc"],
  ),
});

type Layout = {
  custom: boolean;
  lease: boolean;
  queue: string;
};

const LAYOUTS: readonly Layout[] = [
  { custom: false, lease: true, queue: "leaseDefault" },
  { custom: false, lease: false, queue: "noLeaseDefault" },
  { custom: true, lease: true, queue: "leaseCustom" },
  { custom: true, lease: false, queue: "noLeaseCustom" },
];

const SITUATIONS = [
  "backlog",
  "unstarted",
  "started",
  "waitingRequester",
  "waitingExternal",
  "done",
  "canceled",
] as const;
type Situation = (typeof SITUATIONS)[number];

const MOVES = [
  "claim",
  "renew",
  "release",
  "assign",
  "move",
  "moveIntake",
  "moveAway",
  "requestInput",
  "reply",
  "hold",
  "resume",
  "handoff",
  "resolve",
  "reopen",
  "close",
  "cancel",
  "escalate",
] as const;
type MoveName = (typeof MOVES)[number];

type Subject = {
  id: string;
  layout: Layout;
  seq: number;
  situation: Situation;
  transitions: number;
};

const CATEGORY_OF: Record<Situation, Category> = {
  backlog: "backlog",
  canceled: "canceled",
  done: "done",
  started: "started",
  unstarted: "unstarted",
  waitingExternal: "waiting",
  waitingRequester: "waiting",
};

const HOLDER_OF: Record<Situation, string> = {
  backlog: "-",
  canceled: "-",
  done: A.ref,
  started: A.ref,
  unstarted: "-",
  waitingExternal: A.ref,
  waitingRequester: A.ref,
};

function row([b, u, s, wr, we, d, c]: readonly [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
]): Record<Situation, string> {
  return {
    backlog: b,
    canceled: c,
    done: d,
    started: s,
    unstarted: u,
    waitingExternal: we,
    waitingRequester: wr,
  };
}

const OK = "ok";
const IM = "INVALID_MOVE";
const NC = "NOT_CLAIMABLE";
const TK = "TAKEN";

/** The spec's moves table, one row per move, one column per starting category. */
const EXPECTED: Record<MoveName, Record<Situation, string>> = {
  assign: row([OK, OK, OK, OK, OK, IM, IM]),
  cancel: row([OK, OK, OK, OK, OK, IM, IM]),
  claim: row([NC, OK, TK, TK, TK, NC, NC]),
  close: row([IM, IM, IM, IM, IM, OK, OK]),
  escalate: row([OK, OK, OK, OK, OK, IM, IM]),
  handoff: row([IM, IM, OK, IM, IM, IM, IM]),
  hold: row([IM, IM, OK, IM, IM, IM, IM]),
  move: row([OK, OK, OK, OK, OK, OK, OK]),
  moveAway: row([IM, IM, IM, IM, IM, IM, IM]),
  moveIntake: row([OK, OK, IM, IM, IM, IM, IM]),
  release: row([IM, IM, OK, IM, IM, IM, IM]),
  renew: row([IM, IM, OK, IM, IM, IM, IM]),
  reopen: row([IM, IM, IM, IM, IM, OK, OK]),
  reply: row([OK, OK, OK, OK, OK, OK, OK]),
  requestInput: row([IM, IM, OK, IM, IM, IM, IM]),
  resolve: row([IM, IM, OK, IM, IM, IM, IM]),
  resume: row([IM, IM, IM, OK, OK, IM, IM]),
};

const CUSTOM_SAME: Partial<Record<Situation, string>> = {
  canceled: "duplicate",
  done: "merged",
  started: "review",
  unstarted: "ready",
  waitingExternal: "on_hold",
  waitingRequester: "need_more",
};
const CUSTOM_INTAKE: Partial<Record<Situation, string>> = {
  backlog: "todo",
  unstarted: "triage",
};
const CUSTOM_AWAY: Record<Situation, string> = {
  backlog: "doing",
  canceled: "todo",
  done: "todo",
  started: "shipped",
  unstarted: "doing",
  waitingExternal: "doing",
  waitingRequester: "doing",
};
const DEFAULT_AWAY: Partial<Record<Situation, string>> = {
  canceled: "open",
  done: "open",
  started: "resolved",
  unstarted: "working",
  waitingExternal: "working",
  waitingRequester: "working",
};

type TargetKind = "away" | "intake" | "same";

function targetOf(kind: TargetKind, s: Subject): string | undefined {
  if (kind === "away")
    return s.layout.custom
      ? CUSTOM_AWAY[s.situation]
      : DEFAULT_AWAY[s.situation];
  if (!s.layout.custom) return undefined;
  return kind === "same"
    ? CUSTOM_SAME[s.situation]
    : CUSTOM_INTAKE[s.situation];
}

const TARGET_OF_MOVE: Partial<Record<MoveName, TargetKind>> = {
  move: "same",
  moveAway: "away",
  moveIntake: "intake",
};

function applicable(move: MoveName, s: Subject): boolean {
  const kind = TARGET_OF_MOVE[move];
  return kind === undefined || targetOf(kind, s) !== undefined;
}

function isHeld(s: Subject): boolean {
  return (
    s.situation === "started" ||
    s.situation === "waitingRequester" ||
    s.situation === "waitingExternal"
  );
}

type Runner = (ctx: RunMutationCtx, s: Subject) => Promise<unknown>;

const RUN: Record<MoveName, Runner> = {
  assign: (ctx, s) =>
    ctx.runMutation(api.assign, { actor: LEAD, assignee: B, ticketId: s.id }),
  cancel: (ctx, s) =>
    ctx.runMutation(api.cancel, { actor: REQ, ticketId: s.id }),
  claim: (ctx, s) => ctx.runMutation(api.claim, { actor: C, ticketId: s.id }),
  close: (ctx, s) =>
    ctx.runMutation(api.close, { actor: LEAD, ticketId: s.id }),
  escalate: (ctx, s) =>
    isHeld(s)
      ? ctx.runMutation(api.escalate, {
          actor: A,
          claimSeq: s.seq,
          reason: "stuck",
          ticketId: s.id,
        })
      : ctx.runMutation(api.escalate, {
          actor: LEAD,
          reason: "stuck",
          ticketId: s.id,
          trusted: true,
        }),
  handoff: (ctx, s) =>
    ctx.runMutation(api.handoff, {
      actor: A,
      claimSeq: s.seq,
      ticketId: s.id,
      toParty: C,
    }),
  hold: (ctx, s) =>
    ctx.runMutation(api.hold, {
      actor: A,
      claimSeq: s.seq,
      ticketId: s.id,
      waitingOn: "external",
    }),
  move: (ctx, s) =>
    ctx.runMutation(api.move, {
      actor: A,
      claimSeq: s.seq,
      ticketId: s.id,
      to: targetOf("same", s) ?? "",
    }),
  moveAway: (ctx, s) =>
    ctx.runMutation(api.move, {
      actor: A,
      claimSeq: s.seq,
      ticketId: s.id,
      to: targetOf("away", s) ?? "",
    }),
  moveIntake: (ctx, s) =>
    ctx.runMutation(api.move, {
      actor: A,
      claimSeq: s.seq,
      ticketId: s.id,
      to: targetOf("intake", s) ?? "",
    }),
  release: (ctx, s) =>
    ctx.runMutation(api.release, { actor: A, claimSeq: s.seq, ticketId: s.id }),
  renew: (ctx, s) =>
    ctx.runMutation(api.renew, { actor: A, claimSeq: s.seq, ticketId: s.id }),
  reopen: (ctx, s) =>
    ctx.runMutation(api.reopen, { actor: REQ, ticketId: s.id }),
  reply: (ctx, s) =>
    ctx.runMutation(api.reply, { actor: REQ, body: "hello", ticketId: s.id }),
  requestInput: (ctx, s) =>
    ctx.runMutation(api.requestInput, {
      actor: A,
      body: "Which one?",
      claimSeq: s.seq,
      ticketId: s.id,
    }),
  resolve: (ctx, s) =>
    ctx.runMutation(api.resolve, {
      actor: A,
      claimSeq: s.seq,
      resolution: "completed",
      ticketId: s.id,
    }),
  resume: (ctx, s) =>
    ctx.runMutation(api.resume, { actor: A, claimSeq: s.seq, ticketId: s.id }),
};

type Shape = {
  category: Category;
  holder: string;
  last: string;
  lease: boolean;
  queue: string;
  seqDelta: number;
  state?: string;
};

/** What the ticket must look like after a move that the table allows. */
function expectedAfter(move: MoveName, s: Subject): Shape {
  const category = CATEGORY_OF[s.situation];
  const queue = s.layout.queue;
  const keep = { category, holder: HOLDER_OF[s.situation], queue, seqDelta: 0 };
  const leaseIfStarted = category === "started" && s.layout.lease;
  const target = TARGET_OF_MOVE[move];
  const state = target === undefined ? undefined : targetOf(target, s);
  switch (move) {
    case "claim":
      return {
        category: "started",
        holder: C.ref,
        last: "claimed",
        lease: s.layout.lease,
        queue,
        seqDelta: 1,
      };
    case "renew":
      return { ...keep, last: "none", lease: s.layout.lease };
    case "release":
      return {
        category: "unstarted",
        holder: "-",
        last: "released",
        lease: false,
        queue,
        seqDelta: 1,
      };
    case "assign":
      return {
        ...keep,
        holder: B.ref,
        last: "assigned",
        lease: leaseIfStarted,
        seqDelta: 1,
      };
    case "move":
    case "moveAway":
      return {
        ...keep,
        last: "moved",
        lease: leaseIfStarted,
        ...definedProps({ state }),
      };
    case "moveIntake":
      return {
        ...keep,
        category: category === "backlog" ? "unstarted" : "backlog",
        last: "moved",
        lease: false,
        ...definedProps({ state }),
      };
    case "requestInput":
      return {
        ...keep,
        category: "waiting",
        last: "input_requested",
        lease: false,
      };
    case "reply":
      return s.situation === "waitingRequester"
        ? {
            ...keep,
            category: "started",
            last: "input_provided",
            lease: s.layout.lease,
          }
        : { ...keep, last: "none", lease: leaseIfStarted };
    case "hold":
      return { ...keep, category: "waiting", last: "held", lease: false };
    case "resume":
      return {
        ...keep,
        category: "started",
        last: "resumed",
        lease: s.layout.lease,
      };
    case "handoff":
      return {
        ...keep,
        holder: C.ref,
        last: "handed_off",
        lease: s.layout.lease,
        seqDelta: 1,
      };
    case "resolve":
      return { ...keep, category: "done", last: "resolved", lease: false };
    case "reopen":
      return {
        category: "unstarted",
        holder: "-",
        last: "reopened",
        lease: false,
        queue,
        seqDelta: 1,
      };
    case "close":
      return { ...keep, last: "closed", lease: false };
    case "cancel":
      return { ...keep, category: "canceled", last: "canceled", lease: false };
    case "escalate":
      return {
        category: "unstarted",
        holder: "-",
        last: "escalated",
        lease: false,
        queue: "esc",
        seqDelta: 1,
      };
  }
}

async function build(
  t: T,
  layout: Layout,
  situation: Situation,
): Promise<Subject> {
  const { queue } = layout;
  const id =
    situation === "backlog"
      ? await t.run((ctx) =>
          ctx.runMutation(api.open, {
            actor: REQ,
            queue,
            title: "matrix",
            to: "triage",
          }),
        )
      : await t.run((ctx) =>
          ctx.runMutation(api.open, { actor: REQ, queue, title: "matrix" }),
        );
  if (situation === "canceled")
    await t.run((ctx) =>
      ctx.runMutation(api.cancel, { actor: REQ, ticketId: id }),
    );
  if (
    situation !== "backlog" &&
    situation !== "unstarted" &&
    situation !== "canceled"
  ) {
    const seq = claimedSeq(
      await t.run((ctx) =>
        ctx.runMutation(api.claim, { actor: A, ticketId: id }),
      ),
    );
    if (situation === "waitingRequester") {
      await t.run((ctx) =>
        ctx.runMutation(api.requestInput, {
          actor: A,
          body: "Which one?",
          claimSeq: seq,
          ticketId: id,
        }),
      );
    }
    if (situation === "waitingExternal") {
      await t.run((ctx) =>
        ctx.runMutation(api.hold, {
          actor: A,
          claimSeq: seq,
          ticketId: id,
          waitingOn: "external",
        }),
      );
    }
    if (situation === "done") {
      await t.run((ctx) =>
        ctx.runMutation(api.resolve, {
          actor: A,
          claimSeq: seq,
          resolution: "completed",
          ticketId: id,
        }),
      );
    }
  }
  const ticket = await ticketOf(t, id);
  const types = await typesOf(t, id);
  return {
    id,
    layout,
    seq: ticket.claimSeq,
    situation,
    transitions: types.length,
  };
}

/** JSON of a flat object with its keys sorted, so two equal shapes compare equal whatever their key order. */
function sortedJson(shape: object): string {
  return JSON.stringify(shape, Object.keys(shape).sort());
}

async function observe(t: T, s: Subject): Promise<Shape> {
  const detail = await detailOf(t, s.id);
  const types = await typesOf(t, s.id);
  return {
    category: detail.ticket.category,
    holder: detail.ticket.assigneeRef ?? "-",
    last: types.length > s.transitions ? (types.at(-1) ?? "none") : "none",
    lease: detail.leaseExpiresAt !== undefined,
    queue: detail.ticket.queue,
    seqDelta: detail.ticket.claimSeq - s.seq,
    state: detail.ticket.state,
  };
}

/** Runs an allowed move on a fresh ticket and returns what went wrong: no entry when the move works. */
async function allowedMoveProblems(
  t: T,
  label: string,
  {
    layout,
    move,
    situation,
  }: { layout: Layout; move: MoveName; situation: Situation },
): Promise<string[]> {
  const fresh = await build(t, layout, situation);
  const got = await outcomeOf(t.run((ctx) => RUN[move](ctx, fresh)));
  if (got !== OK) return [`${label}: expected ok, got ${got}`];
  const expected = expectedAfter(move, fresh);
  const actual = await observe(t, fresh);
  const comparable = {
    ...actual,
    state: expected.state === undefined ? undefined : actual.state,
  };
  return sortedJson(comparable) === sortedJson(expected)
    ? []
    : [
        `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(comparable)}`,
      ];
}

describe("every move from every category", () => {
  test.each(LAYOUTS)(
    "the moves table holds for queue $queue (lease $lease, custom states $custom)",
    async (layout) => {
      const t = setup();
      await t.run((ctx) => matrix.sync(ctx));
      const problems: string[] = [];
      const situations = SITUATIONS.filter(
        (situation) => layout.custom || situation !== "backlog",
      );
      for (const situation of situations) {
        const shared = await build(t, layout, situation);
        const before = await detailOf(t, shared.id);
        for (const move of MOVES) {
          const label = `${layout.queue} ${situation} ${move}`;
          const wanted = EXPECTED[move][situation];
          if (!applicable(move, shared)) continue;
          if (wanted === OK) {
            problems.push(
              ...(await allowedMoveProblems(t, label, {
                layout,
                move,
                situation,
              })),
            );
            continue;
          }
          const got = await outcomeOf(t.run((ctx) => RUN[move](ctx, shared)));
          if (got !== wanted)
            problems.push(`${label}: expected ${wanted}, got ${got}`);
          if (
            JSON.stringify(await detailOf(t, shared.id)) !==
            JSON.stringify(before)
          ) {
            problems.push(`${label}: a refused move changed the ticket`);
          }
        }
      }
      expect(problems).toEqual([]);
    },
    60_000,
  );
});

describe("the project example, end to end", () => {
  test("a lead and a coder take an export through the project queue and a human then holds the unblocked review for two days", async () => {
    const t = setup();
    await syncLab(t);
    const exportId = await t.run((ctx) =>
      lab.open(ctx, {
        actor: LEAD,
        fields: { estimate: 3 },
        queue: "proj",
        title: "Add CSV export",
        to: "backlog",
      }),
    );
    const reviewId = await t.run((ctx) =>
      lab.open(ctx, {
        actor: LEAD,
        blockedBy: [exportId],
        queue: "proj",
        title: "Review CSV export",
      }),
    );
    expect(await ticketOf(t, exportId)).toMatchObject({
      category: "backlog",
      fields: { estimate: 3 },
      state: "backlog",
    });
    expect(await ticketOf(t, reviewId)).toMatchObject({
      category: "unstarted",
      openBlockers: 1,
      state: "todo",
    });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: HUMAN, queue: "proj" })),
    ).toEqual({ ok: false, reason: "EMPTY" });
    expect(
      await t.run((ctx) =>
        lab.claim(ctx, { actor: HUMAN, ticketId: reviewId }),
      ),
    ).toMatchObject({ ok: false, reason: "BLOCKED" });

    await t.run((ctx) =>
      lab.move(ctx, {
        actor: LEAD,
        queue: "proj",
        ticketId: exportId,
        to: "todo",
      }),
    );
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: CODER, ticketId: exportId }),
    );
    expect(
      await t.run((ctx) =>
        lab.claim(ctx, { actor: HUMAN, ticketId: exportId }),
      ),
    ).toMatchObject({ ok: false, reason: "RESERVED" });

    const claimed = await t.run((ctx) =>
      lab.claim(ctx, { actor: CODER, ticketId: exportId }),
    );
    const seq = claimedSeq(claimed);
    expect(await ticketOf(t, exportId)).toMatchObject({
      assigneeRef: CODER.ref,
      category: "started",
      state: "in_progress",
    });
    const current = await detailOf(t, exportId);
    expect(current.leaseExpiresAt).toBeUndefined();

    await t.run((ctx) =>
      lab.move(ctx, {
        actor: CODER,
        claimSeq: seq,
        queue: "proj",
        ticketId: exportId,
        to: "in_review",
      }),
    );
    expect(await ticketOf(t, exportId)).toMatchObject({
      category: "started",
      state: "in_review",
    });
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: CODER,
        claimSeq: seq,
        resolution: "completed",
        ticketId: exportId,
      }),
    );
    expect(await ticketOf(t, exportId)).toMatchObject({
      category: "done",
      resolution: "completed",
      state: "done",
    });

    expect(await ticketOf(t, reviewId)).toMatchObject({
      category: "unstarted",
      openBlockers: 0,
    });
    await drain(t);
    expect(await eventTypes(t, reviewId)).toEqual(["opened", "unblocked"]);
    expect(await eventTypes(t, exportId)).toEqual([
      "opened",
      "moved",
      "assigned",
      "claimed",
      "moved",
      "resolved",
    ]);
    expect(await typesOf(t, exportId)).toEqual([
      "opened",
      "moved",
      "assigned",
      "claimed",
      "moved",
      "resolved",
    ]);

    const reviewSeq = claimedSeq(
      await t.run((ctx) =>
        lab.claim(ctx, { actor: HUMAN, ticketId: reviewId }),
      ),
    );
    expect(await ticketOf(t, reviewId)).toMatchObject({
      assigneeRef: HUMAN.ref,
      category: "started",
      state: "in_progress",
    });
    await drain(t, 2 * DAY);
    const held = await detailOf(t, reviewId);
    expect(held.leaseExpiresAt).toBeUndefined();
    expect(held.ticket).toMatchObject({
      assigneeRef: HUMAN.ref,
      category: "started",
      claimSeq: reviewSeq,
    });
    expect(await typesOf(t, reviewId)).not.toContain("lease_expired");
    await t.run((ctx) =>
      lab.move(ctx, {
        actor: HUMAN,
        claimSeq: reviewSeq,
        queue: "proj",
        ticketId: reviewId,
        to: "in_review",
      }),
    );
    expect(await ticketOf(t, reviewId)).toMatchObject({
      category: "started",
      state: "in_review",
    });
  });
});

const keeper = new Tickets(components.strictTickets, {
  queues: { forever: defineQueue({ policy: { reopenWindowMs: null } }) },
  retentionMs: 30 * DAY,
});

type MountName = "strictTickets" | "tickets";

function purgeRef(mount: MountName) {
  const ref = componentsGeneric()[mount]?.internal_mutations?.purge;
  if (!ref) throw new Error(`the ${mount} mount has no purge function`);
  return ref;
}

async function strictDetail(
  t: T,
  ticketId: string,
): Promise<null | TicketDetail> {
  return await t.run((ctx) =>
    strictTickets.get(ctx, { ticketId, view: "internal" }),
  );
}

async function strictHistory(t: T, ticketId: string): Promise<number> {
  const result = await t.run((ctx) =>
    strictTickets.listTransitions(ctx, {
      paginationOpts: { cursor: null, numItems: 200 },
      ticketId,
    }),
  );
  return result.page.length;
}

async function strictMessages(t: T, ticketId: string): Promise<number> {
  const result = await t.run((ctx) =>
    strictTickets.listMessages(ctx, {
      paginationOpts: { cursor: null, numItems: 200 },
      ticketId,
      view: "internal",
    }),
  );
  return result.page.length;
}

async function strictResolved(
  t: T,
  actor: Party,
  title: string,
): Promise<{ id: string; seq: number }> {
  const id = await t.run((ctx) =>
    strictTickets.open(ctx, { actor, queue: "jobs", title }),
  );
  const seq = claimedSeq(
    await t.run((ctx) => strictTickets.claim(ctx, { actor: A, ticketId: id })),
  );
  await t.run((ctx) =>
    strictTickets.resolve(ctx, {
      actor: A,
      claimSeq: seq,
      queue: "jobs",
      resolution: "completed",
      ticketId: id,
    }),
  );
  return { id, seq };
}

describe("retention", () => {
  test("the purge deletes a sealed ticket older than retention with its history and keeps newer and unsealed tickets", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      // The test expects this error log; keep it out of the output.
    });
    const t = setup();
    await t.run((ctx) => strictTickets.sync(ctx));
    const old = await t.run((ctx) =>
      strictTickets.open(ctx, {
        actor: REQ,
        body: "first",
        queue: "jobs",
        title: "old",
      }),
    );
    const seq = claimedSeq(
      await t.run((ctx) =>
        strictTickets.claim(ctx, { actor: A, ticketId: old }),
      ),
    );
    await t.run((ctx) =>
      strictTickets.reply(ctx, { actor: REQ, body: "ping", ticketId: old }),
    );
    await t.run((ctx) =>
      strictTickets.link(ctx, {
        actor: A,
        ref: "vip",
        refKind: "label",
        relation: "ref",
        ticketId: old,
      }),
    );
    await t.run((ctx) =>
      strictTickets.resolve(ctx, {
        actor: A,
        body: "done",
        claimSeq: seq,
        queue: "jobs",
        resolution: "completed",
        ticketId: old,
      }),
    );
    await t.run((ctx) =>
      strictTickets.close(ctx, { actor: LEAD, ticketId: old }),
    );
    expect(await strictHistory(t, old)).toBeGreaterThan(0);
    expect(await strictMessages(t, old)).toBe(3);

    await drain(t, 20 * DAY);
    const fresh = await strictResolved(t, LEAD, "fresh");
    await t.run((ctx) =>
      strictTickets.close(ctx, { actor: LEAD, ticketId: fresh.id }),
    );
    const pending = await t.run((ctx) =>
      strictTickets.open(ctx, { actor: LEAD, queue: "jobs", title: "pending" }),
    );

    await drain(t, 9 * DAY);
    expect(await t.mutation(purgeRef("strictTickets"), {})).toEqual({
      deleted: 0,
      more: false,
    });
    expect(await strictDetail(t, old)).not.toBeNull();

    await drain(t, 2 * DAY);
    const first = await t.mutation(purgeRef("strictTickets"), {});
    expect(first.more).toBe(true);
    expect(first.deleted).toBeGreaterThan(0);
    await drain(t);

    expect(await strictDetail(t, old)).toBeNull();
    expect(await strictHistory(t, old)).toBe(0);
    expect(await strictMessages(t, old)).toBe(0);
    const labels = await t.run((ctx) =>
      strictTickets.listByRef(ctx, {
        paginationOpts: { cursor: null, numItems: 10 },
        ref: "vip",
        refKind: "label",
      }),
    );
    expect(labels.page).toHaveLength(0);

    const current = await strictDetail(t, fresh.id);
    expect(current?.ticket.closedAt).toBeDefined();
    expect(await strictHistory(t, fresh.id)).toBeGreaterThan(0);
    const current2 = await strictDetail(t, pending);
    expect(current2?.ticket).toMatchObject({
      category: "unstarted",
    });
    expect(await t.mutation(purgeRef("strictTickets"), {})).toEqual({
      deleted: 0,
      more: false,
    });
  });

  test("retention counts from the seal: a ticket sealed by its timer is purged retentionMs after the seal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      // The test expects this error log; keep it out of the output.
    });
    const t = setup();
    await t.run((ctx) => strictTickets.sync(ctx));
    const { id } = await strictResolved(t, REQ, "timer sealed");
    await drain(t, 8 * DAY);
    const current = await strictDetail(t, id);
    expect(current?.ticket.closedAt).toBeDefined();

    await drain(t, 28 * DAY);
    expect(await t.mutation(purgeRef("strictTickets"), {})).toEqual({
      deleted: 0,
      more: false,
    });
    expect(await strictDetail(t, id)).not.toBeNull();

    await drain(t, 3 * DAY);
    await t.mutation(purgeRef("strictTickets"), {});
    await drain(t);
    expect(await strictDetail(t, id)).toBeNull();
  });

  test("a purge with a small batch takes several passes and removes the ticket only when its rows are gone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      // The test expects this error log; keep it out of the output.
    });
    const t = setup();
    await t.run((ctx) => strictTickets.sync(ctx));
    const id = await t.run((ctx) =>
      strictTickets.open(ctx, {
        actor: REQ,
        body: "one",
        queue: "jobs",
        title: "busy",
      }),
    );
    const seq = claimedSeq(
      await t.run((ctx) =>
        strictTickets.claim(ctx, { actor: A, ticketId: id }),
      ),
    );
    await t.run((ctx) =>
      strictTickets.reply(ctx, { actor: REQ, body: "two", ticketId: id }),
    );
    await t.run((ctx) =>
      strictTickets.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        queue: "jobs",
        resolution: "completed",
        ticketId: id,
      }),
    );
    await t.run((ctx) =>
      strictTickets.close(ctx, { actor: LEAD, ticketId: id }),
    );
    await drain(t, 31 * DAY);

    const first = await t.mutation(purgeRef("strictTickets"), { batch: 2 });
    expect(first.more).toBe(true);
    expect(await strictDetail(t, id)).not.toBeNull();
    expect(await strictMessages(t, id)).toBe(0);
    expect(await strictHistory(t, id)).toBe(2);

    await drain(t);
    expect(await strictDetail(t, id)).toBeNull();
    expect(await strictHistory(t, id)).toBe(0);
  });

  test("with retention off the purge deletes nothing, however old the sealed ticket is", async () => {
    const t = setup();
    await syncLab(t);
    const { id } = await resolvedAgent(t);
    await t.run((ctx) => lab.close(ctx, { actor: LEAD, ticketId: id }));
    await drain(t, 400 * DAY);
    expect(await t.mutation(purgeRef("tickets"), {})).toEqual({
      deleted: 0,
      more: false,
    });
    const stored = await ticketOf(t, id);
    expect(stored.closedAt).toBeDefined();
    expect(await typesOf(t, id)).toContain("resolved");
  });

  test("a ticket in a queue that never seals is never purged", async () => {
    const t = setup();
    await t.run((ctx) => keeper.sync(ctx));
    const id = await t.run((ctx) =>
      keeper.open(ctx, { actor: REQ, queue: "forever", title: "keep" }),
    );
    const seq = claimedSeq(
      await t.run((ctx) => keeper.claim(ctx, { actor: A, ticketId: id })),
    );
    await t.run((ctx) =>
      keeper.resolve(ctx, {
        actor: A,
        claimSeq: seq,
        queue: "forever",
        resolution: "completed",
        ticketId: id,
      }),
    );
    await drain(t, 100 * DAY);
    expect(await t.mutation(purgeRef("strictTickets"), {})).toEqual({
      deleted: 0,
      more: false,
    });
    const detail = await t.run((ctx) => keeper.get(ctx, { ticketId: id }));
    expect(detail?.ticket).toMatchObject({ category: "done" });
    expect(detail?.ticket.closedAt).toBeUndefined();
  });

  test("the component registers a daily purge cron on its internal purge function", () => {
    expect(PURGE_INTERVAL).toEqual({ hours: 24 });
    expect(crons.crons["tickets:purge"]).toMatchObject({
      args: [{}],
      name: "internal_mutations:purge",
      schedule: { hours: 24, type: "interval" },
    });
    expect(Object.keys(crons.crons)).toEqual(["tickets:purge"]);
  });
});
