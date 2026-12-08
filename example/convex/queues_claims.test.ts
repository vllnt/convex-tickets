/// <reference types="vite/client" />
import type { FunctionArgs } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import type {
  FieldsSpec,
  Limits,
  ListFilter,
  Party,
  QueueMap,
  StatesSpec,
  TicketsErrorCode,
  TicketsErrorData,
} from "../../src/client/index.js";
import {
  defineQueue,
  isTicketsError,
  Tickets,
  // eslint-disable-next-line unicorn/prevent-abbreviations -- toQueueDef is the published name from the package entry
  toQueueDef,
} from "../../src/client/index.js";
import { deskQueue } from "../../src/client/presets.js";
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
  lab,
  LEAD,
  MINUTE,
  REQ,
  setup,
  syncLab,
  times,
} from "./harness_helper.js";

afterEach(() => {
  vi.useRealTimers();
});

const mutations = components.tickets.mutations;
const queries = components.tickets.queries;
type SyncQueue = FunctionArgs<typeof mutations.sync>["queues"][number];
type OpenArgs = FunctionArgs<typeof mutations.open>;
type ProjState =
  "backlog" | "canceled" | "done" | "in_progress" | "in_review" | "todo";

const SYSTEM_REF = "system:tickets";

function mount<TQueues extends QueueMap>(
  queues: TQueues,
  limits?: Partial<Limits>,
) {
  return new Tickets(components.tickets, {
    ...definedProps({ limits }),
    onEvent: internal.internal_mutations.recordOnly,
    queues,
  });
}

async function ready(): Promise<T> {
  const t = setup();
  await syncLab(t);
  return t;
}

async function readyWith<TQueues extends QueueMap>(
  client: Tickets<TQueues>,
): Promise<T> {
  const t = setup();
  await t.run((ctx) => client.sync(ctx));
  return t;
}

async function ticketOf(t: T, ticketId: string) {
  const detail = await t.run((ctx) => lab.get(ctx, { ticketId }));
  if (!detail) throw new Error(`ticket ${ticketId} is missing`);
  return detail.ticket;
}

async function claimOk(t: T, ticketId: string, actor: Party) {
  const result = await t.run((ctx) => lab.claim(ctx, { actor, ticketId }));
  if (!result.ok)
    throw new Error(`claim of ${ticketId} lost with ${result.reason}`);
  return result;
}

async function transitionsOf(t: T, ticketId: string) {
  const result = await t.run((ctx) =>
    lab.listTransitions(ctx, {
      paginationOpts: { cursor: null, numItems: 100 },
      ticketId,
    }),
  );
  return result.page;
}

async function ticketsErrorOf(
  promise: Promise<unknown>,
): Promise<TicketsErrorData> {
  const error: unknown = await promise.catch((error_: unknown) => error_);
  if (!isTicketsError(error))
    throw new Error(`expected a tickets error, got ${String(error)}`);
  return error.data;
}

