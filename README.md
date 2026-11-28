# @vllnt/convex-tickets

![Tickets — @vllnt/convex-tickets](https://raw.githubusercontent.com/vllnt/convex-tickets/main/.github/assets/thumbnail.png)

Convex component for tickets and work queues that humans and AI agents open, claim, hand off and resolve: agent boards, support desks and issue tracking.

## For coding agents

`node_modules/@vllnt/convex-tickets/` holds `docs/API.md`, `CHANGELOG.md`, `llms.txt` and the TypeScript source in `src/`, all matching the installed version. Read them before writing code against this package.

## When to use

- Use it when work items pass between AI agents and people in a Convex app, and at most one party may hold each item at a time.
- Use it when a holder can crash or go silent and its work must go back to the queue (a lease), and late writes from a former holder must be refused.
- Use it when one record needs named states, typed fields, a typed result, a thread, blockers and a history: an agent board, a support desk or project tracking.
- Do not use it to run the work itself (agent loops, LLM calls): use [`@convex-dev/agent`](https://github.com/get-convex/agent) for that and record the work here; this component executes nothing.
- Do not use it for background jobs that only need retries and a concurrency cap, with no holder, thread or history: use [`@convex-dev/workpool`](https://github.com/get-convex/workpool).

## Install

```bash
npm install @vllnt/convex-tickets@canary convex
```

Use the `canary` tag until 0.1.0 is released: npm `latest` points at the first canary, so a plain install gets an outdated build. Requires `convex@^1.45.0`.

## Quick start

Mount the component, define a queue, then open, claim and resolve a ticket.

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import tickets from "@vllnt/convex-tickets/convex.config";

const app = defineApp();
app.use(tickets);

export default app;
```

```ts
// convex/tickets.ts
import { Tickets, defineQueue } from "@vllnt/convex-tickets";
import { components } from "./_generated/api";
import { internalMutation, mutation } from "./_generated/server";

export const tickets = new Tickets(components.tickets, {
  queues: {
    support: defineQueue({
      fields: { email: { type: "string", required: true } },
      result: { answer: { type: "string", required: true } },
    }),
  },
});

// Writes the queue definitions into the component. Run it after every deploy.
export const syncQueues = internalMutation({
  args: {},
  handler: async (ctx) => await tickets.sync(ctx),
});

export const demo = mutation({
  args: {},
  handler: async (ctx) => {
    // In a real app, derive parties from your auth layer.
    const customer = { ref: "user:ada", kind: "human" } as const;
    const agent = { ref: "agent:support", kind: "agent" } as const;

    const ticketId = await tickets.open(ctx, {
      queue: "support",
      actor: customer,
      title: "Printer is down",
      fields: { email: "ada@example.com" },
    });
    const claim = await tickets.claim(ctx, { ticketId, actor: agent });
    if (!claim.ok) return claim.reason;
    await tickets.resolve(ctx, {
      ticketId,
      actor: agent,
      claimSeq: claim.claimSeq,
      queue: "support",
      resolution: "completed",
      result: { answer: "Restarted the print server." },
    });
    const detail = await tickets.get(ctx, { ticketId });
    return detail?.ticket.state ?? null;
  },
});
```

Start `npx convex dev` (it generates `convex/_generated` with `components.tickets`), then in a second terminal:

```bash
npx convex run tickets:syncQueues
npx convex run tickets:demo
```

`demo` prints `"resolved"`, the default `done` state.

## API

Full reference: [docs/API.md](./docs/API.md). The words, the status model and the layers come first, then every export.

The client is generic over your queue definitions: queue names, state names, field values and result values are checked at compile time, and the component checks every write again at runtime against the stored definition.

### Words used here

| Word               | Meaning                                                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket             | One work item passed between parties: a queue, a state, a requester, at most one holder, typed fields, a typed result, a thread, links and a history.           |
| Party              | Anyone who acts on a ticket: `{ ref, kind }`. `ref` is an opaque string. `kind` is `human`, `agent` or `system`, a label the component never branches on.       |
| Queue              | A named place where work lands. It declares its fields, result fields, states and policy. You define queues in code and write them with `sync`.                 |
| State and category | A state is a name a queue gives to one step. A category is one of six fixed groups. Every state belongs to one category.                                        |
| Claim              | Taking a ticket so you alone hold it.                                                                                                                           |
| Lease              | A time limit on a claim. If the holder stops renewing, the ticket returns to the queue. A queue can turn it off (`leaseMs: null`) for people who hold for days. |
| Fence (`claimSeq`) | A number that rises each time the holder changes. A write that carries an old number is refused with `CLAIM_LOST`.                                              |
| Blocker            | A ticket that must complete before another one can start or go on.                                                                                              |
| Handoff            | Passing a ticket to another queue or a named party. Each handoff counts as one hop.                                                                             |
| Result             | The typed outcome written when a ticket resolves. The requester reads it as data.                                                                               |
| Seal (`closedAt`)  | A one-way latch on a done or canceled ticket. A sealed ticket takes no more writes.                                                                             |
| Transition         | One row of history: what changed, who did it and when. Each one also schedules one host hook event.                                                             |

### Status model

Every state belongs to one of six categories. The component's rules read the category only.

```text
Main path:   backlog -> unstarted -> started -> done
Pause:       started <-> waiting
Exit:        any category before done -> canceled
```

| Category    | Rule only it has                                                                   | Default state |
| ----------- | ---------------------------------------------------------------------------------- | ------------- |
| `backlog`   | "Claim next" never returns it. Someone must accept it first. Optional.             | none          |
| `unstarted` | Claimable, unless a blocker is open or it is reserved for another party.           | `open`        |
| `started`   | Must have a holder. The lease runs here.                                           | `working`     |
| `waiting`   | Keeps the holder, stops the lease. `waitingOn` says what ends the wait. Optional.  | `waiting`     |
| `done`      | Needs a resolution. `completed` needs every required result field. Reopenable until sealed. | `resolved`    |
| `canceled`  | No result. Never clears a blocker.                                                 | `canceled`    |

A queue that declares no states gets the five defaults. A queue that declares its own must cover `unstarted`, `started`, `done` and `canceled`. The first state declared in a category is where a verb lands; for `waiting`, it is the first state whose `on` fits what the ticket waits on, else the first with no `on`. `open`, `claim`, `release`, `requestInput`, `hold`, `resume`, `resolve`, `reopen` and `cancel` take an optional `to` that names another state of the right category; `move` names its target state directly.

`waitingOn` is an attribute, not a category: `requester` (the requester's reply ends it), `blockers` (the last open blocker completing or being unlinked ends it; a blocker that fails or is canceled also resumes it, after a `blocker_failed` event) or `external`. `resume` by the holder or trusted host code ends any wait.

### One core, three layers

A layer is queue settings plus host code. It calls the client class and cannot read the component's tables. Presets live in `@vllnt/convex-tickets/presets`; each takes `{ fields, result, policy }`, and policy keys you pass win over the preset's.

| Layer    | Preset           | States                                                | Lease | Sealed after     |
| -------- | ---------------- | ----------------------------------------------------- | ----- | ---------------- |
| Board    | `agentQueue()`   | the default five                                      | 5 min | 7 days (default) |
| Desk     | `deskQueue()`    | `new`, `open`, `pending`, `on_hold`, `solved`, `canceled` | off   | 7 days (default) |
| Projects | `projectQueue()` | `backlog`, `todo`, `in_progress`, `in_review`, `done`, `canceled` | off   | never (`null`)   |

### Exports

| Export | Import path | What it is |
| --- | --- | --- |
| [`Tickets`](./docs/API.md#tickets-class) | `@vllnt/convex-tickets` | Client class for one mount: `new Tickets(components.tickets, options)` |
| [`tickets.component`](./docs/API.md#tickets-class) | property | The mounted `ComponentApi` the client calls |
| [`tickets.queues`](./docs/API.md#tickets-class) | property | The queue definitions the client was built with |
| [`sync(ctx)`](./docs/API.md#syncctx) | method | Mutation: write queues, states, field types, limits and the hook handle |
| [`open(ctx, args)`](./docs/API.md#openctx-args) | method | Mutation: open a ticket, returns its id |
| [`claim(ctx, args)`](./docs/API.md#claimctx--actor-ticketid-queue-to-) | method | Mutation: take a ticket or the next claimable one; losing is a result |
| [`renew(ctx, args)`](./docs/API.md#renewctx--ticketid-actor-claimseq-) | method | Mutation: extend the holder's lease |
| [`release(ctx, args)`](./docs/API.md#releasectx--ticketid-actor-claimseq-trusted-to-reason-) | method | Mutation: give a started ticket back to its queue |
| [`assign(ctx, args)`](./docs/API.md#assignctx--ticketid-actor-assignee-reason-) | method | Mutation, host move: reserve a ticket or replace the holder |
| [`move(ctx, args)`](./docs/API.md#movectx--ticketid-actor-to-queue-claimseq-trusted-) | method | Mutation: change state inside one category, or between backlog and unstarted |
| [`requestInput(ctx, args)`](./docs/API.md#requestinputctx--ticketid-actor-claimseq-body-fields-to-queue-) | method | Mutation: ask the requester for fields; the ticket waits |
| [`reply(ctx, args)`](./docs/API.md#replyctx--ticketid-actor-body-visibility-fields-idempotencykey-queue-) | method | Mutation: add a message; the requester's answer resumes work |
| [`hold(ctx, args)`](./docs/API.md#holdctx--ticketid-actor-claimseq-blockers-waitingon-to-reason-) | method | Mutation: wait on blockers or on something external |
| [`resume(ctx, args)`](./docs/API.md#resumectx--ticketid-actor-claimseq-trusted-to-reason-) | method | Mutation: return a waiting ticket to work |
| [`handoff(ctx, args)`](./docs/API.md#handoffctx--ticketid-actor-claimseq-toqueue-toparty-fields-reason-) | method | Mutation: pass to another queue or party; counts a hop |
| [`resolve(ctx, args)`](./docs/API.md#resolvectx--ticketid-actor-claimseq-resolution-result-body-to-queue-) | method | Mutation: finish with a resolution and a typed result |
| [`reopen(ctx, args)`](./docs/API.md#reopenctx--ticketid-actor-trusted-to-reason-) | method | Mutation: reopen a done or canceled ticket before the seal |
| [`close(ctx, args)`](./docs/API.md#closectx--ticketid-actor-) | method | Mutation, host move: seal a done or canceled ticket now |
| [`cancel(ctx, args)`](./docs/API.md#cancelctx--ticketid-actor-trusted-to-reason-) | method | Mutation: call a ticket off; no result |
| [`escalate(ctx, args)`](./docs/API.md#escalatectx--ticketid-actor-claimseq-trusted-reason-) | method | Mutation: send to the queue's `escalateTo` |
| [`link(ctx, args)`](./docs/API.md#linkctx--ticketid-actor-relation-toticketid-refkind-ref-label-) | method | Mutation: add a `blocks`, `duplicates`, `relates` or `ref` link |
| [`unlink(ctx, args)`](./docs/API.md#unlinkctx--linkid-) | method | Mutation: remove a link |
| [`get(ctx, args)`](./docs/API.md#getctx--ticketid-view-queue-) | method | Query: one ticket with lease expiry, links, blockers and recent messages |
| [`list(ctx, args)`](./docs/API.md#listctx--filter-paginationopts-) | method | Query: page by queue, assignee, requester, subject or parent |
| [`search(ctx, args)`](./docs/API.md#searchctx--text-queue-category-limit-) | method | Query: full-text search over titles |
| [`listMessages(ctx, args)`](./docs/API.md#listmessagesctx--ticketid-view-paginationopts-) | method | Query: page through the thread |
| [`listTransitions(ctx, args)`](./docs/API.md#listtransitionsctx--ticketid-paginationopts-) | method | Query: page through the history |
| [`listByRef(ctx, args)`](./docs/API.md#listbyrefctx--refkind-ref-paginationopts-) | method | Query: every link to one outside thing, such as a label |
| [`getQueue(ctx, args)`](./docs/API.md#getqueuectx--name-) | method | Query: the stored definition of one queue |
| [`isIn(ticket, queue)`](./docs/API.md#isinticket-queue) | method | Client only: narrow a ticket to one queue's field and result types |
| [`defineQueue(definition)`](./docs/API.md#definequeue-states-fields-result-policy-) | `@vllnt/convex-tickets` | Define a queue with literal state names and field types |
| [`toQueueDef(name, definition)`](./docs/API.md#toqueuedefname-definition) | `@vllnt/convex-tickets` | The plain data `sync` stores for one queue |
| [`toValues(input)`](./docs/API.md#tovaluesinput) | `@vllnt/convex-tickets` | Typed values to the scalar record the component takes |
| [`isTicketsError(error, code?)`](./docs/API.md#errors) | `@vllnt/convex-tickets` | Test a caught value for a coded error |
| [`ticketEvent`](./docs/API.md#the-ticketevent-payload) | `@vllnt/convex-tickets` | Validator field map for your `onEvent` hook's `args` |
| [`ticketEventValidator`](./docs/API.md#constants-and-validators) | `@vllnt/convex-tickets` | `v.object(ticketEvent)` |
| [`partyValidator`](./docs/API.md#constants-and-validators) | `@vllnt/convex-tickets` | Validator for a `Party` |
| [`scalarValidator`](./docs/API.md#constants-and-validators) | `@vllnt/convex-tickets` | Validator for a field value |
| [`scalarRecordValidator`](./docs/API.md#constants-and-validators) | `@vllnt/convex-tickets` | Validator for a fields or result record |
| [`CATEGORIES`](./docs/API.md#constants-and-validators) | `@vllnt/convex-tickets` | The six categories |
| [`TRANSITION_TYPES`](./docs/API.md#transition-types) | `@vllnt/convex-tickets` | Every transition and event type |
| [`ERROR_CODES`](./docs/API.md#errors) | `@vllnt/convex-tickets` | Every error code |
| [`SYSTEM_PARTY`](./docs/API.md#constants-and-validators) | `@vllnt/convex-tickets` | The party timers and cascades act as |
| [`DEFAULT_STATES`](./docs/API.md#defaults) | `@vllnt/convex-tickets` | The five states of a queue that declares none |
| [`DEFAULT_POLICY`](./docs/API.md#defaults) | `@vllnt/convex-tickets` | Queue policy defaults |
| [`DEFAULT_LIMITS`](./docs/API.md#defaults) | `@vllnt/convex-tickets` | Mount-wide limit defaults |
| [`LIMIT_CEILINGS`](./docs/API.md#defaults) | `@vllnt/convex-tickets` | Highest allowed graph limits |
| [`TicketsOptions`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: options of `new Tickets` |
| [`EventHandler`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: the function reference `onEvent` takes |
| [`TicketView`](./docs/API.md#ticketview) | `@vllnt/convex-tickets` | Type: one ticket as every read returns it |
| [`TicketDetail`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: the result of `get` |
| [`TypedTicket`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: a ticket with fields and result typed for one queue |
| [`ClaimResult`](./docs/API.md#result-unions) | `@vllnt/convex-tickets` | Type: the result of `claim` |
| [`ReplyResult`](./docs/API.md#result-unions) | `@vllnt/convex-tickets` | Type: the result of `reply` |
| [`HandoffResult`](./docs/API.md#result-unions) | `@vllnt/convex-tickets` | Type: the result of `handoff` |
| [`MoveResult`](./docs/API.md#result-unions) | `@vllnt/convex-tickets` | Type: where a move left the ticket |
| [`ListFilter`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: the `filter` of `list` |
| [`Category`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: one of `CATEGORIES` |
| [`Limits`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: mount-wide limits |
| [`Party`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: `{ ref, kind }` |
| [`PartyKind`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: `"human" \| "agent" \| "system"` |
| [`Resolution`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: `"completed" \| "failed" \| "rejected"` |
| [`Scalar`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: a field value |
| [`ScalarRecord`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: a flat record of scalars |
| [`TicketEvent`](./docs/API.md#the-ticketevent-payload) | `@vllnt/convex-tickets` | Type: the hook event |
| [`TicketsErrorCode`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: one of `ERROR_CODES` |
| [`TicketsErrorData`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: `{ code, message, retryAt? }` |
| [`TransitionType`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: one of `TRANSITION_TYPES` |
| [`Visibility`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: `"public" \| "internal"` |
| [`WaitingOn`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: `"requester" \| "blockers" \| "external"` |
| [`AnyQueue`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: any queue definition |
| [`QueueDefinition`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: states, fields, result and policy of a queue |
| [`QueueMap`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: queues by name |
| [`FieldSpec`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: one declared field |
| [`FieldsSpec`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: declared fields by key |
| [`FieldValues`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: values for declared fields, required keys present |
| [`PartialFieldValues`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: values for declared fields, every key optional |
| [`PolicyInput`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: queue policy |
| [`StateName`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: the state names of a queue |
| [`StateSpec`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: one state, `{ category, on? }` |
| [`StatesSpec`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: a queue's states by name |
| [`RunMutationCtx`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: the ctx the write methods take |
| [`RunQueryCtx`](./docs/API.md#types) | `@vllnt/convex-tickets` | Type: the ctx the read methods take |
| [`agentQueue(options?)`](./docs/API.md#presets) | `@vllnt/convex-tickets/presets` | Preset: default states, 5-minute lease |
| [`deskQueue(options?)`](./docs/API.md#presets) | `@vllnt/convex-tickets/presets` | Preset: support desk states, no lease |
| [`projectQueue(options?)`](./docs/API.md#presets) | `@vllnt/convex-tickets/presets` | Preset: project states, no lease, never sealed |
| [`DESK_STATES`](./docs/API.md#presets) | `@vllnt/convex-tickets/presets` | The desk preset's states |
| [`PROJECT_STATES`](./docs/API.md#presets) | `@vllnt/convex-tickets/presets` | The project preset's states |
| [`PresetOptions`](./docs/API.md#presets) | `@vllnt/convex-tickets/presets` | Type: `{ fields?, result?, policy? }` |
| [`ticketTools(tickets, binding)`](./docs/API.md#agent-tools) | `@vllnt/convex-tickets/tools` | The eight agent tools bound to one party |
| [`TOOL_NAMES`](./docs/API.md#agent-tools) | `@vllnt/convex-tickets/tools` | The names of the eight tools |
| [`TicketTool`](./docs/API.md#agent-tools) | `@vllnt/convex-tickets/tools` | Type: one tool, `{ name, description, args, handler }` |
| [`TicketTools`](./docs/API.md#agent-tools) | `@vllnt/convex-tickets/tools` | Type: the eight tools by name |
| [`ToolBinding`](./docs/API.md#agent-tools) | `@vllnt/convex-tickets/tools` | Type: `{ party, view? }` |
| [`ListToolResult`](./docs/API.md#agent-tools) | `@vllnt/convex-tickets/tools` | Type: what the `list` tool returns |
| [`register(t, name?)`](./docs/API.md#testing) | `@vllnt/convex-tickets/test` | Mount the component and its rate-limiter child in `convex-test` |
| [default export](./docs/API.md#testing) | `@vllnt/convex-tickets/test` | `{ register, schema, modules }` |
| [default export](./docs/API.md#package-exports) | `@vllnt/convex-tickets/convex.config` | Component definition for `app.use()` (also `.js`) |
| [`ComponentApi`](./docs/API.md#package-exports) | `@vllnt/convex-tickets/_generated/component` | Type of `components.tickets` (also `.js`) |
| [`package.json`](./docs/API.md#package-exports) | `@vllnt/convex-tickets/package.json` | The package manifest |

## Common tasks

The tasks below share one app: the Quick start `convex/convex.config.ts`, and the `convex/tickets.ts` from the first task in place of the Quick start one.

### Define queues with presets, typed fields and an escalation queue

```ts
// convex/tickets.ts
import { Tickets, defineQueue } from "@vllnt/convex-tickets";
import { agentQueue, deskQueue, projectQueue } from "@vllnt/convex-tickets/presets";
import { components, internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

const queues = {
  // Worked by an AI agent: the default five states and a 5-minute lease.
  billing: defineQueue(
    agentQueue({
      fields: {
        amount: { type: "number", required: true },
        currency: { type: "enum", options: ["EUR", "USD"], required: true },
        orderId: { type: "string" },
      },
      result: {
        refunded: { type: "boolean", required: true },
        refundId: { type: "string" },
      },
      policy: { dueInMs: 60 * 60_000, escalateTo: "billing-humans" },
    }),
  ),
  // Worked by people. No lease: an approver may hold a ticket for a day.
  approvals: defineQueue({
    fields: { amount: { type: "number", required: true } },
    result: { approved: { type: "boolean", required: true } },
    policy: { leaseMs: null },
  }),
  // Desk preset: new, open, pending, on_hold, solved, canceled.
  "billing-humans": defineQueue(deskQueue()),
  // Project preset: backlog, todo, in_progress, in_review, done, canceled.
  eng: defineQueue(projectQueue({ fields: { estimate: { type: "number" } } })),
};

// The type annotation is required here: `onEvent` reads `internal`, which
// `_generated/api` builds from this file, and TypeScript cannot infer a cycle.
export const tickets: Tickets<typeof queues> = new Tickets(components.tickets, {
  queues,
  onEvent: internal.ticketHooks.onEvent,
});

export const syncQueues = internalMutation({
  args: {},
  handler: async (ctx) => await tickets.sync(ctx),
});
```

`sync` is additive. A state's category cannot change, a state that still has tickets cannot be dropped, and a field cannot be removed or change type.

### Ask the requester for input, wait on an approval and resolve

A support agent opens a refund ticket in `billing`. A billing agent claims it and asks for the order number. A person approves the refund in a child ticket that blocks the parent. The ticket resolves with a result the support agent reads as data.

```ts
// convex/refunds.ts
import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { tickets } from "./tickets";

const support = { ref: "agent:support", kind: "agent" } as const;
const billingAgent = { ref: "agent:billing", kind: "agent" } as const;
const approver = { ref: "user:approver", kind: "human" } as const;

export const refundFlow = mutation({
  args: { conversationId: v.string() },
  handler: async (ctx, { conversationId }) => {
    // 1. Support opens. `fields` is type-checked against the billing queue.
    const ticketId = await tickets.open(ctx, {
      queue: "billing",
      actor: support,
      title: "Refund for a double charge",
      subjectRef: "customer:8841",
      fields: { amount: 49, currency: "EUR" },
      idempotencyKey: `refund:${conversationId}`,
    });

    // 2. Billing claims. One transaction: of two racing callers, one gets ok: true.
    const claim = await tickets.claim(ctx, { ticketId, actor: billingAgent });
    if (!claim.ok) return claim.reason;
    const holder = { ticketId, actor: billingAgent, claimSeq: claim.claimSeq };

    // 3. Billing needs one fact. The ticket waits on the requester.
    await tickets.requestInput(ctx, {
      ...holder,
      queue: "billing",
      body: "Which order was charged twice?",
      fields: ["orderId"],
    });

    // 4. Support answers. The value lands on the ticket and work resumes.
    await tickets.reply(ctx, {
      ticketId,
      actor: support,
      queue: "billing",
      body: "Order A-1042.",
      fields: { orderId: "A-1042" },
    });

    // 5. Billing asks a person. The child ticket blocks the parent.
    const childId = await tickets.open(ctx, {
      queue: "approvals",
      actor: billingAgent,
      title: "Approve a refund",
      parentId: ticketId,
      fields: { amount: 49 },
    });
    await tickets.hold(ctx, { ...holder, blockers: [childId] });

    // 6. The approver resolves the child. The parent resumes by itself.
    const approval = await tickets.claim(ctx, { ticketId: childId, actor: approver });
    if (!approval.ok) return approval.reason;
    await tickets.resolve(ctx, {
      ticketId: childId,
      actor: approver,
      claimSeq: approval.claimSeq,
      queue: "approvals",
      resolution: "completed",
      result: { approved: true },
    });

    // 7. Billing resolves with a typed result. claimSeq is unchanged by hold and resume.
    await tickets.resolve(ctx, {
      ...holder,
      queue: "billing",
      resolution: "completed",
      result: { refunded: true, refundId: "re_301" },
      body: "Refunded to the original card.",
    });

    // 8. Support reads the outcome as data.
    const detail = await tickets.get(ctx, { ticketId });
    if (detail && tickets.isIn(detail.ticket, "billing")) {
      return detail.ticket.result?.refunded ?? null;
    }
    return null;
  },
});
```

Pass `queue` to `requestInput`, `reply` and `resolve` when you send `fields` or `result`: it narrows their types to that queue, and a ticket in another queue throws `WRONG_QUEUE`. The same flow runs, split across calls, in [the example app](https://github.com/vllnt/convex-tickets/blob/main/example/convex/example.ts) and [its test](https://github.com/vllnt/convex-tickets/blob/main/example/convex/example.test.ts).

### Wake an agent from the host hook

Set `onEvent` to an internal mutation or action whose `args` is the exported `ticketEvent`. The component schedules it after every transition. The event carries ids, type, queue, state, category, actor and `seq`; it carries no message bodies and no fields (call `get` for those). Branch on `event.category`, never on a state name, so one hook serves every queue.

```ts
// convex/ticketHooks.ts
import { v } from "convex/values";
import { ticketEvent } from "@vllnt/convex-tickets";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

export const onEvent = internalMutation({
  args: ticketEvent,
  returns: v.null(),
  handler: async (ctx, event) => {
    // New, returned or unblocked billing work: start one agent run.
    if (event.queue === "billing" && event.category === "unstarted" && !event.blocked) {
      await ctx.scheduler.runAfter(0, internal.agents.runBillingAgent, {
        ticketId: event.ticketId,
      });
    }
    return null;
  },
});
```

### Give an AI agent the ticket tools

`ticketTools(tickets, { party, view? })` returns eight tools (`open`, `list`, `get`, `claim`, `reply`, `requestInput`, `handoff`, `resolve`), each with a name, a description for the model, Convex argument validators and a handler. The host binds the party; it is never a tool argument. Host moves (`assign`, `close`, the `trusted` flag) are not in the set. `move`, `hold`, `resume`, `release`, `renew`, `cancel`, `reopen`, `escalate`, `link` and `unlink` stay on the client class; wrap them when an agent needs them. `view` changes what the `get` tool reads; the `reply` tool still accepts `visibility: "internal"`, so any bound party can write internal notes.

```ts
// convex/agents.ts
import { v } from "convex/values";
import { isTicketsError } from "@vllnt/convex-tickets";
import { ticketTools } from "@vllnt/convex-tickets/tools";
import { internalMutation } from "./_generated/server";
import { tickets } from "./tickets";

const tools = ticketTools(tickets, { party: { ref: "agent:billing", kind: "agent" } });

export const runBillingAgent = internalMutation({
  args: { ticketId: v.string() },
  returns: v.null(),
  handler: async (ctx, { ticketId }) => {
    const claim = await tools.claim.handler(ctx, { ticketId });
    if (!claim.ok) return null;
    const detail = await tools.get.handler(ctx, { ticketId });
    // A real agent sends `detail` and the tool definitions to its model here.
    try {
      if (detail?.ticket.fields.orderId === undefined) {
        await tools.requestInput.handler(ctx, {
          ticketId,
          claimSeq: claim.claimSeq,
          body: "Which order was charged twice?",
          fields: ["orderId"],
        });
      } else {
        await tools.handoff.handler(ctx, {
          ticketId,
          claimSeq: claim.claimSeq,
          toQueue: "billing-humans",
          reason: "Refunds need a person to approve them.",
        });
      }
    } catch (error) {
      // Someone else holds the ticket now (assign, lease expiry): stop.
      if (isTicketsError(error, "CLAIM_LOST")) return null;
      throw error;
    }
    return null;
  },
});
```

The tools run inside Convex. Serving them to an agent that runs elsewhere is the host's job, for example over `@convex-dev/mcp` or HTTP actions behind your own auth. This package ships no CLI and no MCP server.

### List, search and read tickets

```ts
// convex/inbox.ts
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { query } from "./_generated/server";
import { tickets } from "./tickets";

export const openBilling = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) =>
    await tickets.list(ctx, {
      filter: { by: "queue", queue: "billing", category: "unstarted" },
      paginationOpts,
    }),
});

export const searchTitles = query({
  args: { text: v.string() },
  handler: async (ctx, { text }) => await tickets.search(ctx, { text, queue: "billing", limit: 10 }),
});

export const thread = query({
  args: { ticketId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { ticketId, paginationOpts }) =>
    await tickets.listMessages(ctx, { ticketId, paginationOpts }),
});
```

Reads return public messages. Internal notes need `view: "internal"`, which only trusted host code should pass.

## Errors and fixes

`claim`, `reply` and `handoff` return `{ ok: false, reason }` for the expected refusals: losing a race is a result. Everything else throws a `ConvexError` whose `data` is `{ code, message, retryAt? }`. Test it with `isTicketsError(error, code?)`; `retryAt` (epoch ms) is set on `RATE_LIMITED`. See [Errors in the API reference](./docs/API.md#errors).

| Error code or `reason` | Cause | Fix |
| --- | --- | --- |
| `INVALID_ARGUMENT` | A bad argument: empty `title`, `priority` not an integer 0 to 4, `claim` with no `ticketId` or `queue`, `handoff` with no target, a holder move without `claimSeq` that is not `trusted`, a malformed `link`, a blocker that ended without completing, `list` with both `state` and `category`, a `search` `limit` outside 1 to 100, a `paginationOpts.numItems` (or `list` tool `numItems`) that is not an integer of 1 or more, or a bad `sync` limit, `retentionMs` or hook handle | Fix the argument the message names |
| `INVALID_QUEUE` | `sync` got a bad queue definition (for example `states` as an array, a missing required category, `leaseMs: 0`, an `escalateTo` that is not a queue, or `leaseMs` switching between a number and `null` while a ticket is started) | Fix the definition; the rules are under [sync](./docs/API.md#syncctx) |
| `STATE_CATEGORY_CHANGED` | `sync` would move an existing state to another category | Add a state with a new name instead |
| `STATE_IN_USE` | `sync` would drop a state that still has tickets | Keep the state, or move its tickets first |
| `FIELD_CHANGED` | `sync` would remove a field or result field, change its type or drop an enum option | Add a new field instead; fields only grow |
| `UNKNOWN_QUEUE` | The queue was never written by `sync` | Run your `sync` mutation after every deploy |
| `UNKNOWN_STATE` | `to` names no state of the queue | Use a state name from the queue definition |
| `INVALID_TARGET` | `to` names a state in the wrong category for this verb, or a waiting state that does not fit what the ticket waits on | Pick a state of the category the verb lands in |
| `NO_LANDING_STATE` | The queue has no state in the category the verb needs, such as no waiting state for `requestInput` | Add such a state to the queue and `sync` |
| `UNKNOWN_FIELD` | A field or result key the queue does not declare, or a `requestInput` field it does not declare | Declare the field, then `sync` |
| `INVALID_FIELD` | A value of the wrong type, an enum value outside `options`, a non-finite number, or (in the client) a value that is not a string, number, boolean or `null` | Send a scalar that fits the field |
| `MISSING_FIELD` | A required field is missing or `null` at `open`, or a required result key is missing on a `completed` resolve, or `null` sent for a required key in `reply`, `handoff` or `resolve` | Pass every required key |
| `TOO_MANY_FIELDS` | A fields or result record has more than `maxFields` (50) keys | Send fewer keys |
| `TOO_LONG` | A string is over its cap: `maxStringChars` (1,000) for titles, string fields, reasons and link parts, `maxBodyChars` (20,000) for bodies | Shorten it, or raise the limit in `limits` |
| `FIELDS_NOT_ACCEPTED` | `reply` carried `fields` from anyone but the requester answering an input request | Send fields only in that answer, or with `handoff` |
| `NOT_FOUND` | A ticket, parent, blocker or link id does not exist | Pass an id this mount returned |
| `WRONG_QUEUE` | The `queue` argument does not match the ticket's queue | Pass the ticket's queue, or leave `queue` out |
| `INVALID_MOVE` | The ticket is in a category the verb does not accept, or `move` crosses categories | Read the ticket's `category` first; see [allowed moves](./docs/API.md#allowed-moves-and-who-may-make-them) |
| `SEALED` | The ticket is closed and takes no more writes, or a blocker you named is closed | Open a new ticket |
| `CLAIM_LOST` | `claimSeq` is stale (the holder changed) or the lease of a started ticket expired | Stop work on it; `claim` again if it is back in the queue |
| `NOT_HOLDER` | The caller does not hold the ticket | Act as the holder, or `claim` first |
| `NOT_REQUESTER` | `cancel` or `reopen` by a party that is not the requester, without `trusted` | Call as the requester, or from host code with `trusted: true` |
| `HOLDER_REQUIRED` | `assign` with `assignee: null` on a started or waiting ticket | Use `release` |
| `NOT_BLOCKED` | `hold` on blockers when none is still open | Go on without waiting, or call `hold` again with no `blockers` (it then waits on `external`) |
| `NO_ESCALATION` | `escalate` on a queue with no `escalateTo` | Set `policy.escalateTo`, then `sync` |
| `CYCLE` | A `blocks` link would close a cycle, or a ticket would block itself | Drop the link, or link the other way |
| `GRAPH_TOO_DEEP` | The cycle check walked more than `maxGraphWalk` (200) tickets upstream | Make the blocker chain shorter |
| `TOO_MANY_BLOCKERS` | The ticket already has `maxBlockers` (20) blockers | Unlink blockers that already completed (their links still count), or split the work |
| `TOO_MANY_BLOCKED` | The blocker already blocks `maxBlocked` (100) tickets | Use a parent ticket instead |
| `TOO_MANY_OPEN` | `open` or `reopen` when the requester already has `maxOpenPerRequester` (50) active tickets in the queue | Resolve or cancel some, or raise the policy value |
| `RATE_LIMITED` | The party is over `opensPerMinute` (30, `open`) or `messagesPerMinute` (120: `reply`, `requestInput`, `resolve` with a `body`) | Retry at `error.data.retryAt` |
| `MESSAGE_LIMIT` | `requestInput`, or `resolve` with a `body`, on a ticket that already has `maxMessages` (200) messages | Resolve without a `body`, or open a follow-up ticket |
| `reason: "TAKEN"` | `claim`: another party holds the ticket (it is started or waiting) | Claim another ticket |
| `reason: "BLOCKED"` | `claim`: the ticket has open blockers | Wait for its `unblocked` event |
| `reason: "RESERVED"` | `claim`: the ticket is reserved for another party (`assign`) | Claim another ticket |
| `reason: "EMPTY"` | `claim` by `queue`: nothing is claimable | Wait for a hook event with `category: "unstarted"` in that queue |
| `reason: "NOT_CLAIMABLE"` | `claim`: the ticket is in `backlog`, `done` or `canceled` | `move` it to `unstarted` first, or `reopen` it |
| `reason: "MESSAGE_LIMIT"` | `reply`: the ticket has `maxMessages` messages; `escalated` says whether it moved to `escalateTo` | Open a follow-up ticket |
| `reason: "HOP_LIMIT"` | `handoff`: the ticket made `maxHops` (6) handoffs; `escalated` as above | Resolve it, or let a person take it |
| `reason: "PING_PONG"` | `handoff`: the target already gave this ticket away twice; `escalated` as above | Resolve or escalate instead of handing back |
| Argument validation error (message from Convex) | An argument does not match the function's validator; Convex rejects the call before the handler runs | Match the types in [docs/API.md](./docs/API.md) |

## Limits and gotchas

Each guardrail is a queue policy value or a mount limit with a default. All default numbers are starting guesses.

| Guardrail | Default | When it trips |
| --- | --- | --- |
| Hop limit | 6 handoffs per ticket | `handoff` returns `HOP_LIMIT` and the ticket escalates, once. |
| Ping-pong | target gave it away twice | `handoff` returns `PING_PONG` and the ticket escalates. |
| Message cap | 200 messages per ticket | `reply` returns `MESSAGE_LIMIT` and the ticket escalates. `requestInput` and `resolve` with a body throw it. |
| Rate limit per party | 30 opens, 120 messages per minute | `RATE_LIMITED` with a `retryAt` time. Messages: `reply`, `requestInput`, `resolve` with a body. |
| Open tickets per requester | 50 per queue | `TOO_MANY_OPEN`, also on `reopen`. |
| Blockers | 20 per ticket, 100 blocked each | `TOO_MANY_BLOCKERS`, `TOO_MANY_BLOCKED`. A link that closes a cycle gets `CYCLE`. A blocker that ended without completing is refused. |
| Crash loop | 3 lease expiries | The ticket escalates, once, instead of returning to the queue. Needs `escalateTo`. |
| Due time | off | Emits `due_breached` once. Escalates when `escalateOnDue` is set. |
| Stale holder | always on | A write with an old `claimSeq` gets `CLAIM_LOST`. |
| Visibility | public view | Reads return public messages. Internal notes need `view: "internal"`. |
| Idempotency | optional key | A repeat `open` (same requester) or `reply` (same ticket) returns the first id and writes nothing. |

- A trip that does not escalate (no `escalateTo`, the ticket already escalated, or a `reply` on a done or canceled ticket) is recorded as a `guardrail_tripped` transition and event, with the code in its `reason`. A repeat of the same trip is recorded once while no other transition happens. Refusals that throw (such as `RATE_LIMITED`, `TOO_MANY_OPEN`, or `MESSAGE_LIMIT` from `requestInput`) cannot be recorded: the call rolls back.
- Escalation sends the ticket to the queue named in `escalateTo` and raises its priority one step. Automatic escalation happens once per ticket; the `escalate` call still works on one that escalated before. The component does not measure confidence: an agent that is unsure calls `handoff` to that queue with a reason.
- The graph limits `maxBlockers`, `maxBlocked` and `maxGraphWalk` cannot go above `LIMIT_CEILINGS` (20, 100, 200); `sync` enforces it.
- `sync` replaces the mount config (limits, hook handle, `retentionMs`) on every call. Limits you do not pass go back to their defaults, so call it from one place with the same options. Queues missing from a call are left as they are.
- The client methods take a mutation ctx for writes and a query or mutation ctx for reads. An action or HTTP action ctx does not type-check as `RunMutationCtx` or `RunQueryCtx` in 0.1.0: from an action, call your own mutation or query that uses the client.
- `new Tickets(components.tickets, { onEvent: internal.x.y })` in a file that `_generated/api` also lists needs an explicit type, `Tickets<typeof queues>`, or TypeScript reports a circular type.
- **Hook delivery order is not guaranteed. Order by `seq`.** The guarantee is one event per transition, and `seq` counts that ticket's transitions without gaps. Each transition schedules its own hook run with no delay, and the component does not order them, so events can arrive out of order. See [the design gaps](https://github.com/vllnt/convex-tickets/blob/main/specs/active/2026-11-27-convex-tickets.md#gaps-against-the-design).
- The hook is scheduled, not called inline: a hook that throws cannot roll back the ticket move, and it may see a newer ticket than the one that caused the event. A mount without `onEvent` schedules nothing.
- A queue with `leaseMs: null` has no lease timer: nothing takes a ticket back from a holder who went silent. The due time, escalation and `assign` are the only backstops.
- Field and result values are flat scalars (string, finite number, boolean, `null`). `null` clears an optional field and is never stored; a required field cannot be cleared. A field or result key must be non-empty printable ASCII and must not start with `$` or `_`.
- Does nothing, without an error: `assign` to the current assignee; `move` to the current state; `renew` in a queue without a lease (returns `{ expiresAt: null }`); `link` for a link that already exists (returns its id). A `reply` that is not the requester's answer to an input request only adds a message and never reopens or restarts work; the requester's answer resumes the ticket whatever its `visibility`.
- Retention is off until you set `retentionMs`. Only sealed tickets are purged: in a queue with `reopenWindowMs: null`, a ticket is purged only after a host `close` seals it.
- In `convex-test`, leases, due times and seals fire only when you advance fake timers.
- 0.1.0 has no move that edits fields after open except `reply` and `handoff`, no React entry, no CLI, no manual rank and no general agent data store.

## Compatibility

- Peer dependency: `convex@^1.45.0`. CI builds and tests against `convex` 1.51.0.
- Runtime dependency: `@convex-dev/rate-limiter` (`^0.4.3`), mounted by this component as its own child. You do not `app.use` it.
- ESM only. `engines.node`: `>=20`. Node 20 or newer; Node 22 or newer with `convex` 1.49 and later, which require it.
- `@vllnt/convex-tickets/test` is TypeScript source that needs `convex-test` (peer `convex@^1.46.0` in 0.0.73) and Vite's `import.meta.glob`, so run it under `vitest`.
- Release status: 0.1.0 ships on the `canary` dist-tag only and the API may change before a stable 0.1.0. Stable 0.1.0 waits until a second, different backend runs the core unchanged on another layer (desk or projects). If none does by 2027-02-27, the code moves into the first adopter and this repository is archived. See the [roadmap](https://github.com/vllnt/convex-tickets/blob/main/docs/ROADMAP.md) and the [design spec](https://github.com/vllnt/convex-tickets/blob/main/specs/active/2026-11-27-convex-tickets.md).

## Testing

`@vllnt/convex-tickets/test` exports `register(t, name = "tickets")`, which mounts the component and its rate-limiter child in a `convex-test` instance. Run the tests in the `edge-runtime` vitest environment (`@edge-runtime/vm`), as this repository does.

This assumes `convex/schema.ts`; an empty `export default defineSchema({})` is enough.

```ts
// convex/tickets.test.ts
/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { register } from "@vllnt/convex-tickets/test";
import { api, internal } from "./_generated/api";
import schema from "./schema";

test("a refund resolves with a typed result", async () => {
  // Fake timers keep leases, due times and the scheduled hook from running.
  vi.useFakeTimers();
  const t = convexTest(schema, import.meta.glob("./**/*.ts"));
  register(t, "tickets");
  await t.mutation(internal.tickets.syncQueues, {});
  expect(await t.mutation(api.refunds.refundFlow, { conversationId: "c1" })).toBe(true);
  vi.useRealTimers();
});
```

With fake timers, leases, due times, seals and hook calls run only when you advance them. The [example test harness](https://github.com/vllnt/convex-tickets/blob/main/example/convex/harness.helper.ts) shows a setup with `vi.useFakeTimers()` and a helper that runs scheduled hooks.

## Security

The component is auth-agnostic. It cannot know whether a caller may use a queue. It checks only a party's relation to a ticket: is this party the holder, is it the requester, does its claim number still match. The host does the rest.

- Derive `actor` from your own auth layer. The component trusts the `ref` it is given; a compromised host can pass any party.
- Gate every host move yourself: `assign`, `close`, and the `trusted` flag on `release`, `resume`, `reopen`, `cancel`, `escalate` and `move`. Never expose them as agent tools.
- Gate `view: "internal"` yourself. Internal notes are returned whenever the caller asks for them, and any actor can write one (`reply` with `visibility: "internal"`).
- A `claimSeq` is not a secret. It stops stale writes, not forged ones.
- The component stores no secrets, does not log and never executes work.

See the [security model](./docs/API.md#security-model).

## Related packages

- [`@convex-dev/rate-limiter`](https://github.com/get-convex/rate-limiter) — mounted as this component's child; it enforces the per-party `opensPerMinute` and `messagesPerMinute` limits.

No @vllnt package is used in code; `@vllnt/eslint-config` and `@vllnt/typescript` are development tools only.

## Contributing

See [CONTRIBUTING.md](https://github.com/vllnt/convex-tickets/blob/main/CONTRIBUTING.md) for development setup, testing and pull request guidelines.

## Links

- Docs and changelog: [oss.vllnt.com/packages/convex-tickets](https://oss.vllnt.com/packages/convex-tickets) · [release feed](https://oss.vllnt.com/packages/convex-tickets/rss.xml)
- All @vllnt packages: [oss.vllnt.com](https://oss.vllnt.com) · [search packages and docs on index.vllnt.com](https://index.vllnt.com)
- Source and issues: [GitHub](https://github.com/vllnt/convex-tickets) · [issues](https://github.com/vllnt/convex-tickets/issues) · [npm](https://www.npmjs.com/package/@vllnt/convex-tickets)
- Questions and updates: [Discord](https://bntvllnt.com/discord) · [X @bntvllnt](https://x.com/bntvllnt)
- Company and author: [vllnt.com](https://vllnt.com) · [bntvllnt.com](https://bntvllnt.com) · [GitHub @bntvllnt](https://github.com/bntvllnt) · [LinkedIn](https://linkedin.com/in/bntvllnt)
- Sponsor: [GitHub Sponsors](https://github.com/sponsors/bntvllnt)

## License

MIT — see [LICENSE](./LICENSE).

---

Part of [vllnt open source](https://oss.vllnt.com) · [Package page](https://oss.vllnt.com/packages/convex-tickets) · [vllnt.com](https://vllnt.com) · Built by [bntvllnt](https://bntvllnt.com)
