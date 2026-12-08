/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import type { ObjectType } from "convex/values";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { ClaimResult, Party, Visibility } from "../../src/client/index.js";
import {
  DEFAULT_LIMITS,
  DEFAULT_POLICY,
  defineQueue,
  LIMIT_CEILINGS,
  SYSTEM_PARTY,
  ticketEvent,
  Tickets,
  // eslint-disable-next-line unicorn/prevent-abbreviations -- toQueueDef is the published name from the package entry
  toQueueDef,
  toValues,
} from "../../src/client/index.js";
import {
  agentQueue,
  DESK_STATES,
  deskQueue,
  PROJECT_STATES,
  projectQueue,
} from "../../src/client/presets.js";
import { ticketTools, TOOL_NAMES } from "../../src/client/tools.js";
import { definedProps, inOrder } from "../../src/shared.js";

import { components } from "./_generated/api.js";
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
import { strictTickets } from "./tickets.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function present<TValue>(value: null | TValue | undefined): TValue {
  if (value === null || value === undefined)
    throw new Error("expected a value, got none");
  return value;
}

function claimSeqOf(result: ClaimResult): number {
  if (!result.ok) throw new Error(`claim was refused: ${result.reason}`);
  return result.claimSeq;
}

async function transitionsOf(
  t: T,
  client: Pick<typeof lab, "listTransitions">,
  ticketId: string,
) {
  const page = await t.run((ctx) =>
    client.listTransitions(ctx, {
      paginationOpts: { cursor: null, numItems: 100 },
      ticketId,
    }),
  );
  return page.page;
}

async function eventsFor(t: T, ticketId: string) {
  const sent = await events(t);
  return sent.filter((row) => row.ticketId === ticketId);
}

function toolsFor(party: Party, view?: Visibility) {
  return ticketTools(lab, definedProps({ party, view }));
}

const hookRef = makeFunctionReference<
  "mutation",
  ObjectType<typeof ticketEvent>
>("internal_mutations:recordOnly");
const hookRefWithBody = makeFunctionReference<
  "mutation",
  ObjectType<typeof ticketEvent> & { body: string }
>("internal_mutations:recordOnly");

describe("the host hook", () => {
  test("the hook receives exactly one event per transition, in seq order, with the spec's fields", async () => {
    const t = setup();
    await syncLab(t);
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        fields: { amount: 49, currency: "EUR" },
        queue: "agent",
        title: "refund",
      }),
    );
    await drain(t);
    const claimSeq = claimSeqOf(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    );
    await drain(t);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "which note?",
        claimSeq,
        fields: ["note"],
        queue: "agent",
        ticketId,
      }),
    );
    await drain(t);
    await t.run((ctx) =>
      lab.reply(ctx, {
        actor: REQ,
        body: "this one",
        fields: { note: "n-1" },
        queue: "agent",
        ticketId,
      }),
    );
    await drain(t);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "agent",
        resolution: "completed",
        result: { ok: true },
        ticketId,
      }),
    );
    await drain(t);

    const transitions = await transitionsOf(t, lab, ticketId);
    const delivered = await eventsFor(t, ticketId);
    expect(transitions.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "input_requested",
      "input_provided",
      "resolved",
    ]);
    expect(delivered.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(delivered.map((row) => row.seq)).toEqual(
      transitions.map((row) => row.seq),
    );
    expect(delivered.map((row) => row.type)).toEqual(
      transitions.map((row) => row.type),
    );
    expect(delivered.map((row) => row.at)).toEqual(
      transitions.map((row) => row.at),
    );
    expect(
      delivered.map((row) => ({
        actorRef: row.actorRef,
        assigneeRef: row.assigneeRef,
        blocked: row.blocked,
        category: row.category,
        queue: row.queue,
        state: row.state,
        type: row.type,
      })),
    ).toEqual([
      {
        actorRef: REQ.ref,
        assigneeRef: undefined,
        blocked: false,
        category: "unstarted",
        queue: "agent",
        state: "open",
        type: "opened",
      },
      {
        actorRef: A.ref,
        assigneeRef: A.ref,
        blocked: false,
        category: "started",
        queue: "agent",
        state: "working",
        type: "claimed",
      },
      {
        actorRef: A.ref,
        assigneeRef: A.ref,
        blocked: false,
        category: "waiting",
        queue: "agent",
        state: "waiting",
        type: "input_requested",
      },
      {
        actorRef: REQ.ref,
        assigneeRef: A.ref,
        blocked: false,
        category: "started",
        queue: "agent",
        state: "working",
        type: "input_provided",
      },
      {
        actorRef: A.ref,
        assigneeRef: A.ref,
        blocked: false,
        category: "done",
        queue: "agent",
        state: "resolved",
        type: "resolved",
      },
    ]);
    expect(delivered.every((row) => row.ticketId === ticketId)).toBe(true);
    expect(
      transitions.map((row) => [row.toState, row.toCategory, row.actorRef]),
    ).toEqual(delivered.map((row) => [row.state, row.category, row.actorRef]));
  });

  test("two transitions made by one mutation arrive as two events in seq order", async () => {
    const t = setup();
    await syncLab(t);
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "instant", title: "sealed at once" }),
    );
    await drain(t);
    const claimSeq = claimSeqOf(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    );
    await drain(t);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    await drain(t);

    const transitions = await transitionsOf(t, lab, ticketId);
    const delivered = await eventsFor(t, ticketId);
    expect(transitions.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "resolved",
      "closed",
    ]);
    expect(delivered.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "resolved",
      "closed",
    ]);
    expect(delivered.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(delivered.at(-1)).toMatchObject({
      actorRef: "system:tickets",
      category: "done",
    });
  });

  test("an event says blocked while a blocker is open and the ticket gets an unblocked event when it completes", async () => {
    const t = setup();
    await syncLab(t);
    const blockerId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "people", title: "export" }),
    );
    const reviewId = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        blockedBy: [blockerId],
        queue: "people",
        title: "review",
      }),
    );
    await drain(t);
    const sent = await eventsFor(t, reviewId);
    expect(sent.map((row) => [row.type, row.blocked])).toEqual([
      ["opened", true],
    ]);

    const claimSeq = claimSeqOf(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId: blockerId })),
    );
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId: blockerId,
      }),
    );
    await drain(t);

    const review = await eventsFor(t, reviewId);
    expect(review.map((row) => [row.type, row.blocked, row.category])).toEqual([
      ["opened", true, "unstarted"],
      ["unblocked", false, "unstarted"],
    ]);
    expect(review.at(-1)?.actorRef).toBe("system:tickets");
    expect(review.at(-1)?.assigneeRef).toBeUndefined();
  });

  test("an event carries no message bodies or fields, and a hook refuses an event that has them", async () => {
    const keys = Object.keys(ticketEvent);
    for (const banned of [
      "body",
      "fields",
      "data",
      "title",
      "result",
      "message",
    ]) {
      expect(keys, `ticketEvent must not have ${banned}`).not.toContain(banned);
    }
    // Hosts see the event keys in this order, as on main.
    expect(keys).toEqual([
      "ticketId",
      "seq",
      "type",
      "queue",
      "state",
      "category",
      "fromQueue",
      "fromState",
      "fromCategory",
      "waitingOn",
      "blocked",
      "openBlockers",
      "priority",
      "requesterRef",
      "assigneeRef",
      "claimSeq",
      "actor",
      "reason",
      "at",
    ]);
    expect(keys).toEqual(
      expect.arrayContaining([
        "ticketId",
        "type",
        "queue",
        "state",
        "category",
        "blocked",
        "actor",
        "seq",
        "assigneeRef",
      ]),
    );

    const errors = vi.spyOn(console, "error").mockImplementation(() => {
      // The test expects this error log; keep it out of the output.
    });
    const t = setup();
    await syncLab(t);
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        body: "private body text",
        fields: { amount: 7, note: "private field value" },
        queue: "agent",
        title: "private title",
      }),
    );
    await drain(t);
    const sent = await eventsFor(t, ticketId);
    expect(sent.map((row) => row.type)).toEqual(["opened"]);
    expect(errors).not.toHaveBeenCalled();

    const sample: ObjectType<typeof ticketEvent> = {
      actor: REQ,
      at: 1,
      blocked: false,
      category: "unstarted",
      claimSeq: 0,
      openBlockers: 0,
      priority: 2,
      queue: "agent",
      requesterRef: REQ.ref,
      seq: 1,
      state: "open",
      ticketId: "sample",
      type: "opened",
    };
    await t.run(async (ctx) => {
      await ctx.scheduler.runAfter(0, hookRef, sample);
      await ctx.scheduler.runAfter(0, hookRefWithBody, {
        ...sample,
        body: "private body text",
        ticketId: "with body",
      });
    });
    await drain(t);
    const sent2 = await eventsFor(t, "sample");
    expect(sent2.length).toBe(1);
    const sent3 = await eventsFor(t, "with body");
    expect(sent3.length).toBe(0);
    expect(errors.mock.calls.flat().map(String).join("\n")).toContain(
      "Unexpected field `body`",
    );
  });

  test("a hook that throws leaves the ticket move in place", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {
      // The test expects this error log; keep it out of the output.
    });
    const t = setup();
    await t.run(async (ctx) => {
      await strictTickets.sync(ctx);
    });
    const ticketId = await t.run((ctx) =>
      strictTickets.open(ctx, { actor: REQ, queue: "jobs", title: "job" }),
    );
    await drain(t);
    const claimSeq = claimSeqOf(
      await t.run((ctx) => strictTickets.claim(ctx, { actor: A, ticketId })),
    );
    await drain(t);

    const claimed = present(
      await t.run((ctx) => strictTickets.get(ctx, { ticketId })),
    );
    expect(claimed.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      claimSeq,
      state: "working",
    });

    await t.run((ctx) =>
      strictTickets.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    await drain(t);
    const resolved = present(
      await t.run((ctx) => strictTickets.get(ctx, { ticketId })),
    );
    expect(resolved.ticket).toMatchObject({
      category: "done",
      resolution: "completed",
      state: "resolved",
    });
    const rows = await transitionsOf(t, strictTickets, ticketId);
    expect(rows.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "resolved",
    ]);

    const failures = errors.mock.calls.filter((args) =>
      args.map(String).join(" ").includes("this hook fails on purpose"),
    );
    expect(failures).toHaveLength(3);
    expect(await events(t)).toHaveLength(0);
  });

  test("a mount without onEvent moves tickets and records no events", async () => {
    const quiet = new Tickets(components.tickets, {
      queues: { work: defineQueue({}) },
    });
    const t = setup();
    await t.run(async (ctx) => {
      await quiet.sync(ctx);
    });
    const ticketId = await t.run((ctx) =>
      quiet.open(ctx, { actor: REQ, queue: "work", title: "quiet" }),
    );
    const claimSeq = claimSeqOf(
      await t.run((ctx) => quiet.claim(ctx, { actor: A, ticketId })),
    );
    await t.run((ctx) =>
      quiet.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    await drain(t);

    const detail = present(await t.run((ctx) => quiet.get(ctx, { ticketId })));
    expect(detail.ticket).toMatchObject({
      category: "done",
      state: "resolved",
    });
    const rows = await transitionsOf(t, quiet, ticketId);
    expect(rows.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "resolved",
    ]);
    expect(await events(t)).toHaveLength(0);
  });

  test("sync without onEvent clears the hook, and a later sync with it restores delivery", async () => {
    const quiet = new Tickets(components.tickets, { queues: lab.queues });
    const t = setup();
    await syncLab(t);
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "people", title: "watched" }),
    );
    await drain(t);
    const sent = await eventsFor(t, ticketId);
    expect(sent.map((row) => row.type)).toEqual(["opened"]);

    const resync = await t.run((ctx) => quiet.sync(ctx));
    expect(resync.created).toEqual([]);
    expect(resync.updated).toEqual([]);
    const claimSeq = claimSeqOf(
      await t.run((ctx) => quiet.claim(ctx, { actor: A, ticketId })),
    );
    await drain(t);
    const moved = present(await t.run((ctx) => quiet.get(ctx, { ticketId })));
    expect(moved.ticket.category).toBe("started");
    const sent2 = await eventsFor(t, ticketId);
    expect(sent2.map((row) => row.type)).toEqual(["opened"]);

    await syncLab(t);
    await t.run((ctx) => lab.release(ctx, { actor: A, claimSeq, ticketId }));
    await drain(t);
    const sent3 = await eventsFor(t, ticketId);
    expect(sent3.map((row) => row.type)).toEqual(["opened", "released"]);
  });

  test("two mounts are isolated: the same queue name holds different tickets and different definitions", async () => {
    const mine = new Tickets(components.tickets, {
      queues: { jobs: defineQueue({ policy: { leaseMs: null } }) },
    });
    const t = setup();
    await t.run(async (ctx) => {
      await mine.sync(ctx);
      await strictTickets.sync(ctx);
    });
    const mineId = await t.run((ctx) =>
      mine.open(ctx, { actor: REQ, queue: "jobs", title: "mount one only" }),
    );
    const theirId = await t.run((ctx) =>
      strictTickets.open(ctx, {
        actor: REQ,
        queue: "jobs",
        title: "mount two first",
      }),
    );
    const theirLastId = await t.run((ctx) =>
      strictTickets.open(ctx, {
        actor: REQ,
        queue: "jobs",
        title: "mount two second",
      }),
    );

    const filter = { by: "queue", queue: "jobs" } as const;
    const paginationOpts = { cursor: null, numItems: 10 };
    const mineList = await t.run((ctx) =>
      mine.list(ctx, { filter, paginationOpts }),
    );
    const theirList = await t.run((ctx) =>
      strictTickets.list(ctx, { filter, paginationOpts }),
    );
    expect(mineList.page.map((row) => row.title)).toEqual(["mount one only"]);
    expect(theirList.page.map((row) => row.title).sort()).toEqual([
      "mount two first",
      "mount two second",
    ]);

    expect(
      await t.run((ctx) => mine.get(ctx, { ticketId: theirLastId })),
    ).toBeNull();
    await expectCode(
      t.run((ctx) => mine.claim(ctx, { actor: A, ticketId: theirLastId })),
      "NOT_FOUND",
    );
    expect(await t.run((ctx) => mine.search(ctx, { text: "second" }))).toEqual(
      [],
    );
    expect(
      await t.run((ctx) => strictTickets.search(ctx, { text: "second" })),
    ).toHaveLength(1);

    const mineQueue = present(
      await t.run((ctx) => mine.getQueue(ctx, { name: "jobs" })),
    );
    const theirQueue = present(
      await t.run((ctx) => strictTickets.getQueue(ctx, { name: "jobs" })),
    );
    expect(mineQueue.policy.leaseMs).toBeNull();
    expect(theirQueue.policy.leaseMs).toBe(5 * MINUTE);

    const mineClaim = await t.run((ctx) =>
      mine.claim(ctx, { actor: A, ticketId: mineId }),
    );
    const theirClaim = await t.run((ctx) =>
      strictTickets.claim(ctx, { actor: A, ticketId: theirId }),
    );
    expect(mineClaim.ok && mineClaim.leaseExpiresAt).toBeUndefined();
    expect(theirClaim.ok && theirClaim.leaseExpiresAt).toBeTypeOf("number");
  });
});