/** Move the fake clock forward without firing any timer, as if a timer were late. */
function jump(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

/** convex-test can pin a function's clock slightly past the fake clock, so compare within 100 ms. */
function expectNear(actual: number | undefined, expected: number): void {
  expect(actual).toBeGreaterThanOrEqual(expected);
  expect(actual).toBeLessThan(expected + 100);
}

/** An id with the format convex-test gives ticket ids (digits, then the table name) and no document behind it. */
function missingTicketId(real: string): string {
  return real.replace(/^[0-9]+/, (digits) => "9".repeat(digits.length));
}

const openPeople = (
  t: T,
  title = "job",
  { actor = REQ, priority }: { actor?: Party; priority?: number } = {},
): Promise<string> =>
  t.run((ctx) =>
    lab.open(ctx, {
      actor,
      ...definedProps({ priority }),
      queue: "people",
      title,
    }),
  );

const openAgent = (t: T, amount = 1, actor: Party = REQ): Promise<string> =>
  t.run((ctx) =>
    lab.open(ctx, { actor, fields: { amount }, queue: "agent", title: "job" }),
  );

type ProjOptions = {
  actor?: Party;
  parentId?: string;
  priority?: number;
  subjectRef?: string;
  to?: ProjState;
};
const openProj = (
  t: T,
  title: string,
  options: ProjOptions = {},
): Promise<string> =>
  t.run((ctx) =>
    lab.open(ctx, {
      actor: options.actor ?? REQ,
      ...definedProps({
        parentId: options.parentId,
        priority: options.priority,
      }),
      queue: "proj",
      ...definedProps({ subjectRef: options.subjectRef }),
      title,
      ...definedProps({ to: options.to }),
    }),
  );

const openRaw = (
  t: T,
  args: Partial<OpenArgs> = {},
  without?: "fields",
): Promise<string> => {
  const { fields, ...rest } = {
    actor: REQ,
    fields: { amount: 1 },
    queue: "agent",
    title: "job",
    ...args,
  };
  const sent = without === "fields" ? rest : { ...rest, fields };
  return t.run((ctx) => ctx.runMutation(mutations.open, sent));
};

const rawSync = (
  t: T,
  queues: SyncQueue[],
  extra: Partial<Omit<FunctionArgs<typeof mutations.sync>, "queues">> = {},
) => t.run((ctx) => ctx.runMutation(mutations.sync, { queues, ...extra }));

const storedQueue = (t: T, name: string) =>
  t.run((ctx) => ctx.runQuery(queries.getQueue, { name }));

type HolderArgs = { actor: Party; claimSeq: number; ticketId: string };
type HolderWrite = {
  verb: string;
  write: (t: T, args: HolderArgs) => Promise<unknown>;
};

const FENCED_WRITES: HolderWrite[] = [
  { verb: "renew", write: (t, a) => t.run((ctx) => lab.renew(ctx, a)) },
  { verb: "release", write: (t, a) => t.run((ctx) => lab.release(ctx, a)) },
  {
    verb: "requestInput",
    write: (t, a) =>
      t.run((ctx) => lab.requestInput(ctx, { ...a, body: "need more" })),
  },
  { verb: "hold", write: (t, a) => t.run((ctx) => lab.hold(ctx, a)) },
  {
    verb: "handoff",
    write: (t, a) =>
      t.run((ctx) => lab.handoff(ctx, { ...a, toQueue: "people" })),
  },
  {
    verb: "resolve",
    write: (t, a) =>
      t.run((ctx) => lab.resolve(ctx, { ...a, resolution: "failed" })),
  },
  {
    verb: "escalate",
    write: (t, a) =>
      t.run((ctx) => lab.escalate(ctx, { ...a, reason: "stuck" })),
  },
];
const HOLDER_WRITES: HolderWrite[] = [
  ...FENCED_WRITES,
  {
    verb: "move",
    write: (t, a) => t.run((ctx) => lab.move(ctx, { ...a, to: "working" })),
  },
];

describe("sync", () => {
  test("getQueue is null for every queue before sync", async () => {
    const t = setup();
    expect(
      await t.run((ctx) => lab.getQueue(ctx, { name: "agent" })),
    ).toBeNull();
    expect(
      await t.run((ctx) => lab.getQueue(ctx, { name: "proj" })),
    ).toBeNull();
  });

  test("getQueue is null for a name that was never synced", async () => {
    const t = await ready();
    expect(await storedQueue(t, "never-synced")).toBeNull();
  });

  test("a queue with no states gets the default five", async () => {
    const t = await ready();
    const queue = await t.run((ctx) => lab.getQueue(ctx, { name: "people" }));
    expect(queue?.states).toEqual([
      { category: "unstarted", name: "open" },
      { category: "started", name: "working" },
      { category: "waiting", name: "waiting" },
      { category: "done", name: "resolved" },
      { category: "canceled", name: "canceled" },
    ]);
  });

  test("a queue with its own states keeps their order, categories and wait targets", async () => {
    const t = await ready();
    const desk = await t.run((ctx) => lab.getQueue(ctx, { name: "humans" }));
    expect(desk?.states).toEqual([
      { category: "unstarted", name: "new" },
      { category: "started", name: "open" },
      { category: "waiting", name: "pending", on: "requester" },
      { category: "waiting", name: "on_hold", on: "external" },
      { category: "done", name: "solved" },
      { category: "canceled", name: "canceled" },
    ]);
    const proj = await t.run((ctx) => lab.getQueue(ctx, { name: "proj" }));
    expect(proj?.states.map((s) => `${s.name}:${s.category}`)).toEqual([
      "backlog:backlog",
      "todo:unstarted",
      "in_progress:started",
      "in_review:started",
      "done:done",
      "canceled:canceled",
    ]);
  });

  test("a queue with no policy gets a 5 minute lease, a 7 day reopen window and the default caps", async () => {
    const t = setup();
    const client = mount({ plain: defineQueue({}) });
    await t.run((ctx) => client.sync(ctx));
    const queue = await storedQueue(t, "plain");
    expect(queue?.policy).toEqual({
      leaseMs: 5 * MINUTE,
      maxHops: 6,
      maxMessages: 200,
      maxOpenPerRequester: 50,
      maxReturns: 3,
      reopenWindowMs: 7 * DAY,
    });
    expect(queue?.schemaVersion).toBe(1);
  });

  test("sync reports created, then unchanged, and bumps schemaVersion only on a real change", async () => {
    const t = setup();
    const v1 = mount({
      jobs: defineQueue({ fields: { n: { type: "number" } } }),
    });
    expect(await t.run((ctx) => v1.sync(ctx))).toEqual({
      created: ["jobs"],
      unchanged: [],
      updated: [],
    });
    const created = await storedQueue(t, "jobs");
    expect(created?.schemaVersion).toBe(1);

    vi.advanceTimersByTime(1000);
    expect(await t.run((ctx) => v1.sync(ctx))).toEqual({
      created: [],
      unchanged: ["jobs"],
      updated: [],
    });
    const same = await storedQueue(t, "jobs");
    expect(same?.schemaVersion).toBe(1);
    expect(same?.updatedAt).toBe(created?.updatedAt);

    const v2 = mount({
      jobs: defineQueue({
        fields: { n: { type: "number" } },
        policy: { maxHops: 9 },
      }),
    });
    expect(await t.run((ctx) => v2.sync(ctx))).toEqual({
      created: [],
      unchanged: [],
      updated: ["jobs"],
    });
    const changed = await storedQueue(t, "jobs");
    expect(changed?.schemaVersion).toBe(2);
    expect(changed?.policy.maxHops).toBe(9);
    expect(changed?.updatedAt).toBeGreaterThan(created?.updatedAt ?? 0);

    expect(await t.run((ctx) => v2.sync(ctx))).toEqual({
      created: [],
      unchanged: ["jobs"],
      updated: [],
    });
    const queue = await storedQueue(t, "jobs");
    expect(queue?.schemaVersion).toBe(2);
  });

  test("sync sorts a mixed batch into created, updated and unchanged", async () => {
    const t = setup();
    const first = mount({ one: defineQueue({}), two: defineQueue({}) });
    await t.run((ctx) => first.sync(ctx));
    const second = mount(
      inOrder(
        {
          one: defineQueue({}),
          three: defineQueue({}),
          two: defineQueue({ policy: { maxMessages: 10 } }),
        },
        ["one", "two", "three"],
      ),
    );
    expect(await t.run((ctx) => second.sync(ctx))).toEqual({
      created: ["three"],
      unchanged: ["one"],
      updated: ["two"],
    });
  });

  const BASE_STATES: StatesSpec = inOrder(
    {
      doing: { category: "started" },
      done: { category: "done" },
      gone: { category: "canceled" },
      later: { category: "unstarted" },
      new: { category: "unstarted" },
      review: { category: "started" },
      shipped: { category: "done" },
      triage: { category: "backlog" },
    },
    ["new", "later", "triage", "doing", "review", "done", "shipped", "gone"],
  );
  const queueWith = (states: StatesSpec) =>
    mount({ q: defineQueue({ states }) });
  const without = (name: string): StatesSpec =>
    Object.fromEntries(
      Object.entries(BASE_STATES).filter(([state]) => state !== name),
    );

  const categoryChanges: { name: string; states: StatesSpec }[] = [
    {
      name: "started to waiting",
      states: { ...BASE_STATES, review: { category: "waiting" } },
    },
    {
      name: "backlog to unstarted",
      states: { ...BASE_STATES, triage: { category: "unstarted" } },
    },
    {
      name: "done to canceled",
      states: { ...BASE_STATES, shipped: { category: "canceled" } },
    },
  ];

  test.each(categoryChanges)(
    "sync refuses to change the category of a state ($name) with STATE_CATEGORY_CHANGED",
    async ({ states }) => {
      const base = queueWith(BASE_STATES);
      const t = await readyWith(base);
      await expectCode(
        t.run((ctx) => queueWith(states).sync(ctx)),
        "STATE_CATEGORY_CHANGED",
      );
      const stored = await storedQueue(t, "q");
      expect(stored?.states).toEqual(
        Object.entries(BASE_STATES).map(([name, spec]) => ({
          category: spec.category,
          name,
        })),
      );
      expect(stored?.schemaVersion).toBe(1);
    },
  );

  test("sync refuses to drop a state that a ticket is in with STATE_IN_USE", async () => {
    const base = queueWith(BASE_STATES);
    const t = await readyWith(base);
    await t.run((ctx) =>
      base.open(ctx, { actor: REQ, queue: "q", title: "stuck in new" }),
    );
    await expectCode(
      t.run((ctx) => queueWith(without("new")).sync(ctx)),
      "STATE_IN_USE",
    );
    const stored = await storedQueue(t, "q");
    expect(stored?.states.map((s) => s.name)).toContain("new");
    expect(stored?.schemaVersion).toBe(1);
  });

  test("sync allows dropping a state that no ticket is in", async () => {
    const base = queueWith(BASE_STATES);
    const t = await readyWith(base);
    await t.run((ctx) =>
      base.open(ctx, { actor: REQ, queue: "q", title: "in new" }),
    );
    const result = await t.run((ctx) => queueWith(without("later")).sync(ctx));
    expect(result.updated).toEqual(["q"]);
    const stored = await storedQueue(t, "q");
    expect(stored?.states.map((s) => s.name)).not.toContain("later");
    expect(stored?.schemaVersion).toBe(2);
  });

  test("sync allows dropping a state once its last ticket moved out", async () => {
    const base = queueWith(BASE_STATES);
    const t = await readyWith(base);
    const ticketId = await t.run((ctx) =>
      base.open(ctx, { actor: REQ, queue: "q", title: "moves on" }),
    );
    await expectCode(
      t.run((ctx) => queueWith(without("new")).sync(ctx)),
      "STATE_IN_USE",
    );
    await t.run((ctx) => base.move(ctx, { actor: REQ, ticketId, to: "later" }));
    const result = await t.run((ctx) => queueWith(without("new")).sync(ctx));
    expect(result.updated).toEqual(["q"]);
  });

  const fieldsV1 = inOrder(
    {
      kind: { options: ["x", "y"], type: "enum" },
      label: { type: "string" },
      size: { type: "number" },
    },
    ["label", "size", "kind"],
  ) satisfies FieldsSpec;
  const resultV1 = inOrder(
    {
      note: { type: "string" },
      outcome: { options: ["ok", "bad"], type: "enum" },
    },
    ["outcome", "note"],
  ) satisfies FieldsSpec;
  const fieldQueue = (fields: FieldsSpec, result: FieldsSpec) =>
    mount({ q: defineQueue({ fields, result }) });

  const fieldChanges: {
    fields: FieldsSpec;
    name: string;
    result: FieldsSpec;
  }[] = [
    {
      fields: inOrder({ kind: fieldsV1.kind, size: fieldsV1.size }, [
        "size",
        "kind",
      ]),
      name: "a removed field",
      result: resultV1,
    },
    {
      fields: { ...fieldsV1, size: { type: "string" } },
      name: "a field that changes type",
      result: resultV1,
    },
    {
      fields: { ...fieldsV1, kind: { options: ["x"], type: "enum" } },
      name: "a dropped enum option",
      result: resultV1,
    },
    {
      fields: { ...fieldsV1, kind: { type: "string" } },
      name: "an enum field turned into a string",
      result: resultV1,
    },
    {
      fields: fieldsV1,
      name: "a removed result field",
      result: { outcome: resultV1.outcome },
    },
    {
      fields: fieldsV1,
      name: "a result field that changes type",
      result: { ...resultV1, note: { type: "number" } },
    },
    {
      fields: fieldsV1,
      name: "a dropped result enum option",
      result: { ...resultV1, outcome: { options: ["ok"], type: "enum" } },
    },
  ];

  test.each(fieldChanges)(
    "sync refuses $name with FIELD_CHANGED and keeps the stored queue",
    async ({ fields, result }) => {
      const t = await readyWith(fieldQueue(fieldsV1, resultV1));
      await expectCode(
        t.run((ctx) => fieldQueue(fields, result).sync(ctx)),
        "FIELD_CHANGED",
      );
      const stored = await storedQueue(t, "q");
      expect(stored?.schemaVersion).toBe(1);
      expect(stored?.fields.map((f) => f.key)).toEqual([
        "label",
        "size",
        "kind",
      ]);
      expect(stored?.resultFields.map((f) => f.key)).toEqual([
        "outcome",
        "note",
      ]);
    },
  );

  test("sync allows a new field, a new result field and a new enum option, and new tickets carry the new schemaVersion", async () => {
    const v1 = fieldQueue(fieldsV1, resultV1);
    const t = await readyWith(v1);
    const before = await t.run((ctx) =>
      v1.open(ctx, { actor: REQ, queue: "q", title: "old shape" }),
    );
    const v2 = fieldQueue(
      {
        ...fieldsV1,
        extra: { type: "boolean" },
        kind: { options: ["x", "y", "z"], type: "enum" },
      },
      {
        ...resultV1,
        more: { type: "string" },
        outcome: { options: ["ok", "bad", "meh"], type: "enum" },
      },
    );
    const result = await t.run((ctx) => v2.sync(ctx));
    expect(result.updated).toEqual(["q"]);
    const stored = await storedQueue(t, "q");
    expect(stored?.schemaVersion).toBe(2);
    expect(stored?.fields.find((f) => f.key === "kind")?.options).toEqual([
      "x",
      "y",
      "z",
    ]);
    expect(stored?.fields.map((f) => f.key)).toContain("extra");
    expect(stored?.resultFields.map((f) => f.key)).toContain("more");

    const after = await t.run((ctx) =>
      v2.open(ctx, {
        actor: REQ,
        fields: { kind: "z" },
        queue: "q",
        title: "new shape",
      }),
    );
    const stored2 = await ticketOf(t, before);
    expect(stored2.schemaVersion).toBe(1);
    const stored3 = await ticketOf(t, after);
    expect(stored3.schemaVersion).toBe(2);
  });

  const FOUR_STATES: SyncQueue["states"] = [
    { category: "unstarted", name: "new" },
    { category: "started", name: "doing" },
    { category: "done", name: "done" },
    { category: "canceled", name: "gone" },
  ];
  const baseQueue: SyncQueue = {
    ...toQueueDef("q", defineQueue({})),
    states: FOUR_STATES,
  };

  const invalidQueues: { name: string; queues: SyncQueue[] }[] = [
    {
      name: "no unstarted state",
      queues: [
        {
          ...baseQueue,
          states: FOUR_STATES.filter((s) => s.category !== "unstarted"),
        },
      ],
    },
    {
      name: "no started state",
      queues: [
        {
          ...baseQueue,
          states: FOUR_STATES.filter((s) => s.category !== "started"),
        },
      ],
    },
    {
      name: "no done state",
      queues: [
        {
          ...baseQueue,
          states: FOUR_STATES.filter((s) => s.category !== "done"),
        },
      ],
    },
    {
      name: "no canceled state",
      queues: [
        {
          ...baseQueue,
          states: FOUR_STATES.filter((s) => s.category !== "canceled"),
        },
      ],
    },
    { name: "no states at all", queues: [{ ...baseQueue, states: [] }] },
    {
      name: "an on target on a started state",
      queues: [
        {
          ...baseQueue,
          states: FOUR_STATES.map((s) =>
            s.category === "started" ? { ...s, on: "requester" as const } : s,
          ),
        },
      ],
    },
    {
      name: "two states with the same name",
      queues: [
        {
          ...baseQueue,
          states: [...FOUR_STATES, { category: "backlog", name: "new" }],
        },
      ],
    },
    {
      name: "a state with an empty name",
      queues: [
        {
          ...baseQueue,
          states: [...FOUR_STATES, { category: "backlog", name: "" }],
        },
      ],
    },
    {
      name: "an enum field without options",
      queues: [
        { ...baseQueue, fields: [{ key: "k", required: false, type: "enum" }] },
      ],
    },
    {
      name: "an enum field with an empty option list",
      queues: [
        {
          ...baseQueue,
          fields: [{ key: "k", options: [], required: false, type: "enum" }],
        },
      ],
    },
    {
      name: "options on a field that is not an enum",
      queues: [
        {
          ...baseQueue,
          fields: [
            { key: "k", options: ["a"], required: false, type: "string" },
          ],
        },
      ],
    },
    {
      name: "an enum result field without options",
      queues: [
        {
          ...baseQueue,
          resultFields: [{ key: "k", required: false, type: "enum" }],
        },
      ],
    },
    {
      name: "two fields with the same key",
      queues: [
        {
          ...baseQueue,
          fields: [
            { key: "k", required: false, type: "string" },
            { key: "k", required: false, type: "number" },
          ],
        },
      ],
    },
    {
      name: "a field with an empty key",
      queues: [
        {
          ...baseQueue,
          fields: [{ key: "", required: false, type: "string" }],
        },
      ],
    },
    {
      name: "an escalateTo that is not a defined queue",
      queues: [
        { ...baseQueue, policy: { ...baseQueue.policy, escalateTo: "ghost" } },
      ],
    },
    {
      name: "an escalateTo that is the queue itself",
      queues: [
        { ...baseQueue, policy: { ...baseQueue.policy, escalateTo: "q" } },
      ],
    },
    { name: "two queues with the same name", queues: [baseQueue, baseQueue] },
    { name: "an empty queue name", queues: [{ ...baseQueue, name: "" }] },
    {
      name: "a queue name that starts with a dash",
      queues: [{ ...baseQueue, name: "-lead" }],
    },
    {
      name: "a queue name with a slash",
      queues: [{ ...baseQueue, name: "a/b" }],
    },
  ];

  test.each(invalidQueues)(
    "sync refuses a queue with $name with INVALID_QUEUE and writes nothing",
    async ({ queues }) => {
      const t = setup();
      await expectCode(rawSync(t, queues), "INVALID_QUEUE");
      for (const queue of queues)
        expect(await storedQueue(t, queue.name)).toBeNull();
    },
  );

  test("a refused sync writes none of its queues", async () => {
    const t = setup();
    const valid: SyncQueue = { ...baseQueue, name: "fine" };
    const invalid: SyncQueue = { ...baseQueue, name: "broken", states: [] };
    await expectCode(rawSync(t, [valid, invalid]), "INVALID_QUEUE");
    expect(await storedQueue(t, "fine")).toBeNull();
    expect(await storedQueue(t, "broken")).toBeNull();
  });

  const badPolicies: { name: string; policy: Partial<SyncQueue["policy"]> }[] =
    [
      { name: "a negative maxHops", policy: { maxHops: -1 } },
      { name: "a fractional maxHops", policy: { maxHops: 1.5 } },
      { name: "a NaN maxHops", policy: { maxHops: Number.NaN } },
      { name: "a negative maxReturns", policy: { maxReturns: -1 } },
      { name: "a negative maxMessages", policy: { maxMessages: -1 } },
      {
        name: "a negative maxOpenPerRequester",
        policy: { maxOpenPerRequester: -1 },
      },
      { name: "a negative leaseMs", policy: { leaseMs: -5 } },
      {
        name: "an infinite leaseMs",
        policy: { leaseMs: Number.POSITIVE_INFINITY },
      },
      { name: "a leaseMs of 0", policy: { leaseMs: 0 } },
      { name: "a negative reopenWindowMs", policy: { reopenWindowMs: -1 } },
      { name: "a negative dueInMs", policy: { dueInMs: -1 } },
    ];

  test.each(badPolicies)(
    "sync refuses $name with INVALID_QUEUE",
    async ({ policy }) => {
      const t = setup();
      await expectCode(
        rawSync(t, [
          { ...baseQueue, policy: { ...baseQueue.policy, ...policy } },
        ]),
        "INVALID_QUEUE",
      );
      expect(await storedQueue(t, "q")).toBeNull();
    },
  );

  test("sync accepts zero for the hop, return and message caps and for the reopen and due windows", async () => {
    const t = setup();
    const client = mount({
      zero: defineQueue({
        policy: {
          dueInMs: 0,
          maxHops: 0,
          maxMessages: 0,
          maxReturns: 0,
          reopenWindowMs: 0,
        },
      }),
    });
    expect(await t.run((ctx) => client.sync(ctx))).toEqual({
      created: ["zero"],
      unchanged: [],
      updated: [],
    });
  });

  test("sync accepts an escalateTo that an earlier sync wrote", async () => {
    const t = setup();
    const desk = mount({ desk: defineQueue(deskQueue()) });
    const bot = mount({ bot: defineQueue({ policy: { escalateTo: "desk" } }) });
    await t.run((ctx) => desk.sync(ctx));
    expect(await t.run((ctx) => bot.sync(ctx))).toEqual({
      created: ["bot"],
      unchanged: [],
      updated: [],
    });
  });

  test("sync accepts namespaced queue names", async () => {
    const t = setup();
    const client = mount(
      inOrder(
        {
          "billing-humans.eu": defineQueue({}),
          "org_42:billing v2": defineQueue({}),
        },
        ["org_42:billing v2", "billing-humans.eu"],
      ),
    );
    const result = await t.run((ctx) => client.sync(ctx));
    expect(result.created).toEqual(["org_42:billing v2", "billing-humans.eu"]);
  });

  test("sync refuses an onEventHandle that did not come from createFunctionHandle with INVALID_ARGUMENT", async () => {
    const t = setup();
    await expectCode(
      rawSync(t, [baseQueue], { onEventHandle: "not-a-handle" }),
      "INVALID_ARGUMENT",
    );
    expect(await storedQueue(t, "q")).toBeNull();
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "sync refuses a retentionMs of %s with INVALID_ARGUMENT",
    async (retentionMs) => {
      const t = setup();
      const client = new Tickets(components.tickets, {
        queues: { q: defineQueue({}) },
        retentionMs,
      });
      await expectCode(
        t.run((ctx) => client.sync(ctx)),
        "INVALID_ARGUMENT",
      );
    },
  );

  test("sync accepts a retentionMs of 1", async () => {
    const t = setup();
    const client = new Tickets(components.tickets, {
      queues: { q: defineQueue({}) },
      retentionMs: 1,
    });
    expect(await t.run((ctx) => client.sync(ctx))).toEqual({
      created: ["q"],
      unchanged: [],
      updated: [],
    });
  });

  const LIMIT_KEYS: (keyof Limits)[] = [
    "maxBodyChars",
    "maxStringChars",
    "maxFields",
    "maxBlockers",
    "maxBlocked",
    "maxGraphWalk",
    "opensPerMinute",
    "messagesPerMinute",
  ];
  const limitsWith = (key: keyof Limits, value: number): Partial<Limits> => {
    return { [key]: value };
  };

  test.each(LIMIT_KEYS)(
    "sync refuses a %s of 0 with INVALID_ARGUMENT",
    async (key) => {
      const t = setup();
      const client = mount({ q: defineQueue({}) }, limitsWith(key, 0));
      await expectCode(
        t.run((ctx) => client.sync(ctx)),
        "INVALID_ARGUMENT",
      );
    },
  );

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "sync refuses a limit of %s with INVALID_ARGUMENT",
    async (value) => {
      const t = setup();
      const client = mount(
        { q: defineQueue({}) },
        limitsWith("maxFields", value),
      );
      await expectCode(
        t.run((ctx) => client.sync(ctx)),
        "INVALID_ARGUMENT",
      );
    },
  );

  test.each(LIMIT_KEYS)("sync accepts a %s of 1", async (key) => {
    const t = setup();
    const client = mount({ q: defineQueue({}) }, limitsWith(key, 1));
    expect(await t.run((ctx) => client.sync(ctx))).toEqual({
      created: ["q"],
      unchanged: [],
      updated: [],
    });
  });

  test("the limits of the latest sync apply", async () => {
    const tight = mount({ q: defineQueue({}) }, { maxStringChars: 5 });
    const t = await readyWith(tight);
    await expectCode(
      t.run((ctx) =>
        tight.open(ctx, { actor: REQ, queue: "q", title: "123456" }),
      ),
      "TOO_LONG",
    );
    const loose = mount({ q: defineQueue({}) });
    await t.run((ctx) => loose.sync(ctx));
    await t.run((ctx) =>
      loose.open(ctx, { actor: REQ, queue: "q", title: "123456" }),
    );
  });
});

describe("open", () => {
  test("a new ticket lands unstarted in the first unstarted state of its queue", async () => {
    const t = await ready();
    const agent = await ticketOf(t, await openAgent(t));
    const desk = await ticketOf(
      t,
      await t.run((ctx) =>
        lab.open(ctx, { actor: REQ, queue: "humans", title: "x" }),
      ),
    );
    const proj = await ticketOf(t, await openProj(t, "x"));
    expect(agent).toMatchObject({
      category: "unstarted",
      claimSeq: 0,
      hopCount: 0,
      leaseExpiryCount: 0,
      messageCount: 0,
      openBlockers: 0,
      priority: 2,
      queue: "agent",
      requesterKind: "agent",
      requesterRef: REQ.ref,
      schemaVersion: 1,
      state: "open",
    });
    expect(agent.assigneeRef).toBeUndefined();
    expect(desk).toMatchObject({
      category: "unstarted",
      queue: "humans",
      state: "new",
    });
    expect(proj).toMatchObject({
      category: "unstarted",
      queue: "proj",
      state: "todo",
    });
  });

  test("open stores the fields, drops null fields and records an opened transition and one hook event", async () => {
    const t = await ready();
    const ticketId = await openRaw(t, {
      fields: { amount: 5, currency: "EUR", note: null },
    });
    const ticket = await ticketOf(t, ticketId);
    expect(ticket.fields).toEqual({ amount: 5, currency: "EUR" });
    const history = await transitionsOf(t, ticketId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      actorRef: REQ.ref,
      seq: 1,
      toCategory: "unstarted",
      toState: "open",
      type: "opened",
    });
    await drain(t);
    const sent2 = await events(t);
    const sent = sent2.filter((e) => e.ticketId === ticketId);
    expect(sent.map((e) => e.type)).toEqual(["opened"]);
  });

  const badOpens: {
    args: Partial<OpenArgs>;
    code: TicketsErrorCode;
    name: string;
    without?: "fields";
  }[] = [
    {
      args: { fields: { amount: 1, bogus: true } },
      code: "UNKNOWN_FIELD",
      name: "an unknown field key",
    },
    {
      args: { fields: { amount: "5" } },
      code: "INVALID_FIELD",
      name: "a number field given a string",
    },
    {
      args: { fields: { amount: 1, currency: "GBP" } },
      code: "INVALID_FIELD",
      name: "an enum value that is not an option",
    },
    {
      args: { fields: { amount: 1, currency: 5 } },
      code: "INVALID_FIELD",
      name: "an enum field given a number",
    },
    {
      args: { fields: { amount: 1, urgent: "yes" } },
      code: "INVALID_FIELD",
      name: "a boolean field given a string",
    },
    {
      args: { fields: { amount: 1, note: 5 } },
      code: "INVALID_FIELD",
      name: "a string field given a number",
    },
    {
      args: { fields: { amount: Number.POSITIVE_INFINITY } },
      code: "INVALID_FIELD",
      name: "a number field given Infinity",
    },
    {
      args: { fields: { amount: Number.NEGATIVE_INFINITY } },
      code: "INVALID_FIELD",
      name: "a number field given -Infinity",
    },
    {
      args: { fields: { amount: Number.NaN } },
      code: "INVALID_FIELD",
      name: "a number field given NaN",
    },
    {
      args: {},
      code: "MISSING_FIELD",
      name: "no fields object at all",
      without: "fields",
    },
    {
      args: { fields: {} },
      code: "MISSING_FIELD",
      name: "an empty fields object",
    },
    {
      args: { fields: { note: "x" } },
      code: "MISSING_FIELD",
      name: "fields that leave out a required key",
    },
    {
      args: { fields: { amount: null } },
      code: "MISSING_FIELD",
      name: "null on a required field",
    },
    {
      args: { queue: "ghost" },
      code: "UNKNOWN_QUEUE",
      name: "an unknown queue",
    },
    {
      args: { to: "ghost" },
      code: "UNKNOWN_STATE",
      name: "a to state the queue does not have",
    },
    {
      args: { to: "working" },
      code: "INVALID_TARGET",
      name: "a started to state",
    },
    {
      args: { to: "waiting" },
      code: "INVALID_TARGET",
      name: "a waiting to state",
    },
    {
      args: { to: "resolved" },
      code: "INVALID_TARGET",
      name: "a done to state",
    },
    {
      args: { to: "canceled" },
      code: "INVALID_TARGET",
      name: "a canceled to state",
    },
    { args: { title: "" }, code: "INVALID_ARGUMENT", name: "an empty title" },
    { args: { title: "   " }, code: "INVALID_ARGUMENT", name: "a blank title" },
    {
      args: { priority: -1 },
      code: "INVALID_ARGUMENT",
      name: "a priority below 0",
    },
    {
      args: { priority: 5 },
      code: "INVALID_ARGUMENT",
      name: "a priority above 4",
    },
    {
      args: { priority: 1.5 },
      code: "INVALID_ARGUMENT",
      name: "a fractional priority",
    },
    {
      args: { priority: Number.NaN },
      code: "INVALID_ARGUMENT",
      name: "a NaN priority",
    },
  ];

  test.each(badOpens)(
    "open refuses $name with $code and creates no ticket",
    async ({ args, code, without }) => {
      const t = await ready();
      await expectCode(openRaw(t, args, without), code);
      const all = await t.run((ctx) =>
        lab.list(ctx, {
          filter: { by: "requester", requesterRef: REQ.ref },
          paginationOpts: { cursor: null, numItems: 10 },
        }),
      );
      expect(all.page).toEqual([]);
    },
  );

  test.each([0, 4])(
    "open accepts priority %s and stores it",
    async (priority) => {
      const t = await ready();
      const ticket = await ticketOf(t, await openRaw(t, { priority }));
      expect(ticket.priority).toBe(priority);
    },
  );

  test("open accepts a null on an optional field and a to state in the backlog or unstarted category", async () => {
    const t = await ready();
    expect(
      await ticketOf(t, await openProj(t, "planned", { to: "backlog" })),
    ).toMatchObject({
      category: "backlog",
      state: "backlog",
    });
    expect(
      await ticketOf(t, await openProj(t, "ready", { to: "todo" })),
    ).toMatchObject({
      category: "unstarted",
      state: "todo",
    });
    expect(
      await ticketOf(
        t,
        await openRaw(t, { fields: { amount: 1, note: null }, to: "open" }),
      ),
    ).toMatchObject({
      state: "open",
    });
  });

  test("a title at the default length limit is accepted and one character more gets TOO_LONG", async () => {
    const t = await ready();
    await openRaw(t, { title: "t".repeat(1000) });
    await expectCode(openRaw(t, { title: "t".repeat(1001) }), "TOO_LONG");
  });

  describe("with small limits", () => {
    const small = mount(
      {
        q: defineQueue({
          fields: inOrder(
            {
              a: { type: "number" },
              b: { type: "number" },
              c: { type: "number" },
              s: { type: "string" },
            } as const,
            ["s", "a", "b", "c"],
          ),
        }),
      },
      { maxBodyChars: 20, maxFields: 2, maxStringChars: 10 },
    );
    const open = (
      t: T,
      args: {
        body?: string;
        fields?: { a?: number; b?: number; c?: number; s?: string };
        title?: string;
      },
    ) =>
      t.run((ctx) =>
        small.open(ctx, {
          actor: REQ,
          ...definedProps({ body: args.body, fields: args.fields }),
          queue: "q",
          title: args.title ?? "ok",
        }),
      );

    test("a title, a string field and a body exactly at their limits are accepted", async () => {
      const t = await readyWith(small);
      await open(t, {
        body: "b".repeat(20),
        fields: { s: "s".repeat(10) },
        title: "t".repeat(10),
      });
    });

    test("a title one character over the limit gets TOO_LONG", async () => {
      const t = await readyWith(small);
      await expectCode(open(t, { title: "t".repeat(11) }), "TOO_LONG");
    });

    test("a string field one character over the limit gets TOO_LONG", async () => {
      const t = await readyWith(small);
      await expectCode(open(t, { fields: { s: "s".repeat(11) } }), "TOO_LONG");
    });

    test("a body one character over the limit gets TOO_LONG", async () => {
      const t = await readyWith(small);
      await expectCode(open(t, { body: "b".repeat(21) }), "TOO_LONG");
    });

    test("fields with exactly maxFields keys are accepted", async () => {
      const t = await readyWith(small);
      await open(t, { fields: { a: 1, b: 2 } });
    });

    test("fields with one key more than maxFields get TOO_MANY_FIELDS", async () => {
      const t = await readyWith(small);
      await expectCode(
        open(t, { fields: { a: 1, b: 2, c: 3 } }),
        "TOO_MANY_FIELDS",
      );
    });
  });

  test("a repeated idempotency key returns the first ticket and writes nothing more", async () => {
    const t = await ready();
    const first = await openRaw(t, { idempotencyKey: "refund:conv_7f3" });
    const retry = await openRaw(t, { idempotencyKey: "refund:conv_7f3" });
    expect(retry).toBe(first);
    const all = await t.run((ctx) =>
      lab.list(ctx, {
        filter: { by: "queue", queue: "agent" },
        paginationOpts: { cursor: null, numItems: 10 },
      }),
    );
    expect(all.page).toHaveLength(1);
    expect(await transitionsOf(t, first)).toHaveLength(1);
    await drain(t);
    const sent = await events(t);
    expect(sent.filter((e) => e.type === "opened")).toHaveLength(1);
  });

  test("the same idempotency key from another requester, or a different key, opens another ticket", async () => {
    const t = await ready();
    const first = await openRaw(t, { idempotencyKey: "k" });
    const otherRequester = await openRaw(t, { actor: A, idempotencyKey: "k" });
    const otherKey = await openRaw(t, { idempotencyKey: "k2" });
    expect(new Set([first, otherRequester, otherKey]).size).toBe(3);
  });

  test("a parent that exists is stored and a missing parent gets NOT_FOUND", async () => {
    const t = await ready();
    const parent = await openProj(t, "epic");
    const child = await openProj(t, "story", { parentId: parent });
    const stored = await ticketOf(t, child);
    expect(stored.parentId).toBe(parent);
    await expectCode(
      openRaw(t, { parentId: missingTicketId(parent) }),
      "NOT_FOUND",
    );
  });

  describe("per requester caps", () => {
    const capped = mount({
      jobs: defineQueue({ policy: { maxOpenPerRequester: 2 } }),
      side: defineQueue({ policy: { maxOpenPerRequester: 2 } }),
    });
    const openIn = (
      t: T,
      queue: "jobs" | "side",
      { actor, key }: { actor: Party; key?: string },
    ) =>
      t.run((ctx) =>
        capped.open(ctx, {
          actor,
          ...definedProps({ idempotencyKey: key }),
          queue,
          title: "x",
        }),
      );

    test("a requester can have exactly maxOpenPerRequester open tickets in a queue", async () => {
      const t = await readyWith(capped);
      await openIn(t, "jobs", { actor: REQ });
      await openIn(t, "jobs", { actor: REQ });
      const all = await t.run((ctx) =>
        lab.list(ctx, {
          filter: { by: "requester", requesterRef: REQ.ref },
          paginationOpts: { cursor: null, numItems: 10 },
        }),
      );
      expect(all.page).toHaveLength(2);
    });

    test("the open past the cap, and every open after it, gets TOO_MANY_OPEN", async () => {
      const t = await readyWith(capped);
      await openIn(t, "jobs", { actor: REQ });
      await openIn(t, "jobs", { actor: REQ });
      await expectCode(openIn(t, "jobs", { actor: REQ }), "TOO_MANY_OPEN");
      await expectCode(openIn(t, "jobs", { actor: REQ }), "TOO_MANY_OPEN");
    });

    test("the cap is counted per requester and per queue", async () => {
      const t = await readyWith(capped);
      await openIn(t, "jobs", { actor: REQ });
      await openIn(t, "jobs", { actor: REQ });
      await openIn(t, "jobs", { actor: A });
      await openIn(t, "side", { actor: REQ });
    });

    test("a canceled or resolved ticket stops counting toward the cap", async () => {
      const t = await readyWith(capped);
      const first = await openIn(t, "jobs", { actor: REQ });
      const second = await openIn(t, "jobs", { actor: REQ });
      await expectCode(openIn(t, "jobs", { actor: REQ }), "TOO_MANY_OPEN");
      await t.run((ctx) => capped.cancel(ctx, { actor: REQ, ticketId: first }));
      await openIn(t, "jobs", { actor: REQ });
      await expectCode(openIn(t, "jobs", { actor: REQ }), "TOO_MANY_OPEN");
      const { claimSeq } = await claimOk(t, second, A);
      await t.run((ctx) =>
        capped.resolve(ctx, {
          actor: A,
          claimSeq,
          resolution: "completed",
          ticketId: second,
        }),
      );
      await openIn(t, "jobs", { actor: REQ });
    });

    test("a repeated idempotency key at the cap returns the first ticket instead of TOO_MANY_OPEN", async () => {
      const t = await readyWith(capped);
      const first = await openIn(t, "jobs", { actor: REQ, key: "k1" });
      await openIn(t, "jobs", { actor: REQ });
      await expectCode(
        openIn(t, "jobs", { actor: REQ, key: "k2" }),
        "TOO_MANY_OPEN",
      );
      expect(await openIn(t, "jobs", { actor: REQ, key: "k1" })).toBe(first);
    });
  });

  test("backlog, unstarted, started and waiting tickets all count toward the cap", async () => {
    const full = mount({
      full: defineQueue({
        policy: { leaseMs: null, maxOpenPerRequester: 4 },
        states: inOrder(
          {
            backlog: { category: "backlog" },
            doing: { category: "started" },
            done: { category: "done" },
            gone: { category: "canceled" },
            hold: { category: "waiting", on: "requester" },
            todo: { category: "unstarted" },
          } as const,
          ["backlog", "todo", "doing", "hold", "done", "gone"],
        ),
      }),
    });
    const t = await readyWith(full);
    const open = (to?: "backlog") =>
      t.run((ctx) =>
        full.open(ctx, {
          actor: REQ,
          queue: "full",
          title: "x",
          ...definedProps({ to }),
        }),
      );
    await open("backlog");
    await open();
    const started = await open();
    await claimOk(t, started, A);
    const waiting = await open();
    const { claimSeq } = await claimOk(t, waiting, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "which one?",
        claimSeq,
        ticketId: waiting,
      }),
    );
    expect(await ticketOf(t, waiting)).toMatchObject({ category: "waiting" });
    await expectCode(open(), "TOO_MANY_OPEN");
  });

  describe("rate limit", () => {
    const limited = mount({ jobs: defineQueue({}) }, { opensPerMinute: 2 });
    const openAs = (t: T, actor: Party, key?: string) =>
      t.run((ctx) =>
        limited.open(ctx, {
          actor,
          ...definedProps({ idempotencyKey: key }),
          queue: "jobs",
          title: "x",
        }),
      );

    test("a party can open opensPerMinute tickets in a minute", async () => {
      const t = await readyWith(limited);
      await openAs(t, A);
      await openAs(t, A);
    });

    test("the open past opensPerMinute gets RATE_LIMITED with a retry time and writes nothing", async () => {
      const t = await readyWith(limited);
      await openAs(t, A);
      await openAs(t, A);
      const before = Date.now();
      const data = await ticketsErrorOf(openAs(t, A));
      expect(data.code).toBe("RATE_LIMITED");
      expect(data.retryAt).toBeGreaterThan(before);
      expect(data.retryAt).toBeLessThanOrEqual(before + MINUTE + 100);
      const mine = await t.run((ctx) =>
        lab.list(ctx, {
          filter: { by: "requester", requesterRef: A.ref },
          paginationOpts: { cursor: null, numItems: 10 },
        }),
      );
      expect(mine.page).toHaveLength(2);
    });

    test("the limit is per party", async () => {
      const t = await readyWith(limited);
      await openAs(t, A);
      await openAs(t, A);
      await expectCode(openAs(t, A), "RATE_LIMITED");
      await openAs(t, B);
    });

    test("a party can open again after a minute of fake time", async () => {
      const t = await readyWith(limited);
      await openAs(t, A);
      await openAs(t, A);
      await expectCode(openAs(t, A), "RATE_LIMITED");
      vi.advanceTimersByTime(MINUTE);
      await openAs(t, A);
      await openAs(t, A);
      await expectCode(openAs(t, A), "RATE_LIMITED");
    });

    test("an open is refused until retryAt and allowed at retryAt", async () => {
      const t = await readyWith(limited);
      await openAs(t, A);
      await openAs(t, A);
      const data = await ticketsErrorOf(openAs(t, A));
      const wait = (data.retryAt ?? 0) - Date.now();
      vi.advanceTimersByTime(wait - 1000);
      await expectCode(openAs(t, A), "RATE_LIMITED");
      vi.advanceTimersByTime(1000);
      await openAs(t, A);
    });

    test("a repeated idempotency key at the limit returns the first ticket instead of RATE_LIMITED", async () => {
      const t = await readyWith(limited);
      const first = await openAs(t, A, "k1");
      await openAs(t, A);
      await expectCode(openAs(t, A, "k2"), "RATE_LIMITED");
      expect(await openAs(t, A, "k1")).toBe(first);
    });
  });
});

