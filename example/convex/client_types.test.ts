import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";

import type {
  Party,
  RunMutationCtx,
  TicketView,
  TypedTicket,
} from "../../src/client/index.js";
import { defineQueue, Tickets } from "../../src/client/index.js";
import { deskQueue, projectQueue } from "../../src/client/presets.js";
import { inOrder } from "../../src/shared.js";

import { components } from "./_generated/api.js";

afterEach(() => {
  vi.useRealTimers();
});

const billingQueue = defineQueue({
  fields: {
    amount: { required: true, type: "number" },
    currency: { options: ["EUR", "USD"], required: true, type: "enum" },
    orderId: { type: "string" },
  },
  result: {
    refunded: { required: true, type: "boolean" },
    refundId: { type: "string" },
  },
});
const plainQueue = defineQueue({});

const tickets = new Tickets(components.tickets, {
  queues: inOrder(
    {
      billing: billingQueue,
      desk: defineQueue(deskQueue()),
      eng: defineQueue(
        projectQueue({ fields: { estimate: { type: "number" } } }),
      ),
      plain: plainQueue,
    },
    ["billing", "eng", "desk", "plain"],
  ),
});

type Name = keyof typeof tickets.queues;
type OpenArgs<TQueue extends Name> = Parameters<typeof tickets.open<TQueue>>[1];
type MoveArgs<TQueue extends Name> = Parameters<typeof tickets.move<TQueue>>[1];
type ClaimArgs<TQueue extends Name> = Parameters<
  typeof tickets.claim<TQueue>
>[1];
type ReplyArgs<TQueue extends Name> = Parameters<
  typeof tickets.reply<TQueue>
>[1];
type RequestInputArgs<TQueue extends Name> = Parameters<
  typeof tickets.requestInput<TQueue>
>[1];
type HandoffArgs<TQueue extends Name> = Parameters<
  typeof tickets.handoff<TQueue>
>[1];
type ResolveArgs<TQueue extends Name> = Parameters<
  typeof tickets.resolve<TQueue>
>[1];
type DefineArgs = Parameters<typeof defineQueue>[0];

/** True when a value of type `A` can be passed where `B` is expected. */
type IsAssignable<TValue, TTarget> = [TValue] extends [TTarget] ? true : false;

/** Like `IsAssignable`, and also false when `Candidate` has a key `Shape` does not declare, as a fresh object literal would. */
type Accepts<TShape, TCandidate> = [TCandidate] extends [TShape]
  ? [Exclude<keyof TCandidate, keyof TShape>] extends [never]
    ? true
    : false
  : false;

type BillingOpen<TFields> = {
  actor: Party;
  fields: TFields;
  queue: "billing";
  title: string;
};
type BillingFields = OpenArgs<"billing">["fields"];
type Holder = { actor: Party; claimSeq: number; ticketId: string };

