/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";

import type {
  Party,
  ReplyResult,
  Resolution,
  RunMutationCtx,
  Scalar,
  TicketDetail,
  TicketsErrorCode,
  Visibility,
} from "../../src/client/index.js";
import {
  defineQueue,
  isTicketsError,
  SYSTEM_PARTY,
  Tickets,
} from "../../src/client/index.js";
import { deskQueue, projectQueue } from "../../src/client/presets.js";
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
  HUMAN,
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

/** Small caps so every limit is cheap to reach: 3 messages per ticket, 5 per minute, 10 characters per body. */
const chat = new Tickets(components.tickets, {
  limits: { maxBodyChars: 10, messagesPerMinute: 5 },
  onEvent: internal.internal_mutations.recordOnly,
  queues: inOrder(
    {
      humans: defineQueue(deskQueue({ policy: { maxMessages: 3 } })),
      plain: defineQueue({ policy: { leaseMs: null } }),
      solo: defineQueue({ policy: { leaseMs: null, maxMessages: 2 } }),
      talk: defineQueue({
        fields: { note: { type: "string" } },
        policy: { escalateTo: "humans", leaseMs: null, maxMessages: 3 },
      }),
    },
    ["talk", "solo", "plain", "humans"],
  ),
});

/** Small graph caps: 2 blockers per ticket, 2 dependents per blocker, a walk of 3 tickets. */
const graph = new Tickets(components.tickets, {
  limits: { maxBlocked: 2, maxBlockers: 2, maxGraphWalk: 3 },
  onEvent: internal.internal_mutations.recordOnly,
  queues: {
    g: defineQueue(projectQueue()),
    w: defineQueue({ policy: { leaseMs: null } }),
  },
});

const PAGE = { cursor: null, numItems: 100 };

function must<TValue>(value: null | TValue | undefined, what: string): TValue {
  if (value === undefined || value === null) throw new Error(`missing ${what}`);
  return value;
}

async function ready(): Promise<T> {
  const t = setup();
  await syncLab(t);
  return t;
}

async function readyWith(client: {
  sync(ctx: RunMutationCtx): Promise<unknown>;
}): Promise<T> {
  const t = setup();
  await t.run(async (ctx) => {
    await client.sync(ctx);
  });
  return t;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return await promise.catch((error: unknown) => error);
}

function retryAtOf(error: unknown): number | undefined {
  return isTicketsError(error) ? error.data.retryAt : undefined;
}

/** Resolve to true when the call worked, to false when it failed with `code`; any other failure is rethrown. */
async function allowing(
  promise: Promise<unknown>,
  code: TicketsErrorCode,
): Promise<boolean> {
  try {
    await promise;
    return true;
  } catch (error: unknown) {
    if (isTicketsError(error, code)) return false;
    throw error;
  }
}

function accepted(result: ReplyResult): {
  duplicate: boolean;
  messageId: string;
  resumed: boolean;
} {
  if (!result.ok) throw new Error(`reply refused: ${result.reason}`);
  return result;
}

async function detail(
  t: T,
  ticketId: string,
  view?: Visibility,
): Promise<TicketDetail> {
  return must(
    await t.run((ctx) => lab.get(ctx, definedProps({ ticketId, view }))),
    `ticket ${ticketId}`,
  );
}

async function history(t: T, ticketId: string) {
  const page = await t.run((ctx) =>
    lab.listTransitions(ctx, { paginationOpts: PAGE, ticketId }),
  );
  return page.page;
}

async function historyTypes(t: T, ticketId: string): Promise<string[]> {
  const rows = await history(t, ticketId);
  return rows.map((row) => row.type);
}

async function thread(t: T, ticketId: string, view?: Visibility) {
  const page = await t.run((ctx) =>
    lab.listMessages(
      ctx,
      definedProps({ paginationOpts: PAGE, ticketId, view }),
    ),
  );
  return page.page;
}

/** Hook event types for one ticket in seq order: the hooks of one batch of transitions may arrive in any order. */
async function eventTypes(t: T, ticketId: string): Promise<string[]> {
  await drain(t);
  const sent = await events(t);
  return sent
    .filter((row) => row.ticketId === ticketId)
    .sort((x, y) => x.seq - y.seq)
    .map((row) => row.type);
}

async function lastTransitionAt(t: T, ticketId: string): Promise<number> {
  const rows = await history(t, ticketId);
  return must(rows.at(-1), "last transition").at;
}

async function counter(t: T, ticketId: string): Promise<number> {
  const current = await detail(t, ticketId);
  return current.ticket.openBlockers;
}

async function openAgent(
  t: T,
  fields?: { amount: number; note?: string },
): Promise<string> {
  return await t.run((ctx) =>
    lab.open(ctx, {
      actor: REQ,
      fields: fields ?? { amount: 1 },
      queue: "agent",
      title: "job",
    }),
  );
}

async function openPeople(t: T): Promise<string> {
  return await t.run((ctx) =>
    lab.open(ctx, { actor: REQ, queue: "people", title: "approval" }),
  );
}

async function openDesk(t: T): Promise<string> {
  return await t.run((ctx) =>
    lab.open(ctx, { actor: REQ, queue: "humans", title: "question" }),
  );
}

async function openProj(
  t: T,
  title: string,
  extra: { blockedBy?: string[]; to?: "backlog" | "todo" } = {},
): Promise<string> {
  return await t.run((ctx) =>
    lab.open(ctx, { actor: LEAD, queue: "proj", title, ...extra }),
  );
}

async function openSealed(t: T): Promise<string> {
  const ticketId = await t.run((ctx) =>
    lab.open(ctx, { actor: REQ, queue: "instant", title: "sealed at once" }),
  );
  const claimSeq = await take(t, ticketId, A);
  await t.run((ctx) =>
    lab.resolve(ctx, { actor: A, claimSeq, resolution: "completed", ticketId }),
  );
  return ticketId;
}

async function take(t: T, ticketId: string, actor: Party): Promise<number> {
  const result = await t.run((ctx) => lab.claim(ctx, { actor, ticketId }));
  if (!result.ok)
    throw new Error(`claim of ${ticketId} failed: ${result.reason}`);
  return result.claimSeq;
}

/** Claim a ticket of a queue with no required result and end it with `resolution`. */
async function complete(
  t: T,
  ticketId: string,
  {
    actor = A,
    resolution = "completed",
  }: { actor?: Party; resolution?: Resolution } = {},
): Promise<void> {
  const claimSeq = await take(t, ticketId, actor);
  await t.run((ctx) =>
    lab.resolve(ctx, { actor, claimSeq, resolution, ticketId }),
  );
}

async function endBlocker(
  t: T,
  ticketId: string,
  how: "canceled" | Resolution,
): Promise<void> {
  await (how === "canceled"
    ? t.run((ctx) => lab.cancel(ctx, { actor: LEAD, ticketId, trusted: true }))
    : complete(t, ticketId, { actor: HUMAN, resolution: how }));
}

async function reopenTicket(t: T, ticketId: string): Promise<void> {
  await t.run((ctx) =>
    lab.reopen(ctx, { actor: LEAD, ticketId, trusted: true }),
  );
}

function say(
  t: T,
  ticketId: string,
  {
    actor,
    body,
    visibility,
  }: { actor: Party; body: string; visibility?: Visibility },
) {
  return t.run(async (ctx) =>
    accepted(
      await lab.reply(ctx, definedProps({ actor, body, ticketId, visibility })),
    ),
  );
}

function block(t: T, blocker: string, blocked: string): Promise<string> {
  return t.run((ctx) =>
    lab.link(ctx, {
      actor: LEAD,
      relation: "blocks",
      ticketId: blocker,
      toTicketId: blocked,
    }),
  );
}

function linkTo(
  t: T,
  ticketId: string,
  {
    relation,
    toTicketId,
  }: { relation: "duplicates" | "relates"; toTicketId: string },
): Promise<string> {
  return t.run((ctx) =>
    lab.link(ctx, { actor: LEAD, relation, ticketId, toTicketId }),
  );
}

function label(
  t: T,
  ticketId: string,
  { name, refKind = "label" }: { name: string; refKind?: string },
): Promise<string> {
  return t.run((ctx) =>
    lab.link(ctx, {
      actor: LEAD,
      ref: name,
      refKind,
      relation: "ref",
      ticketId,
    }),
  );
}

function hold(
  t: T,
  ticketId: string,
  {
    actor,
    claimSeq,
    extra = {},
  }: {
    actor: Party;
    claimSeq: number;
    extra?: { blockers?: string[]; waitingOn?: "blockers" | "external" };
  },
) {
  return t.run((ctx) => lab.hold(ctx, { actor, claimSeq, ticketId, ...extra }));
}

function askRaw(
  t: T,
  args: { actor: Party; claimSeq: number; fields: string[]; ticketId: string },
) {
  return t.run((ctx) =>
    ctx.runMutation(lab.component.mutations.requestInput, {
      ...args,
      body: "Which?",
    }),
  );
}

function replyRaw(
  t: T,
  args: {
    actor: Party;
    body: string;
    fields: Record<string, Scalar>;
    ticketId: string;
  },
) {
  return t.run((ctx) => ctx.runMutation(lab.component.mutations.reply, args));
}