async function titlesOf(t: T, filter: ListFilter): Promise<string[]> {
  const result = await t.run((ctx) =>
    lab.list(ctx, { filter, paginationOpts: { cursor: null, numItems: 50 } }),
  );
  return result.page.map((ticket) => ticket.title).sort();
}

async function seedSearch(t: T) {
  await openAgent(t);
  await t.run((ctx) =>
    lab.open(ctx, {
      actor: REQ,
      fields: { amount: 49 },
      queue: "agent",
      title: "Refund double charge",
    }),
  );
  const late = await openPeople(t, "Refund late shipment");
  await openPeople(t, "Reset password");
  await claimOk(t, late, A);
}

const searchTitles = async (
  t: T,
  args: {
    category?: "started" | "unstarted";
    limit?: number;
    queue?: "agent" | "people";
    text: string;
  },
) => {
  const rows = await t.run((ctx) => lab.search(ctx, args));
  return rows.map((row) => row.title).sort();
};

describe("get, list, search and history", () => {
  test("get returns the ticket with no lease, links, blockers or messages on a fresh ticket", async () => {
    const t = await ready();
    const ticketId = await openAgent(t, 7);
    const detail = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expect(detail).toMatchObject({
      blockers: [],
      links: [],
      messages: [],
      ticket: { fields: { amount: 7 }, ticketId, title: "job" },
    });
    expect(detail?.leaseExpiresAt).toBeUndefined();
  });

  test("get reports the lease expiry of a claimed ticket in a lease queue", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const claim = await claimOk(t, ticketId, A);
    const detail = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expect(detail?.leaseExpiresAt).toBe(claim.leaseExpiresAt);
  });

  test("get with the right queue succeeds and with another queue gets WRONG_QUEUE", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const result = await t.run((ctx) =>
      lab.get(ctx, { queue: "agent", ticketId }),
    );
    expect(result?.ticket.ticketId).toBe(ticketId);
    await expectCode(
      t.run((ctx) => lab.get(ctx, { queue: "people", ticketId })),
      "WRONG_QUEUE",
    );
  });

  test("get returns null for a ticket that does not exist", async () => {
    const t = await ready();
    const real = await openAgent(t);
    expect(
      await t.run((ctx) => lab.get(ctx, { ticketId: missingTicketId(real) })),
    ).toBeNull();
  });

  type Board = { build: string; other: string; plan: string; ship: string };
  async function seedBoard(t: T): Promise<Board> {
    const plan = await openProj(t, "Plan", {
      subjectRef: "customer:1",
      to: "backlog",
    });
    const build = await openProj(t, "Build", {
      actor: LEAD,
      parentId: plan,
      subjectRef: "customer:1",
    });
    const ship = await openProj(t, "Ship", { subjectRef: "customer:2" });
    await claimOk(t, ship, A);
    const other = await openPeople(t, "Other");
    return { build, other, plan, ship };
  }

  test("list by queue returns every ticket of that queue and none of another", async () => {
    const t = await ready();
    await seedBoard(t);
    expect(await titlesOf(t, { by: "queue", queue: "proj" })).toEqual([
      "Build",
      "Plan",
      "Ship",
    ]);
    expect(await titlesOf(t, { by: "queue", queue: "people" })).toEqual([
      "Other",
    ]);
    expect(await titlesOf(t, { by: "queue", queue: "ghost" })).toEqual([]);
  });

  test("list by queue and state returns only the tickets in that state", async () => {
    const t = await ready();
    await seedBoard(t);
    expect(
      await titlesOf(t, { by: "queue", queue: "proj", state: "backlog" }),
    ).toEqual(["Plan"]);
    expect(
      await titlesOf(t, { by: "queue", queue: "proj", state: "todo" }),
    ).toEqual(["Build"]);
    expect(
      await titlesOf(t, { by: "queue", queue: "proj", state: "in_progress" }),
    ).toEqual(["Ship"]);
    expect(
      await titlesOf(t, { by: "queue", queue: "proj", state: "in_review" }),
    ).toEqual([]);
  });

  test("list by queue and category returns only the tickets in that category", async () => {
    const t = await ready();
    await seedBoard(t);
    expect(
      await titlesOf(t, { by: "queue", category: "backlog", queue: "proj" }),
    ).toEqual(["Plan"]);
    expect(
      await titlesOf(t, { by: "queue", category: "unstarted", queue: "proj" }),
    ).toEqual(["Build"]);
    expect(
      await titlesOf(t, { by: "queue", category: "started", queue: "proj" }),
    ).toEqual(["Ship"]);
    expect(
      await titlesOf(t, { by: "queue", category: "done", queue: "proj" }),
    ).toEqual([]);
  });

  test("list refuses a state and a category together with INVALID_ARGUMENT", async () => {
    const t = await ready();
    await seedBoard(t);
    await expectCode(
      t.run((ctx) =>
        lab.list(ctx, {
          filter: {
            by: "queue",
            category: "unstarted",
            queue: "proj",
            state: "todo",
          },
          paginationOpts: { cursor: null, numItems: 10 },
        }),
      ),
      "INVALID_ARGUMENT",
    );
  });

  test("list by assignee returns what the party holds, optionally narrowed by category", async () => {
    const t = await ready();
    await seedBoard(t);
    expect(await titlesOf(t, { assigneeRef: A.ref, by: "assignee" })).toEqual([
      "Ship",
    ]);
    expect(
      await titlesOf(t, {
        assigneeRef: A.ref,
        by: "assignee",
        category: "started",
      }),
    ).toEqual(["Ship"]);
    expect(
      await titlesOf(t, {
        assigneeRef: A.ref,
        by: "assignee",
        category: "unstarted",
      }),
    ).toEqual([]);
    expect(await titlesOf(t, { assigneeRef: B.ref, by: "assignee" })).toEqual(
      [],
    );
  });

  test("list by requester returns what the party opened, optionally narrowed by category", async () => {
    const t = await ready();
    await seedBoard(t);
    expect(
      await titlesOf(t, { by: "requester", requesterRef: REQ.ref }),
    ).toEqual(["Other", "Plan", "Ship"]);
    expect(
      await titlesOf(t, {
        by: "requester",
        category: "backlog",
        requesterRef: REQ.ref,
      }),
    ).toEqual(["Plan"]);
    expect(
      await titlesOf(t, { by: "requester", requesterRef: LEAD.ref }),
    ).toEqual(["Build"]);
    expect(
      await titlesOf(t, {
        by: "requester",
        category: "started",
        requesterRef: LEAD.ref,
      }),
    ).toEqual([]);
  });

  test("list by subject returns the tickets about that subject", async () => {
    const t = await ready();
    await seedBoard(t);
    expect(
      await titlesOf(t, { by: "subject", subjectRef: "customer:1" }),
    ).toEqual(["Build", "Plan"]);
    expect(
      await titlesOf(t, { by: "subject", subjectRef: "customer:2" }),
    ).toEqual(["Ship"]);
    expect(
      await titlesOf(t, { by: "subject", subjectRef: "customer:3" }),
    ).toEqual([]);
  });

  test("list by parent returns the children of a ticket", async () => {
    const t = await ready();
    const board = await seedBoard(t);
    expect(await titlesOf(t, { by: "parent", parentId: board.plan })).toEqual([
      "Build",
    ]);
    expect(await titlesOf(t, { by: "parent", parentId: board.build })).toEqual(
      [],
    );
  });

  test("list pages through a queue by priority then age and every cursor continues where the last page stopped", async () => {
    const t = await ready();
    for (const [index, priority] of [3, 0, 2, 0, 1].entries()) {
      await openPeople(t, `p${priority}-${index}`, { actor: REQ, priority });
      vi.advanceTimersByTime(1000);
    }
    const filter: ListFilter = { by: "queue", queue: "people", state: "open" };
    const page = (cursor: null | string) =>
      t.run((ctx) =>
        lab.list(ctx, { filter, paginationOpts: { cursor, numItems: 2 } }),
      );
    const first = await page(null);
    expect(first.page.map((p) => p.title)).toEqual(["p0-1", "p0-3"]);
    expect(first.isDone).toBe(false);
    const second = await page(first.continueCursor);
    expect(second.page.map((p) => p.title)).toEqual(["p1-4", "p2-2"]);
    expect(second.isDone).toBe(false);
    const third = await page(second.continueCursor);
    expect(third.page.map((p) => p.title)).toEqual(["p3-0"]);
    expect(third.isDone).toBe(true);
  });

  test("a page size larger than the result returns everything and isDone", async () => {
    const t = await ready();
    await openPeople(t, "only");
    const result = await t.run((ctx) =>
      lab.list(ctx, {
        filter: { by: "queue", queue: "people" },
        paginationOpts: { cursor: null, numItems: 50 },
      }),
    );
    expect(result.page.map((p) => p.title)).toEqual(["only"]);
    expect(result.isDone).toBe(true);
  });

  test("search finds tickets by words in the title", async () => {
    const t = await ready();
    await seedSearch(t);
    expect(await searchTitles(t, { text: "refund" })).toEqual([
      "Refund double charge",
      "Refund late shipment",
    ]);
    expect(await searchTitles(t, { text: "password" })).toEqual([
      "Reset password",
    ]);
    expect(await searchTitles(t, { text: "nothing" })).toEqual([]);
  });

  test("search can be narrowed to one queue and one category", async () => {
    const t = await ready();
    await seedSearch(t);
    expect(await searchTitles(t, { queue: "people", text: "refund" })).toEqual([
      "Refund late shipment",
    ]);
    expect(await searchTitles(t, { queue: "agent", text: "refund" })).toEqual([
      "Refund double charge",
    ]);
    expect(
      await searchTitles(t, { category: "started", text: "refund" }),
    ).toEqual(["Refund late shipment"]);
    expect(
      await searchTitles(t, { category: "unstarted", text: "refund" }),
    ).toEqual(["Refund double charge"]);
    expect(
      await searchTitles(t, {
        category: "started",
        queue: "agent",
        text: "refund",
      }),
    ).toEqual([]);
  });

  test("search honours its limit at the smallest and largest allowed value", async () => {
    const t = await ready();
    await seedSearch(t);
    expect(await searchTitles(t, { limit: 1, text: "refund" })).toHaveLength(1);
    expect(await searchTitles(t, { limit: 100, text: "refund" })).toHaveLength(
      2,
    );
  });

  test.each([0, 101, 1.5, -1, Number.NaN])(
    "search refuses a limit of %s with INVALID_ARGUMENT",
    async (limit) => {
      const t = await ready();
      await expectCode(
        t.run((ctx) => lab.search(ctx, { limit, text: "refund" })),
        "INVALID_ARGUMENT",
      );
    },
  );

  test("listTransitions returns the history oldest first with who, what and where", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) => lab.release(ctx, { actor: A, claimSeq, ticketId }));
    const history = await transitionsOf(t, ticketId);
    expect(history.map((h) => [h.seq, h.type])).toEqual([
      [1, "opened"],
      [2, "claimed"],
      [3, "released"],
    ]);
    expect(history[0]).toMatchObject({
      actorRef: REQ.ref,
      toCategory: "unstarted",
      toState: "open",
    });
    expect(history[1]).toMatchObject({
      actorRef: A.ref,
      fromCategory: "unstarted",
      fromState: "open",
      toAssigneeRef: A.ref,
      toCategory: "started",
      toState: "working",
    });
    expect(history[2]).toMatchObject({
      actorRef: A.ref,
      fromAssigneeRef: A.ref,
      fromState: "working",
      toCategory: "unstarted",
      toState: "open",
    });
    expect(history[0]?.fromState).toBeUndefined();
  });

  test("listTransitions pages with a cursor", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) => lab.release(ctx, { actor: A, claimSeq, ticketId }));
    const page = (cursor: null | string) =>
      t.run((ctx) =>
        lab.listTransitions(ctx, {
          paginationOpts: { cursor, numItems: 2 },
          ticketId,
        }),
      );
    const first = await page(null);
    expect(first.page.map((h) => h.type)).toEqual(["opened", "claimed"]);
    expect(first.isDone).toBe(false);
    const second = await page(first.continueCursor);
    expect(second.page.map((h) => h.type)).toEqual(["released"]);
    expect(second.isDone).toBe(true);
  });
});