/** Every call here must compile; this function is never run. */
async function validCalls(ctx: RunMutationCtx, actor: Party): Promise<void> {
  await tickets.open(ctx, {
    actor,
    fields: { amount: 49, currency: "EUR" },
    queue: "billing",
    title: "refund",
  });
  await tickets.open(ctx, {
    actor,
    blockedBy: ["b1"],
    body: "please",
    fields: { amount: 49, currency: "USD", orderId: "A-1" },
    idempotencyKey: "k",
    parentId: "p1",
    priority: 1,
    queue: "billing",
    subjectRef: "customer:1",
    title: "refund",
    to: "working",
  });
  await tickets.open(ctx, {
    actor,
    fields: { amount: 1, currency: "EUR", orderId: null },
    queue: "billing",
    title: "refund",
  });
  await tickets.open(ctx, {
    actor,
    queue: "eng",
    title: "task",
    to: "backlog",
  });
  await tickets.open(ctx, {
    actor,
    fields: { estimate: 3 },
    queue: "eng",
    title: "task",
  });
  await tickets.open(ctx, { actor, queue: "desk", title: "question" });
  await tickets.open(ctx, {
    actor,
    queue: "plain",
    title: "anything",
    to: "working",
  });
  await tickets.claim(ctx, { actor, queue: "eng", to: "in_review" });
  await tickets.claim(ctx, { actor, ticketId: "t1" });
  await tickets.move(ctx, {
    actor,
    queue: "eng",
    ticketId: "t1",
    to: "in_progress",
  });
  await tickets.move(ctx, {
    actor,
    queue: "desk",
    ticketId: "t1",
    to: "on_hold",
    trusted: true,
  });
  await tickets.requestInput(ctx, {
    actor,
    body: "which order?",
    claimSeq: 1,
    fields: ["orderId"],
    queue: "billing",
    ticketId: "t1",
  });
  await tickets.reply(ctx, {
    actor,
    body: "here",
    fields: { orderId: "A-1" },
    queue: "billing",
    ticketId: "t1",
  });
  await tickets.handoff(ctx, {
    actor,
    claimSeq: 1,
    fields: { amount: 5 },
    ticketId: "t1",
    toQueue: "billing",
  });
  await tickets.resolve(ctx, {
    actor,
    claimSeq: 1,
    queue: "billing",
    resolution: "completed",
    result: { refunded: true },
    ticketId: "t1",
  });
  await tickets.resolve(ctx, {
    actor,
    claimSeq: 1,
    queue: "desk",
    resolution: "rejected",
    ticketId: "t1",
    to: "solved",
  });
}

function narrowsBilling(ticket: TicketView): null | number | undefined {
  if (!tickets.isIn(ticket, "billing")) return undefined;
  expectTypeOf(ticket.queue).toEqualTypeOf<string>();
  expectTypeOf(ticket.fields.amount).toEqualTypeOf<null | number | undefined>();
  expectTypeOf(ticket.fields.currency).toEqualTypeOf<
    "EUR" | "USD" | null | undefined
  >();
  expectTypeOf(ticket.fields.orderId).toEqualTypeOf<
    null | string | undefined
  >();
  expectTypeOf(ticket.result?.refunded).toEqualTypeOf<
    boolean | null | undefined
  >();
  return ticket.fields.amount;
}

function narrowsEng(ticket: TicketView): null | number | undefined {
  if (!tickets.isIn(ticket, "eng")) return undefined;
  expectTypeOf(ticket.fields.estimate).toEqualTypeOf<
    null | number | undefined
  >();
  return ticket.fields.estimate;
}