describe("the thread: public and internal views", () => {
  test("get never returns an internal note by default and returns it for the internal view", async () => {
    const t = await ready();
    const id = await openAgent(t);
    await take(t, id, A);
    await say(t, id, { actor: REQ, body: "public from the requester" });
    await say(t, id, {
      actor: A,
      body: "internal: the card is expired",
      visibility: "internal",
    });
    await say(t, id, { actor: A, body: "public from the holder" });

    const publicView = await detail(t, id);
    expect(publicView.messages.map((m) => m.body)).toEqual([
      "public from the requester",
      "public from the holder",
    ]);
    expect(publicView.messages.every((m) => m.visibility === "public")).toBe(
      true,
    );

    const internalView = await detail(t, id, "internal");
    expect(internalView.messages.map((m) => [m.visibility, m.body])).toEqual([
      ["public", "public from the requester"],
      ["internal", "internal: the card is expired"],
      ["public", "public from the holder"],
    ]);
    expect(publicView.ticket.messageCount).toBe(3);
  });

  test("listMessages gives the same two views in seq order, also when paged one at a time", async () => {
    const t = await ready();
    const id = await openAgent(t);
    await take(t, id, A);
    await say(t, id, { actor: A, body: "one" });
    await say(t, id, {
      actor: B,
      body: "two internal",
      visibility: "internal",
    });
    await say(t, id, { actor: REQ, body: "three" });
    await say(t, id, {
      actor: A,
      body: "four internal",
      visibility: "internal",
    });

    const messages = await thread(t, id);
    expect(messages.map((m) => [m.seq, m.body])).toEqual([
      [1, "one"],
      [3, "three"],
    ]);
    const internal = await thread(t, id, "internal");
    expect(internal.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(internal.map((m) => m.authorRef)).toEqual([
      A.ref,
      B.ref,
      REQ.ref,
      A.ref,
    ]);

    const first = await t.run((ctx) =>
      lab.listMessages(ctx, {
        paginationOpts: { cursor: null, numItems: 1 },
        ticketId: id,
      }),
    );
    const second = await t.run((ctx) =>
      lab.listMessages(ctx, {
        paginationOpts: { cursor: first.continueCursor, numItems: 1 },
        ticketId: id,
      }),
    );
    expect([...first.page, ...second.page].map((m) => m.body)).toEqual([
      "one",
      "three",
    ]);
  });
});

describe("requestInput", () => {
  test("the holder moves a started ticket to waiting on the requester and the lease stops", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    const current = await detail(t, id);
    expect(current.leaseExpiresAt).toBeDefined();

    const asked = await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which note?",
        claimSeq,
        fields: ["note", "urgent"],
        queue: "agent",
        ticketId: id,
      }),
    );
    expect(asked).toMatchObject({
      category: "waiting",
      claimSeq,
      queue: "agent",
      state: "waiting",
    });

    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "waiting",
      state: "waiting",
      waitingOn: "requester",
    });
    expect(after.leaseExpiresAt).toBeUndefined();
    expect(after.messages.at(-1)).toMatchObject({
      authorRef: A.ref,
      body: "Which note?",
      kind: "input_request",
      requestedFields: ["note", "urgent"],
      visibility: "public",
    });

    await drain(t, 10 * MINUTE);
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "waiting",
      leaseExpiryCount: 0,
    });
  });

  test("a desk queue lands requestInput on pending and hold on on_hold, and the requester's reply returns it to open", async () => {
    const t = await ready();
    const id = await openDesk(t);
    const claimSeq = await take(t, id, A);
    const current = await detail(t, id);
    expect(current.ticket.state).toBe("open");

    const asked = await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which order?",
        claimSeq,
        queue: "humans",
        ticketId: id,
      }),
    );
    expect(asked).toMatchObject({ category: "waiting", state: "pending" });
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      state: "pending",
      waitingOn: "requester",
    });

    expect(await say(t, id, { actor: REQ, body: "Order 7" })).toMatchObject({
      resumed: true,
    });
    const current3 = await detail(t, id);
    expect(current3.ticket).toMatchObject({
      category: "started",
      state: "open",
    });

    expect(await hold(t, id, { actor: A, claimSeq })).toMatchObject({
      category: "waiting",
      state: "on_hold",
    });
    const current4 = await detail(t, id);
    expect(current4.ticket).toMatchObject({
      state: "on_hold",
      waitingOn: "external",
    });
  });

  test("requestInput names only fields the queue declares: an unknown one is UNKNOWN_FIELD and nothing changes", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);

    await expectCode(
      askRaw(t, { actor: A, claimSeq, fields: ["note", "nope"], ticketId: id }),
      "UNKNOWN_FIELD",
    );

    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      category: "started",
      messageCount: 0,
    });
    expect(after.messages).toEqual([]);
  });

  test("requestInput is refused for a non-holder with NOT_HOLDER and for a stale claimSeq with CLAIM_LOST", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const first = await take(t, id, A);
    const ask = (actor: Party, claimSeq: number) =>
      t.run((ctx) =>
        lab.requestInput(ctx, {
          actor,
          body: "Which?",
          claimSeq,
          queue: "agent",
          ticketId: id,
        }),
      );

    await expectCode(ask(B, first), "NOT_HOLDER");
    await t.run((ctx) =>
      lab.release(ctx, { actor: A, claimSeq: first, ticketId: id }),
    );
    const second = await take(t, id, A);
    expect(second).toBeGreaterThan(first);
    await expectCode(ask(A, first), "CLAIM_LOST");
    await expectCode(ask(B, second), "NOT_HOLDER");

    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      messageCount: 0,
    });
  });

  test("requestInput with the thread one message under the cap works and at the cap fails with MESSAGE_LIMIT", async () => {
    const t = await readyWith(chat);
    const openTalk = () =>
      t.run((ctx) =>
        chat.open(ctx, { actor: REQ, queue: "talk", title: "capped" }),
      );
    const claimed = async (ticketId: string) => await take(t, ticketId, A);

    const under = await openTalk();
    const underSeq = await claimed(under);
    await say(t, under, { actor: A, body: "one" });
    await say(t, under, { actor: A, body: "two" });
    const asked = await t.run((ctx) =>
      chat.requestInput(ctx, {
        actor: A,
        body: "ask",
        claimSeq: underSeq,
        fields: ["note"],
        queue: "talk",
        ticketId: under,
      }),
    );
    expect(asked.category).toBe("waiting");
    const current = await detail(t, under);
    expect(current.ticket.messageCount).toBe(3);

    await drain(t, MINUTE);
    const full = await openTalk();
    const fullSeq = await claimed(full);
    await say(t, full, { actor: A, body: "one" });
    await say(t, full, { actor: A, body: "two" });
    await say(t, full, { actor: A, body: "three" });
    await expectCode(
      t.run((ctx) =>
        chat.requestInput(ctx, {
          actor: A,
          body: "ask",
          claimSeq: fullSeq,
          queue: "talk",
          ticketId: full,
        }),
      ),
      "MESSAGE_LIMIT",
    );
    const current2 = await detail(t, full);
    expect(current2.ticket).toMatchObject({
      category: "started",
      messageCount: 3,
    });
  });
});

describe("reply from the requester", () => {
  test("a requester reply with fields patches the ticket, returns it to started and restarts the lease", async () => {
    const t = await ready();
    const id = await openAgent(t, { amount: 49, note: "keep" });
    const claimSeq = await take(t, id, A);
    const current = await detail(t, id);
    const firstLease = must(current.leaseExpiresAt, "first lease");
    await drain(t, MINUTE);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which currency?",
        claimSeq,
        fields: ["currency"],
        queue: "agent",
        ticketId: id,
      }),
    );
    await drain(t, MINUTE);

    const result = await t.run((ctx) =>
      lab.reply(ctx, {
        actor: REQ,
        body: "EUR please",
        fields: { amount: 50, currency: "EUR" },
        queue: "agent",
        ticketId: id,
      }),
    );
    expect(result).toMatchObject({ duplicate: false, ok: true, resumed: true });

    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      claimSeq,
      fields: { amount: 50, currency: "EUR", note: "keep" },
      state: "working",
    });
    expect(after.ticket.waitingOn).toBeUndefined();
    expect(after.leaseExpiresAt).toBe(
      (await lastTransitionAt(t, id)) + 5 * MINUTE,
    );
    expect(after.leaseExpiresAt).toBeGreaterThan(firstLease);
    expect(after.messages.at(-1)).toMatchObject({
      authorRef: REQ.ref,
      body: "EUR please",
      data: { amount: 50, currency: "EUR" },
    });
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "input_requested",
      "input_provided",
    ]);
    expect(await eventTypes(t, id)).toContain("input_provided");
  });

  test("after the requester answers, the old lease timer does not take the ticket and the new lease expires on its own", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await drain(t, 2 * MINUTE);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which?",
        claimSeq,
        queue: "agent",
        ticketId: id,
      }),
    );
    await say(t, id, { actor: REQ, body: "this one" });

    await drain(t, 3 * MINUTE + 1000);
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      leaseExpiryCount: 0,
    });

    await drain(t, 3 * MINUTE);
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
    });
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "input_requested",
      "input_provided",
      "lease_expired",
    ]);
  });

  test("the holder's claimSeq still works after the requester answers", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which?",
        claimSeq,
        queue: "agent",
        ticketId: id,
      }),
    );
    await say(t, id, { actor: REQ, body: "answer" });

    const done = await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "agent",
        resolution: "completed",
        result: { ok: true },
        ticketId: id,
      }),
    );
    expect(done).toMatchObject({ category: "done", state: "resolved" });
  });

  test("null in a reply clears an optional field and a required field refuses null", async () => {
    const t = await ready();
    const id = await openAgent(t, { amount: 3, note: "old" });
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Still true?",
        claimSeq,
        fields: ["note"],
        queue: "agent",
        ticketId: id,
      }),
    );

    await expectCode(
      t.run((ctx) =>
        lab.reply(ctx, {
          actor: REQ,
          body: "no amount",
          fields: { amount: null },
          queue: "agent",
          ticketId: id,
        }),
      ),
      "MISSING_FIELD",
    );
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      category: "waiting",
      fields: { amount: 3, note: "old" },
    });

    await t.run((ctx) =>
      lab.reply(ctx, {
        actor: REQ,
        body: "drop the note",
        fields: { note: null },
        queue: "agent",
        ticketId: id,
      }),
    );
    const after = await detail(t, id);
    expect(after.ticket.category).toBe("started");
    expect(after.ticket.fields).toEqual({ amount: 3 });
  });

  test("reply fields are type-checked and a refused reply writes nothing and leaves the ticket waiting", async () => {
    const t = await ready();
    const id = await openAgent(t, { amount: 3 });
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Details?",
        claimSeq,
        queue: "agent",
        ticketId: id,
      }),
    );
    const attempt = (fields: Record<string, Scalar>) =>
      replyRaw(t, { actor: REQ, body: "here", fields, ticketId: id });

    await expectCode(attempt({ amount: "lots" }), "INVALID_FIELD");
    await expectCode(attempt({ urgent: "yes" }), "INVALID_FIELD");
    await expectCode(attempt({ currency: "GBP" }), "INVALID_FIELD");
    await expectCode(attempt({ nope: 1 }), "UNKNOWN_FIELD");

    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      category: "waiting",
      fields: { amount: 3 },
      messageCount: 1,
      waitingOn: "requester",
    });
    expect(after.messages.map((m) => m.kind)).toEqual(["input_request"]);
  });
});