describe("move", () => {
  test("a holder moves a ticket inside the started category and keeps the claim", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, ticketId, A);
    const result = await t.run((ctx) =>
      lab.move(ctx, { actor: A, claimSeq, ticketId, to: "in_review" }),
    );
    expect(result).toEqual({
      category: "started",
      claimSeq,
      queue: "proj",
      state: "in_review",
    });
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: A.ref,
      claimSeq,
      state: "in_review",
    });
    const history = await transitionsOf(t, ticketId);
    expect(history.at(-1)).toMatchObject({
      actorRef: A.ref,
      fromState: "in_progress",
      toState: "in_review",
      type: "moved",
    });
  });

  test("a ticket moves from the backlog to unstarted and back without a holder", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "idea", { to: "backlog" });
    const accepted = await t.run((ctx) =>
      lab.move(ctx, { actor: LEAD, ticketId, to: "todo" }),
    );
    expect(accepted).toMatchObject({ category: "unstarted", state: "todo" });
    const parked = await t.run((ctx) =>
      lab.move(ctx, { actor: LEAD, ticketId, to: "backlog" }),
    );
    expect(parked).toMatchObject({ category: "backlog", state: "backlog" });
    const history = await transitionsOf(t, ticketId);
    expect(history.map((h) => h.type)).toEqual(["opened", "moved", "moved"]);
  });

  const crossings: {
    from: "backlog" | "in_progress" | "todo";
    name: string;
    to: ProjState;
  }[] = [
    { from: "todo", name: "unstarted to started", to: "in_progress" },
    { from: "todo", name: "unstarted to done", to: "done" },
    { from: "todo", name: "unstarted to canceled", to: "canceled" },
    { from: "backlog", name: "backlog to started", to: "in_progress" },
    { from: "backlog", name: "backlog to done", to: "done" },
    { from: "in_progress", name: "started to unstarted", to: "todo" },
    { from: "in_progress", name: "started to backlog", to: "backlog" },
    { from: "in_progress", name: "started to done", to: "done" },
    { from: "in_progress", name: "started to canceled", to: "canceled" },
  ];

  test.each(crossings)(
    "move refuses $name with INVALID_MOVE and changes nothing",
    async ({ from, to }) => {
      const t = await ready();
      const ticketId = await openProj(
        t,
        "work",
        definedProps({ to: from === "backlog" ? "backlog" : undefined }),
      );
      if (from === "in_progress") await claimOk(t, ticketId, A);
      const before = await ticketOf(t, ticketId);
      await expectCode(
        t.run((ctx) =>
          lab.move(ctx, { actor: LEAD, ticketId, to, trusted: true }),
        ),
        "INVALID_MOVE",
      );
      expect(await ticketOf(t, ticketId)).toEqual(before);
    },
  );

  test("move to a state the queue does not have gets UNKNOWN_STATE", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    await expectCode(
      t.run((ctx) =>
        ctx.runMutation(mutations.move, { actor: LEAD, ticketId, to: "ghost" }),
      ),
      "UNKNOWN_STATE",
    );
  });

  test("moving a held ticket needs its holder: another party gets NOT_HOLDER", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) =>
        lab.move(ctx, { actor: B, claimSeq, ticketId, to: "in_review" }),
      ),
      "NOT_HOLDER",
    );
  });

  test("moving a held ticket with an old claimSeq gets CLAIM_LOST", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) =>
        lab.move(ctx, {
          actor: A,
          claimSeq: claimSeq - 1,
          ticketId,
          to: "in_review",
        }),
      ),
      "CLAIM_LOST",
    );
  });

  test("moving a held ticket without a claimSeq and without trusted gets INVALID_ARGUMENT", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) => lab.move(ctx, { actor: A, ticketId, to: "in_review" })),
      "INVALID_ARGUMENT",
    );
  });

  test("a trusted host call moves a held ticket without the claim", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, ticketId, A);
    const result = await t.run((ctx) =>
      lab.move(ctx, { actor: LEAD, ticketId, to: "in_review", trusted: true }),
    );
    expect(result).toMatchObject({ claimSeq, state: "in_review" });
    const stored = await ticketOf(t, ticketId);
    expect(stored.assigneeRef).toBe(A.ref);
  });

  test("moving to the state a ticket is already in is a no-op that writes no transition", async () => {
    const t = await ready();
    const parked = await openProj(t, "idea", { to: "backlog" });
    const held = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, held, A);
    const parkedBefore = await ticketOf(t, parked);
    expect(
      await t.run((ctx) =>
        lab.move(ctx, { actor: LEAD, ticketId: parked, to: "backlog" }),
      ),
    ).toMatchObject({
      category: "backlog",
      state: "backlog",
    });
    expect(
      await t.run((ctx) =>
        lab.move(ctx, {
          actor: A,
          claimSeq,
          ticketId: held,
          to: "in_progress",
        }),
      ),
    ).toMatchObject({
      claimSeq,
      state: "in_progress",
    });
    expect(await ticketOf(t, parked)).toEqual(parkedBefore);
    expect(await transitionsOf(t, parked)).toHaveLength(1);
    expect(await transitionsOf(t, held)).toHaveLength(2);
  });

  test("a same-state move by a party that is not the holder still gets NOT_HOLDER", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) =>
        lab.move(ctx, { actor: B, claimSeq, ticketId, to: "in_progress" }),
      ),
      "NOT_HOLDER",
    );
  });

  test("a move on a ticket that the instant queue sealed on resolve gets SEALED", async () => {
    const t = await ready();
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "instant", title: "done at once" }),
    );
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    const stored = await ticketOf(t, ticketId);
    expect(stored.closedAt).toBeDefined();
    await expectCode(
      t.run((ctx) =>
        lab.move(ctx, { actor: LEAD, ticketId, to: "resolved", trusted: true }),
      ),
      "SEALED",
    );
  });

  test("a move on a ticket that the host closed gets SEALED", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    await t.run((ctx) => lab.close(ctx, { actor: LEAD, ticketId }));
    await expectCode(
      t.run((ctx) =>
        lab.move(ctx, { actor: LEAD, ticketId, to: "done", trusted: true }),
      ),
      "SEALED",
    );
  });

  test("a move with a queue that is not the ticket's queue gets WRONG_QUEUE", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    await expectCode(
      t.run((ctx) =>
        lab.move(ctx, { actor: LEAD, queue: "people", ticketId, to: "open" }),
      ),
      "WRONG_QUEUE",
    );
  });

  test("a move with the ticket's own queue succeeds", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "idea", { to: "backlog" });
    const result = await t.run((ctx) =>
      lab.move(ctx, { actor: LEAD, queue: "proj", ticketId, to: "todo" }),
    );
    expect(result.state).toBe("todo");
  });

  describe("inside the waiting category", () => {
    async function pendingOnRequester(t: T) {
      const ticketId = await t.run((ctx) =>
        lab.open(ctx, { actor: REQ, queue: "humans", title: "help" }),
      );
      const { claimSeq } = await claimOk(t, ticketId, HUMAN_PARTY);
      await t.run((ctx) =>
        lab.requestInput(ctx, {
          actor: HUMAN_PARTY,
          body: "which order?",
          claimSeq,
          ticketId,
        }),
      );
      return { claimSeq, ticketId };
    }
    const HUMAN_PARTY: Party = { kind: "human", ref: "user:h" };

    test("a desk ticket waiting on the requester cannot move to the on hold state, which waits on something external", async () => {
      const t = await ready();
      const { claimSeq, ticketId } = await pendingOnRequester(t);
      expect(await ticketOf(t, ticketId)).toMatchObject({
        state: "pending",
        waitingOn: "requester",
      });
      await expectCode(
        t.run((ctx) =>
          lab.move(ctx, {
            actor: HUMAN_PARTY,
            claimSeq,
            ticketId,
            to: "on_hold",
          }),
        ),
        "INVALID_TARGET",
      );
      const stored = await ticketOf(t, ticketId);
      expect(stored.state).toBe("pending");
    });

    test("a desk ticket waiting on something external cannot move to the pending state, which waits on the requester", async () => {
      const t = await ready();
      const ticketId = await t.run((ctx) =>
        lab.open(ctx, { actor: REQ, queue: "humans", title: "help" }),
      );
      const { claimSeq } = await claimOk(t, ticketId, HUMAN_PARTY);
      await t.run((ctx) =>
        lab.hold(ctx, { actor: HUMAN_PARTY, claimSeq, ticketId }),
      );
      expect(await ticketOf(t, ticketId)).toMatchObject({
        state: "on_hold",
        waitingOn: "external",
      });
      await expectCode(
        t.run((ctx) =>
          lab.move(ctx, {
            actor: HUMAN_PARTY,
            claimSeq,
            ticketId,
            to: "pending",
          }),
        ),
        "INVALID_TARGET",
      );
    });

    test("a waiting ticket moves to a waiting state that fits what it waits on and the holder is still required", async () => {
      const waiting = mount({
        w: defineQueue({
          policy: { leaseMs: null },
          states: inOrder(
            {
              // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
              ask_a: { category: "waiting", on: "requester" },
              // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
              ask_b: { category: "waiting", on: "requester" },
              doing: { category: "started" },
              done: { category: "done" },
              gone: { category: "canceled" },
              new: { category: "unstarted" },
              // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
              wait_free: { category: "waiting" },
              // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
              wait_x: { category: "waiting", on: "external" },
            } as const,
            [
              "new",
              "doing",
              "ask_a",
              "ask_b",
              "wait_x",
              "wait_free",
              "done",
              "gone",
            ],
          ),
        }),
      });
      const t = await readyWith(waiting);
      const ticketId = await t.run((ctx) =>
        waiting.open(ctx, { actor: REQ, queue: "w", title: "q" }),
      );
      const { claimSeq } = await claimOk(t, ticketId, A);
      await t.run((ctx) =>
        lab.requestInput(ctx, { actor: A, body: "which?", claimSeq, ticketId }),
      );
      const stored = await ticketOf(t, ticketId);
      expect(stored.state).toBe("ask_a");
      const moveTo = (actor: Party, to: string, seq = claimSeq) =>
        t.run((ctx) =>
          ctx.runMutation(mutations.move, {
            actor,
            claimSeq: seq,
            ticketId,
            to,
          }),
        );
      await expectCode(moveTo(A, "wait_x"), "INVALID_TARGET");
      await expectCode(moveTo(B, "ask_b"), "NOT_HOLDER");
      await expectCode(moveTo(A, "ask_b", claimSeq - 1), "CLAIM_LOST");
      expect(await moveTo(A, "ask_b")).toMatchObject({
        category: "waiting",
        state: "ask_b",
      });
      expect(await moveTo(A, "wait_free")).toMatchObject({
        category: "waiting",
        state: "wait_free",
      });
      const stored2 = await ticketOf(t, ticketId);
      expect(stored2.waitingOn).toBe("requester");
    });
  });
});

