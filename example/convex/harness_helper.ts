/// <reference types="vite/client" />
import type { TestConvex } from "convex-test";
import { convexTest } from "convex-test";
import { expect, vi } from "vitest";

import type { Party, TicketsErrorCode } from "../../src/client/index.js";
import {
  defineQueue,
  isTicketsError,
  Tickets,
} from "../../src/client/index.js";
import { deskQueue, projectQueue } from "../../src/client/presets.js";
import { inOrder } from "../../src/shared.js";
import { register } from "../../src/test.js";

import { components, internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import schema from "./schema.js";

/**
 * Shared test setup. This file has two dots in its name, so the Convex bundler
 * skips it and it never deploys; vitest only runs `*.test.ts`.
 */
export const modules = import.meta.glob("./**/*.ts");

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** A fresh backend with fake timers and both mounts registered. Call `vi.useRealTimers()` in afterEach. */
export function setup(): TestConvex<typeof schema> {
  vi.useFakeTimers();
  const t = convexTest(schema, modules);
  register(t, "tickets");
  register(t, "strictTickets");
  return t;
}
export type T = TestConvex<typeof schema>;

/**
 * Run every scheduled function that is due within `ms` (default: now), in 25 rounds,
 * so hooks that schedule more work also run. Long timers (leases, due times,
 * seals) only fire when `ms` reaches them.
 */
export async function drain(t: T, ms = 1): Promise<void> {
  vi.advanceTimersByTime(ms);
  await times(25, async () => {
    await t.finishInProgressScheduledFunctions();
    vi.advanceTimersByTime(1);
  });
  await t.finishInProgressScheduledFunctions();
}

/** Awaits `step` `count` times, each run after the one before. */
export async function times(
  count: number,
  step: () => Promise<void>,
): Promise<void> {
  if (count <= 0) return;
  await step();
  await times(count - 1, step);
}

/** Parties used across the tests. */
export const A: Party = { kind: "agent", ref: "agent:a" };
export const B: Party = { kind: "agent", ref: "agent:b" };
export const C: Party = { kind: "agent", ref: "agent:c" };
export const HUMAN: Party = { kind: "human", ref: "user:h" };
export const LEAD: Party = { kind: "human", ref: "user:lead" };
export const REQ: Party = { kind: "agent", ref: "agent:requester" };

/**
 * A client for library tests, on the `tickets` mount, with a hook that only
 * records events (no agent waking). Covers lease on and off, default and custom
 * states, an escalation target and a queue that seals at once.
 */
export const lab = new Tickets(components.tickets, {
  onEvent: internal.internal_mutations.recordOnly,
  queues: inOrder(
    {
      agent: defineQueue({
        fields: {
          amount: { required: true, type: "number" },
          currency: { options: ["EUR", "USD"], type: "enum" },
          note: { type: "string" },
          urgent: { type: "boolean" },
        },
        policy: { escalateTo: "humans", maxHops: 6, maxReturns: 3 },
        result: {
          ok: { required: true, type: "boolean" },
          ref: { type: "string" },
        },
      }),
      humans: defineQueue(deskQueue()),
      instant: defineQueue({ policy: { reopenWindowMs: 0 } }),
      people: defineQueue({ policy: { leaseMs: null } }),
      proj: defineQueue(
        projectQueue({ fields: { estimate: { type: "number" } } }),
      ),
    },
    ["agent", "people", "humans", "proj", "instant"],
  ),
});

/** Sync `lab` into the backend. */
export async function syncLab(t: T): Promise<void> {
  await t.run(async (ctx) => {
    await lab.sync(ctx);
  });
}

/** Assert a promise rejects with one coded tickets error. */
export async function expectCode(
  promise: Promise<unknown>,
  code: TicketsErrorCode,
): Promise<void> {
  const error: unknown = await promise.catch((error_: unknown) => error_);
  expect(
    isTicketsError(error, code),
    `expected ${code}, got ${String(error)}`,
  ).toBe(true);
}

/** Read every hook event the app recorded, in arrival order. */
export async function events(t: T): Promise<Doc<"ticketEvents">[]> {
  return await t.run(
    async (ctx) => await ctx.db.query("ticketEvents").collect(),
  );
}