describe("replies that only add a message", () => {
  test("a reply by someone else while the ticket waits on the requester adds a message and resumes nothing", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which?",
        claimSeq,
        queue: "agent",
        ticketId: id,
      }),
    );

    expect(
      await say(t, id, { actor: B, body: "I can see it too" }),
    ).toMatchObject({
      duplicate: false,
      resumed: false,
    });
    expect(await say(t, id, { actor: A, body: "still waiting" })).toMatchObject(
      {
        resumed: false,
      },
    );
    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      category: "waiting",
      messageCount: 3,
      waitingOn: "requester",
    });
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "input_requested",
    ]);
  });

  test("supplying fields as anyone but the requester answering is FIELDS_NOT_ACCEPTED and writes nothing", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which?",
        claimSeq,
        queue: "agent",
        ticketId: id,
      }),
    );

    await expectCode(
      t.run((ctx) =>
        lab.reply(ctx, {
          actor: B,
          body: "I know",
          fields: { note: "from B" },
          queue: "agent",
          ticketId: id,
        }),
      ),
      "FIELDS_NOT_ACCEPTED",
    );
    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      category: "waiting",
      fields: { amount: 1 },
      messageCount: 1,
      waitingOn: "requester",
    });

    const running = await openAgent(t);
    await take(t, running, A);
    await expectCode(
      t.run((ctx) =>
        lab.reply(ctx, {
          actor: REQ,
          body: "not waiting",
          fields: { note: "late" },
          queue: "agent",
          ticketId: running,
        }),
      ),
      "FIELDS_NOT_ACCEPTED",
    );
    const untouched = await detail(t, running);
    expect(untouched.ticket).toMatchObject({
      category: "started",
      fields: { amount: 1 },
      messageCount: 0,
    });
  });

  test("the requester replying when the ticket is not waiting on them only adds a message", async () => {
    const t = await ready();
    const id = await openPeople(t);
    expect(
      await say(t, id, { actor: REQ, body: "while unstarted" }),
    ).toMatchObject({
      resumed: false,
    });
    const current = await detail(t, id);
    expect(current.ticket.category).toBe("unstarted");

    const claimSeq = await take(t, id, A);
    expect(
      await say(t, id, { actor: REQ, body: "while started" }),
    ).toMatchObject({
      resumed: false,
    });
    const current2 = await detail(t, id);
    expect(current2.ticket.category).toBe("started");

    await hold(t, id, { actor: A, claimSeq });
    expect(
      await say(t, id, {
        actor: REQ,
        body: "while waiting on something outside",
      }),
    ).toMatchObject({ resumed: false });
    const current3 = await detail(t, id);
    expect(current3.ticket).toMatchObject({
      category: "waiting",
      waitingOn: "external",
    });

    await expectCode(
      replyRaw(t, {
        actor: REQ,
        body: "with fields",
        fields: { note: "x" },
        ticketId: id,
      }),
      "FIELDS_NOT_ACCEPTED",
    );
  });

  test("the requester replying while the ticket waits on blockers only adds a message", async () => {
    const t = await ready();
    const blocker = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    await hold(t, id, { actor: A, claimSeq, extra: { blockers: [blocker] } });

    expect(await say(t, id, { actor: REQ, body: "any news?" })).toMatchObject({
      resumed: false,
    });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      category: "waiting",
      openBlockers: 1,
      waitingOn: "blockers",
    });
  });

  test("a reply on a resolved ticket that is not sealed adds a message and does not reopen it", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "agent",
        resolution: "completed",
        result: { ok: true },
        ticketId: id,
      }),
    );

    expect(await say(t, id, { actor: REQ, body: "thank you" })).toMatchObject({
      duplicate: false,
      resumed: false,
    });
    const after = await detail(t, id);
    expect(after.ticket).toMatchObject({
      category: "done",
      messageCount: 1,
      resolution: "completed",
    });
    expect(after.ticket.closedAt).toBeUndefined();
    expect(after.messages.map((m) => m.body)).toEqual(["thank you"]);
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "resolved",
    ]);
    await expectCode(
      replyRaw(t, {
        actor: REQ,
        body: "and more",
        fields: { note: "x" },
        ticketId: id,
      }),
      "FIELDS_NOT_ACCEPTED",
    );
  });

  test("a reply on a sealed ticket is SEALED", async () => {
    const t = await ready();
    const id = await openSealed(t);
    const current = await detail(t, id);
    expect(current.ticket.closedAt).toBeDefined();

    await expectCode(
      t.run((ctx) =>
        lab.reply(ctx, { actor: REQ, body: "too late", ticketId: id }),
      ),
      "SEALED",
    );
    const current2 = await detail(t, id);
    expect(current2.ticket.messageCount).toBe(0);
  });
});

describe("reply idempotency", () => {
  test("a repeated idempotency key returns the first message with duplicate true and writes nothing", async () => {
    const t = await ready();
    const id = await openAgent(t);
    await take(t, id, A);
    const send = () =>
      t.run(async (ctx) =>
        accepted(
          await lab.reply(ctx, {
            actor: A,
            body: "once",
            idempotencyKey: "k1",
            ticketId: id,
          }),
        ),
      );

    const first = await send();
    const rows = await history(t, id);
    const before = rows.length;
    const second = await send();

    expect(first.duplicate).toBe(false);
    expect(second).toEqual({
      duplicate: true,
      messageId: first.messageId,
      ok: true,
      resumed: false,
    });
    const messages = await thread(t, id);
    expect(messages.map((m) => m.body)).toEqual(["once"]);
    const current = await detail(t, id);
    expect(current.ticket.messageCount).toBe(1);
    const rows2 = await history(t, id);
    expect(rows2.length).toBe(before);
  });

  test("repeating the answering reply does not resume or write a second time", async () => {
    const t = await ready();
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "Which?",
        claimSeq,
        fields: ["note"],
        queue: "agent",
        ticketId: id,
      }),
    );
    const answer = () =>
      t.run(async (ctx) =>
        accepted(
          await lab.reply(ctx, {
            actor: REQ,
            body: "this",
            fields: { note: "n" },
            idempotencyKey: "ans",
            queue: "agent",
            ticketId: id,
          }),
        ),
      );

    const first = await answer();
    const second = await answer();

    expect(first).toMatchObject({ duplicate: false, resumed: true });
    expect(second).toEqual({
      duplicate: true,
      messageId: first.messageId,
      ok: true,
      resumed: false,
    });
    const types = await historyTypes(t, id);
    expect(types.filter((type) => type === "input_provided")).toHaveLength(1);
    const current = await detail(t, id);
    expect(current.ticket.messageCount).toBe(2);
  });
});

