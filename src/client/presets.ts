import { definedProps, inOrder } from "../shared.js";

import type {
  FieldsSpec,
  PolicyInput,
  QueueDefinition,
  StatesSpec,
} from "./types.js";

const MINUTE = 60_000;

/** Optional overrides every preset accepts. Policy keys you pass win over the preset's. */
// eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/consistent-type-definitions -- type parameter name ships in the published dist/client/presets.d.ts; this change renames nothing there; published interface (export ./presets); interface vs type alias is public
export interface PresetOptions<F extends FieldsSpec, R extends FieldsSpec> {
  /** The queue's ticket fields. */
  fields?: F;
  /** Policy overrides. */
  policy?: PolicyInput;
  /** The queue's result fields. */
  result?: R;
}

/** The desk preset's states: New, Open, Pending, On hold, Solved, Canceled. */
export const DESK_STATES = inOrder(
  {
    canceled: { category: "canceled" },
    new: { category: "unstarted" },
    // eslint-disable-next-line @typescript-eslint/naming-convention -- state name is stored data and part of the published preset; renaming it would change hosts' stored queues
    on_hold: { category: "waiting", on: "external" },
    open: { category: "started" },
    pending: { category: "waiting", on: "requester" },
    solved: { category: "done" },
  } as const,
  ["new", "open", "pending", "on_hold", "solved", "canceled"],
) satisfies StatesSpec;

/** The project preset's states: Backlog, Todo, In progress, In review, Done, Canceled. */
export const PROJECT_STATES = inOrder(
  {
    backlog: { category: "backlog" },
    canceled: { category: "canceled" },
    done: { category: "done" },
    // eslint-disable-next-line @typescript-eslint/naming-convention -- state name is stored data and part of the published preset; renaming it would change hosts' stored queues
    in_progress: { category: "started" },
    // eslint-disable-next-line @typescript-eslint/naming-convention -- state name is stored data and part of the published preset; renaming it would change hosts' stored queues
    in_review: { category: "started" },
    todo: { category: "unstarted" },
  } as const,
  ["backlog", "todo", "in_progress", "in_review", "done", "canceled"],
) satisfies StatesSpec;

/**
 * A queue worked by AI agents: the default five states and a 5-minute lease, so
 * a crashed agent's ticket returns to the queue.
 *
 * @param options - Fields, result fields and policy overrides.
 * @returns Settings for `defineQueue`.
 * @example
 * import { defineQueue } from "@vllnt/convex-tickets";
 * import { agentQueue } from "@vllnt/convex-tickets/presets";
 *
 * const billing = defineQueue(agentQueue({ fields: { amount: { type: "number", required: true } } }));
 */
export function agentQueue<
  // eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/no-generated-empty-object-type -- published signature in dist/client/presets.d.ts: the type parameter name and its Record<never, never> default stay as on main
  const F extends FieldsSpec = Record<never, never>,
  // eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/no-generated-empty-object-type -- published signature in dist/client/presets.d.ts: the type parameter name and its Record<never, never> default stay as on main
  const R extends FieldsSpec = Record<never, never>,
>(options: PresetOptions<F, R> = {}): QueueDefinition<undefined, F, R> {
  return inOrder(
    definedProps({
      fields: options.fields,
      policy: { leaseMs: 5 * MINUTE, ...options.policy },
      result: options.result,
    }),
    ["fields", "result", "policy"],
  );
}

/**
 * A support desk queue worked by people: New, Open, Pending (waiting on the
 * requester), On hold (waiting on something else), Solved, Canceled. No lease.
 *
 * @param options - Fields, result fields and policy overrides.
 * @returns Settings for `defineQueue`.
 * @example
 * import { defineQueue } from "@vllnt/convex-tickets";
 * import { deskQueue } from "@vllnt/convex-tickets/presets";
 *
 * const billingHumans = defineQueue(deskQueue());
 */
export function deskQueue<
  // eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/no-generated-empty-object-type -- published signature in dist/client/presets.d.ts: the type parameter name and its Record<never, never> default stay as on main
  const F extends FieldsSpec = Record<never, never>,
  // eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/no-generated-empty-object-type -- published signature in dist/client/presets.d.ts: the type parameter name and its Record<never, never> default stay as on main
  const R extends FieldsSpec = Record<never, never>,
>(
  options: PresetOptions<F, R> = {},
): QueueDefinition<typeof DESK_STATES, F, R> {
  return inOrder(
    definedProps({
      fields: options.fields,
      // eslint-disable-next-line unicorn/no-null -- null means no lease in the published policy API (PolicyInput.leaseMs)
      policy: { leaseMs: null, ...options.policy },
      result: options.result,
      states: DESK_STATES,
    }),
    ["states", "fields", "result", "policy"],
  );
}

/**
 * A project tracking queue: Backlog, Todo, In progress, In review, Done,
 * Canceled. No lease, and never sealed, so done work can always be reopened.
 *
 * @param options - Fields, result fields and policy overrides.
 * @returns Settings for `defineQueue`.
 * @example
 * import { defineQueue } from "@vllnt/convex-tickets";
 * import { projectQueue } from "@vllnt/convex-tickets/presets";
 *
 * const eng = defineQueue(projectQueue({ fields: { estimate: { type: "number" } } }));
 */
export function projectQueue<
  // eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/no-generated-empty-object-type -- published signature in dist/client/presets.d.ts: the type parameter name and its Record<never, never> default stay as on main
  const F extends FieldsSpec = Record<never, never>,
  // eslint-disable-next-line @typescript-eslint/naming-convention, @typescript-eslint/no-generated-empty-object-type -- published signature in dist/client/presets.d.ts: the type parameter name and its Record<never, never> default stay as on main
  const R extends FieldsSpec = Record<never, never>,
>(
  options: PresetOptions<F, R> = {},
): QueueDefinition<typeof PROJECT_STATES, F, R> {
  return inOrder(
    definedProps({
      fields: options.fields,
      // eslint-disable-next-line unicorn/no-null -- null means no lease and no reopen limit in the published policy API (PolicyInput)
      policy: { leaseMs: null, reopenWindowMs: null, ...options.policy },
      result: options.result,
      states: PROJECT_STATES,
    }),
    ["states", "fields", "result", "policy"],
  );
}