async function seedPeople(t: T) {
  const requester = toolsFor(REQ);
  const ids = {
    one: await t.run((ctx) =>
      requester.open.handler(ctx, {
        queue: "people",
        subjectRef: "customer:1",
        title: "one",
      }),
    ),
    three: await t.run((ctx) =>
      requester.open.handler(ctx, {
        queue: "people",
        subjectRef: "customer:2",
        title: "three",
      }),
    ),
    two: await t.run((ctx) =>
      requester.open.handler(ctx, {
        queue: "people",
        subjectRef: "customer:1",
        title: "two",
      }),
    ),
  };
  const child = await t.run((ctx) =>
    toolsFor(LEAD).open.handler(ctx, {
      parentId: ids.one,
      queue: "people",
      title: "child",
    }),
  );
  await t.run((ctx) => toolsFor(B).claim.handler(ctx, { ticketId: ids.one }));
  return { ...ids, child };
}

const titles = (page: { page: { title: string }[] }) =>
  page.page.map((row) => row.title).sort();

describe("the agent tools", () => {
  test("the tool set has exactly the eight names of TOOL_NAMES, each with a name, a description and args", () => {
    const tools = toolsFor(A);
    expect([...TOOL_NAMES]).toEqual([
      "open",
      "list",
      "get",
      "claim",
      "reply",
      "requestInput",
      "handoff",
      "resolve",
    ]);
    expect(Object.keys(tools).sort()).toEqual([...TOOL_NAMES].sort());
    // Hosts see these keys in this order (Object.keys, JSON), as on main.
    expect(Object.keys(tools)).toEqual([...TOOL_NAMES]);
    expect(TOOL_NAMES.map((key) => Object.keys(tools[key].args))).toEqual([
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
      ["by", "value", "queue", "state", "category", "cursor", "numItems"],
      ["ticketId"],
      ["ticketId", "queue"],
      ["ticketId", "body", "visibility", "fields", "idempotencyKey"],
      ["ticketId", "claimSeq", "body", "fields"],
      ["ticketId", "claimSeq", "toQueue", "toParty", "reason", "fields"],
      ["ticketId", "claimSeq", "resolution", "result", "body"],
    ]);
    for (const key of TOOL_NAMES) {
      const tool = tools[key];
      expect(Object.keys(tool)).toEqual([
        "name",
        "description",
        "args",
        "handler",
      ]);
      expect(tool.handler.name).toBe("handler");
      expect(tool.name).toBe(key);
      expect(tool.description.length).toBeGreaterThan(30);
      expect(Object.keys(tool.args).length).toBeGreaterThan(0);
      expect(typeof tool.handler).toBe("function");
    }
  });

  test("the party and the view are bound: no tool takes an actor, a trusted flag or a view", () => {
    const bound = toolsFor(A, "internal");
    for (const tool of TOOL_NAMES.map((name) => bound[name])) {
      const names = Object.keys(tool.args);
      for (const banned of [
        "actor",
        "party",
        "actorRef",
        "partyRef",
        "trusted",
        "view",
        "requester",
        "assignee",
      ]) {
        expect(names, `${tool.name} must not take ${banned}`).not.toContain(
          banned,
        );
      }
    }
  });

  test("no host move exists in the tool set", () => {
    const names = Object.keys(toolsFor(LEAD, "internal"));
    for (const hostMove of [
      "assign",
      "close",
      "move",
      "hold",
      "release",
      "renew",
      "resume",
      "cancel",
      "reopen",
      "escalate",
      "link",
      "unlink",
    ]) {
      expect(names, `${hostMove} is not a default tool`).not.toContain(
        hostMove,
      );
    }
  });

  test("a smuggled actor argument cannot change who a tool acts as", async () => {
    const t = setup();
    await syncLab(t);
    const tools = toolsFor(REQ);
    const smuggledOpen = { actor: B, queue: "people", title: "mine" };
    const ticketId = await t.run((ctx) =>
      tools.open.handler(ctx, smuggledOpen),
    );
    const smuggledReply = { actor: B, body: "from me", ticketId };
    await t.run((ctx) => tools.reply.handler(ctx, smuggledReply));

    const detail = present(
      await t.run((ctx) => tools.get.handler(ctx, { ticketId })),
    );
    expect(detail.ticket.requesterRef).toBe(REQ.ref);
    expect(detail.messages.map((message) => message.authorRef)).toEqual([
      REQ.ref,
    ]);
    const rows = await transitionsOf(t, lab, ticketId);
    expect(rows.map((row) => row.actorRef)).toEqual([REQ.ref]);
  });

  test("a ticket moves through open, claim, reply, handoff and resolve by tools only, each write recorded as the bound party", async () => {
    const t = setup();
    await syncLab(t);
    const requester = toolsFor(REQ);
    const worker = toolsFor(A, "internal");
    const finisher = toolsFor(B, "internal");

    const ticketId = await t.run((ctx) =>
      requester.open.handler(ctx, {
        fields: { amount: 49 },
        queue: "agent",
        title: "refund",
      }),
    );
    const claimSeq = claimSeqOf(
      await t.run((ctx) => worker.claim.handler(ctx, { ticketId })),
    );
    await t.run((ctx) =>
      worker.reply.handler(ctx, {
        body: "card is expired",
        ticketId,
        visibility: "internal",
      }),
    );
    await t.run((ctx) =>
      worker.requestInput.handler(ctx, {
        body: "which order?",
        claimSeq,
        fields: ["note"],
        ticketId,
      }),
    );
    const answer = await t.run((ctx) =>
      requester.reply.handler(ctx, {
        body: "order A-1042",
        fields: { note: "A-1042" },
        ticketId,
      }),
    );
    expect(answer).toMatchObject({ ok: true, resumed: true });
    const handoff = await t.run((ctx) =>
      worker.handoff.handler(ctx, {
        claimSeq,
        reason: "needs a person",
        ticketId,
        toQueue: "people",
      }),
    );
    expect(handoff).toMatchObject({ ok: true, queue: "people", state: "open" });
    const finisherSeq = claimSeqOf(
      await t.run((ctx) => finisher.claim.handler(ctx, { queue: "people" })),
    );
    await t.run((ctx) =>
      finisher.resolve.handler(ctx, {
        body: "refunded by hand",
        claimSeq: finisherSeq,
        resolution: "completed",
        ticketId,
      }),
    );

    const transitions = await transitionsOf(t, lab, ticketId);
    expect(
      transitions.map((row) => [row.type, row.actorRef, row.actorKind]),
    ).toEqual([
      ["opened", REQ.ref, "agent"],
      ["claimed", A.ref, "agent"],
      ["input_requested", A.ref, "agent"],
      ["input_provided", REQ.ref, "agent"],
      ["handed_off", A.ref, "agent"],
      ["claimed", B.ref, "agent"],
      ["resolved", B.ref, "agent"],
    ]);
    const detail = present(
      await t.run((ctx) => finisher.get.handler(ctx, { ticketId })),
    );
    expect(
      detail.messages.map((message) => [
        message.authorRef,
        message.visibility,
        message.body,
      ]),
    ).toEqual([
      [A.ref, "internal", "card is expired"],
      [A.ref, "public", "which order?"],
      [REQ.ref, "public", "order A-1042"],
      [B.ref, "public", "refunded by hand"],
    ]);
    expect(detail.ticket).toMatchObject({
      assigneeRef: B.ref,
      hopCount: 1,
      queue: "people",
      resolution: "completed",
      state: "resolved",
    });
  });

  test("the requester reads a typed result as data after a refund runs through the tools", async () => {
    const t = setup();
    await syncLab(t);
    const support = toolsFor(REQ);
    const billing = toolsFor(A);
    const opened = {
      fields: { amount: 49, currency: "EUR" },
      idempotencyKey: "refund:conv_1",
      queue: "agent",
      title: "double charge",
    };
    const ticketId = await t.run((ctx) => support.open.handler(ctx, opened));
    expect(await t.run((ctx) => support.open.handler(ctx, opened))).toBe(
      ticketId,
    );

    const claim = await t.run((ctx) =>
      billing.claim.handler(ctx, { queue: "agent" }),
    );
    const claimSeq = claimSeqOf(claim);
    expect(claim).toMatchObject({ ok: true, state: "working", ticketId });
    await t.run((ctx) =>
      billing.requestInput.handler(ctx, {
        body: "which order?",
        claimSeq,
        fields: ["note"],
        ticketId,
      }),
    );
    const waiting = present(
      await t.run((ctx) => support.get.handler(ctx, { ticketId })),
    );
    expect(waiting.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "waiting",
      state: "waiting",
      waitingOn: "requester",
    });
    expect(waiting.leaseExpiresAt).toBeUndefined();
    expect(waiting.messages.at(-1)).toMatchObject({
      kind: "input_request",
      requestedFields: ["note"],
    });

    await t.run((ctx) =>
      support.reply.handler(ctx, {
        body: "A-1042",
        fields: { note: "A-1042" },
        ticketId,
      }),
    );
    const working = present(
      await t.run((ctx) => support.get.handler(ctx, { ticketId })),
    );
    expect(working.ticket).toMatchObject({
      fields: { amount: 49, currency: "EUR", note: "A-1042" },
      state: "working",
    });
    expect(working.leaseExpiresAt).toBeTypeOf("number");

    await t.run((ctx) =>
      billing.resolve.handler(ctx, {
        body: "Refunded the amount.",
        claimSeq,
        resolution: "completed",
        result: { ok: true, ref: "re_301" },
        ticketId,
      }),
    );
    const done = present(
      await t.run((ctx) => support.get.handler(ctx, { ticketId })),
    );
    expect(done.ticket).toMatchObject({
      resolution: "completed",
      result: { ok: true, ref: "re_301" },
      state: "resolved",
    });
    expect(lab.isIn(done.ticket, "agent")).toBe(true);
    expect(done.messages.map((message) => message.body)).toEqual([
      "which order?",
      "A-1042",
      "Refunded the amount.",
    ]);
  });

  test("a tool call with a stale claim number gets CLAIM_LOST after the host reassigns the ticket", async () => {
    const t = setup();
    await syncLab(t);
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "people", title: "reassigned" }),
    );
    const first = toolsFor(A);
    const claimSeq = claimSeqOf(
      await t.run((ctx) => first.claim.handler(ctx, { ticketId })),
    );
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
    );

    await expectCode(
      t.run((ctx) =>
        first.resolve.handler(ctx, {
          claimSeq,
          resolution: "completed",
          ticketId,
        }),
      ),
      "CLAIM_LOST",
    );
    await expectCode(
      t.run((ctx) =>
        first.requestInput.handler(ctx, {
          body: "still mine?",
          claimSeq,
          ticketId,
        }),
      ),
      "CLAIM_LOST",
    );
    await expectCode(
      t.run((ctx) =>
        first.handoff.handler(ctx, { claimSeq, ticketId, toQueue: "humans" }),
      ),
      "CLAIM_LOST",
    );
  });

  test("a tool call from a party that does not hold the ticket gets NOT_HOLDER", async () => {
    const t = setup();
    await syncLab(t);
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "people", title: "someone else's" }),
    );
    const claimSeq = claimSeqOf(
      await t.run((ctx) => toolsFor(A).claim.handler(ctx, { ticketId })),
    );

    const outsider = toolsFor(C);
    await expectCode(
      t.run((ctx) =>
        outsider.resolve.handler(ctx, {
          claimSeq,
          resolution: "completed",
          ticketId,
        }),
      ),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        outsider.requestInput.handler(ctx, { body: "hi", claimSeq, ticketId }),
      ),
      "NOT_HOLDER",
    );
  });

  test("tools refuse bad input with coded errors: unknown queue, unknown field, wrong type, missing result, empty handoff", async () => {
    const t = setup();
    await syncLab(t);
    const tools = toolsFor(A);
    await expectCode(
      t.run((ctx) => tools.open.handler(ctx, { queue: "nowhere", title: "x" })),
      "UNKNOWN_QUEUE",
    );
    await expectCode(
      t.run((ctx) =>
        tools.open.handler(ctx, {
          fields: { amount: 1, color: "red" },
          queue: "agent",
          title: "x",
        }),
      ),
      "UNKNOWN_FIELD",
    );
    await expectCode(
      t.run((ctx) =>
        tools.open.handler(ctx, {
          fields: { amount: "one" },
          queue: "agent",
          title: "x",
        }),
      ),
      "INVALID_FIELD",
    );
    await expectCode(
      t.run((ctx) => tools.open.handler(ctx, { queue: "agent", title: "x" })),
      "MISSING_FIELD",
    );

    const ticketId = await t.run((ctx) =>
      tools.open.handler(ctx, {
        fields: { amount: 1 },
        queue: "agent",
        title: "needs a result",
      }),
    );
    const claimSeq = claimSeqOf(
      await t.run((ctx) => tools.claim.handler(ctx, { ticketId })),
    );
    await expectCode(
      t.run((ctx) =>
        tools.resolve.handler(ctx, {
          claimSeq,
          resolution: "completed",
          ticketId,
        }),
      ),
      "MISSING_FIELD",
    );
    await expectCode(
      t.run((ctx) => tools.handoff.handler(ctx, { claimSeq, ticketId })),
      "INVALID_ARGUMENT",
    );
    const refused = await t.run((ctx) =>
      tools.resolve.handler(ctx, { claimSeq, resolution: "failed", ticketId }),
    );
    expect(refused).toMatchObject({ category: "done" });
  });

  test("a handoff through the tool is allowed at maxHops and refused past it, and the ticket escalates", async () => {
    const hops = new Tickets(components.tickets, {
      queues: {
        left: defineQueue({ policy: { escalateTo: "right", maxHops: 1 } }),
        right: defineQueue({ policy: { escalateTo: "left", maxHops: 1 } }),
      },
    });
    const t = setup();
    await t.run(async (ctx) => {
      await hops.sync(ctx);
    });
    const first = ticketTools(hops, { party: A });
    const second = ticketTools(hops, { party: B });
    const ticketId = await t.run((ctx) =>
      first.open.handler(ctx, { queue: "left", title: "bouncing" }),
    );
    const firstSeq = claimSeqOf(
      await t.run((ctx) => first.claim.handler(ctx, { ticketId })),
    );

    const allowed = await t.run((ctx) =>
      first.handoff.handler(ctx, {
        claimSeq: firstSeq,
        ticketId,
        toQueue: "right",
      }),
    );
    expect(allowed).toMatchObject({ ok: true, queue: "right", state: "open" });
    const secondSeq = claimSeqOf(
      await t.run((ctx) => second.claim.handler(ctx, { ticketId })),
    );

    const refused = await t.run((ctx) =>
      second.handoff.handler(ctx, {
        claimSeq: secondSeq,
        ticketId,
        toQueue: "left",
      }),
    );
    expect(refused).toEqual({
      escalated: true,
      ok: false,
      reason: "HOP_LIMIT",
    });
    const detail = present(
      await t.run((ctx) => second.get.handler(ctx, { ticketId })),
    );
    expect(detail.ticket).toMatchObject({
      category: "unstarted",
      hopCount: 1,
      priority: 1,
      queue: "left",
    });
    const rows = await transitionsOf(t, hops, ticketId);
    expect(rows.map((row) => row.type)).toEqual([
      "opened",
      "claimed",
      "handed_off",
      "claimed",
      "escalated",
    ]);
  });

  test("a result with a wrong type or an unknown key is refused through the resolve tool and the ticket stays held", async () => {
    const t = setup();
    await syncLab(t);
    const tools = toolsFor(A);
    const ticketId = await t.run((ctx) =>
      tools.open.handler(ctx, {
        fields: { amount: 1 },
        queue: "agent",
        title: "strict result",
      }),
    );
    const claimSeq = claimSeqOf(
      await t.run((ctx) => tools.claim.handler(ctx, { ticketId })),
    );

    await expectCode(
      t.run((ctx) =>
        tools.resolve.handler(ctx, {
          claimSeq,
          resolution: "completed",
          result: { ok: "yes" },
          ticketId,
        }),
      ),
      "INVALID_FIELD",
    );
    await expectCode(
      t.run((ctx) =>
        tools.resolve.handler(ctx, {
          claimSeq,
          resolution: "completed",
          result: { color: "red", ok: true },
          ticketId,
        }),
      ),
      "UNKNOWN_FIELD",
    );
    const held = present(
      await t.run((ctx) => tools.get.handler(ctx, { ticketId })),
    );
    expect(held.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
    });

    const done = await t.run((ctx) =>
      tools.resolve.handler(ctx, {
        claimSeq,
        resolution: "completed",
        result: { ok: true, ref: "r-1" },
        ticketId,
      }),
    );
    expect(done).toMatchObject({ category: "done" });
    const finished = present(
      await t.run((ctx) => tools.get.handler(ctx, { ticketId })),
    );
    expect(finished.ticket).toMatchObject({
      category: "done",
      resolution: "completed",
      result: { ok: true, ref: "r-1" },
    });
  });

  test("open through the tool links a parent and blockers, and repeating an idempotency key returns the first ticket", async () => {
    const t = setup();
    await syncLab(t);
    const requester = toolsFor(REQ);
    const parentId = await t.run((ctx) =>
      requester.open.handler(ctx, { queue: "people", title: "parent" }),
    );
    const blockerId = await t.run((ctx) =>
      requester.open.handler(ctx, { queue: "people", title: "blocker" }),
    );
    const childId = await t.run((ctx) =>
      requester.open.handler(ctx, {
        blockedBy: [blockerId],
        idempotencyKey: "child-1",
        parentId,
        queue: "people",
        title: "child",
      }),
    );
    const again = await t.run((ctx) =>
      requester.open.handler(ctx, {
        blockedBy: [blockerId],
        idempotencyKey: "child-1",
        parentId,
        queue: "people",
        title: "child",
      }),
    );
    expect(again).toBe(childId);

    const detail = present(
      await t.run((ctx) => requester.get.handler(ctx, { ticketId: childId })),
    );
    expect(detail.ticket).toMatchObject({
      openBlockers: 1,
      parentId,
      requesterRef: REQ.ref,
    });
    expect(detail.blockers).toMatchObject([
      { completed: false, ticketId: blockerId },
    ]);
    const children = await t.run((ctx) =>
      requester.list.handler(ctx, { by: "parent", value: parentId }),
    );
    expect(children.page.map((row) => row.title)).toEqual(["child"]);
  });

  describe("reply", () => {
    const chatty = new Tickets(components.tickets, {
      queues: {
        chat: defineQueue({ policy: { escalateTo: "desk", maxMessages: 2 } }),
        desk: defineQueue({}),
        solo: defineQueue({ policy: { maxMessages: 1 } }),
      },
    });

    async function syncChatty(t: T) {
      await t.run(async (ctx) => {
        await chatty.sync(ctx);
      });
    }

    test("a reply is allowed up to maxMessages and refused past it with MESSAGE_LIMIT, and the ticket escalates", async () => {
      const t = setup();
      await syncChatty(t);
      const requester = ticketTools(chatty, { party: REQ });
      const ticketId = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "chat", title: "talky" }),
      );

      const first = await t.run((ctx) =>
        requester.reply.handler(ctx, { body: "one", ticketId }),
      );
      const second = await t.run((ctx) =>
        requester.reply.handler(ctx, { body: "two", ticketId }),
      );
      expect(first).toMatchObject({
        duplicate: false,
        ok: true,
        resumed: false,
      });
      expect(second).toMatchObject({
        duplicate: false,
        ok: true,
        resumed: false,
      });

      const third = await t.run((ctx) =>
        requester.reply.handler(ctx, { body: "three", ticketId }),
      );
      expect(third).toEqual({
        escalated: true,
        ok: false,
        reason: "MESSAGE_LIMIT",
      });
      const detail = present(
        await t.run((ctx) => requester.get.handler(ctx, { ticketId })),
      );
      expect(detail.ticket).toMatchObject({ messageCount: 2, queue: "desk" });
      expect(detail.messages.map((message) => message.body)).toEqual([
        "one",
        "two",
      ]);
    });

    test("a refused reply reports escalated false when the queue has no escalation target", async () => {
      const t = setup();
      await syncChatty(t);
      const requester = ticketTools(chatty, { party: REQ });
      const ticketId = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "solo", title: "terse" }),
      );

      const allowed = await t.run((ctx) =>
        requester.reply.handler(ctx, { body: "only", ticketId }),
      );
      expect(allowed).toMatchObject({ ok: true });
      const refused = await t.run((ctx) =>
        requester.reply.handler(ctx, { body: "more", ticketId }),
      );
      expect(refused).toEqual({
        escalated: false,
        ok: false,
        reason: "MESSAGE_LIMIT",
      });
      const detail = present(
        await t.run((ctx) => requester.get.handler(ctx, { ticketId })),
      );
      expect(detail.ticket).toMatchObject({ messageCount: 1, queue: "solo" });
    });

    test("a reply repeated with the same idempotency key adds no second message and counts as a duplicate", async () => {
      const t = setup();
      await syncChatty(t);
      const requester = ticketTools(chatty, { party: REQ });
      const ticketId = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "chat", title: "retry" }),
      );

      const first = await t.run((ctx) =>
        requester.reply.handler(ctx, {
          body: "once",
          idempotencyKey: "m-1",
          ticketId,
        }),
      );
      const second = await t.run((ctx) =>
        requester.reply.handler(ctx, {
          body: "once",
          idempotencyKey: "m-1",
          ticketId,
        }),
      );
      if (!first.ok || !second.ok)
        throw new Error("both replies should be accepted");
      expect(first.duplicate).toBe(false);
      expect(second).toMatchObject({
        duplicate: true,
        messageId: first.messageId,
      });
      const detail = present(
        await t.run((ctx) => requester.get.handler(ctx, { ticketId })),
      );
      expect(detail.ticket.messageCount).toBe(1);
    });
  });

  describe("claim", () => {
    test("claim next returns EMPTY, not an error, when nothing in the queue is claimable", async () => {
      const t = setup();
      await syncLab(t);
      const result = await t.run((ctx) =>
        toolsFor(A).claim.handler(ctx, { queue: "agent" }),
      );
      expect(result).toEqual({ ok: false, reason: "EMPTY" });
    });

    test("the second of two claims on one ticket gets TAKEN, not an error", async () => {
      const t = setup();
      await syncLab(t);
      const ticketId = await t.run((ctx) =>
        lab.open(ctx, { actor: REQ, queue: "people", title: "contested" }),
      );
      const first = await t.run((ctx) =>
        toolsFor(A).claim.handler(ctx, { ticketId }),
      );
      const second = await t.run((ctx) =>
        toolsFor(B).claim.handler(ctx, { ticketId }),
      );
      expect(first).toMatchObject({ ok: true, ticketId });
      expect(second).toEqual({ ok: false, reason: "TAKEN", ticketId });
      const next = await t.run((ctx) =>
        toolsFor(B).claim.handler(ctx, { queue: "people" }),
      );
      expect(next).toEqual({ ok: false, reason: "EMPTY" });
    });

    test("a blocked ticket gives BLOCKED on a direct claim and is skipped by claim next", async () => {
      const t = setup();
      await syncLab(t);
      const requester = toolsFor(REQ);
      const blockerId = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "people", title: "first" }),
      );
      const blockedId = await t.run((ctx) =>
        requester.open.handler(ctx, {
          blockedBy: [blockerId],
          queue: "people",
          title: "second",
        }),
      );

      const direct = await t.run((ctx) =>
        toolsFor(A).claim.handler(ctx, { ticketId: blockedId }),
      );
      expect(direct).toEqual({
        ok: false,
        reason: "BLOCKED",
        ticketId: blockedId,
      });
      const next = await t.run((ctx) =>
        toolsFor(A).claim.handler(ctx, { queue: "people" }),
      );
      expect(next).toMatchObject({ ok: true, ticketId: blockerId });
      const none = await t.run((ctx) =>
        toolsFor(B).claim.handler(ctx, { queue: "people" }),
      );
      expect(none).toEqual({ ok: false, reason: "EMPTY" });
    });

    test("a ticket reserved for another party gives RESERVED, and claim next hands a party its reserved ticket first", async () => {
      const t = setup();
      await syncLab(t);
      const urgent = toolsFor(REQ);
      const plainId = await t.run((ctx) =>
        urgent.open.handler(ctx, {
          priority: 0,
          queue: "people",
          title: "urgent, open to all",
        }),
      );
      const reservedId = await t.run((ctx) =>
        urgent.open.handler(ctx, {
          priority: 4,
          queue: "people",
          title: "low, reserved for B",
        }),
      );
      await t.run((ctx) =>
        lab.assign(ctx, { actor: LEAD, assignee: B, ticketId: reservedId }),
      );

      const refused = await t.run((ctx) =>
        toolsFor(A).claim.handler(ctx, { ticketId: reservedId }),
      );
      expect(refused).toEqual({
        ok: false,
        reason: "RESERVED",
        ticketId: reservedId,
      });
      const reservedFirst = await t.run((ctx) =>
        toolsFor(B).claim.handler(ctx, { queue: "people" }),
      );
      expect(reservedFirst).toMatchObject({ ok: true, ticketId: reservedId });
      const rest = await t.run((ctx) =>
        toolsFor(A).claim.handler(ctx, { queue: "people" }),
      );
      expect(rest).toMatchObject({ ok: true, ticketId: plainId });
    });

    test("claim next takes unreserved tickets by priority, then by age", async () => {
      const t = setup();
      await syncLab(t);
      const requester = toolsFor(REQ);
      const oldNormal = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "people", title: "old normal" }),
      );
      const newNormal = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "people", title: "new normal" }),
      );
      const urgent = await t.run((ctx) =>
        requester.open.handler(ctx, {
          priority: 0,
          queue: "people",
          title: "urgent",
        }),
      );

      const order: string[] = [];
      for (const party of [A, B, C]) {
        const result = await t.run((ctx) =>
          toolsFor(party).claim.handler(ctx, { queue: "people" }),
        );
        order.push(result.ok ? result.ticketId : result.reason);
      }
      expect(order).toEqual([urgent, oldNormal, newNormal]);
    });

    test("a ticket that already ended gives NOT_CLAIMABLE", async () => {
      const t = setup();
      await syncLab(t);
      const ticketId = await t.run((ctx) =>
        lab.open(ctx, { actor: REQ, queue: "people", title: "done soon" }),
      );
      const claimSeq = claimSeqOf(
        await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
      );
      await t.run((ctx) =>
        lab.resolve(ctx, {
          actor: A,
          claimSeq,
          resolution: "completed",
          ticketId,
        }),
      );
      const result = await t.run((ctx) =>
        toolsFor(B).claim.handler(ctx, { ticketId }),
      );
      expect(result).toEqual({ ok: false, reason: "NOT_CLAIMABLE", ticketId });
    });
  });

  describe("list", () => {
    test("list by queue reads every ticket, one state, or one category", async () => {
      const t = setup();
      await syncLab(t);
      await seedPeople(t);
      const reader = toolsFor(A);
      const all = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "queue", value: "people" }),
      );
      expect(titles(all)).toEqual(["child", "one", "three", "two"]);
      expect(all.isDone).toBe(true);
      const working = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          state: "working",
          value: "people",
        }),
      );
      expect(titles(working)).toEqual(["one"]);
      const unstarted = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          category: "unstarted",
          value: "people",
        }),
      );
      expect(titles(unstarted)).toEqual(["child", "three", "two"]);
      const elsewhere = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "queue", value: "humans" }),
      );
      expect(elsewhere.page).toEqual([]);
    });

    test("list refuses a state and a category together with INVALID_ARGUMENT", async () => {
      const t = setup();
      await syncLab(t);
      await expectCode(
        t.run((ctx) =>
          toolsFor(A).list.handler(ctx, {
            by: "queue",
            category: "unstarted",
            state: "open",
            value: "people",
          }),
        ),
        "INVALID_ARGUMENT",
      );
    });

    test("list by assignee reads the holder's tickets, optionally one category", async () => {
      const t = setup();
      await syncLab(t);
      await seedPeople(t);
      const reader = toolsFor(A);
      const held = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "assignee", value: B.ref }),
      );
      expect(titles(held)).toEqual(["one"]);
      const started = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "assignee",
          category: "started",
          value: B.ref,
        }),
      );
      expect(titles(started)).toEqual(["one"]);
      const waiting = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "assignee",
          category: "waiting",
          value: B.ref,
        }),
      );
      expect(waiting.page).toEqual([]);
      const nobody = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "assignee", value: C.ref }),
      );
      expect(nobody.page).toEqual([]);
    });

    test("list by requester reads what a party asked for, optionally one category", async () => {
      const t = setup();
      await syncLab(t);
      await seedPeople(t);
      const reader = toolsFor(A);
      const asked = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "requester", value: REQ.ref }),
      );
      expect(titles(asked)).toEqual(["one", "three", "two"]);
      const started = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "requester",
          category: "started",
          value: REQ.ref,
        }),
      );
      expect(titles(started)).toEqual(["one"]);
      const lead = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "requester", value: LEAD.ref }),
      );
      expect(titles(lead)).toEqual(["child"]);
    });

    test("list by subject and by parent read one index range each", async () => {
      const t = setup();
      await syncLab(t);
      const ids = await seedPeople(t);
      const reader = toolsFor(A);
      const subject = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "subject", value: "customer:1" }),
      );
      expect(titles(subject)).toEqual(["one", "two"]);
      const noSubject = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "subject", value: "customer:9" }),
      );
      expect(noSubject.page).toEqual([]);
      const children = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "parent", value: ids.one }),
      );
      expect(titles(children)).toEqual(["child"]);
      const childless = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "parent", value: ids.two }),
      );
      expect(childless.page).toEqual([]);
    });

    test("list pages with a cursor until isDone, with no row repeated or missed", async () => {
      const t = setup();
      await syncLab(t);
      const requester = toolsFor(REQ);
      for (const title of ["a", "b", "c", "d", "e"]) {
        await t.run((ctx) =>
          requester.open.handler(ctx, { queue: "people", title }),
        );
      }
      const reader = toolsFor(A);
      const first = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "queue", numItems: 2, value: "people" }),
      );
      expect(first.page).toHaveLength(2);
      expect(first.isDone).toBe(false);
      const second = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          cursor: first.continueCursor,
          numItems: 2,
          value: "people",
        }),
      );
      expect(second.page).toHaveLength(2);
      expect(second.isDone).toBe(false);
      const third = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          cursor: second.continueCursor,
          numItems: 2,
          value: "people",
        }),
      );
      expect(third.page).toHaveLength(1);
      expect(third.isDone).toBe(true);
      expect(
        titles({ page: [...first.page, ...second.page, ...third.page] }),
      ).toEqual(["a", "b", "c", "d", "e"]);
      const byDefault = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          cursor: null,
          value: "people",
        }),
      );
      expect(byDefault.page).toHaveLength(5);
    });

    test("list returns at most 100 rows a page: 100 is allowed, 101 and more are capped to 100, the default is 20", async () => {
      const bulk = new Tickets(components.tickets, {
        limits: { opensPerMinute: 1000 },
        queues: {
          bulk: defineQueue({ policy: { maxOpenPerRequester: 1000 } }),
        },
      });
      const t = setup();
      await t.run(async (ctx) => {
        await bulk.sync(ctx);
        for (const index of Array.from({ length: 101 }).keys()) {
          await bulk.open(ctx, {
            actor: REQ,
            queue: "bulk",
            title: `ticket ${index}`,
          });
        }
      });
      const reader = ticketTools(bulk, { party: A });
      const atLimit = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "queue", numItems: 100, value: "bulk" }),
      );
      expect(atLimit.page).toHaveLength(100);
      expect(atLimit.isDone).toBe(false);
      const pastLimit = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "queue", numItems: 101, value: "bulk" }),
      );
      expect(pastLimit.page).toHaveLength(100);
      const wayPast = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          numItems: 100_000,
          value: "bulk",
        }),
      );
      expect(wayPast.page).toHaveLength(100);
      const byDefault = await t.run((ctx) =>
        reader.list.handler(ctx, { by: "queue", value: "bulk" }),
      );
      expect(byDefault.page).toHaveLength(20);
      const last = await t.run((ctx) =>
        reader.list.handler(ctx, {
          by: "queue",
          cursor: atLimit.continueCursor,
          numItems: 100,
          value: "bulk",
        }),
      );
      expect(last.page).toHaveLength(1);
      expect(last.isDone).toBe(true);
    });
  });

  describe("get", () => {
    test("a public binding never sees an internal note, an internal binding does", async () => {
      const t = setup();
      await syncLab(t);
      const requester = toolsFor(REQ);
      const holder = toolsFor(A, "internal");
      const ticketId = await t.run((ctx) =>
        requester.open.handler(ctx, {
          body: "hello",
          queue: "people",
          title: "notes",
        }),
      );
      await t.run((ctx) => holder.claim.handler(ctx, { ticketId }));
      await t.run((ctx) =>
        holder.reply.handler(ctx, {
          body: "the card is expired",
          ticketId,
          visibility: "internal",
        }),
      );
      await t.run((ctx) =>
        holder.reply.handler(ctx, { body: "looking into it", ticketId }),
      );

      const publicDetail = present(
        await t.run((ctx) => requester.get.handler(ctx, { ticketId })),
      );
      expect(
        publicDetail.messages.map((message) => [
          message.visibility,
          message.body,
        ]),
      ).toEqual([
        ["public", "hello"],
        ["public", "looking into it"],
      ]);
      const explicitPublic = present(
        await t.run((ctx) =>
          toolsFor(A, "public").get.handler(ctx, { ticketId }),
        ),
      );
      expect(explicitPublic.messages.map((message) => message.body)).toEqual([
        "hello",
        "looking into it",
      ]);
      const internalDetail = present(
        await t.run((ctx) => holder.get.handler(ctx, { ticketId })),
      );
      expect(
        internalDetail.messages.map((message) => [
          message.visibility,
          message.body,
        ]),
      ).toEqual([
        ["public", "hello"],
        ["internal", "the card is expired"],
        ["public", "looking into it"],
      ]);
    });

    test("get returns the state, category, fields, blockers and the lease the holder needs", async () => {
      const t = setup();
      await syncLab(t);
      const requester = toolsFor(REQ);
      const blockerId = await t.run((ctx) =>
        requester.open.handler(ctx, { queue: "people", title: "first" }),
      );
      const ticketId = await t.run((ctx) =>
        requester.open.handler(ctx, {
          fields: { amount: 3, urgent: true },
          queue: "agent",
          title: "second",
        }),
      );
      await t.run((ctx) =>
        lab.link(ctx, {
          actor: REQ,
          relation: "blocks",
          ticketId: blockerId,
          toTicketId: ticketId,
        }),
      );

      const detail = present(
        await t.run((ctx) => requester.get.handler(ctx, { ticketId })),
      );
      expect(detail.ticket).toMatchObject({
        category: "unstarted",
        fields: { amount: 3, urgent: true },
        openBlockers: 1,
        state: "open",
      });
      expect(detail.blockers).toMatchObject([
        { category: "unstarted", completed: false, ticketId: blockerId },
      ]);
      expect(detail.leaseExpiresAt).toBeUndefined();
    });
  });
});