describe("message cap, rate limit and body size", () => {
  test("at maxMessages the reply returns MESSAGE_LIMIT and escalates, and a second refused reply does not escalate again", async () => {
    const t = await readyWith(chat);
    const id = await t.run((ctx) =>
      chat.open(ctx, { actor: REQ, queue: "talk", title: "chatty" }),
    );
    await say(t, id, { actor: A, body: "one" });
    await say(t, id, { actor: A, body: "two" });
    await say(t, id, { actor: A, body: "three" });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      messageCount: 3,
      queue: "talk",
    });

    const refused = await t.run((ctx) =>
      chat.reply(ctx, { actor: A, body: "four", ticketId: id }),
    );
    expect(refused).toEqual({
      escalated: true,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });

    const escalated = await detail(t, id);
    expect(escalated.ticket).toMatchObject({
      category: "unstarted",
      messageCount: 3,
      priority: 1,
      queue: "humans",
      state: "new",
    });
    expect(escalated.ticket.escalatedAt).toBeDefined();
    expect(escalated.messages.map((m) => m.body)).toEqual([
      "one",
      "two",
      "three",
    ]);
    const trail = await history(t, id);
    expect(trail.at(-1)).toMatchObject({
      actorRef: SYSTEM_PARTY.ref,
      fromQueue: "talk",
      reason: "message limit of 3 reached",
      toQueue: "humans",
      type: "escalated",
    });

    const again = await t.run((ctx) =>
      chat.reply(ctx, { actor: B, body: "five", ticketId: id }),
    );
    expect(again).toEqual({
      escalated: false,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "escalated",
      "guardrail_tripped",
    ]);
    const current2 = await detail(t, id);
    expect(current2.ticket.priority).toBe(1);
    expect(await eventTypes(t, id)).toEqual([
      "opened",
      "escalated",
      "guardrail_tripped",
    ]);
  });

  test("a queue with no escalation target refuses the reply at the cap and the ticket stays put", async () => {
    const t = await readyWith(chat);
    const id = await t.run((ctx) =>
      chat.open(ctx, { actor: REQ, queue: "solo", title: "no escape" }),
    );
    expect(await say(t, id, { actor: A, body: "one" })).toMatchObject({
      resumed: false,
    });
    expect(await say(t, id, { actor: A, body: "two" })).toMatchObject({
      resumed: false,
    });

    const refused = await t.run((ctx) =>
      chat.reply(ctx, { actor: A, body: "three", ticketId: id }),
    );
    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      category: "unstarted",
      messageCount: 2,
      queue: "solo",
    });
    expect(await historyTypes(t, id)).toEqual(["opened", "guardrail_tripped"]);
  });

  test("a refused reply on a resolved ticket does not escalate it", async () => {
    const t = await readyWith(chat);
    const id = await t.run((ctx) =>
      chat.open(ctx, { actor: REQ, queue: "talk", title: "done and capped" }),
    );
    const claimSeq = await take(t, id, A);
    await say(t, id, { actor: A, body: "one" });
    await say(t, id, { actor: A, body: "two" });
    await say(t, id, { actor: A, body: "three" });
    await t.run((ctx) =>
      chat.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "talk",
        resolution: "completed",
        ticketId: id,
      }),
    );

    const refused = await t.run((ctx) =>
      chat.reply(ctx, { actor: REQ, body: "thanks", ticketId: id }),
    );
    expect(refused).toEqual({
      escalated: false,
      ok: false,
      reason: "MESSAGE_LIMIT",
    });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      category: "done",
      queue: "talk",
    });
  });

  test("a party over messagesPerMinute gets RATE_LIMITED with a retry time, others are not affected and the limit refills", async () => {
    const t = await readyWith(chat);
    const id = await t.run((ctx) =>
      chat.open(ctx, { actor: REQ, queue: "plain", title: "rate" }),
    );
    for (const body of ["m1", "m2", "m3", "m4", "m5"])
      await say(t, id, { actor: A, body });

    const error = await caught(say(t, id, { actor: A, body: "m6" }));
    expect(isTicketsError(error, "RATE_LIMITED")).toBe(true);
    expect(retryAtOf(error)).toBeGreaterThan(Date.now());
    expect(retryAtOf(error)).toBeLessThanOrEqual(Date.now() + MINUTE);
    const current = await detail(t, id);
    expect(current.ticket.messageCount).toBe(5);

    expect(await say(t, id, { actor: B, body: "from b" })).toMatchObject({
      duplicate: false,
    });

    await drain(t, MINUTE);
    expect(await say(t, id, { actor: A, body: "m7" })).toMatchObject({
      duplicate: false,
    });
  });

  test("a retried idempotent reply at the rate limit returns the first message instead of RATE_LIMITED", async () => {
    const t = await readyWith(chat);
    const id = await t.run((ctx) =>
      chat.open(ctx, { actor: REQ, queue: "plain", title: "retry" }),
    );
    const keyed = () =>
      t.run(async (ctx) =>
        accepted(
          await chat.reply(ctx, {
            actor: A,
            body: "last",
            idempotencyKey: "last",
            ticketId: id,
          }),
        ),
      );
    for (const body of ["m1", "m2", "m3", "m4"])
      await say(t, id, { actor: A, body });
    const first = await keyed();

    await expectCode(say(t, id, { actor: A, body: "m6" }), "RATE_LIMITED");
    expect(await keyed()).toEqual({
      duplicate: true,
      messageId: first.messageId,
      ok: true,
      resumed: false,
    });
  });

  test("a reply body at maxBodyChars is accepted and one character more is TOO_LONG", async () => {
    const t = await readyWith(chat);
    const id = await t.run((ctx) =>
      chat.open(ctx, { actor: REQ, queue: "plain", title: "long" }),
    );
    const claimSeq = await take(t, id, A);

    await say(t, id, { actor: A, body: "x".repeat(10) });
    await expectCode(
      say(t, id, { actor: A, body: "x".repeat(11) }),
      "TOO_LONG",
    );
    await expectCode(
      t.run((ctx) =>
        chat.requestInput(ctx, {
          actor: A,
          body: "y".repeat(11),
          claimSeq,
          queue: "plain",
          ticketId: id,
        }),
      ),
      "TOO_LONG",
    );
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      category: "started",
      messageCount: 1,
    });

    const asked = await t.run((ctx) =>
      chat.requestInput(ctx, {
        actor: A,
        body: "y".repeat(10),
        claimSeq,
        queue: "plain",
        ticketId: id,
      }),
    );
    expect(asked.category).toBe("waiting");
  });
});

describe("blockers: counter, claim-next and events", () => {
  test("claim-next skips a ticket with three blockers until the third completes, and a direct claim gets BLOCKED", async () => {
    const t = await ready();
    const b1 = await openProj(t, "b1");
    const b2 = await openProj(t, "b2");
    const b3 = await openProj(t, "b3");
    const dependent = await openProj(t, "dependent", {
      blockedBy: [b1, b2, b3],
    });
    const free = await openProj(t, "free");
    const current = await detail(t, dependent);
    expect(current.ticket).toMatchObject({
      category: "unstarted",
      openBlockers: 3,
    });

    const s1 = await take(t, b1, A);
    const s2 = await take(t, b2, B);
    const s3 = await take(t, b3, C);
    const next = () =>
      t.run((ctx) => lab.claim(ctx, { actor: HUMAN, queue: "proj" }));
    const direct = () =>
      t.run((ctx) => lab.claim(ctx, { actor: HUMAN, ticketId: dependent }));

    expect(await next()).toMatchObject({ ok: true, ticketId: free });
    expect(await next()).toEqual({ ok: false, reason: "EMPTY" });
    expect(await direct()).toEqual({
      ok: false,
      reason: "BLOCKED",
      ticketId: dependent,
    });

    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq: s1,
        resolution: "completed",
        ticketId: b1,
      }),
    );
    expect(await counter(t, dependent)).toBe(2);
    expect(await next()).toEqual({ ok: false, reason: "EMPTY" });

    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: B,
        claimSeq: s2,
        resolution: "completed",
        ticketId: b2,
      }),
    );
    expect(await counter(t, dependent)).toBe(1);
    expect(await next()).toEqual({ ok: false, reason: "EMPTY" });
    expect(await direct()).toEqual({
      ok: false,
      reason: "BLOCKED",
      ticketId: dependent,
    });
    expect(await eventTypes(t, dependent)).toEqual(["opened"]);

    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: C,
        claimSeq: s3,
        resolution: "completed",
        ticketId: b3,
      }),
    );
    const current2 = await detail(t, dependent);
    expect(current2.ticket).toMatchObject({
      category: "unstarted",
      openBlockers: 0,
    });
    expect(await next()).toMatchObject({ ok: true, ticketId: dependent });
  });

  test("the unblocked event fires once, at zero, for a dependent nobody holds", async () => {
    const t = await ready();
    const b1 = await openProj(t, "b1");
    const b2 = await openProj(t, "b2");
    const dependent = await openProj(t, "dependent", { blockedBy: [b1, b2] });

    await complete(t, b1);
    expect(await eventTypes(t, dependent)).toEqual(["opened"]);
    await complete(t, b2);

    expect(await eventTypes(t, dependent)).toEqual(["opened", "unblocked"]);
    const sent = await events(t);
    const unblocked = sent.find(
      (row) => row.ticketId === dependent && row.type === "unblocked",
    );
    expect(unblocked).toMatchObject({
      actorRef: SYSTEM_PARTY.ref,
      blocked: false,
      category: "unstarted",
    });
    expect(await historyTypes(t, dependent)).toEqual(["opened", "unblocked"]);
  });

  test("a dependent in the backlog gets unblocked at zero and stays in the backlog", async () => {
    const t = await ready();
    const blocker = await openProj(t, "blocker");
    const dependent = await openProj(t, "planned", {
      blockedBy: [blocker],
      to: "backlog",
    });
    const current = await detail(t, dependent);
    expect(current.ticket).toMatchObject({
      category: "backlog",
      openBlockers: 1,
    });

    await complete(t, blocker);

    const current2 = await detail(t, dependent);
    expect(current2.ticket).toMatchObject({
      category: "backlog",
      openBlockers: 0,
      state: "backlog",
    });
    expect(await eventTypes(t, dependent)).toEqual(["opened", "unblocked"]);
  });

  test("open with blockedBy counts only blockers that are not completed yet and ignores repeats", async () => {
    const t = await ready();
    const finished = await openProj(t, "finished");
    const pending = await openProj(t, "pending");
    await complete(t, finished);

    const dependent = await openProj(t, "dependent", {
      blockedBy: [finished, pending, pending],
    });
    const view = await detail(t, dependent);
    expect(view.ticket.openBlockers).toBe(1);
    expect(view.blockers.map((b) => [b.ticketId, b.completed]).sort()).toEqual(
      [
        [finished, true],
        [pending, false],
      ].sort(),
    );
    await drain(t);
    const sent = await events(t);
    expect(
      sent.find((row) => row.ticketId === dependent && row.type === "opened"),
    ).toMatchObject({ blocked: true });

    const clear = await openProj(t, "clear", { blockedBy: [finished] });
    expect(await counter(t, clear)).toBe(0);
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: HUMAN, ticketId: clear })),
    ).toMatchObject({ ok: true });
  });

  test("a blocker linked to a started ticket raises its counter without stopping its work", async () => {
    const t = await ready();
    const worker = await openProj(t, "worker");
    const blocker = await openProj(t, "late blocker");
    const claimSeq = await take(t, worker, A);

    await block(t, blocker, worker);
    const current = await detail(t, worker);
    expect(current.ticket).toMatchObject({
      category: "started",
      openBlockers: 1,
    });
    expect(
      await t.run((ctx) =>
        lab.move(ctx, {
          actor: A,
          claimSeq,
          ticketId: worker,
          to: "in_review",
        }),
      ),
    ).toMatchObject({ state: "in_review" });

    await complete(t, blocker, { actor: HUMAN });
    const current2 = await detail(t, worker);
    expect(current2.ticket).toMatchObject({
      category: "started",
      openBlockers: 0,
      state: "in_review",
    });
  });

  test("get returns each blocker with its state and completed flag, and the links of each ticket", async () => {
    const t = await ready();
    const finished = await openProj(t, "finished");
    const pending = await openProj(t, "pending");
    const canceled = await openProj(t, "canceled");
    const failed = await openProj(t, "failed");
    const dependent = await openProj(t, "dependent", {
      blockedBy: [finished, pending, canceled, failed],
    });
    await label(t, dependent, { name: "bug" });
    await complete(t, finished);
    await endBlocker(t, canceled, "canceled");
    await endBlocker(t, failed, "failed");

    const view = await detail(t, dependent);
    const flags = (ticketId: string) =>
      view.blockers.find((b) => b.ticketId === ticketId);
    expect(flags(finished)).toMatchObject({
      category: "done",
      completed: true,
      resolution: "completed",
    });
    expect(flags(pending)).toMatchObject({
      category: "unstarted",
      completed: false,
    });
    expect(flags(canceled)).toMatchObject({
      category: "canceled",
      completed: false,
    });
    expect(flags(failed)).toMatchObject({
      category: "done",
      completed: false,
      resolution: "failed",
    });
    expect(view.blockers).toHaveLength(4);
    expect(view.ticket.openBlockers).toBe(3);
    expect(view.links.map((l) => [l.relation, l.refKind, l.ref])).toEqual([
      ["ref", "label", "bug"],
    ]);

    const current = await detail(t, finished);
    const outgoing = current.links;
    expect(outgoing).toMatchObject([
      {
        createdByRef: LEAD.ref,
        relation: "blocks",
        ticketId: finished,
        toTicketId: dependent,
      },
    ]);
    expect(flags(finished)?.linkId).toBe(outgoing.at(0)?.linkId);
  });
});

