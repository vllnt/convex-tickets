import type { Category, Limits, ScalarRecord, WaitingOn } from "../shared.js";
import { DEFAULT_LIMITS, LIMIT_CEILINGS, ticketsError } from "../shared.js";
import { definedProps } from "../shared.js";

import type { Doc } from "./_generated/dataModel.js";
import type { QueryCtx } from "./_generated/server.js";
import type {
  FieldDefinition,
  QueueDefinition,
  StateDefinition,
} from "./validators.js";

/** Categories every queue must cover. `backlog` and `waiting` are optional. */
const REQUIRED_CATEGORIES: readonly Category[] = [
  "unstarted",
  "started",
  "done",
  "canceled",
];

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_:.\- ]*$/;

const KEY_PATTERN = /^[\u0020-\u007E]{1,1024}$/;

/** Convex stores a field name only when the name has 1 to 1024 printable ASCII characters and does not start with `$` or `_`. */
function isStorableKey(key: string): boolean {
  return KEY_PATTERN.test(key) && !key.startsWith("$") && !key.startsWith("_");
}

/**
 * Load a queue row by name.
 *
 * @param ctx - Any query or mutation context.
 * @param name - The queue name.
 * @returns The queue row.
 * @throws `UNKNOWN_QUEUE` when `sync` never wrote the queue.
 */
export async function loadQueue(
  ctx: QueryCtx,
  name: string,
): Promise<Doc<"queues">> {
  const queue = await ctx.db
    .query("queues")
    .withIndex("by_name", (q) => q.eq("name", name))
    .unique();
  if (!queue)
    throw ticketsError(
      "UNKNOWN_QUEUE",
      `queue "${name}" is not defined; run sync`,
    );
  return queue;
}

/**
 * Load the mount config, with default limits when `sync` has not run.
 *
 * @param ctx - Any query or mutation context.
 * @returns The config row fields the engine reads.
 */
export async function loadConfig(
  ctx: QueryCtx,
): Promise<{ limits: Limits; onEventHandle?: string; retentionMs?: number }> {
  const row = await ctx.db.query("config").first();
  if (!row) return { limits: { ...DEFAULT_LIMITS } };
  return definedProps({
    limits: row.limits,
    onEventHandle: row.onEventHandle,
    retentionMs: row.retentionMs,
  });
}

function waitMatches(
  state: StateDefinition,
  waitingOn: undefined | WaitingOn,
): boolean {
  if (state.on === undefined || waitingOn === undefined) return true;
  return waitingOn === "requester"
    ? state.on === "requester"
    : state.on === "external";
}

/**
 * Pick where a verb lands: `to` when given, else the first state of the category.
 * A waiting landing also has to fit what the ticket waits on.
 *
 * @param queue - The queue the ticket lands in.
 * @param category - The category the verb moves the ticket into.
 * @param to - An explicit target state name, if the caller chose one.
 * @param waitingOn - For waiting landings, what ends the wait.
 * @returns The state name to store.
 * @throws `UNKNOWN_STATE` when `to` is not a state of the queue.
 * @throws `INVALID_TARGET` when `to` is in another category, or is a waiting state that does not fit `waitingOn`.
 * @throws `NO_LANDING_STATE` when no state of the category fits the move.
 */
export function landingState(
  queue: Doc<"queues">,
  category: Category,
  { to, waitingOn }: { to?: string; waitingOn?: WaitingOn } = {},
): string {
  if (to !== undefined)
    return namedState(queue, category, definedProps({ to, waitingOn }));
  const inCategory = queue.states.filter((s) => s.category === category);
  const landing =
    inCategory.find((s) => s.on !== undefined && waitMatches(s, waitingOn)) ??
    inCategory.find((s) => s.on === undefined);
  const chosen = category === "waiting" ? landing : inCategory[0];
  if (!chosen) {
    throw ticketsError(
      "NO_LANDING_STATE",
      `queue "${queue.name}" has no ${category} state for this move`,
    );
  }
  return chosen.name;
}