describe("a queue name", () => {
  test("must be one the client was built with", () => {
    const known: IsAssignable<"billing", Name> = true;
    const alsoKnown: IsAssignable<"plain", Name> = true;
    const unknown: IsAssignable<"nowhere", Name> = false;
    const casing: IsAssignable<"Billing", Name> = false;
    expectTypeOf<Name>().toEqualTypeOf<"billing" | "desk" | "eng" | "plain">();
    expect([known, alsoKnown, unknown, casing]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test("is the only way to name a queue for isIn", () => {
    type IsInQueue = Parameters<typeof tickets.isIn>[1];
    const known: IsAssignable<"eng", IsInQueue> = true;
    const unknown: IsAssignable<"nowhere", IsInQueue> = false;
    expect([known, unknown]).toEqual([true, false]);
  });
});

describe("opening a ticket", () => {
  test("compiles with the declared required fields and with any optional ones", () => {
    const required: IsAssignable<
      BillingOpen<{ amount: number; currency: "EUR" }>,
      OpenArgs<"billing">
    > = true;
    const everything: IsAssignable<
      BillingOpen<{ amount: number; currency: "USD"; orderId: string }>,
      OpenArgs<"billing">
    > = true;
    const clearedOptional: IsAssignable<
      BillingOpen<{ amount: number; currency: "EUR"; orderId: null }>,
      OpenArgs<"billing">
    > = true;
    expect([required, everything, clearedOptional]).toEqual([true, true, true]);
    expect(validCalls).toBeTypeOf("function");
  });

  test("does not compile with a wrong field name", () => {
    const misspeltRequired: IsAssignable<
      BillingOpen<{ amuont: number; currency: "EUR" }>,
      OpenArgs<"billing">
    > = false;
    const misspeltOptional: Accepts<
      BillingFields,
      { amount: number; currency: "EUR"; ordrId: string }
    > = false;
    const undeclared: Accepts<
      BillingFields,
      { amount: number; colour: string; currency: "EUR" }
    > = false;
    const declared: Accepts<
      BillingFields,
      { amount: number; currency: "EUR"; orderId: string }
    > = true;
    expectTypeOf<keyof NonNullable<BillingFields>>().toEqualTypeOf<
      "amount" | "currency" | "orderId"
    >();
    expect([misspeltRequired, misspeltOptional, undeclared, declared]).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  test("does not compile with a wrong field type", () => {
    const stringForNumber: IsAssignable<
      BillingOpen<{ amount: string; currency: "EUR" }>,
      OpenArgs<"billing">
    > = false;
    const booleanForNumber: IsAssignable<
      BillingOpen<{ amount: boolean; currency: "EUR" }>,
      OpenArgs<"billing">
    > = false;
    const numberForString: IsAssignable<
      BillingOpen<{ amount: number; currency: "EUR"; orderId: number }>,
      OpenArgs<"billing">
    > = false;
    const nullForRequired: IsAssignable<
      BillingOpen<{ amount: null; currency: "EUR" }>,
      OpenArgs<"billing">
    > = false;
    expect([
      stringForNumber,
      booleanForNumber,
      numberForString,
      nullForRequired,
    ]).toEqual([false, false, false, false]);
  });

  test("does not compile with an enum value outside the declared options", () => {
    const outside: IsAssignable<
      BillingOpen<{ amount: number; currency: "GBP" }>,
      OpenArgs<"billing">
    > = false;
    const widened: IsAssignable<
      BillingOpen<{ amount: number; currency: string }>,
      OpenArgs<"billing">
    > = false;
    const inside: IsAssignable<
      BillingOpen<{ amount: number; currency: "USD" }>,
      OpenArgs<"billing">
    > = true;
    expectTypeOf<NonNullable<BillingFields>["currency"]>().toEqualTypeOf<
      "EUR" | "USD"
    >();
    expect([outside, widened, inside]).toEqual([false, false, true]);
  });

  test("does not compile when a required field is missing, or when fields is left out of a queue that has one", () => {
    const noCurrency: IsAssignable<
      BillingOpen<{ amount: number }>,
      OpenArgs<"billing">
    > = false;
    const noAmount: IsAssignable<
      BillingOpen<{ currency: "EUR" }>,
      OpenArgs<"billing">
    > = false;
    const emptyFields: IsAssignable<
      // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- the type test checks a queue that declares no fields, whose field type is empty
      BillingOpen<Record<never, never>>,
      OpenArgs<"billing">
    > = false;
    const noFields: IsAssignable<
      { actor: Party; queue: "billing"; title: string },
      OpenArgs<"billing">
    > = false;
    expect([noCurrency, noAmount, emptyFields, noFields]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  test("lets a queue with no required field leave fields out, and still checks the ones it declares", () => {
    const engBare: IsAssignable<
      { actor: Party; queue: "eng"; title: string },
      OpenArgs<"eng">
    > = true;
    const engEstimate: IsAssignable<
      {
        actor: Party;
        fields: { estimate: number };
        queue: "eng";
        title: string;
      },
      OpenArgs<"eng">
    > = true;
    const engWrongType: IsAssignable<
      {
        actor: Party;
        fields: { estimate: string };
        queue: "eng";
        title: string;
      },
      OpenArgs<"eng">
    > = false;
    const deskBare: IsAssignable<
      { actor: Party; queue: "desk"; title: string },
      OpenArgs<"desk">
    > = true;
    const plainBare: IsAssignable<
      { actor: Party; queue: "plain"; title: string },
      OpenArgs<"plain">
    > = true;
    expect([engBare, engEstimate, engWrongType, deskBare, plainBare]).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  test("does not compile with the fields of another queue", () => {
    const engFieldsOnBilling: IsAssignable<
      BillingOpen<{ estimate: number }>,
      OpenArgs<"billing">
    > = false;
    const billingFieldsOnEng: Accepts<
      NonNullable<OpenArgs<"eng">["fields"]>,
      { amount: number; currency: "EUR" }
    > = false;
    const anyFieldOnPlain: Accepts<
      // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- the type test checks a queue that declares no fields, whose field type is empty
      NonNullable<OpenArgs<"plain">["fields"]>,
      { anything: number }
    > = false;
    const wrongQueue: IsAssignable<
      { actor: Party; queue: "eng"; title: string },
      OpenArgs<"billing">
    > = false;
    expect([
      engFieldsOnBilling,
      billingFieldsOnEng,
      anyFieldOnPlain,
      wrongQueue,
    ]).toEqual([false, false, false, false]);
  });

  test("does not compile without a title or an actor", () => {
    const noTitle: IsAssignable<
      { actor: Party; queue: "eng" },
      OpenArgs<"eng">
    > = false;
    const noActor: IsAssignable<
      { queue: "eng"; title: string },
      OpenArgs<"eng">
    > = false;
    const badActor: IsAssignable<
      { actor: { kind: "robot"; ref: string }; queue: "eng"; title: string },
      OpenArgs<"eng">
    > = false;
    expect([noTitle, noActor, badActor]).toEqual([false, false, false]);
  });
});

describe("a state name", () => {
  test("is checked against the states of the queue the ticket is in", () => {
    expectTypeOf<NonNullable<OpenArgs<"billing">["to"]>>().toEqualTypeOf<
      "canceled" | "open" | "resolved" | "waiting" | "working"
    >();
    expectTypeOf<NonNullable<OpenArgs<"plain">["to"]>>().toEqualTypeOf<
      "canceled" | "open" | "resolved" | "waiting" | "working"
    >();
    expectTypeOf<NonNullable<OpenArgs<"eng">["to"]>>().toEqualTypeOf<
      "backlog" | "canceled" | "done" | "in_progress" | "in_review" | "todo"
    >();
    expectTypeOf<NonNullable<OpenArgs<"desk">["to"]>>().toEqualTypeOf<
      "canceled" | "new" | "on_hold" | "open" | "pending" | "solved"
    >();
  });

  test("does not compile for open when it belongs to another queue", () => {
    const engStateOnBilling: IsAssignable<
      "in_progress",
      NonNullable<OpenArgs<"billing">["to"]>
    > = false;
    const deskStateOnBilling: IsAssignable<
      "pending",
      NonNullable<OpenArgs<"billing">["to"]>
    > = false;
    const defaultStateOnEng: IsAssignable<
      "working",
      NonNullable<OpenArgs<"eng">["to"]>
    > = false;
    const ownState: IsAssignable<
      "working",
      NonNullable<OpenArgs<"billing">["to"]>
    > = true;
    expect([
      engStateOnBilling,
      deskStateOnBilling,
      defaultStateOnEng,
      ownState,
    ]).toEqual([false, false, false, true]);
  });

  test("does not compile for move, claim, requestInput and resolve when it belongs to another queue", () => {
    const moveToOther: IsAssignable<
      { actor: Party; queue: "eng"; ticketId: string; to: "pending" },
      MoveArgs<"eng">
    > = false;
    const moveToOwn: IsAssignable<
      { actor: Party; queue: "eng"; ticketId: string; to: "in_review" },
      MoveArgs<"eng">
    > = true;
    const moveToDefault: IsAssignable<
      { actor: Party; queue: "eng"; ticketId: string; to: "open" },
      MoveArgs<"eng">
    > = false;
    const claimToOther: IsAssignable<
      { actor: Party; queue: "desk"; to: "todo" },
      ClaimArgs<"desk">
    > = false;
    const claimToOwn: IsAssignable<
      { actor: Party; queue: "desk"; to: "open" },
      ClaimArgs<"desk">
    > = true;
    const resolveToOther: IsAssignable<
      Holder & { queue: "desk"; resolution: "completed"; to: "done" },
      ResolveArgs<"desk">
    > = false;
    const resolveToOwn: IsAssignable<
      Holder & { queue: "desk"; resolution: "completed"; to: "solved" },
      ResolveArgs<"desk">
    > = true;
    const inputToOther: IsAssignable<
      Holder & { body: string; queue: "desk"; to: "working" },
      RequestInputArgs<"desk">
    > = false;
    expect([
      moveToOther,
      moveToOwn,
      moveToDefault,
      claimToOther,
      claimToOwn,
      resolveToOther,
      resolveToOwn,
      inputToOther,
    ]).toEqual([false, true, false, false, true, false, true, false]);
  });

  test("is a plain string for a state that is not in the queue the call names only through a typed queue", () => {
    const anyString: IsAssignable<
      string,
      NonNullable<MoveArgs<"eng">["to"]>
    > = false;
    expect(anyString).toBe(false);
  });
});

describe("the other typed verbs", () => {
  test("requestInput only names fields the queue declares", () => {
    const declared: IsAssignable<
      Holder & { body: string; fields: ["orderId"]; queue: "billing" },
      RequestInputArgs<"billing">
    > = true;
    const several: IsAssignable<
      Holder & {
        body: string;
        fields: ("amount" | "orderId")[];
        queue: "billing";
      },
      RequestInputArgs<"billing">
    > = true;
    const undeclared: IsAssignable<
      Holder & { body: string; fields: ["colour"]; queue: "billing" },
      RequestInputArgs<"billing">
    > = false;
    const otherQueue: IsAssignable<
      Holder & { body: string; fields: ["estimate"]; queue: "billing" },
      RequestInputArgs<"billing">
    > = false;
    expect([declared, several, undeclared, otherQueue]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test("reply checks the types of the fields a requester supplies, and every key is optional", () => {
    type Reply<TFields> = {
      actor: Party;
      body: string;
      fields: TFields;
      queue: "billing";
      ticketId: string;
    };
    const right: IsAssignable<
      Reply<{ orderId: string }>,
      ReplyArgs<"billing">
    > = true;
    const partial: IsAssignable<
      // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- the type test checks a queue that declares no fields, whose field type is empty
      Reply<Record<never, never>>,
      ReplyArgs<"billing">
    > = true;
    const wrongType: IsAssignable<
      Reply<{ orderId: number }>,
      ReplyArgs<"billing">
    > = false;
    const wrongEnum: IsAssignable<
      Reply<{ currency: "GBP" }>,
      ReplyArgs<"billing">
    > = false;
    const wrongName: Accepts<
      NonNullable<ReplyArgs<"billing">["fields"]>,
      { orderNo: string }
    > = false;
    expect([right, partial, wrongType, wrongEnum, wrongName]).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  test("handoff checks the fields against the target queue", () => {
    type Hand<TFields> = Holder & { fields: TFields; toQueue: "billing" };
    const right: IsAssignable<
      Hand<{ amount: number; currency: "EUR" }>,
      HandoffArgs<"billing">
    > = true;
    const wrongType: IsAssignable<
      Hand<{ amount: string }>,
      HandoffArgs<"billing">
    > = false;
    const wrongName: Accepts<
      NonNullable<HandoffArgs<"billing">["fields"]>,
      { total: number }
    > = false;
    expect([right, wrongType, wrongName]).toEqual([true, false, false]);
  });

  test("resolve checks the result against the queue's result fields", () => {
    type Resolve<TResult> = Holder & {
      queue: "billing";
      resolution: "completed";
      result: TResult;
    };
    const right: IsAssignable<
      Resolve<{ refunded: boolean; refundId: string }>,
      ResolveArgs<"billing">
    > = true;
    const wrongType: IsAssignable<
      Resolve<{ refunded: string }>,
      ResolveArgs<"billing">
    > = false;
    const wrongOptionalType: IsAssignable<
      Resolve<{ refunded: true; refundId: number }>,
      ResolveArgs<"billing">
    > = false;
    const wrongName: Accepts<
      NonNullable<ResolveArgs<"billing">["result"]>,
      { refundd: string; refunded: boolean }
    > = false;
    const ticketFieldAsResult: Accepts<
      NonNullable<ResolveArgs<"billing">["result"]>,
      { amount: number }
    > = false;
    const badResolution: IsAssignable<
      Holder & { queue: "billing"; resolution: "done" },
      ResolveArgs<"billing">
    > = false;
    expectTypeOf<ResolveArgs<"billing">["resolution"]>().toEqualTypeOf<
      "completed" | "failed" | "rejected"
    >();
    expect([
      right,
      wrongType,
      wrongOptionalType,
      wrongName,
      ticketFieldAsResult,
      badResolution,
    ]).toEqual([true, false, false, false, false, false]);
  });
});

describe("defining a queue", () => {
  test("does not compile with a category outside the six, an enum without options or a lease that is not a number", () => {
    const goodState: IsAssignable<
      { states: { review: { category: "started" } } },
      DefineArgs
    > = true;
    const badCategory: IsAssignable<
      { states: { review: { category: "paused" } } },
      DefineArgs
    > = false;
    const badWaitTarget: IsAssignable<
      { states: { review: { category: "waiting"; on: "blockers" } } },
      DefineArgs
    > = false;
    const goodEnum: IsAssignable<
      { fields: { kind: { options: ["a", "b"]; type: "enum" } } },
      DefineArgs
    > = true;
    const noOptions: IsAssignable<
      { fields: { kind: { type: "enum" } } },
      DefineArgs
    > = false;
    const emptyOptions: IsAssignable<
      { fields: { kind: { options: []; type: "enum" } } },
      DefineArgs
    > = false;
    const badFieldType: IsAssignable<
      { fields: { kind: { type: "date" } } },
      DefineArgs
    > = false;
    const badLease: IsAssignable<{ policy: { leaseMs: "5m" } }, DefineArgs> =
      false;
    const noLease: IsAssignable<{ policy: { leaseMs: null } }, DefineArgs> =
      true;
    expect([
      goodState,
      badCategory,
      badWaitTarget,
      goodEnum,
      noOptions,
      emptyOptions,
      badFieldType,
      badLease,
      noLease,
    ]).toEqual([true, false, false, true, false, false, false, false, true]);
  });
});

describe("narrowing a ticket with isIn", () => {
  test("gives a ticket of the queue the declared field and result types", () => {
    expect(narrowsBilling).toBeTypeOf("function");
    expect(narrowsEng).toBeTypeOf("function");
    type BillingTicket = TypedTicket<typeof billingQueue>;
    expectTypeOf<keyof BillingTicket["fields"]>().toEqualTypeOf<
      "amount" | "currency" | "orderId"
    >();
    expectTypeOf<BillingTicket["fields"]["amount"]>().toEqualTypeOf<
      null | number | undefined
    >();
    expectTypeOf<BillingTicket["fields"]["currency"]>().toEqualTypeOf<
      "EUR" | "USD" | null | undefined
    >();
    expectTypeOf<BillingTicket["fields"]["orderId"]>().toEqualTypeOf<
      null | string | undefined
    >();
    expectTypeOf<keyof NonNullable<BillingTicket["result"]>>().toEqualTypeOf<
      "refunded" | "refundId"
    >();
    expectTypeOf<
      NonNullable<BillingTicket["result"]>["refunded"]
    >().toEqualTypeOf<boolean | null | undefined>();
  });

  test("a field that the queue does not declare is not a key of the narrowed fields", () => {
    type EngFields = TypedTicket<(typeof tickets.queues)["eng"]>["fields"];
    const declared: IsAssignable<"estimate", keyof EngFields> = true;
    const undeclared: IsAssignable<"amount", keyof EngFields> = false;
    expect([declared, undeclared]).toEqual([true, false]);
  });
});

/**
 * The spec's own example writes `defineQueue(...)` inline inside `new Tickets(...)`.
 * The same checks must hold for that form.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the type tests below read this mount through typeof only
const inline = new Tickets(components.tickets, {
  queues: inOrder(
    {
      billing: defineQueue({
        fields: {
          amount: { required: true, type: "number" },
          currency: { options: ["EUR", "USD"], required: true, type: "enum" },
        },
        result: { refunded: { required: true, type: "boolean" } },
      }),
      intake: defineQueue({ fields: { note: { type: "string" } } }),
      plain: defineQueue({}),
    },
    ["billing", "plain", "intake"],
  ),
});
type InlineOpen<TQueue extends keyof typeof inline.queues> = Parameters<
  typeof inline.open<TQueue>
>[1];
type InlineResolve<TQueue extends keyof typeof inline.queues> = Parameters<
  typeof inline.resolve<TQueue>
>[1];

describe("defineQueue written inline inside new Tickets", () => {
  test("a queue with no states takes only the default five state names", () => {
    expectTypeOf<NonNullable<InlineOpen<"billing">["to"]>>().toEqualTypeOf<
      "canceled" | "open" | "resolved" | "waiting" | "working"
    >();
    const misspelt: IsAssignable<
      "workin",
      NonNullable<InlineOpen<"billing">["to"]>
    > = false;
    const fromOtherQueue: IsAssignable<
      "in_progress",
      NonNullable<InlineOpen<"billing">["to"]>
    > = false;
    expect([misspelt, fromOtherQueue]).toEqual([false, false]);
  });

  test("a result of the wrong type or with an undeclared key does not compile", () => {
    type Resolve<TResult> = Holder & {
      queue: "billing";
      resolution: "completed";
      result: TResult;
    };
    const right: IsAssignable<
      Resolve<{ refunded: boolean }>,
      InlineResolve<"billing">
    > = true;
    const wrongType: IsAssignable<
      Resolve<{ refunded: string }>,
      InlineResolve<"billing">
    > = false;
    const wrongName: Accepts<
      NonNullable<InlineResolve<"billing">["result"]>,
      { refundd: string; refunded: boolean }
    > = false;
    expect([right, wrongType, wrongName]).toEqual([true, false, false]);
  });

  test("a queue with no fields takes no field and a queue with no result takes no result key", () => {
    const undeclaredField: Accepts<
      // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- the type test checks a queue that declares no fields, whose field type is empty
      NonNullable<InlineOpen<"plain">["fields"]>,
      { anything: number }
    > = false;
    const undeclaredResult: Accepts<
      // eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- the type test checks a queue that declares no result, whose result type is empty
      NonNullable<InlineResolve<"intake">["result"]>,
      { anything: number }
    > = false;
    const declaredField: Accepts<
      NonNullable<InlineOpen<"intake">["fields"]>,
      { note: string }
    > = true;
    expect([undeclaredField, undeclaredResult, declaredField]).toEqual([
      false,
      false,
      true,
    ]);
  });
});

describe("the client at runtime", () => {
  test("keeps the queue definitions it was built with, in order, with their declared fields", () => {
    expect(Object.keys(tickets.queues)).toEqual([
      "billing",
      "eng",
      "desk",
      "plain",
    ]);
    expect(tickets.queues.billing.fields).toEqual({
      amount: { required: true, type: "number" },
      currency: { options: ["EUR", "USD"], required: true, type: "enum" },
      orderId: { type: "string" },
    });
    expect(tickets.queues.eng.states).toMatchObject({
      // eslint-disable-next-line @typescript-eslint/naming-convention -- state names are snake_case data keys, as hosts name states
      in_review: { category: "started" },
    });
    expect(tickets.queues.desk.states).toMatchObject({
      pending: { category: "waiting", on: "requester" },
    });
    expect(tickets.queues.plain).toEqual({});
  });
});