describe("blockers that end without completing", () => {
  test.each(["canceled", "failed", "rejected"] as const)(
    "a blocker that ends as %s clears nothing, tells the dependent with blocker_failed and keeps it blocked",
    async (how) => {
      const t = await ready();
      const blocker = await openProj(t, "blocker");
      const dependent = await openProj(t, "dependent", {
        blockedBy: [blocker],
      });

      await endBlocker(t, blocker, how);

      const current = await detail(t, dependent);
      expect(current.ticket).toMatchObject({
        category: "unstarted",
        openBlockers: 1,
      });
      expect(
        await t.run((ctx) =>
          lab.claim(ctx, { actor: HUMAN, ticketId: dependent }),
        ),
      ).toEqual({ ok: false, reason: "BLOCKED", ticketId: dependent });
      expect(
        await t.run((ctx) => lab.claim(ctx, { actor: HUMAN, queue: "proj" })),
      ).toEqual({ ok: false, reason: "EMPTY" });
      const trail = await history(t, dependent);
      expect(trail.map((row) => row.type)).toEqual([
        "opened",
        "blocker_failed",
      ]);
      expect(trail.at(-1)?.reason).toBe(`blocker ${blocker} ended as ${how}`);
      expect(trail.at(-1)?.actorRef).toBe(SYSTEM_PARTY.ref);
      expect(await eventTypes(t, dependent)).toEqual([
        "opened",
        "blocker_failed",
      ]);
    },
  );

  test("a dependent whose blocker failed becomes claimable again once the blocker is reopened and completed", async () => {
    const t = await ready();
    const blocker = await openProj(t, "blocker");
    const dependent = await openProj(t, "dependent", { blockedBy: [blocker] });
    await endBlocker(t, blocker, "canceled");

    await reopenTicket(t, blocker);
    expect(await counter(t, dependent)).toBe(1);
    await complete(t, blocker, { actor: HUMAN });

    const current = await detail(t, dependent);
    expect(current.ticket.openBlockers).toBe(0);
    expect(await historyTypes(t, dependent)).toEqual([
      "opened",
      "blocker_failed",
      "unblocked",
    ]);
    expect(
      await t.run((ctx) =>
        lab.claim(ctx, { actor: HUMAN, ticketId: dependent }),
      ),
    ).toMatchObject({ ok: true });
  });

  test("a dependent whose blocker was canceled becomes claimable again once the link is removed", async () => {
    const t = await ready();
    const blocker = await openProj(t, "blocker");
    const dependent = await openProj(t, "dependent", { blockedBy: [blocker] });
    await endBlocker(t, blocker, "canceled");
    const current = await detail(t, dependent);
    const linkId = must(current.blockers.at(0), "blocker link").linkId;

    await t.run((ctx) => lab.unlink(ctx, { linkId }));

    const current2 = await detail(t, dependent);
    expect(current2.ticket.openBlockers).toBe(0);
    expect(await historyTypes(t, dependent)).toEqual([
      "opened",
      "blocker_failed",
      "unblocked",
    ]);
    expect(
      await t.run((ctx) =>
        lab.claim(ctx, { actor: HUMAN, ticketId: dependent }),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe("a held dependent waiting on blockers", () => {
  test("resumes by itself when the last blocker completes, back to started with a restarted lease", async () => {
    const t = await ready();
    const blocker = await openPeople(t);
    const id = await openAgent(t);
    const claimSeq = await take(t, id, A);
    await hold(t, id, { actor: A, claimSeq, extra: { blockers: [blocker] } });

    const held = await detail(t, id);
    expect(held.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "waiting",
      openBlockers: 1,
      waitingOn: "blockers",
    });
    expect(held.leaseExpiresAt).toBeUndefined();

    await drain(t, 2 * MINUTE);
    await complete(t, blocker, { actor: HUMAN });

    const resumed = await detail(t, id);
    expect(resumed.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      claimSeq,
      openBlockers: 0,
      state: "working",
    });
    expect(resumed.ticket.waitingOn).toBeUndefined();
    expect(resumed.leaseExpiresAt).toBe(
      (await lastTransitionAt(t, id)) + 5 * MINUTE,
    );
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "held",
      "resumed",
    ]);
    expect(await eventTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "held",
      "resumed",
    ]);

    const done = await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "agent",
        resolution: "completed",
        result: { ok: true },
        ticketId: id,
      }),
    );
    expect(done.category).toBe("done");
  });

  test("stays waiting while any blocker is still open", async () => {
    const t = await ready();
    const first = await openPeople(t);
    const second = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    await hold(t, id, {
      actor: A,
      claimSeq,
      extra: { blockers: [first, second] },
    });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      category: "waiting",
      openBlockers: 2,
      waitingOn: "blockers",
    });

    await complete(t, first, { actor: HUMAN });
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      category: "waiting",
      openBlockers: 1,
    });
    await complete(t, second, { actor: HUMAN });
    const current3 = await detail(t, id);
    expect(current3.ticket).toMatchObject({
      category: "started",
      openBlockers: 0,
    });
  });

  test.each(["canceled", "failed", "rejected"] as const)(
    "resumes at once with blocker_failed when its blocker ends as %s, and still counts that blocker as open",
    async (how) => {
      const t = await ready();
      const blocker = await openPeople(t);
      const id = await openAgent(t);
      const claimSeq = await take(t, id, A);
      await hold(t, id, { actor: A, claimSeq, extra: { blockers: [blocker] } });

      await endBlocker(t, blocker, how);

      const after = await detail(t, id);
      expect(after.ticket).toMatchObject({
        assigneeRef: A.ref,
        category: "started",
        claimSeq,
        openBlockers: 1,
        state: "working",
      });
      expect(after.ticket.waitingOn).toBeUndefined();
      expect(after.leaseExpiresAt).toBe(
        (await lastTransitionAt(t, id)) + 5 * MINUTE,
      );
      expect(await historyTypes(t, id)).toEqual([
        "opened",
        "claimed",
        "held",
        "blocker_failed",
        "resumed",
      ]);
      expect(await eventTypes(t, id)).toEqual([
        "opened",
        "claimed",
        "held",
        "blocker_failed",
        "resumed",
      ]);
    },
  );

  test("resumes when the last open blocker link is removed", async () => {
    const t = await ready();
    const blocker = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    await hold(t, id, { actor: A, claimSeq, extra: { blockers: [blocker] } });
    const current = await detail(t, id);
    const linkId = must(current.blockers.at(0), "blocker link").linkId;

    await t.run((ctx) => lab.unlink(ctx, { linkId }));

    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      category: "started",
      openBlockers: 0,
    });
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "held",
      "resumed",
    ]);
  });
});