const tick = () => vi.advanceTimersByTime(1000);

describe("claim", () => {
  test("of two claims on one ticket the first wins and the second gets TAKEN", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const first = await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId }));
    const second = await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId }));
    expect(first).toMatchObject({
      claimSeq: 1,
      ok: true,
      state: "working",
      ticketId,
    });
    expect(second).toEqual({ ok: false, reason: "TAKEN", ticketId });
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      claimSeq: 1,
    });
  });

  test("a ticket waiting on its requester is still held, so another claim gets TAKEN", async () => {
    const t = await ready();
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "humans", title: "help" }),
    );
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) =>
      lab.requestInput(ctx, {
        actor: A,
        body: "which order?",
        claimSeq,
        ticketId,
      }),
    );
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId })),
    ).toEqual({ ok: false, reason: "TAKEN", ticketId });
  });

  test("claiming a ticket with an open blocker gets BLOCKED, and it is claimable once the blocker completes", async () => {
    const t = await ready();
    const blocker = await openPeople(t, "first");
    const blocked = await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        blockedBy: [blocker],
        queue: "people",
        title: "second",
      }),
    );
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId: blocked })),
    ).toEqual({
      ok: false,
      reason: "BLOCKED",
      ticketId: blocked,
    });
    const { claimSeq } = await claimOk(t, blocker, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId: blocker,
      }),
    );
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId: blocked })),
    ).toMatchObject({ ok: true, ticketId: blocked });
  });

  test("claim next skips a blocked ticket and returns the unblocked one", async () => {
    const t = await ready();
    const blocker = await openPeople(t, "blocker", { actor: REQ, priority: 4 });
    vi.advanceTimersByTime(1000);
    await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        blockedBy: [blocker],
        priority: 0,
        queue: "people",
        title: "blocked",
      }),
    );
    const next = await t.run((ctx) =>
      lab.claim(ctx, { actor: B, queue: "people" }),
    );
    expect(next).toMatchObject({ ok: true, ticketId: blocker });
  });

  test("claiming a ticket reserved for another party gets RESERVED, and the reserved party can claim it", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
    );
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    ).toEqual({ ok: false, reason: "RESERVED", ticketId });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId })),
    ).toMatchObject({ ok: true, ticketId });
  });

  test("claim next in an empty queue gets EMPTY", async () => {
    const t = await ready();
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, queue: "people" })),
    ).toEqual({ ok: false, reason: "EMPTY" });
  });

  test("claim next gets EMPTY when the queue only holds backlog, blocked and other parties' reserved tickets", async () => {
    const t = await ready();
    await openProj(t, "parked", { to: "backlog" });
    const blocker = await openProj(t, "blocker", { to: "backlog" });
    await t.run((ctx) =>
      lab.open(ctx, {
        actor: REQ,
        blockedBy: [blocker],
        queue: "proj",
        title: "blocked",
      }),
    );
    const reserved = await openProj(t, "reserved");
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId: reserved }),
    );
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, queue: "proj" })),
    ).toEqual({ ok: false, reason: "EMPTY" });
  });

  test("claim next never returns a backlog ticket until someone accepts it", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "idea", { to: "backlog" });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, queue: "proj" })),
    ).toEqual({ ok: false, reason: "EMPTY" });
    await t.run((ctx) => lab.move(ctx, { actor: LEAD, ticketId, to: "todo" }));
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, queue: "proj" })),
    ).toMatchObject({
      ok: true,
      state: "in_progress",
      ticketId,
    });
  });

  test("claiming a backlog ticket by id gets NOT_CLAIMABLE", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "idea", { to: "backlog" });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    ).toEqual({ ok: false, reason: "NOT_CLAIMABLE", ticketId });
  });

  test("claiming a done or a canceled ticket gets NOT_CLAIMABLE", async () => {
    const t = await ready();
    const finished = await openPeople(t, "finished");
    const { claimSeq } = await claimOk(t, finished, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId: finished,
      }),
    );
    const called = await openPeople(t, "called off");
    await t.run((ctx) => lab.cancel(ctx, { actor: REQ, ticketId: called }));
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId: finished })),
    ).toEqual({
      ok: false,
      reason: "NOT_CLAIMABLE",
      ticketId: finished,
    });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId: called })),
    ).toEqual({
      ok: false,
      reason: "NOT_CLAIMABLE",
      ticketId: called,
    });
  });

  test("a claim by the holder again returns its current claimSeq and lease and writes no transition", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const first = await claimOk(t, ticketId, A);
    vi.advanceTimersByTime(MINUTE);
    const again = await claimOk(t, ticketId, A);
    expect(again.claimSeq).toBe(first.claimSeq);
    expect(again.leaseExpiresAt).toBe(first.leaseExpiresAt);
    expect(await transitionsOf(t, ticketId)).toHaveLength(2);
  });

  test("claim needs a ticketId or a queue and gets INVALID_ARGUMENT without either", async () => {
    const t = await ready();
    await expectCode(
      t.run((ctx) => lab.claim(ctx, { actor: A })),
      "INVALID_ARGUMENT",
    );
  });

  test("claim next in a queue that does not exist gets UNKNOWN_QUEUE", async () => {
    const t = await ready();
    await expectCode(
      t.run((ctx) =>
        ctx.runMutation(mutations.claim, { actor: A, queue: "ghost" }),
      ),
      "UNKNOWN_QUEUE",
    );
  });

  test("claim with a queue that is not the ticket's queue gets WRONG_QUEUE", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    await expectCode(
      t.run((ctx) => lab.claim(ctx, { actor: A, queue: "people", ticketId })),
      "WRONG_QUEUE",
    );
  });

  test("claim next returns the caller's reserved tickets first, never another party's, then unassigned ones by priority and age", async () => {
    const t = await ready();
    const u1 = await openPeople(t, "u1", { actor: REQ, priority: 2 });
    tick();
    const u2 = await openPeople(t, "u2", { actor: REQ, priority: 0 });
    tick();
    const u3 = await openPeople(t, "u3", { actor: REQ, priority: 2 });
    tick();
    const reservedForA = await openPeople(t, "rA", { actor: REQ, priority: 4 });
    tick();
    const urgentForA = await openPeople(t, "rA-urgent", {
      actor: REQ,
      priority: 1,
    });
    tick();
    const reservedForB = await openPeople(t, "rB", { actor: REQ, priority: 0 });
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: A, ticketId: reservedForA }),
    );
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: A, ticketId: urgentForA }),
    );
    await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId: reservedForB }),
    );

    const order: string[] = [];
    await times(5, async () => {
      const next = await t.run((ctx) =>
        lab.claim(ctx, { actor: A, queue: "people" }),
      );
      if (!next.ok) throw new Error(`claim next lost with ${next.reason}`);
      order.push(next.ticketId);
    });
    expect(order).toEqual([urgentForA, reservedForA, u2, u1, u3]);
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, queue: "people" })),
    ).toEqual({ ok: false, reason: "EMPTY" });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, queue: "people" })),
    ).toMatchObject({
      ok: true,
      ticketId: reservedForB,
    });
  });

  test("claim to lands a claim on the named started state, by id and by claim next", async () => {
    const t = await ready();
    const byId = await openProj(t, "by id");
    const next = await openProj(t, "next");
    const direct = await t.run((ctx) =>
      lab.claim(ctx, { actor: A, ticketId: byId, to: "in_review" }),
    );
    expect(direct).toMatchObject({ ok: true, state: "in_review" });
    const viaNext = await t.run((ctx) =>
      lab.claim(ctx, { actor: A, queue: "proj", to: "in_review" }),
    );
    expect(viaNext).toMatchObject({
      ok: true,
      state: "in_review",
      ticketId: next,
    });
    expect(await ticketOf(t, byId)).toMatchObject({
      category: "started",
      state: "in_review",
    });
  });

  test("a claim without to lands on the first started state", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    ).toMatchObject({ ok: true, state: "in_progress" });
  });

  test("claim to a state that is not started gets INVALID_TARGET and leaves the ticket unstarted", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    await expectCode(
      t.run((ctx) => lab.claim(ctx, { actor: A, ticketId, to: "done" })),
      "INVALID_TARGET",
    );
    await expectCode(
      t.run((ctx) => lab.claim(ctx, { actor: A, ticketId, to: "todo" })),
      "INVALID_TARGET",
    );
    expect(await ticketOf(t, ticketId)).toMatchObject({
      category: "unstarted",
      claimSeq: 0,
    });
  });

  test("claim to a state the queue does not have gets UNKNOWN_STATE", async () => {
    const t = await ready();
    const ticketId = await openProj(t, "work");
    await expectCode(
      t.run((ctx) =>
        ctx.runMutation(mutations.claim, { actor: A, ticketId, to: "ghost" }),
      ),
      "UNKNOWN_STATE",
    );
  });
});