/** The state the caller named with `to`, checked against the move's category and wait. */
function namedState(
  queue: Doc<"queues">,
  category: Category,
  { to, waitingOn }: { to: string; waitingOn?: WaitingOn },
): string {
  const state = queue.states.find((s) => s.name === to);
  if (!state)
    throw ticketsError(
      "UNKNOWN_STATE",
      `queue "${queue.name}" has no state "${to}"`,
    );
  if (state.category !== category || !waitMatches(state, waitingOn)) {
    throw ticketsError(
      "INVALID_TARGET",
      `state "${to}" is ${state.category}; this move needs a ${category} state`,
    );
  }
  return state.name;
}

/**
 * Look up a state of a queue by name.
 *
 * @param queue - The queue to look in.
 * @param name - The state name.
 * @returns The state definition, with its category.
 * @throws `UNKNOWN_STATE` when the queue has no such state.
 */
export function stateOf(queue: Doc<"queues">, name: string): StateDefinition {
  const state = queue.states.find((s) => s.name === name);
  if (!state)
    throw ticketsError(
      "UNKNOWN_STATE",
      `queue "${queue.name}" has no state "${name}"`,
    );
  return state;
}

/**
 * Refuse a string that is over its cap.
 *
 * @param label - What the string is, for the message.
 * @param value - The string.
 * @param max - The cap in characters.
 * @throws `TOO_LONG` when `value` is longer than `max`.
 */
export function assertLength(label: string, value: string, max: number): void {
  if (value.length > max)
    throw ticketsError("TOO_LONG", `${label} is over ${max} characters`);
}

/**
 * Check field values against a queue's definitions.
 *
 * @param defs - The declared fields (or result fields).
 * @param values - The supplied values.
 * @param limits - The mount limits: `maxFields` and `maxStringChars` apply.
 * @param options - `requireAll` enforces required keys; `label` names the record in errors.
 * @throws `TOO_MANY_FIELDS` when `values` has more than `maxFields` keys.
 * @throws `UNKNOWN_FIELD` when a key is not declared.
 * @throws `MISSING_FIELD` when `null` clears a required field, or `requireAll` is set and a required field is absent.
 * @throws `INVALID_FIELD` when a value has the wrong type, is not a declared enum option, or is not a finite number.
 * @throws `TOO_LONG` when a string value is over `maxStringChars`.
 */
export function checkFields(
  defs: readonly FieldDefinition[],
  values: ScalarRecord,
  {
    limits,
    options,
  }: { limits: Limits; options: { label: string; requireAll: boolean } },
): void {
  const keys = Object.keys(values);
  if (keys.length > limits.maxFields) {
    throw ticketsError(
      "TOO_MANY_FIELDS",
      `${options.label} has more than ${limits.maxFields} keys`,
    );
  }
  for (const key of keys) {
    const definition = defs.find((d) => d.key === key);
    if (!definition)
      throw ticketsError(
        "UNKNOWN_FIELD",
        `${options.label}.${key} is not declared by the queue`,
      );
    checkValue(definition, values, { label: options.label, limits });
  }
  if (options.requireAll) assertRequired(defs, values, options.label);
}

/** Check the value `values` holds for one field definition; `label` names the record in errors. */
function checkValue(
  definition: FieldDefinition,
  values: ScalarRecord,
  { label, limits }: { label: string; limits: Limits },
): void {
  const path = `${label}.${definition.key}`;
  const value = values[definition.key];
  if (value === null) {
    if (definition.required)
      throw ticketsError("MISSING_FIELD", `${path} is required`);
    return;
  }
  const ok =
    definition.type === "enum"
      ? typeof value === "string" && (definition.options ?? []).includes(value)
      : typeof value === definition.type;
  if (!ok) {
    const expected =
      definition.type === "enum"
        ? `one of ${(definition.options ?? []).join(", ")}`
        : definition.type;
    throw ticketsError("INVALID_FIELD", `${path} must be ${expected}`);
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw ticketsError("INVALID_FIELD", `${path} must be a finite number`);
  }
  if (typeof value === "string")
    assertLength(path, value, limits.maxStringChars);
}