describe("hold", () => {
  test("hold with blockers adds the links and waits on them", async () => {
    const t = await ready();
    const first = await openPeople(t);
    const second = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);

    const held = await t.run((ctx) =>
      lab.hold(ctx, {
        actor: A,
        blockers: [first, second],
        claimSeq,
        reason: "needs two approvals",
        ticketId: id,
      }),
    );

    expect(held).toMatchObject({
      category: "waiting",
      claimSeq,
      queue: "people",
      state: "waiting",
    });
    const view = await detail(t, id);
    expect(view.ticket).toMatchObject({
      assigneeRef: A.ref,
      openBlockers: 2,
      waitingOn: "blockers",
    });
    expect(view.blockers.map((b) => b.ticketId).sort()).toEqual(
      [first, second].sort(),
    );
    const rows = await history(t, id);
    expect(rows.at(-1)).toMatchObject({
      reason: "needs two approvals",
      toState: "waiting",
      type: "held",
    });
  });

  test("hold in a desk queue lands on on_hold when it waits on blockers", async () => {
    const t = await ready();
    const blocker = await openPeople(t);
    const id = await openDesk(t);
    const claimSeq = await take(t, id, A);

    expect(
      await hold(t, id, { actor: A, claimSeq, extra: { blockers: [blocker] } }),
    ).toMatchObject({ category: "waiting", state: "on_hold" });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      openBlockers: 1,
      waitingOn: "blockers",
    });
  });

  test("hold counts a blocker once when it is listed twice or is already linked", async () => {
    const t = await ready();
    const linked = await openPeople(t);
    const fresh = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    await block(t, linked, id);
    expect(await counter(t, id)).toBe(1);

    await hold(t, id, {
      actor: A,
      claimSeq,
      extra: { blockers: [linked, fresh, fresh] },
    });

    const view = await detail(t, id);
    expect(view.ticket.openBlockers).toBe(2);
    expect(view.blockers).toHaveLength(2);
  });

  test("hold with only completed blockers is NOT_BLOCKED and changes nothing", async () => {
    const t = await ready();
    const finished = await openPeople(t);
    await complete(t, finished, { actor: HUMAN });
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);

    await expectCode(
      hold(t, id, { actor: A, claimSeq, extra: { blockers: [finished] } }),
      "NOT_BLOCKED",
    );
    await expectCode(
      hold(t, id, { actor: A, claimSeq, extra: { waitingOn: "blockers" } }),
      "NOT_BLOCKED",
    );

    const view = await detail(t, id);
    expect(view.ticket).toMatchObject({ category: "started", openBlockers: 0 });
    expect(view.blockers).toEqual([]);
  });

  test("hold with a completed and an open blocker waits on the open one only", async () => {
    const t = await ready();
    const finished = await openPeople(t);
    await complete(t, finished, { actor: HUMAN });
    const open = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);

    await hold(t, id, {
      actor: A,
      claimSeq,
      extra: { blockers: [finished, open] },
    });

    const view = await detail(t, id);
    expect(view.ticket).toMatchObject({
      category: "waiting",
      openBlockers: 1,
      waitingOn: "blockers",
    });
    expect(view.blockers.find((b) => b.ticketId === finished)?.completed).toBe(
      true,
    );
  });

  test("hold with waitingOn blockers waits on blockers that are already linked, and resumes when they complete", async () => {
    const t = await ready();
    const blocker = await openPeople(t);
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    await block(t, blocker, id);

    const held = await hold(t, id, {
      actor: A,
      claimSeq,
      extra: { waitingOn: "blockers" },
    });

    expect(held).toMatchObject({ category: "waiting" });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      openBlockers: 1,
      waitingOn: "blockers",
    });
    await complete(t, blocker, { actor: HUMAN });
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      category: "started",
      openBlockers: 0,
    });
  });

  test("hold without blockers waits on something outside until the holder resumes", async () => {
    const t = await ready();
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);

    expect(await hold(t, id, { actor: A, claimSeq })).toMatchObject({
      category: "waiting",
      state: "waiting",
    });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({
      assigneeRef: A.ref,
      openBlockers: 0,
      waitingOn: "external",
    });

    await drain(t, 2 * DAY);
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "waiting",
      waitingOn: "external",
    });

    const resumed = await t.run((ctx) =>
      lab.resume(ctx, { actor: A, claimSeq, ticketId: id }),
    );
    expect(resumed).toMatchObject({ category: "started", state: "working" });
    expect(await historyTypes(t, id)).toEqual([
      "opened",
      "claimed",
      "held",
      "resumed",
    ]);
  });

  test("hold without blockers can be resumed by a trusted host call", async () => {
    const t = await ready();
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    await hold(t, id, { actor: A, claimSeq });

    const resumed = await t.run((ctx) =>
      lab.resume(ctx, { actor: LEAD, ticketId: id, trusted: true }),
    );

    expect(resumed).toMatchObject({ category: "started", claimSeq });
    const current = await detail(t, id);
    expect(current.ticket).toMatchObject({ assigneeRef: A.ref });
    const rows = await history(t, id);
    expect(rows.at(-1)).toMatchObject({
      actorRef: LEAD.ref,
      type: "resumed",
    });
  });

  test("hold and resume are refused for a non-holder and a stale claimSeq, and resume needs a claimSeq unless trusted", async () => {
    const t = await ready();
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);

    await expectCode(hold(t, id, { actor: B, claimSeq }), "NOT_HOLDER");
    await expectCode(
      hold(t, id, { actor: A, claimSeq: claimSeq - 1 }),
      "CLAIM_LOST",
    );
    const current = await detail(t, id);
    expect(current.ticket.category).toBe("started");

    await hold(t, id, { actor: A, claimSeq });
    await expectCode(
      t.run((ctx) => lab.resume(ctx, { actor: B, claimSeq, ticketId: id })),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        lab.resume(ctx, { actor: A, claimSeq: claimSeq - 1, ticketId: id }),
      ),
      "CLAIM_LOST",
    );
    await expectCode(
      t.run((ctx) => lab.resume(ctx, { actor: A, ticketId: id })),
      "INVALID_ARGUMENT",
    );
    const current2 = await detail(t, id);
    expect(current2.ticket).toMatchObject({
      category: "waiting",
      waitingOn: "external",
    });
  });

  test("hold on a ticket that is not started is INVALID_MOVE", async () => {
    const t = await ready();
    const id = await openPeople(t);

    await expectCode(hold(t, id, { actor: A, claimSeq: 0 }), "INVALID_MOVE");
  });
});

describe("the cycle check", () => {
  test("a direct cycle is refused with CYCLE and nothing is written", async () => {
    const t = await ready();
    const a = await openProj(t, "a");
    const b = await openProj(t, "b");
    await block(t, a, b);

    await expectCode(block(t, b, a), "CYCLE");

    const current = await detail(t, a);
    expect(current.blockers).toEqual([]);
    expect(await counter(t, a)).toBe(0);
    expect(await counter(t, b)).toBe(1);
  });

  test("a ticket cannot block itself through link", async () => {
    const t = await ready();
    const a = await openProj(t, "a");

    await expectCode(block(t, a, a), "CYCLE");

    const current = await detail(t, a);
    expect(current.links).toEqual([]);
    expect(await counter(t, a)).toBe(0);
  });

  test("a longer chain refuses the link that closes it, and a diamond that does not close it is allowed", async () => {
    const t = await ready();
    const a = await openProj(t, "a");
    const b = await openProj(t, "b");
    const c = await openProj(t, "c");
    const d = await openProj(t, "d");
    await block(t, a, b);
    await block(t, b, c);
    await block(t, c, d);

    await expectCode(block(t, d, a), "CYCLE");
    await expectCode(block(t, d, b), "CYCLE");
    await expectCode(block(t, c, a), "CYCLE");
    expect(await counter(t, a)).toBe(0);

    await block(t, a, d);
    expect(await counter(t, d)).toBe(2);
  });

  test("hold with a blocker that is itself waiting on the holder is CYCLE", async () => {
    const t = await ready();
    const id = await openPeople(t);
    const claimSeq = await take(t, id, A);
    const downstream = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        blockedBy: [id],
        queue: "people",
        title: "downstream",
      }),
    );

    await expectCode(
      hold(t, id, { actor: A, claimSeq, extra: { blockers: [downstream] } }),
      "CYCLE",
    );

    const view = await detail(t, id);
    expect(view.ticket).toMatchObject({ category: "started", openBlockers: 0 });
    expect(view.blockers).toEqual([]);
  });
});

const openG = (t: T, title: string, blockedBy?: string[]) =>
  t.run((ctx) =>
    graph.open(
      ctx,
      definedProps({ actor: LEAD, blockedBy, queue: "g", title }),
    ),
  );

const ticketCount = async (t: T) => {
  const page = await t.run((ctx) =>
    lab.list(ctx, {
      filter: { by: "queue", queue: "g" },
      paginationOpts: PAGE,
    }),
  );
  return page.page.length;
};