const reportQueue = (options: { escalateTo: string }) =>
  ({
    fields: {
      reason: {
        options: ["cheating", "abuse", "spam"],
        required: true,
        type: "enum",
      },
    },
    policy: { dueInMs: DAY, escalateTo: options.escalateTo, leaseMs: null },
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
  }) as const;

async function agentTicket(options: { resolve: boolean }) {
  const t = setup();
  await syncLab(t);
  const ticketId = await t.run((ctx) =>
    lab.open(ctx, {
      actor: REQ,
      fields: { amount: 49, currency: "EUR", note: "n" },
      queue: "agent",
      title: "typed",
    }),
  );
  if (options.resolve) {
    const claimSeq = claimSeqOf(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    );
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        result: { ok: true, ref: "r1" },
        ticketId,
      }),
    );
  }
  return present(await t.run((ctx) => lab.get(ctx, { ticketId }))).ticket;
}

describe("presets and client helpers", () => {
  const kit = new Tickets(components.tickets, {
    queues: {
      board: defineQueue(
        agentQueue({
          fields: { amount: { required: true, type: "number" } },
          result: { ok: { required: true, type: "boolean" } },
        }),
      ),
      desk: defineQueue(deskQueue()),
      eng: defineQueue(
        projectQueue({ fields: { estimate: { type: "number" } } }),
      ),
      reports: defineQueue(reportQueue({ escalateTo: "trust-leads" })),
      "trust-leads": defineQueue(deskQueue()),
    },
  });

  async function syncedKit() {
    const t = setup();
    await t.run(async (ctx) => {
      await kit.sync(ctx);
    });
    return t;
  }

  test("an agent queue has the default five states and a five-minute lease that returns an unrenewed ticket", async () => {
    const t = await syncedKit();
    const definition = toQueueDef("board", kit.queues.board);
    expect(
      definition.states.map((state) => [state.name, state.category]),
    ).toEqual([
      ["open", "unstarted"],
      ["working", "started"],
      ["waiting", "waiting"],
      ["resolved", "done"],
      ["canceled", "canceled"],
    ]);
    expect(definition.policy.leaseMs).toBe(5 * MINUTE);

    const ticketId = await t.run((ctx) =>
      kit.open(ctx, {
        actor: REQ,
        fields: { amount: 1 },
        queue: "board",
        title: "lease",
      }),
    );
    const claim = await t.run((ctx) => kit.claim(ctx, { actor: A, ticketId }));
    const rows = await transitionsOf(t, kit, ticketId);
    const claimedAt = rows.find((row) => row.type === "claimed")?.at;
    expect(claim.ok && claim.leaseExpiresAt).toBe(
      (claimedAt ?? 0) + 5 * MINUTE,
    );

    await drain(t, 4 * MINUTE);
    const stillHeld = present(await t.run((ctx) => kit.get(ctx, { ticketId })));
    expect(stillHeld.ticket).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
    });
    await drain(t, 2 * MINUTE);
    const returned = present(await t.run((ctx) => kit.get(ctx, { ticketId })));
    expect(returned.ticket).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
      state: "open",
    });
    expect(returned.ticket.assigneeRef).toBeUndefined();
  });

  test("a desk queue lands waiting tickets in pending or on_hold by what they wait on and runs with no lease", async () => {
    const t = await syncedKit();
    const stored = present(
      await t.run((ctx) => kit.getQueue(ctx, { name: "desk" })),
    );
    expect(stored.states).toEqual([
      { category: "unstarted", name: "new" },
      { category: "started", name: "open" },
      { category: "waiting", name: "pending", on: "requester" },
      { category: "waiting", name: "on_hold", on: "external" },
      { category: "done", name: "solved" },
      { category: "canceled", name: "canceled" },
    ]);
    expect(stored.policy.leaseMs).toBeNull();

    const ticketId = await t.run((ctx) =>
      kit.open(ctx, { actor: REQ, queue: "desk", title: "help" }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket.state,
    ).toBe("new");
    const claim = await t.run((ctx) =>
      kit.claim(ctx, { actor: HUMAN, ticketId }),
    );
    const claimSeq = claimSeqOf(claim);
    expect(claim.ok && claim.state).toBe("open");
    expect(claim.ok && claim.leaseExpiresAt).toBeUndefined();

    await t.run((ctx) =>
      kit.requestInput(ctx, {
        actor: HUMAN,
        body: "more details?",
        claimSeq,
        queue: "desk",
        ticketId,
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket,
    ).toMatchObject({ state: "pending", waitingOn: "requester" });
    await t.run((ctx) =>
      kit.reply(ctx, { actor: REQ, body: "here", queue: "desk", ticketId }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket.state,
    ).toBe("open");

    await t.run((ctx) =>
      kit.hold(ctx, {
        actor: HUMAN,
        claimSeq,
        ticketId,
        waitingOn: "external",
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket,
    ).toMatchObject({ state: "on_hold", waitingOn: "external" });
    await t.run((ctx) => kit.resume(ctx, { actor: HUMAN, claimSeq, ticketId }));
    await t.run((ctx) =>
      kit.resolve(ctx, {
        actor: HUMAN,
        claimSeq,
        queue: "desk",
        resolution: "completed",
        ticketId,
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket,
    ).toMatchObject({ category: "done", state: "solved" });
  });

  test("a project queue has backlog, todo, in_progress, in_review, done and canceled, no lease, and is never sealed", async () => {
    const t = await syncedKit();
    const stored = present(
      await t.run((ctx) => kit.getQueue(ctx, { name: "eng" })),
    );
    expect(stored.states.map((state) => [state.name, state.category])).toEqual([
      ["backlog", "backlog"],
      ["todo", "unstarted"],
      ["in_progress", "started"],
      ["in_review", "started"],
      ["done", "done"],
      ["canceled", "canceled"],
    ]);
    expect(stored.policy).toMatchObject({
      leaseMs: null,
      reopenWindowMs: null,
    });

    const ticketId = await t.run((ctx) =>
      kit.open(ctx, {
        actor: REQ,
        fields: { estimate: 3 },
        queue: "eng",
        title: "csv export",
        to: "backlog",
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket.category,
    ).toBe("backlog");
    await t.run((ctx) =>
      kit.move(ctx, { actor: LEAD, queue: "eng", ticketId, to: "todo" }),
    );
    const claim = await t.run((ctx) => kit.claim(ctx, { actor: A, ticketId }));
    const claimSeq = claimSeqOf(claim);
    expect(claim.ok && claim.state).toBe("in_progress");
    expect(claim.ok && claim.leaseExpiresAt).toBeUndefined();
    await t.run((ctx) =>
      kit.move(ctx, {
        actor: A,
        claimSeq,
        queue: "eng",
        ticketId,
        to: "in_review",
      }),
    );
    await t.run((ctx) =>
      kit.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "eng",
        resolution: "completed",
        ticketId,
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket.state,
    ).toBe("done");

    await drain(t, 400 * DAY);
    const later = present(await t.run((ctx) => kit.get(ctx, { ticketId })));
    expect(later.ticket.closedAt).toBeUndefined();
    const reopened = await t.run((ctx) =>
      kit.reopen(ctx, { actor: REQ, ticketId }),
    );
    expect(reopened).toMatchObject({ category: "unstarted", state: "todo" });
  });

  test("policy overrides passed to a preset win over the preset's own values", () => {
    const agent = toQueueDef(
      "a",
      defineQueue(agentQueue({ policy: { leaseMs: MINUTE, maxHops: 2 } })),
    );
    expect(agent.policy).toMatchObject({
      leaseMs: MINUTE,
      maxHops: 2,
      maxReturns: 3,
    });
    const desk = toQueueDef(
      "d",
      defineQueue(
        deskQueue({ policy: { leaseMs: 10_000, reopenWindowMs: 0 } }),
      ),
    );
    expect(desk.policy).toMatchObject({ leaseMs: 10_000, reopenWindowMs: 0 });
    const project = toQueueDef(
      "p",
      defineQueue(projectQueue({ policy: { reopenWindowMs: DAY } })),
    );
    expect(project.policy).toMatchObject({
      leaseMs: null,
      reopenWindowMs: DAY,
    });
    const leased = toQueueDef(
      "p",
      defineQueue(projectQueue({ policy: { leaseMs: 1000 } })),
    );
    expect(leased.policy).toMatchObject({
      leaseMs: 1000,
      reopenWindowMs: null,
    });
    const kept = toQueueDef(
      "f",
      defineQueue(
        deskQueue({
          fields: { topic: { required: true, type: "string" } },
          result: { code: { type: "number" } },
        }),
      ),
    );
    expect(kept.fields).toEqual([
      { key: "topic", options: undefined, required: true, type: "string" },
    ]);
    expect(kept.resultFields).toEqual([
      { key: "code", options: undefined, required: false, type: "number" },
    ]);
    // Hosts see the preset objects' keys in this order (Object.keys, JSON), as on main.
    const full = {
      fields: { topic: { type: "string" as const } },
      policy: { maxHops: 2 },
      result: { code: { type: "number" as const } },
    };
    expect(Object.keys(agentQueue(full))).toEqual([
      "fields",
      "result",
      "policy",
    ]);
    expect(Object.keys(deskQueue(full))).toEqual([
      "states",
      "fields",
      "result",
      "policy",
    ]);
    expect(Object.keys(projectQueue(full))).toEqual([
      "states",
      "fields",
      "result",
      "policy",
    ]);
    expect(Object.keys(projectQueue(full).policy ?? {})).toEqual([
      "leaseMs",
      "reopenWindowMs",
      "maxHops",
    ]);
    expect(Object.keys(DESK_STATES)).toEqual([
      "new",
      "open",
      "pending",
      "on_hold",
      "solved",
      "canceled",
    ]);
    expect(Object.keys(DESK_STATES.pending)).toEqual(["category", "on"]);
    expect(Object.keys(PROJECT_STATES)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "canceled",
    ]);
  });

  test("a custom preset function like the spec's reportQueue works with defineQueue, sync and a full report", async () => {
    const t = await syncedKit();
    const stored = present(
      await t.run((ctx) => kit.getQueue(ctx, { name: "reports" })),
    );
    expect(stored.states).toEqual([
      { category: "unstarted", name: "new" },
      { category: "started", name: "reviewing" },
      { category: "waiting", name: "need_info", on: "requester" },
      { category: "done", name: "actioned" },
      { category: "done", name: "dismissed" },
      { category: "canceled", name: "withdrawn" },
    ]);
    expect(stored.fields).toEqual([
      {
        key: "reason",
        options: ["cheating", "abuse", "spam"],
        required: true,
        type: "enum",
      },
    ]);
    expect(stored.resultFields).toEqual([
      {
        key: "action",
        options: ["none", "warning", "ban"],
        required: true,
        type: "enum",
      },
    ]);
    expect(stored.policy).toMatchObject({
      dueInMs: DAY,
      escalateTo: "trust-leads",
      leaseMs: null,
    });

    const untyped = ticketTools(kit, { party: REQ });
    await expectCode(
      t.run((ctx) =>
        untyped.open.handler(ctx, {
          fields: { reason: "rude" },
          queue: "reports",
          title: "r",
        }),
      ),
      "INVALID_FIELD",
    );
    const ticketId = await t.run((ctx) =>
      kit.open(ctx, {
        actor: REQ,
        fields: { reason: "cheating" },
        queue: "reports",
        title: "cheater",
      }),
    );
    const opened = present(await t.run((ctx) => kit.get(ctx, { ticketId })));
    expect(opened.ticket).toMatchObject({
      dueAt: opened.ticket.createdAt + DAY,
      state: "new",
    });

    const claim = await t.run((ctx) => kit.claim(ctx, { actor: A, ticketId }));
    const claimSeq = claimSeqOf(claim);
    expect(claim.ok && claim.state).toBe("reviewing");
    await t.run((ctx) =>
      kit.requestInput(ctx, {
        actor: A,
        body: "which match?",
        claimSeq,
        fields: ["reason"],
        queue: "reports",
        ticketId,
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket.state,
    ).toBe("need_info");
    await t.run((ctx) =>
      kit.reply(ctx, {
        actor: REQ,
        body: "match 7",
        fields: { reason: "abuse" },
        queue: "reports",
        ticketId,
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket,
    ).toMatchObject({ fields: { reason: "abuse" }, state: "reviewing" });

    await expectCode(
      t.run((ctx) =>
        kit.resolve(ctx, {
          actor: A,
          claimSeq,
          queue: "reports",
          resolution: "completed",
          ticketId,
        }),
      ),
      "MISSING_FIELD",
    );
    await t.run((ctx) =>
      kit.resolve(ctx, {
        actor: A,
        claimSeq,
        queue: "reports",
        resolution: "completed",
        result: { action: "ban" },
        ticketId,
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId }))).ticket,
    ).toMatchObject({ result: { action: "ban" }, state: "actioned" });

    const second = await t.run((ctx) =>
      kit.open(ctx, {
        actor: REQ,
        fields: { reason: "spam" },
        queue: "reports",
        title: "false alarm",
      }),
    );
    const secondSeq = claimSeqOf(
      await t.run((ctx) => kit.claim(ctx, { actor: A, ticketId: second })),
    );
    await t.run((ctx) =>
      kit.resolve(ctx, {
        actor: A,
        claimSeq: secondSeq,
        queue: "reports",
        resolution: "rejected",
        result: { action: "none" },
        ticketId: second,
        to: "dismissed",
      }),
    );
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId: second }))).ticket,
    ).toMatchObject({ resolution: "rejected", state: "dismissed" });

    const third = await t.run((ctx) =>
      kit.open(ctx, {
        actor: REQ,
        fields: { reason: "spam" },
        queue: "reports",
        title: "changed my mind",
      }),
    );
    await t.run((ctx) => kit.cancel(ctx, { actor: REQ, ticketId: third }));
    expect(
      present(await t.run((ctx) => kit.get(ctx, { ticketId: third }))).ticket,
    ).toMatchObject({ category: "canceled", state: "withdrawn" });
  });

  test("toQueueDef fills every default: five states, the agent lease, a seven-day reopen window and the guardrail counts", () => {
    const definition = toQueueDef("plain", defineQueue({}));
    expect(definition).toEqual({
      fields: [],
      name: "plain",
      policy: {
        dueInMs: undefined,
        escalateOnDue: undefined,
        escalateTo: undefined,
        leaseMs: 5 * MINUTE,
        maxHops: 6,
        maxMessages: 200,
        maxOpenPerRequester: 50,
        maxReturns: 3,
        reopenWindowMs: 7 * DAY,
      },
      resultFields: [],
      states: [
        { category: "unstarted", name: "open" },
        { category: "started", name: "working" },
        { category: "waiting", name: "waiting" },
        { category: "done", name: "resolved" },
        { category: "canceled", name: "canceled" },
      ],
    });
    // Hosts see these keys in this order (Object.keys, JSON), as on main.
    expect(Object.keys(definition)).toEqual([
      "name",
      "states",
      "fields",
      "resultFields",
      "policy",
    ]);
    expect(Object.keys(definition.policy)).toEqual([
      "leaseMs",
      "reopenWindowMs",
      "maxHops",
      "maxReturns",
      "maxMessages",
      "maxOpenPerRequester",
    ]);
    expect(Object.keys(definition.states[0] ?? {})).toEqual([
      "name",
      "category",
    ]);
    expect(Object.keys(DEFAULT_POLICY)).toEqual([
      "leaseMs",
      "reopenWindowMs",
      "maxHops",
      "maxReturns",
      "maxMessages",
      "maxOpenPerRequester",
    ]);
    expect(Object.keys(DEFAULT_LIMITS)).toEqual([
      "maxBodyChars",
      "maxStringChars",
      "maxFields",
      "maxBlockers",
      "maxBlocked",
      "maxGraphWalk",
      "opensPerMinute",
      "messagesPerMinute",
    ]);
    expect(Object.keys(LIMIT_CEILINGS)).toEqual([
      "maxBlockers",
      "maxBlocked",
      "maxGraphWalk",
    ]);
    expect(Object.keys(SYSTEM_PARTY)).toEqual(["ref", "kind"]);
  });

  test("toQueueDef keeps explicit null, zero and false policy values instead of replacing them with defaults", () => {
    const definition = toQueueDef(
      "explicit",
      defineQueue({
        policy: {
          escalateOnDue: false,
          leaseMs: null,
          maxHops: 0,
          maxMessages: 0,
          maxOpenPerRequester: 0,
          maxReturns: 0,
          reopenWindowMs: null,
        },
      }),
    );
    expect(definition.policy).toMatchObject({
      escalateOnDue: false,
      leaseMs: null,
      maxHops: 0,
      maxMessages: 0,
      maxOpenPerRequester: 0,
      maxReturns: 0,
      reopenWindowMs: null,
    });
    expect(
      toQueueDef("zero", defineQueue({ policy: { reopenWindowMs: 0 } })).policy
        .reopenWindowMs,
    ).toBe(0);
  });

  test("toQueueDef copies field definitions: required defaults to false and options only exist on enums", () => {
    const options = ["EUR", "USD"] as const;
    const definition = toQueueDef(
      "fields",
      defineQueue({
        fields: inOrder(
          {
            amount: { required: true, type: "number" },
            currency: { options, type: "enum" },
            note: { type: "string" },
            urgent: { type: "boolean" },
          } as const,
          ["amount", "note", "urgent", "currency"],
        ),
        result: { ok: { required: true, type: "boolean" } },
      }),
    );
    expect(definition.fields).toEqual([
      { key: "amount", options: undefined, required: true, type: "number" },
      { key: "note", options: undefined, required: false, type: "string" },
      { key: "urgent", options: undefined, required: false, type: "boolean" },
      {
        key: "currency",
        options: ["EUR", "USD"],
        required: false,
        type: "enum",
      },
    ]);
    expect(definition.resultFields).toEqual([
      { key: "ok", options: undefined, required: true, type: "boolean" },
    ]);
    expect(definition.fields[3]?.options).not.toBe(options);
    // Hosts see a field definition's keys in this order, as on main.
    expect(definition.fields.map((field) => Object.keys(field))).toEqual([
      ["key", "type", "required"],
      ["key", "type", "required"],
      ["key", "type", "required"],
      ["key", "type", "required", "options"],
    ]);
  });

  test("toQueueDef keeps a custom queue's states in order with the waiting target", () => {
    const definition = toQueueDef(
      "custom",
      defineQueue(reportQueue({ escalateTo: "x" })),
    );
    expect(definition.states.map((state) => state.name)).toEqual([
      "new",
      "reviewing",
      "need_info",
      "actioned",
      "dismissed",
      "withdrawn",
    ]);
    expect(definition.states[2]).toEqual({
      category: "waiting",
      name: "need_info",
      on: "requester",
    });
    expect(definition.policy).toMatchObject({
      dueInMs: DAY,
      escalateTo: "x",
      leaseMs: null,
    });
  });

  test("toValues drops undefined, keeps null and every scalar, and passes undefined through", () => {
    // eslint-disable-next-line unicorn/no-useless-undefined -- the test calls toValues with undefined to cover that branch
    expect(toValues(undefined)).toBeUndefined();
    expect(toValues({})).toEqual({});
    const values = toValues({
      a: 1,
      b: undefined,
      c: null,
      d: "text",
      e: false,
      f: 0,
      g: "",
    });
    expect(values).toEqual({ a: 1, c: null, d: "text", e: false, f: 0, g: "" });
    expect(values).not.toHaveProperty("b");
    expect(Object.keys(values ?? {})).toEqual(["a", "c", "d", "e", "f", "g"]);
  });

  describe("isIn", () => {
    test("isIn accepts a ticket of that queue whose fields and result fit the definition", async () => {
      const ticket = await agentTicket({ resolve: true });
      expect(lab.isIn(ticket, "agent")).toBe(true);
      expect(
        lab.isIn(
          { ...ticket, fields: { ...ticket.fields, note: null } },
          "agent",
        ),
      ).toBe(true);
    });

    test("isIn narrows the ticket so declared fields have their declared types", async () => {
      const ticket = await agentTicket({ resolve: true });
      if (!lab.isIn(ticket, "agent"))
        throw new Error("the ticket should be in the agent queue");
      const amount: null | number | undefined = ticket.fields.amount;
      const ok: boolean | null | undefined = ticket.result?.ok;
      expect(amount).toBe(49);
      expect(ok).toBe(true);
    });

    test("isIn refuses a ticket from another queue", async () => {
      const ticket = await agentTicket({ resolve: false });
      expect(lab.isIn(ticket, "people")).toBe(false);
      expect(lab.isIn(ticket, "humans")).toBe(false);
    });

    test("isIn refuses a field value of the wrong type or outside the enum options", async () => {
      const ticket = await agentTicket({ resolve: false });
      expect(lab.isIn({ ...ticket, fields: { amount: "49" } }, "agent")).toBe(
        false,
      );
      expect(
        lab.isIn({ ...ticket, fields: { amount: 49, urgent: "yes" } }, "agent"),
      ).toBe(false);
      expect(
        lab.isIn({ ...ticket, fields: { amount: 49, note: 3 } }, "agent"),
      ).toBe(false);
      expect(
        lab.isIn(
          { ...ticket, fields: { amount: 49, currency: "GBP" } },
          "agent",
        ),
      ).toBe(false);
      expect(
        lab.isIn({ ...ticket, fields: { amount: 49, currency: 1 } }, "agent"),
      ).toBe(false);
    });

    test("isIn refuses a result value that does not fit the result definition", async () => {
      const ticket = await agentTicket({ resolve: true });
      expect(lab.isIn({ ...ticket, result: { ok: "yes" } }, "agent")).toBe(
        false,
      );
      expect(
        lab.isIn({ ...ticket, result: { ok: true, ref: 5 } }, "agent"),
      ).toBe(false);
    });
  });
});