/** Refuse a record that leaves a required field absent or null. */
function assertRequired(
  defs: readonly FieldDefinition[],
  values: ScalarRecord,
  label: string,
): void {
  for (const definition of defs) {
    if (
      definition.required &&
      (values[definition.key] === undefined || values[definition.key] === null)
    ) {
      throw ticketsError(
        "MISSING_FIELD",
        `${label}.${definition.key} is required`,
      );
    }
  }
}

/**
 * Drop null values: null clears a field and is never stored.
 *
 * @param values - A scalar record.
 * @returns A copy without the null entries.
 */
export function withoutNulls(values: ScalarRecord): ScalarRecord {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null),
  );
}

function checkFieldDefs(
  queue: string,
  label: string,
  defs: readonly FieldDefinition[],
): void {
  const seen = new Set<string>();
  for (const definition of defs) {
    if (!isStorableKey(definition.key) || seen.has(definition.key)) {
      throw ticketsError(
        "INVALID_QUEUE",
        `queue "${queue}": ${label} key "${definition.key}" is repeated, or is not printable ASCII, or starts with "$" or "_"`,
      );
    }
    seen.add(definition.key);
    const hasOptions =
      definition.options !== undefined && definition.options.length > 0;
    if ((definition.type === "enum") !== hasOptions) {
      throw ticketsError(
        "INVALID_QUEUE",
        `queue "${queue}": ${label} "${definition.key}" options only fit an enum, and an enum needs them`,
      );
    }
  }
}

function isNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Check a queue definition before `sync` writes it.
 *
 * @param definition - The definition the client sent.
 * @param knownQueues - Every queue name that exists after this sync.
 * @throws `INVALID_QUEUE` when the name is unsupported, a state is empty or repeated, `on` is set on a state that is not waiting,
 * a required category has no state, a field key is repeated or not storable, an enum has no options (or a non-enum has some),
 * a policy number is negative or not finite (counts must be integers), `leaseMs` is 0, or `escalateTo` is the queue itself or an unknown queue.
 */
export function validateQueueDefinition(
  definition: QueueDefinition,
  knownQueues: ReadonlySet<string>,
): void {
  if (!NAME_PATTERN.test(definition.name)) {
    throw ticketsError(
      "INVALID_QUEUE",
      `queue name "${definition.name}" is empty or has unsupported characters`,
    );
  }
  checkStates(definition);
  checkFieldDefs(definition.name, "field", definition.fields);
  checkFieldDefs(definition.name, "result", definition.resultFields);
  checkPolicy(definition, knownQueues);
}

/** Refuse empty or repeated state names, `on` outside waiting states, and a missing required category. */
function checkStates(definition: QueueDefinition): void {
  const names = new Set<string>();
  for (const state of definition.states) {
    if (!state.name || names.has(state.name)) {
      throw ticketsError(
        "INVALID_QUEUE",
        `queue "${definition.name}": state "${state.name}" is empty or repeated`,
      );
    }
    names.add(state.name);
    if (state.on !== undefined && state.category !== "waiting") {
      throw ticketsError(
        "INVALID_QUEUE",
        `queue "${definition.name}": only waiting states take "on"`,
      );
    }
  }
  for (const category of REQUIRED_CATEGORIES) {
    if (!definition.states.some((s) => s.category === category)) {
      throw ticketsError(
        "INVALID_QUEUE",
        `queue "${definition.name}" needs at least one ${category} state`,
      );
    }
  }
}