describe("blocker caps with small limits", () => {
  test("a ticket may have maxBlockers blockers and one more is TOO_MANY_BLOCKERS, through link and through open", async () => {
    const t = await readyWith(graph);
    const b1 = await openG(t, "b1");
    const b2 = await openG(t, "b2");
    const b3 = await openG(t, "b3");

    const atLimit = await openG(t, "at the limit", [b1, b2]);
    expect(await counter(t, atLimit)).toBe(2);

    await expectCode(block(t, b3, atLimit), "TOO_MANY_BLOCKERS");
    const current = await detail(t, atLimit);
    expect(current.blockers).toHaveLength(2);
    expect(await counter(t, atLimit)).toBe(2);

    const before = await ticketCount(t);
    await expectCode(openG(t, "one past", [b1, b2, b3]), "TOO_MANY_BLOCKERS");
    expect(await ticketCount(t)).toBe(before);
  });

  test("hold may add blockers up to maxBlockers and refuses a list past it without writing any link", async () => {
    const t = await readyWith(graph);
    const b1 = await openG(t, "b1");
    const b2 = await openG(t, "b2");
    const b3 = await openG(t, "b3");
    const openW = (title: string) =>
      t.run((ctx) => graph.open(ctx, { actor: LEAD, queue: "w", title }));
    const past = await openW("past");
    const pastSeq = await take(t, past, A);
    const atLimit = await openW("at the limit");
    const limitSeq = await take(t, atLimit, A);

    await expectCode(
      hold(t, past, {
        actor: A,
        claimSeq: pastSeq,
        extra: { blockers: [b1, b2, b3] },
      }),
      "TOO_MANY_BLOCKERS",
    );
    const refused = await detail(t, past);
    expect(refused.ticket).toMatchObject({
      category: "started",
      openBlockers: 0,
    });
    expect(refused.blockers).toEqual([]);

    expect(
      await hold(t, atLimit, {
        actor: A,
        claimSeq: limitSeq,
        extra: { blockers: [b1, b2] },
      }),
    ).toMatchObject({ category: "waiting" });
    expect(await counter(t, atLimit)).toBe(2);
  });

  test("a ticket may block maxBlocked others and one more is TOO_MANY_BLOCKED, through link and through open", async () => {
    const t = await readyWith(graph);
    const blocker = await openG(t, "blocker");
    const first = await openG(t, "first", [blocker]);
    const second = await openG(t, "second", [blocker]);
    const third = await openG(t, "third");
    expect(await counter(t, first)).toBe(1);
    expect(await counter(t, second)).toBe(1);

    await expectCode(block(t, blocker, third), "TOO_MANY_BLOCKED");
    expect(await counter(t, third)).toBe(0);

    const before = await ticketCount(t);
    await expectCode(openG(t, "fourth", [blocker]), "TOO_MANY_BLOCKED");
    expect(await ticketCount(t)).toBe(before);
  });

  test("the upstream walk allows a chain of maxGraphWalk tickets and one more is GRAPH_TOO_DEEP", async () => {
    const t = await readyWith(graph);
    const x1 = await openG(t, "x1");
    const x2 = await openG(t, "x2");
    const x3 = await openG(t, "x3");
    const y = await openG(t, "y");
    const y2 = await openG(t, "y2");
    const z = await openG(t, "z");
    await block(t, x1, x2);
    await block(t, x2, x3);

    await block(t, x3, y);
    expect(await counter(t, y)).toBe(1);

    await block(t, z, x1);
    await expectCode(block(t, x3, y2), "GRAPH_TOO_DEEP");
    expect(await counter(t, y2)).toBe(0);
  });
});

describe("link and unlink on blocks", () => {
  test("linking the same blocks pair again returns the same link id and counts the blocker once", async () => {
    const t = await ready();
    const blocker = await openProj(t, "blocker");
    const dependent = await openProj(t, "dependent");
    const viaOpen = await openProj(t, "via open", { blockedBy: [blocker] });

    const first = await block(t, blocker, dependent);
    expect(await block(t, blocker, dependent)).toBe(first);
    expect(await counter(t, dependent)).toBe(1);
    const current = await detail(t, dependent);
    expect(current.blockers).toHaveLength(1);

    const current2 = await detail(t, viaOpen);
    const openLink = must(current2.blockers.at(0), "open link").linkId;
    expect(await block(t, blocker, viaOpen)).toBe(openLink);
    expect(await counter(t, viaOpen)).toBe(1);
  });

  test("link to a sealed blocked ticket is SEALED", async () => {
    const t = await ready();
    const sealed = await openSealed(t);
    const other = await openProj(t, "other");

    await expectCode(block(t, other, sealed), "SEALED");
    await expectCode(
      linkTo(t, sealed, { relation: "relates", toTicketId: other }),
      "SEALED",
    );
    await expectCode(label(t, sealed, { name: "bug" }), "SEALED");
    const current = await detail(t, sealed);
    expect(current.links).toEqual([]);
  });

  test("unlink of a blocks link lowers the counter and unblocks the dependent at zero", async () => {
    const t = await ready();
    const first = await openProj(t, "first");
    const second = await openProj(t, "second");
    const dependent = await openProj(t, "dependent", {
      blockedBy: [first, second],
    });
    const current = await detail(t, dependent);
    const links = current.blockers;
    const linkOf = (ticketId: string) =>
      must(
        links.find((b) => b.ticketId === ticketId),
        `link of ${ticketId}`,
      ).linkId;

    await t.run((ctx) => lab.unlink(ctx, { linkId: linkOf(first) }));
    expect(await counter(t, dependent)).toBe(1);
    expect(await eventTypes(t, dependent)).toEqual(["opened"]);

    await t.run((ctx) => lab.unlink(ctx, { linkId: linkOf(second) }));
    expect(await counter(t, dependent)).toBe(0);
    expect(await eventTypes(t, dependent)).toEqual(["opened", "unblocked"]);
    expect(
      await t.run((ctx) =>
        lab.claim(ctx, { actor: HUMAN, ticketId: dependent }),
      ),
    ).toMatchObject({ ok: true });
  });

  test("unlink of a link whose blocker already completed leaves the counter alone, and a second unlink is NOT_FOUND", async () => {
    const t = await ready();
    const finished = await openProj(t, "finished");
    const open = await openProj(t, "open");
    const dependent = await openProj(t, "dependent", {
      blockedBy: [finished, open],
    });
    await complete(t, finished);
    expect(await counter(t, dependent)).toBe(1);
    const current = await detail(t, dependent);
    const linkId = must(
      current.blockers.find((b) => b.ticketId === finished),
      "finished link",
    ).linkId;

    await t.run((ctx) => lab.unlink(ctx, { linkId }));
    expect(await counter(t, dependent)).toBe(1);
    const current2 = await detail(t, dependent);
    expect(current2.blockers.map((b) => b.ticketId)).toEqual([open]);

    await expectCode(
      t.run((ctx) => lab.unlink(ctx, { linkId })),
      "NOT_FOUND",
    );
  });

  test("reopening a completed blocker re-blocks its dependents until it completes again", async () => {
    const t = await ready();
    const blocker = await openProj(t, "blocker");
    const first = await openProj(t, "first", { blockedBy: [blocker] });
    const second = await openProj(t, "second", { blockedBy: [blocker] });
    await complete(t, blocker);
    expect(await counter(t, first)).toBe(0);
    expect(await counter(t, second)).toBe(0);

    await t.run((ctx) => lab.reopen(ctx, { actor: LEAD, ticketId: blocker }));

    expect(await counter(t, first)).toBe(1);
    expect(await counter(t, second)).toBe(1);
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: HUMAN, ticketId: first })),
    ).toEqual({ ok: false, reason: "BLOCKED", ticketId: first });

    await complete(t, blocker, { actor: HUMAN });
    expect(await counter(t, first)).toBe(0);
    expect(await counter(t, second)).toBe(0);
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: HUMAN, ticketId: first })),
    ).toMatchObject({ ok: true });
  });
});