describe("lease on (agent queue)", () => {
  test("claim starts a lease of the queue's leaseMs", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const start = Date.now();
    const claim = await claimOk(t, ticketId, A);
    expect(claim).toMatchObject({ claimSeq: 1, state: "working", ticketId });
    expectNear(claim.leaseExpiresAt, start + 5 * MINUTE);
  });

  test("renew extends the lease by leaseMs from now", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await drain(t, 4 * MINUTE);
    const start = Date.now();
    const renewed = await t.run((ctx) =>
      lab.renew(ctx, { actor: A, claimSeq, ticketId }),
    );
    expectNear(renewed.expiresAt ?? undefined, start + 5 * MINUTE);
    const detail = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expect(detail?.leaseExpiresAt).toBe(renewed.expiresAt);
  });

  test("a renew by a party that is not the holder gets NOT_HOLDER", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: B, claimSeq, ticketId })),
      "NOT_HOLDER",
    );
  });

  test("after 5 minutes without a renew the ticket returns to the queue as lease_expired", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await drain(t, 5 * MINUTE + 1000);
    const back = await ticketOf(t, ticketId);
    expect(back).toMatchObject({
      category: "unstarted",
      claimSeq: claimSeq + 1,
      leaseExpiryCount: 1,
      queue: "agent",
      state: "open",
    });
    expect(back.assigneeRef).toBeUndefined();
    const detail = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expect(detail?.leaseExpiresAt).toBeUndefined();
    const history = await transitionsOf(t, ticketId);
    expect(history.map((h) => h.type)).toEqual([
      "opened",
      "claimed",
      "lease_expired",
    ]);
    expect(history[2]).toMatchObject({
      actorKind: "system",
      actorRef: SYSTEM_REF,
      fromAssigneeRef: A.ref,
      fromCategory: "started",
      toCategory: "unstarted",
    });
    const sent2 = await events(t);
    const sent = sent2.filter((e) => e.ticketId === ticketId);
    expect(sent.map((e) => e.type)).toEqual([
      "opened",
      "claimed",
      "lease_expired",
    ]);
    expect(sent[2]).toMatchObject({
      actorRef: SYSTEM_REF,
      category: "unstarted",
    });
  });

  test("another party can claim the returned ticket with a fresh claimSeq and lease", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    await claimOk(t, ticketId, A);
    await drain(t, 5 * MINUTE + 1000);
    const again = await claimOk(t, ticketId, B);
    expect(again.claimSeq).toBe(3);
    expect(again.leaseExpiresAt).toBeGreaterThan(Date.now());
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
    });
  });

  test("a renewed lease does not expire at the first timer and expires 5 minutes after the last renew", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await drain(t, 4 * MINUTE);
    await t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq, ticketId }));

    await drain(t, MINUTE + 1000);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      leaseExpiryCount: 0,
    });
    await drain(t, 3 * MINUTE);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      leaseExpiryCount: 0,
    });
    await drain(t, 2 * MINUTE);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
    });
  });

  test.each(FENCED_WRITES)(
    "a late $verb with the old claimSeq gets CLAIM_LOST after the lease expired and the ticket returned to the queue",
    async ({ write }) => {
      const t = await ready();
      const ticketId = await openAgent(t);
      const { claimSeq } = await claimOk(t, ticketId, A);
      await drain(t, 5 * MINUTE + 1000);
      const stored = await ticketOf(t, ticketId);
      expect(stored.category).toBe("unstarted");
      await expectCode(
        write(t, { actor: A, claimSeq, ticketId }),
        "CLAIM_LOST",
      );
    },
  );

  test.each(HOLDER_WRITES)(
    "a $verb with the old claimSeq gets CLAIM_LOST after another party claimed the returned ticket",
    async ({ write }) => {
      const t = await ready();
      const ticketId = await openAgent(t);
      const { claimSeq } = await claimOk(t, ticketId, A);
      await drain(t, 5 * MINUTE + 1000);
      await claimOk(t, ticketId, B);
      await expectCode(
        write(t, { actor: A, claimSeq, ticketId }),
        "CLAIM_LOST",
      );
    },
  );

  test("the new holder keeps writing after the old holder was refused", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const { claimSeq: stale } = await claimOk(t, ticketId, A);
    await drain(t, 5 * MINUTE + 1000);
    const fresh = await claimOk(t, ticketId, B);
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq: stale, ticketId })),
      "CLAIM_LOST",
    );
    const renewed = await t.run((ctx) =>
      lab.renew(ctx, { actor: B, claimSeq: fresh.claimSeq, ticketId }),
    );
    expect(renewed.expiresAt).toBeGreaterThan(Date.now());
  });

  test.each(HOLDER_WRITES)(
    "a $verb with the current claimSeq gets CLAIM_LOST while the lease is past expiry and the timer has not run",
    async ({ write }) => {
      const t = await ready();
      const ticketId = await openAgent(t);
      const { claimSeq } = await claimOk(t, ticketId, A);
      jump(5 * MINUTE + 1000);
      await expectCode(
        write(t, { actor: A, claimSeq, ticketId }),
        "CLAIM_LOST",
      );
      expect(await ticketOf(t, ticketId)).toMatchObject({
        assigneeRef: A.ref,
        category: "started",
        claimSeq,
      });
    },
  );

  test("the expiry timer still returns the ticket after the clock jumped past the lease", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    await claimOk(t, ticketId, A);
    jump(5 * MINUTE + 1000);
    await drain(t, 5 * MINUTE + 1000);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
    });
  });

  test("the third lease expiry escalates the ticket to the humans queue instead of returning it", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    for (const actor of [A, B]) {
      await claimOk(t, ticketId, actor);
      await drain(t, 5 * MINUTE + 1000);
      expect(await ticketOf(t, ticketId)).toMatchObject({
        category: "unstarted",
        queue: "agent",
      });
    }
    const stored = await ticketOf(t, ticketId);
    expect(stored.leaseExpiryCount).toBe(2);

    const { claimSeq } = await claimOk(t, ticketId, C);
    await drain(t, 5 * MINUTE + 1000);
    const escalated = await ticketOf(t, ticketId);
    expect(escalated).toMatchObject({
      category: "unstarted",
      claimSeq: claimSeq + 1,
      leaseExpiryCount: 3,
      priority: 1,
      queue: "humans",
      state: "new",
    });
    expect(escalated.assigneeRef).toBeUndefined();
    expect(escalated.escalatedAt).toBeDefined();
    const history = await transitionsOf(t, ticketId);
    expect(history.at(-1)).toMatchObject({
      actorRef: SYSTEM_REF,
      fromQueue: "agent",
      reason: expect.stringContaining("lease expired"),
      toQueue: "humans",
      type: "escalated",
    });
    expect(history.filter((h) => h.type === "lease_expired")).toHaveLength(2);
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: C, claimSeq, ticketId })),
      "CLAIM_LOST",
    );
  });

  test("an escalated ticket is claimed in the desk queue without a lease", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    for (const actor of [A, B, C]) {
      await claimOk(t, ticketId, actor);
      await drain(t, 5 * MINUTE + 1000);
    }
    const claim = await claimOk(t, ticketId, LEAD);
    expect(claim.state).toBe("open");
    expect(claim.leaseExpiresAt).toBeUndefined();
    await drain(t, 30 * DAY);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: LEAD.ref,
      category: "started",
      queue: "humans",
    });
  });

  test("without an escalateTo a ticket keeps returning to its queue after maxReturns expiries", async () => {
    const solo = mount({
      solo: defineQueue({ policy: { leaseMs: MINUTE, maxReturns: 1 } }),
    });
    const t = await readyWith(solo);
    const ticketId = await t.run((ctx) =>
      solo.open(ctx, { actor: REQ, queue: "solo", title: "x" }),
    );
    for (const expected of [1, 2]) {
      await claimOk(t, ticketId, A);
      await drain(t, MINUTE + 1000);
      expect(await ticketOf(t, ticketId)).toMatchObject({
        category: "unstarted",
        leaseExpiryCount: expected,
        queue: "solo",
      });
    }
  });

  test("an expiry timer set for an earlier claim does nothing after the ticket changed hands", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const first = await claimOk(t, ticketId, A);
    await drain(t, MINUTE);
    await t.run((ctx) =>
      lab.release(ctx, { actor: A, claimSeq: first.claimSeq, ticketId }),
    );
    const second = await claimOk(t, ticketId, B);
    expect(second.claimSeq).toBe(3);

    await drain(t, 4 * MINUTE + 1000);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq: 3,
      leaseExpiryCount: 0,
    });
    await drain(t, 2 * MINUTE);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
    });
  });

  test("release stops the lease: no lease is reported and nothing expires later", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) => lab.release(ctx, { actor: A, claimSeq, ticketId }));
    const result = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expect(result?.leaseExpiresAt).toBeUndefined();
    await drain(t, 10 * MINUTE);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 0,
    });
  });

  test("assign on a started ticket replaces the holder and restarts the lease", async () => {
    const t = await ready();
    const ticketId = await openAgent(t);
    const first = await claimOk(t, ticketId, A);
    await drain(t, 4 * MINUTE);
    const start = Date.now();
    const result = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
    );
    expect(result).toMatchObject({
      category: "started",
      claimSeq: first.claimSeq + 1,
    });
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: B.ref,
      claimSeq: first.claimSeq + 1,
    });
    const detail = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expectNear(detail?.leaseExpiresAt, start + 5 * MINUTE);

    await drain(t, 2 * MINUTE);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      leaseExpiryCount: 0,
    });
    await expectCode(
      t.run((ctx) =>
        lab.renew(ctx, { actor: A, claimSeq: first.claimSeq, ticketId }),
      ),
      "CLAIM_LOST",
    );
    await drain(t, 4 * MINUTE);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      category: "unstarted",
      leaseExpiryCount: 1,
    });
  });
});

