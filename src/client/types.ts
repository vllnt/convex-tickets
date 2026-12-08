import type {
  GenericDataModel,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";

import type {
  Category,
  DefaultStateName,
  Scalar,
  WaitTarget,
} from "../shared.js";

/** The slice of a host query ctx the client needs. */
export type RunQueryCtx = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;
/** The slice of a host mutation ctx the client needs. */
export type RunMutationCtx = Pick<
  GenericMutationCtx<GenericDataModel>,
  "runMutation" | "runQuery"
>;

/** A declared field: a scalar type, or an enum of string options. */
export type FieldSpec =
  | {
      options: readonly [string, ...string[]];
      required?: boolean;
      type: "enum";
    }
  | { required?: boolean; type: "boolean" | "number" | "string" };

/** A queue's fields (or result fields), keyed by name. */
export type FieldsSpec = Record<string, FieldSpec>;

/** One named state: its category, and for a waiting state what it waits on. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (export .); interface vs type alias is public
export interface StateSpec {
  /** The status category the state belongs to. */
  category: Category;
  /** For a waiting state: what it waits on. */
  on?: WaitTarget;
}

/** A queue's states in order. The first state of a category is where verbs land. */
export type StatesSpec = Record<string, StateSpec>;

/** Queue policy. Every key has a default; see `DEFAULT_POLICY`. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (export .); interface vs type alias is public
export interface PolicyInput {
  /** Wall-clock due time after open. Off by default. */
  dueInMs?: number;
  /** Escalate when the due time passes, not only emit `due_breached`. */
  escalateOnDue?: boolean;
  /** The queue that escalations go to. */
  escalateTo?: string;
  /** Lease length in ms, or `null` for a queue people work (no lease, no timer). */
  leaseMs?: null | number;
  /** Handoffs a ticket may make. The next one is refused with `HOP_LIMIT`. */
  maxHops?: number;
  /** Messages a ticket may hold. Past it, `reply` returns `MESSAGE_LIMIT`; `requestInput`, and `resolve` with a body, throw it. */
  maxMessages?: number;
  /** Active tickets one requester may have in this queue. Past it, `open` throws `TOO_MANY_OPEN`. */
  maxOpenPerRequester?: number;
  /** Lease expiries before the ticket escalates instead of returning to the queue. */
  maxReturns?: number;
  /** How long a done or canceled ticket may be reopened. `0` seals at once, `null` never. */
  reopenWindowMs?: null | number;
}

/**
 * A queue definition. Build it with `defineQueue` so state names and field
 * types are kept as literal types.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (export .); interface vs type alias is public
export interface QueueDefinition<
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/types.d.ts, re-exported from the package root; this change renames nothing there
  S extends StatesSpec | undefined = StatesSpec | undefined,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/types.d.ts, re-exported from the package root; this change renames nothing there
  F extends FieldsSpec = FieldsSpec,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/types.d.ts, re-exported from the package root; this change renames nothing there
  R extends FieldsSpec = FieldsSpec,
> {
  /** The ticket fields the queue declares. */
  fields?: F;
  /** The queue's policy. */
  policy?: PolicyInput;
  /** The result fields a resolution carries. */
  result?: R;
  /** The queue's named states. Omit for the default five. */
  states?: S;
}

/** Any queue definition. */
export type AnyQueue = QueueDefinition;

/** The queues a `Tickets` instance knows, by name. */
export type QueueMap = Record<string, AnyQueue>;

/** The state names of a queue: its own, or the default five. */
// eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/types.d.ts, re-exported from the package root; this change renames nothing there
export type StateName<D extends AnyQueue> = D extends unknown
  ? [NonNullable<D["states"]>] extends [never]
    ? DefaultStateName
    : keyof NonNullable<D["states"]> & string
  : never;

type ValueOf<T extends FieldSpec> = T extends {
  options: readonly (infer O)[];
  type: "enum";
}
  ? O
  : T extends { type: "string" }
    ? string
    : T extends { type: "number" }
      ? number
      : T extends { type: "boolean" }
        ? boolean
        : never;

type RequiredKeys<TFields extends FieldsSpec> = {
  [K in keyof TFields]: TFields[K] extends { required: true } ? K : never;
}[keyof TFields];

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Values for a set of declared fields: required keys must be present; `null` clears an optional one. */
// eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/types.d.ts, re-exported from the package root; this change renames nothing there
export type FieldValues<F extends FieldsSpec> = Simplify<
  { [K in RequiredKeys<F>]: ValueOf<F[K]> } & {
    [K in Exclude<keyof F, RequiredKeys<F>>]?: null | ValueOf<F[K]>;
  }
>;

/** Values for a set of declared fields where every key is optional (replies, handoffs, reads). */
// eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/types.d.ts, re-exported from the package root; this change renames nothing there
export type PartialFieldValues<F extends FieldsSpec> = Simplify<{
  [K in keyof F]?: null | ValueOf<F[K]>;
}>;

/** The declared fields of a queue. */
export type FieldsOf<TQueue extends AnyQueue> = NonNullable<TQueue["fields"]>;
/** The declared result fields of a queue. */
export type ResultOf<TQueue extends AnyQueue> = NonNullable<TQueue["result"]>;

/** `fields` is required when the queue declares a required field, and optional otherwise. */
export type FieldsArgument<TFields extends FieldsSpec> = [
  RequiredKeys<TFields>,
] extends [never]
  ? { fields?: FieldValues<TFields> }
  : { fields: FieldValues<TFields> };

/** A scalar record as stored on a ticket. */
export type Values = Record<string, Scalar>;