describe("links other than blocks", () => {
  test("duplicates and relates links are stored once, listed on the source ticket and never block anything", async () => {
    const t = await ready();
    const a = await openProj(t, "a");
    const b = await openProj(t, "b");

    const related = await linkTo(t, a, { relation: "relates", toTicketId: b });
    const duplicate = await linkTo(t, a, {
      relation: "duplicates",
      toTicketId: b,
    });
    expect(await linkTo(t, a, { relation: "relates", toTicketId: b })).toBe(
      related,
    );
    expect(await linkTo(t, a, { relation: "duplicates", toTicketId: b })).toBe(
      duplicate,
    );
    expect(duplicate).not.toBe(related);

    const view = await detail(t, a);
    expect(
      view.links.map((l) => [l.relation, l.toTicketId, l.createdByRef]).sort(),
    ).toEqual(
      [
        ["duplicates", b, LEAD.ref],
        ["relates", b, LEAD.ref],
      ].sort(),
    );
    expect(view.ticket.openBlockers).toBe(0);
    const current = await detail(t, b);
    expect(current.blockers).toEqual([]);
    expect(await counter(t, b)).toBe(0);
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: HUMAN, ticketId: b })),
    ).toMatchObject({ ok: true });

    await t.run((ctx) => lab.unlink(ctx, { linkId: related }));
    const current2 = await detail(t, a);
    expect(current2.links.map((l) => l.relation)).toEqual(["duplicates"]);
  });

  test("a label is a ref link with refKind label: stored once per ticket and found by listByRef", async () => {
    const t = await ready();
    const p = await openProj(t, "p");
    const q = await openProj(t, "q");
    const r = await openProj(t, "r");
    const bugOnP = await label(t, p, { name: "bug" });
    await label(t, q, { name: "bug" });
    await label(t, r, { name: "feature" });
    await label(t, p, { name: "sprint-1", refKind: "cycle" });
    expect(await label(t, p, { name: "bug" })).toBe(bugOnP);

    const byRef = async (refKind: string, ref: string) => {
      const page = await t.run((ctx) =>
        lab.listByRef(ctx, { paginationOpts: PAGE, ref, refKind }),
      );
      return page.page.map((l) => l.ticketId).sort();
    };
    expect(await byRef("label", "bug")).toEqual([p, q].sort());
    expect(await byRef("label", "feature")).toEqual([r]);
    expect(await byRef("cycle", "sprint-1")).toEqual([p]);
    expect(await byRef("label", "sprint-1")).toEqual([]);
    expect(await byRef("label", "missing")).toEqual([]);
    const current = await detail(t, p);
    expect(current.links.map((l) => [l.refKind, l.ref]).sort()).toEqual([
      ["cycle", "sprint-1"],
      ["label", "bug"],
    ]);

    await t.run((ctx) => lab.unlink(ctx, { linkId: bugOnP }));
    expect(await byRef("label", "bug")).toEqual([q]);
    expect(await counter(t, p)).toBe(0);
  });

  test("link arguments are validated with INVALID_ARGUMENT and a refused link writes nothing", async () => {
    const t = await ready();
    const a = await openProj(t, "a");
    const b = await openProj(t, "b");
    const send = (args: {
      ref?: string;
      refKind?: string;
      relation: "blocks" | "duplicates" | "ref" | "relates";
      toTicketId?: string;
    }) => t.run((ctx) => lab.link(ctx, { actor: LEAD, ticketId: a, ...args }));

    await expectCode(send({ relation: "relates" }), "INVALID_ARGUMENT");
    await expectCode(send({ relation: "duplicates" }), "INVALID_ARGUMENT");
    await expectCode(send({ relation: "blocks" }), "INVALID_ARGUMENT");
    await expectCode(send({ ref: "bug", relation: "ref" }), "INVALID_ARGUMENT");
    await expectCode(
      send({ refKind: "label", relation: "ref" }),
      "INVALID_ARGUMENT",
    );
    await expectCode(
      send({ ref: "bug", refKind: "label", relation: "ref", toTicketId: b }),
      "INVALID_ARGUMENT",
    );
    await expectCode(
      send({ relation: "relates", toTicketId: a }),
      "INVALID_ARGUMENT",
    );
    await expectCode(
      send({ relation: "duplicates", toTicketId: a }),
      "INVALID_ARGUMENT",
    );

    const current = await detail(t, a);
    expect(current.links).toEqual([]);
    const current2 = await detail(t, b);
    expect(current2.links).toEqual([]);
    expect(await counter(t, a)).toBe(0);
  });

  test("a ref link with the same kind and ref on two tickets makes two links", async () => {
    const t = await ready();
    const a = await openProj(t, "a");
    const b = await openProj(t, "b");

    const onA = await label(t, a, { name: "shared" });
    const onB = await label(t, b, { name: "shared" });

    expect(onA).not.toBe(onB);
    const current = await detail(t, a);
    expect(current.links).toHaveLength(1);
    const current2 = await detail(t, b);
    expect(current2.links).toHaveLength(1);
  });
});

/** A small deterministic generator, so a failure replays with the same series. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

type Stats = {
  canceled: number;
  claimed: number;
  completed: number;
  cycles: number;
  failed: number;
  linked: number;
  refused: number;
  reopened: number;
  unlinked: number;
};

async function snapshot(t: T, ids: readonly string[]): Promise<TicketDetail[]> {
  return await t.run(async (ctx) => {
    const found: TicketDetail[] = [];
    for (const ticketId of ids)
      found.push(must(await lab.get(ctx, { ticketId }), `ticket ${ticketId}`));
    return found;
  });
}

/** Every ticket whose counter differs from a fresh count of its blocks links whose blocker is not completed. */
function drift(snap: readonly TicketDetail[]): string[] {
  return snap.flatMap((view) => {
    const fresh = view.blockers.filter((b) => !b.completed).length;
    return view.ticket.openBlockers === fresh
      ? []
      : [
          `${view.ticket.title}: counter ${view.ticket.openBlockers}, links say ${fresh}`,
        ];
  });
}

function pick(
  snap: readonly TicketDetail[],
  next: () => number,
  applies: (view: TicketDetail) => boolean,
): TicketDetail | undefined {
  const start = Math.floor(next() * snap.length);
  for (const offset of Array.from({ length: snap.length }).keys()) {
    const view = snap[(start + offset) % snap.length];
    if (view && applies(view)) return view;
  }
  return undefined;
}

function isEnded(view: TicketDetail): boolean {
  return view.ticket.category === "done" || view.ticket.category === "canceled";
}

function neverClears(view: TicketDetail): boolean {
  return (
    isEnded(view) &&
    !(view.ticket.category === "done" && view.ticket.resolution === "completed")
  );
}

async function randomStep(
  t: T,
  next: () => number,
  { snap, stats }: { snap: readonly TicketDetail[]; stats: Stats },
): Promise<string> {
  const roll = next();
  const wantFree = next() < 0.6;

  if (roll < 0.25) {
    const blocker = must(snap[Math.floor(next() * snap.length)], "blocker");
    const gap = 1 + Math.floor(next() * (snap.length - 1));
    const dependent = must(
      snap[(snap.indexOf(blocker) + gap) % snap.length],
      "dependent",
    );
    const linkedAlready = dependent.blockers.some(
      (b) => b.ticketId === blocker.ticket.ticketId,
    );
    if (neverClears(blocker) && !linkedAlready) {
      await expectCode(
        block(t, blocker.ticket.ticketId, dependent.ticket.ticketId),
        "INVALID_ARGUMENT",
      );
      return `${blocker.ticket.title} ended without completing, so it cannot block ${dependent.ticket.title}`;
    }
    if (
      await allowing(
        block(t, blocker.ticket.ticketId, dependent.ticket.ticketId),
        "CYCLE",
      )
    )
      stats.linked += 1;
    else stats.cycles += 1;
    return `${blocker.ticket.title} blocks ${dependent.ticket.title}`;
  }
  if (roll < 0.33) {
    const target = pick(snap, next, (view) => view.blockers.length > 0);
    const link = target?.blockers[Math.floor(next() * target.blockers.length)];
    if (!target || !link) return "skip unlink";
    await t.run((ctx) => lab.unlink(ctx, { linkId: link.linkId }));
    stats.unlinked += 1;
    return `unlink a blocker of ${target.ticket.title}`;
  }
  if (roll < 0.55) {
    const free = (view: TicketDetail) =>
      view.ticket.category === "unstarted" &&
      (!wantFree || view.ticket.openBlockers === 0);
    const target =
      pick(snap, next, free) ??
      pick(snap, next, (view) => view.ticket.category === "unstarted");
    if (!target) return "skip claim";
    const { openBlockers, ticketId, title } = target.ticket;
    const result = await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId }));
    expect(
      result.ok,
      `claim of ${title} with ${openBlockers} open blockers`,
    ).toBe(openBlockers === 0);
    if (result.ok) stats.claimed += 1;
    else stats.refused += 1;
    return `claim ${title}`;
  }
  if (roll < 0.75) {
    const target = pick(
      snap,
      next,
      (view) => view.ticket.category === "started",
    );
    if (!target) return "skip resolve";
    const { claimSeq, ticketId, title } = target.ticket;
    const resolution = next() < 0.75 ? "completed" : "failed";
    await t.run((ctx) =>
      lab.resolve(ctx, { actor: A, claimSeq, resolution, ticketId }),
    );
    if (resolution === "completed") stats.completed += 1;
    else stats.failed += 1;
    return `resolve ${title} as ${resolution}`;
  }
  if (roll < 0.82) {
    const target = pick(snap, next, (view) => !isEnded(view));
    if (!target) return "skip cancel";
    await t.run((ctx) =>
      lab.cancel(ctx, { actor: LEAD, ticketId: target.ticket.ticketId }),
    );
    stats.canceled += 1;
    return `cancel ${target.ticket.title}`;
  }
  const target = pick(snap, next, isEnded);
  if (!target) return "skip reopen";
  await t.run((ctx) =>
    lab.reopen(ctx, { actor: LEAD, ticketId: target.ticket.ticketId }),
  );
  stats.reopened += 1;
  return `reopen ${target.ticket.title}`;
}

describe("the blocker counter never drifts from the links", () => {
  test.each([20_261_127, 7, 424_242])(
    "after every step of a random series of links, unlinks, resolves, cancels and reopens (seed %i)",
    async (seed) => {
      const t = await ready();
      const next = lcg(seed);
      const ids: string[] = [];
      for (const index of Array.from({ length: 8 }).keys())
        ids.push(await openProj(t, `p${index}`));
      const stats: Stats = {
        canceled: 0,
        claimed: 0,
        completed: 0,
        cycles: 0,
        failed: 0,
        linked: 0,
        refused: 0,
        reopened: 0,
        unlinked: 0,
      };

      let snap = await snapshot(t, ids);
      expect(drift(snap)).toEqual([]);
      for (const step of Array.from({ length: 160 }, (_, index) => index + 1)) {
        const did = await randomStep(t, next, { snap, stats });
        snap = await snapshot(t, ids);
        expect(drift(snap), `after step ${step}: ${did}`).toEqual([]);
      }

      expect(stats.linked).toBeGreaterThanOrEqual(10);
      expect(stats.cycles).toBeGreaterThanOrEqual(1);
      expect(stats.unlinked).toBeGreaterThanOrEqual(2);
      expect(stats.completed).toBeGreaterThanOrEqual(5);
      expect(stats.failed).toBeGreaterThanOrEqual(1);
      expect(stats.canceled).toBeGreaterThanOrEqual(2);
      expect(stats.reopened).toBeGreaterThanOrEqual(3);
      expect(stats.refused).toBeGreaterThanOrEqual(1);
    },
    60_000,
  );
});