describe("lease off (people queue), assign and release", () => {
  test("a claim in a queue without a lease reports no lease and renew returns expiresAt null", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const claim = await claimOk(t, ticketId, A);
    expect(claim.leaseExpiresAt).toBeUndefined();
    expect(
      await t.run((ctx) =>
        lab.renew(ctx, { actor: A, claimSeq: claim.claimSeq, ticketId }),
      ),
    ).toEqual({ expiresAt: null });
    const result = await t.run((ctx) => lab.get(ctx, { ticketId }));
    expect(result?.leaseExpiresAt).toBeUndefined();
  });

  test("the fence stays on without a lease: renew with an old claimSeq gets CLAIM_LOST and by a stranger NOT_HOLDER", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) =>
        lab.renew(ctx, { actor: A, claimSeq: claimSeq - 1, ticketId }),
      ),
      "CLAIM_LOST",
    );
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: B, claimSeq, ticketId })),
      "NOT_HOLDER",
    );
  });

  test("30 days pass and the holder still holds and can still resolve", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await drain(t, 30 * DAY);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: A.ref,
      category: "started",
      claimSeq,
      leaseExpiryCount: 0,
    });
    const history = await transitionsOf(t, ticketId);
    expect(history.map((h) => h.type)).toEqual(["opened", "claimed"]);
    const done = await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    expect(done).toMatchObject({ category: "done" });
  });

  test.each(HOLDER_WRITES)(
    "after assign to another party the old holder's $verb gets CLAIM_LOST",
    async ({ write }) => {
      const t = await ready();
      const ticketId = await openPeople(t);
      const { claimSeq } = await claimOk(t, ticketId, A);
      const assigned = await t.run((ctx) =>
        lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
      );
      expect(assigned).toMatchObject({
        category: "started",
        claimSeq: claimSeq + 1,
      });
      await expectCode(
        write(t, { actor: A, claimSeq, ticketId }),
        "CLAIM_LOST",
      );
      expect(await ticketOf(t, ticketId)).toMatchObject({
        assigneeRef: B.ref,
        category: "started",
      });
    },
  );

  test("after assign the new holder writes with the new claimSeq", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    await claimOk(t, ticketId, A);
    const assigned = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
    );
    const done = await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: B,
        claimSeq: assigned.claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    expect(done.category).toBe("done");
  });

  test("assign on an unstarted ticket is a reservation: the state stays, claimSeq rises and only the assignee can claim", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const reserved = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
    );
    expect(reserved).toEqual({
      category: "unstarted",
      claimSeq: 1,
      queue: "people",
      state: "open",
    });
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeKind: "agent",
      assigneeRef: B.ref,
      category: "unstarted",
    });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    ).toEqual({ ok: false, reason: "RESERVED", ticketId });
    const claim = await claimOk(t, ticketId, B);
    expect(claim.claimSeq).toBeGreaterThan(reserved.claimSeq);
    expect(await ticketOf(t, ticketId)).toMatchObject({
      assigneeRef: B.ref,
      category: "started",
      claimSeq: claim.claimSeq,
    });
    const history = await transitionsOf(t, ticketId);
    expect(history[1]).toMatchObject({
      actorRef: LEAD.ref,
      toAssigneeRef: B.ref,
      type: "assigned",
    });
  });

  test("assign raises claimSeq each time the assignee changes, including when the reservation is cleared", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const toB = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: B, ticketId }),
    );
    const toC = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: C, ticketId }),
    );
    const cleared = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: null, ticketId }),
    );
    expect([toB.claimSeq, toC.claimSeq, cleared.claimSeq]).toEqual([1, 2, 3]);
    const stored = await ticketOf(t, ticketId);
    expect(stored.assigneeRef).toBeUndefined();
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: A, ticketId })),
    ).toMatchObject({ ok: true });
  });

  test("assign null on a started ticket gets HOLDER_REQUIRED", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) =>
        lab.assign(ctx, { actor: LEAD, assignee: null, ticketId }),
      ),
      "HOLDER_REQUIRED",
    );
    const stored = await ticketOf(t, ticketId);
    expect(stored.assigneeRef).toBe(A.ref);
  });

  test("assign null on a waiting ticket gets HOLDER_REQUIRED", async () => {
    const t = await ready();
    const ticketId = await t.run((ctx) =>
      lab.open(ctx, { actor: REQ, queue: "humans", title: "help" }),
    );
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) => lab.hold(ctx, { actor: A, claimSeq, ticketId }));
    await expectCode(
      t.run((ctx) =>
        lab.assign(ctx, { actor: LEAD, assignee: null, ticketId }),
      ),
      "HOLDER_REQUIRED",
    );
  });

  test("assign to the party that already holds the ticket is a no-op", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    const before = await ticketOf(t, ticketId);
    const result = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: A, ticketId }),
    );
    expect(result).toMatchObject({ category: "started", claimSeq });
    expect(await ticketOf(t, ticketId)).toEqual(before);
    expect(await transitionsOf(t, ticketId)).toHaveLength(2);
  });

  test("assign null on a ticket with no assignee is a no-op", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const result = await t.run((ctx) =>
      lab.assign(ctx, { actor: LEAD, assignee: null, ticketId }),
    );
    expect(result).toMatchObject({ category: "unstarted", claimSeq: 0 });
    expect(await transitionsOf(t, ticketId)).toHaveLength(1);
  });

  test("assign on a done ticket gets INVALID_MOVE", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await t.run((ctx) =>
      lab.resolve(ctx, {
        actor: A,
        claimSeq,
        resolution: "completed",
        ticketId,
      }),
    );
    await expectCode(
      t.run((ctx) => lab.assign(ctx, { actor: LEAD, assignee: B, ticketId })),
      "INVALID_MOVE",
    );
  });

  test("release by the holder returns the ticket to unstarted, clears the holder and raises claimSeq", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    const result = await t.run((ctx) =>
      lab.release(ctx, { actor: A, claimSeq, reason: "out of time", ticketId }),
    );
    expect(result).toEqual({
      category: "unstarted",
      claimSeq: claimSeq + 1,
      queue: "people",
      state: "open",
    });
    const ticket = await ticketOf(t, ticketId);
    expect(ticket.assigneeRef).toBeUndefined();
    const history = await transitionsOf(t, ticketId);
    expect(history.at(-1)).toMatchObject({
      actorRef: A.ref,
      fromAssigneeRef: A.ref,
      reason: "out of time",
      type: "released",
    });
    expect(
      await t.run((ctx) => lab.claim(ctx, { actor: B, ticketId })),
    ).toMatchObject({ claimSeq: claimSeq + 2, ok: true });
  });

  test("a trusted release works without the claimSeq and the old holder's claim is gone", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    const result = await t.run((ctx) =>
      lab.release(ctx, { actor: LEAD, ticketId, trusted: true }),
    );
    expect(result).toMatchObject({
      category: "unstarted",
      claimSeq: claimSeq + 1,
    });
    const stored = await ticketOf(t, ticketId);
    expect(stored.assigneeRef).toBeUndefined();
    await expectCode(
      t.run((ctx) => lab.renew(ctx, { actor: A, claimSeq, ticketId })),
      "CLAIM_LOST",
    );
  });

  test("a release without a claimSeq and without trusted gets INVALID_ARGUMENT", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) => lab.release(ctx, { actor: A, ticketId })),
      "INVALID_ARGUMENT",
    );
    const stored = await ticketOf(t, ticketId);
    expect(stored.assigneeRef).toBe(A.ref);
  });

  test("a release by another party gets NOT_HOLDER and with an old claimSeq CLAIM_LOST", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    const { claimSeq } = await claimOk(t, ticketId, A);
    await expectCode(
      t.run((ctx) => lab.release(ctx, { actor: B, claimSeq, ticketId })),
      "NOT_HOLDER",
    );
    await expectCode(
      t.run((ctx) =>
        lab.release(ctx, { actor: A, claimSeq: claimSeq - 1, ticketId }),
      ),
      "CLAIM_LOST",
    );
  });

  test("a release on a ticket that nobody started gets INVALID_MOVE", async () => {
    const t = await ready();
    const ticketId = await openPeople(t);
    await expectCode(
      t.run((ctx) =>
        lab.release(ctx, { actor: LEAD, ticketId, trusted: true }),
      ),
      "INVALID_MOVE",
    );
  });
});
