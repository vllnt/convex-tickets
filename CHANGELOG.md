# Changelog

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no loosening; no API change.

## [0.1.0] - 2026-11-28

First version. Canary builds of `0.1.0` are published under the npm `canary` tag
(install `@vllnt/convex-tickets@canary`). The stable `0.1.0` is not released
yet and waits on the owner: it is held until a second, different backend runs
the core unchanged on a different layer, under the stop rule in
`docs/ROADMAP.md`. Internal work (CI, 100% test coverage, docs and package
checks, manual dependency updates, a canary on every push to `main`) is not
listed.

### Added

- **Core.** Work items ("tickets") with a queue, a named state mapped to one of
  six fixed categories (`backlog`, `unstarted`, `started`, `waiting`, `done`,
  `canceled`), a requester, an optional holder, typed flat fields and a typed
  result. Seven sandboxed tables: `queues`, `tickets`, `leases`, `messages`,
  `links`, `transitions` and `config`. A ticket has a `priority` (0 urgent to 4,
  default 2; "claim next" takes the lowest number, then the oldest), an optional
  `subjectRef` and `parentId`, and links (`blocks`, `duplicates`, `relates`, and
  external refs that `listByRef` reads). `search` is a title search.
- **Queues.** `defineQueue` and `Tickets.sync`: states, fields, result fields
  and policy per queue. `sync` is additive: a state keeps its category, a used
  state cannot be dropped, a field cannot be removed or retyped. A queue with no
  states gets five (`open`, `working`, `waiting`, `resolved`, `canceled`).
- **Moves.** `open`, `claim` (a named ticket, or the next claimable one in a
  queue), `renew`, `release`, `assign`, `move`, `requestInput`, `reply`, `hold`,
  `resume`, `handoff`, `resolve`, `reopen`, `close`, `cancel`, `escalate`,
  `link` and `unlink`. Reads: `get`, `list`, `search`, `listMessages`,
  `listTransitions`, `listByRef` and `getQueue`.
- **Claims, leases and the fence.** `claim` is one transaction, so of two racing
  callers exactly one wins. `claimSeq` rises on each change of holder and every
  holder write carries it; a stale one gets `CLAIM_LOST`. The lease is a queue
  policy (`leaseMs`, five minutes by default, `null` for none).
- **Blockers.** `blocks` links plus an `openBlockers` counter. "Claim next"
  skips blocked tickets. Only a `completed` resolution clears a blocker; any
  other ending emits `blocker_failed`. Caps and a cycle check bound the graph.
- **Thread.** A flat, append-only message list with `public` and `internal`
  visibility. A requester reply to an input request supplies typed fields and
  returns the ticket to work.
- **Guardrails.** Hop limit, ping-pong check, message cap, per-requester open
  cap, per-party rate limits (through `@convex-dev/rate-limiter`), blocker caps,
  idempotency keys on `open` and `reply`. Expected refusals are results; every
  other failure is a coded `ConvexError` (`ERROR_CODES`, 32 codes), including a
  `paginationOpts.numItems` that is not an integer of 1 or more on `list`,
  `listMessages`, `listTransitions` and `listByRef` (`INVALID_ARGUMENT`). A
  refusal that does not escalate is recorded as a `guardrail_tripped`
  transition; the ticket stays as it was. The graph limits (`maxBlockers`,
  `maxBlocked`, `maxGraphWalk`) have ceilings (`LIMIT_CEILINGS`).
- **Escalation.** `escalateTo` per queue, used by the hop limit, the ping-pong
  check, the message cap, repeated lease expiry and an optional due-time
  escalation. Every automatic escalation (a refused handoff, a reached message
  cap, repeated lease expiry, the due time) happens once per ticket (an
  `escalatedAt` guard); the `escalate` call still works.
- **Timers and retention.** Lease expiry, due time and seal timers, each one
  scheduled function that does nothing when its value no longer matches. A daily
  purge cron deletes sealed tickets older than `retentionMs` (off by default),
  with their messages, history and links. In a queue with
  `reopenWindowMs: null`, a ticket is purged only after a host `close` seals it.
  Purging a blocker that ended without completing frees its live dependents
  (`openBlockers` drops; at 0 an `unblocked` or `resumed` transition).
- **Host hook.** `onEvent`, stored as a function handle and scheduled after
  every transition with a `ticketEvent` payload: one event per transition, with
  a `seq`. Delivery order is not guaranteed; the host orders by `seq`.
- **Typed client.** `Tickets<Q>` (with its `isIn` method), `defineQueue`, and
  result unions (`ClaimResult`, `ReplyResult`, `HandoffResult`, `MoveResult`).
  Field and state names are checked at compile time and again against the stored
  queue definition at runtime.
- **Presets** (`@vllnt/convex-tickets/presets`): `agentQueue`, `deskQueue` and
  `projectQueue`.
- **Agent tools** (`@vllnt/convex-tickets/tools`): `ticketTools` returns eight
  tools (`open`, `list`, `get`, `claim`, `reply`, `requestInput`, `handoff`,
  `resolve`) with the acting party bound by the host. The `list` tool pages 20
  tickets by default and caps `numItems` at 100 (title search too); a `numItems`
  that is not an integer of 1 or more throws `INVALID_ARGUMENT`.
- **Test helper** (`@vllnt/convex-tickets/test`): `register` mounts the
  component and its rate-limiter child in `convex-test`.
- **Example app.** The refund flow with an agent queue and a human queue, a desk
  queue, a project queue and a second mount, with a scripted agent woken by the
  hook. Covered end to end under `convex-test`.
- **Docs.** `README.md`, `docs/API.md`, `llms.txt`, `docs/ROADMAP.md` and the
  design spec in `specs/active/`. The npm package ships `README.md`,
  `docs/API.md`, `CHANGELOG.md` and `llms.txt` next to `dist` and `src`.
- **Compatibility.** Peer dependency `convex@^1.45.0`. `engines.node` is `>=20`
  (Node 22 or newer with `convex` 1.49 and later, which require it). ESM only.
  One runtime dependency, `@convex-dev/rate-limiter` (`^0.4.3`), mounted as the
  component's own child.

### Security

- The component does no auth. The host derives `actor` from its own auth and
  gates `assign`, `close`, the `trusted` flag and `view: "internal"`; the
  component checks only a caller's relation to a ticket (holder, requester,
  claim number).
- The publish workflow uses npm trusted publishing with provenance and holds no
  npm token; every canary from `0.1.0-canary.544e8e7` on comes from it. The two
  earlier versions, `0.0.0-stage` and `0.1.0-canary.a3d1f0d`, were published
  once by hand to claim the name and have no provenance.

### Known gaps

- No move edits fields after `open`, except `reply` and `handoff`.
- The example uses a scripted agent, not a live LLM on `@convex-dev/agent`, with
  no `@convex-dev/workpool`. The tools are not served over `@convex-dev/mcp`.
- Desk and projects are queues in the one example app plus tests, not separate
  example apps.
- There is no React entry.
- Hook events can arrive out of `seq` order on a real backend.
- All default numbers are starting guesses.