/** Refuse policy numbers that are negative, not finite or not whole counts, a zero lease, and a bad `escalateTo`. */
function checkPolicy(
  definition: QueueDefinition,
  knownQueues: ReadonlySet<string>,
): void {
  const { name, policy } = definition;
  checkPolicyNumbers(name, policy);
  if (policy.leaseMs === 0) {
    throw ticketsError(
      "INVALID_QUEUE",
      `queue "${name}": leaseMs must be positive, or null for no lease`,
    );
  }
  const { escalateTo } = policy;
  if (
    escalateTo !== undefined &&
    (escalateTo === name || !knownQueues.has(escalateTo))
  ) {
    throw ticketsError(
      "INVALID_QUEUE",
      `queue "${name}": escalateTo "${escalateTo}" must be another defined queue`,
    );
  }
}

/** Refuse policy numbers that are negative, not finite or not whole counts. */
function checkPolicyNumbers(
  name: string,
  policy: QueueDefinition["policy"],
): void {
  const counts = [
    policy.maxHops,
    policy.maxReturns,
    policy.maxMessages,
    policy.maxOpenPerRequester,
  ];
  const durations = [
    policy.leaseMs,
    policy.reopenWindowMs,
    policy.dueInMs,
  ].filter((value): value is number => typeof value === "number");
  if (
    !counts.every((n) => Number.isInteger(n) && n >= 0) ||
    !durations.every(isNonNegative)
  ) {
    throw ticketsError(
      "INVALID_QUEUE",
      `queue "${name}": policy numbers must be finite and not negative`,
    );
  }
}

/**
 * Refuse a definition change that is not additive.
 *
 * @param current - The stored queue row.
 * @param next - The definition being synced.
 * @returns The states removed by `next`, which the caller checks are empty.
 * @throws `STATE_CATEGORY_CHANGED` when a kept state would change category.
 * @throws `FIELD_CHANGED` when a field or result field would be removed, change type or lose an enum option.
 */
export function checkAdditive(
  current: Doc<"queues">,
  next: QueueDefinition,
): string[] {
  for (const state of next.states) {
    const before = current.states.find((s) => s.name === state.name);
    if (before && before.category !== state.category) {
      throw ticketsError(
        "STATE_CATEGORY_CHANGED",
        `queue "${next.name}": state "${state.name}" was ${before.category}, cannot become ${state.category}`,
      );
    }
  }
  checkFieldsKept(next.name, "field", [current.fields, next.fields]);
  checkFieldsKept(next.name, "result", [
    current.resultFields,
    next.resultFields,
  ]);
  return current.states
    .filter((s) => !next.states.some((n) => n.name === s.name))
    .map((s) => s.name);
}

/** Refuse a field of `before` that `after` removes, retypes, or strips of an enum option. */
function checkFieldsKept(
  queueName: string,
  label: string,
  [before, after]: readonly [
    readonly FieldDefinition[],
    readonly FieldDefinition[],
  ],
): void {
  for (const old of before) {
    const now = after.find((d) => d.key === old.key);
    const lostOption = (old.options ?? []).some(
      (o) => !(now?.options ?? []).includes(o),
    );
    if (now?.type !== old.type || lostOption) {
      throw ticketsError(
        "FIELD_CHANGED",
        `queue "${queueName}": ${label} "${old.key}" can only gain enum options; it cannot be removed or change type`,
      );
    }
  }
}

/**
 * Merge input limits over the defaults and check they are positive integers,
 * and that each graph limit is within its ceiling.
 *
 * @param input - Partial limits from the client.
 * @returns A full limits object.
 * @throws `INVALID_ARGUMENT` when a limit is not a positive integer, or a graph limit is over its ceiling.
 */
export function resolveLimits(input: Partial<Limits> | undefined): Limits {
  const limits: Limits = { ...DEFAULT_LIMITS, ...input };
  const ceilings: Record<string, number> = LIMIT_CEILINGS;
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw ticketsError(
        "INVALID_ARGUMENT",
        `limits.${key} must be a positive integer`,
      );
    }
    const ceiling = ceilings[key];
    if (ceiling !== undefined && value > ceiling) {
      throw ticketsError(
        "INVALID_ARGUMENT",
        `limits.${key} can be at most ${ceiling}`,
      );
    }
  }
  return limits;
}
