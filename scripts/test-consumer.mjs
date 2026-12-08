import { execFileSync } from "node:child_process";
import console from "node:console";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import ts from "typescript";

// Install the packed tarball in a clean pnpm project outside the repo, as a
// consumer would, and fail when an entry point does not load or type-check, or
// when an export of a built entry point is not used by the consumer below.
// Run by `pnpm test:package`, so CI's Test job and the publish quality gate
// run it before every release. Builds dist/ first, so it works from a fresh
// clone and never packs a stale build. One install; no test runner.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * @typedef {{
 *   devDependencies: Record<string, string>,
 *   exports: Record<string, unknown>,
 *   name: string,
 *   packageManager?: string,
 *   pnpm?: unknown,
 *   version: string,
 * }} PackageJson
 */
/** @type {PackageJson} */
const package_ = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const NAME = package_.name;

/**
 * Pin a tool to the exact version the repo's lockfile installed.
 *
 * @param {string} name devDependency name
 * @returns {string} the spec for the consumer's package.json
 */
function pin(name) {
  const spec = package_.devDependencies[name];
  if (spec === undefined) throw new Error(`${name} is not a devDependency`);
  /** @type {{ version: string }} */
  const { version } = JSON.parse(
    readFileSync(join(ROOT, "node_modules", name, "package.json"), "utf8"),
  );
  return spec.startsWith("npm:")
    ? spec.replace(/@[^@/]+$/, `@${version}`)
    : version;
}

// Runtime entry points. `./_generated/component(.js)` export types only, and
// `./test` is source that calls Vite's `import.meta.glob`, which only a Vite
// or Vitest transform defines, so those three are type-checked, not imported.
// `./convex.config(.js)` only evaluates inside the Convex CLI bundler, which
// sets the `componentDefinitionPath` that `component.use()` needs, so node
// resolves it and its child component from inside the package instead.
const RUNTIME = `
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const installed = createRequire(import.meta.url)("${NAME}/package.json");
assert.equal(installed.version, "${package_.version}", "installed package.json version");

const modules = {
  ".": await import("${NAME}"),
  "./presets": await import("${NAME}/presets"),
  "./tools": await import("${NAME}/tools"),
};
assert.equal(typeof modules["."].Tickets, "function", "Tickets is an exported class");

const config = fileURLToPath(import.meta.resolve("${NAME}/convex.config"));
const configJs = fileURLToPath(import.meta.resolve("${NAME}/convex.config.js"));
assert.ok(existsSync(config), "convex.config is in the tarball");
assert.equal(configJs, config, "convex.config.js resolves to the same file");
createRequire(config).resolve("@convex-dev/rate-limiter/convex.config.js");

console.log(JSON.stringify(Object.fromEntries(Object.entries(modules).map(([k, m]) => [k, Object.keys(m)]))));
`;

// A host app that uses every export of every entry point under `strict: true`
// and `noUnusedLocals`, so an import the app does not use fails the check.
const CONSUMER = `
import {
  CATEGORIES,
  DEFAULT_LIMITS,
  DEFAULT_POLICY,
  DEFAULT_STATES,
  ERROR_CODES,
  LIMIT_CEILINGS,
  SYSTEM_PARTY,
  TRANSITION_TYPES,
  Tickets,
  defineQueue,
  isTicketsError,
  partyValidator,
  scalarRecordValidator,
  scalarValidator,
  ticketEvent,
  ticketEventValidator,
  toQueueDef,
  toValues,
  type AnyQueue,
  type Category,
  type ClaimResult,
  type EventHandler,
  type FieldSpec,
  type FieldValues,
  type FieldsSpec,
  type HandoffResult,
  type Limits,
  type ListFilter,
  type MoveResult,
  type PartialFieldValues,
  type Party,
  type PartyKind,
  type PolicyInput,
  type QueueDefinition,
  type QueueMap,
  type ReplyResult,
  type Resolution,
  type RunMutationCtx,
  type RunQueryCtx,
  type Scalar,
  type ScalarRecord,
  type StateName,
  type StateSpec,
  type StatesSpec,
  type TicketDetail,
  type TicketEvent,
  type TicketView,
  type TicketsErrorCode,
  type TicketsErrorData,
  type TicketsOptions,
  type TransitionType,
  type TypedTicket,
  type Visibility,
  type WaitingOn,
} from "${NAME}";
import {
  DESK_STATES,
  PROJECT_STATES,
  agentQueue,
  deskQueue,
  projectQueue,
  type PresetOptions,
} from "${NAME}/presets";
import {
  TOOL_NAMES,
  ticketTools,
  type ListToolResult,
  type TicketTool,
  type TicketTools,
  type ToolBinding,
} from "${NAME}/tools";
import ticketsComponent from "${NAME}/convex.config";
import ticketsComponentJs from "${NAME}/convex.config.js";
import ticketsTest, { register } from "${NAME}/test";
import type { ComponentApi } from "${NAME}/_generated/component";
import type { ComponentApi as ComponentApiJs } from "${NAME}/_generated/component.js";
import {
  defineApp,
  defineSchema,
  defineTable,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v, type PropertyValidators } from "convex/values";
import { convexTest } from "convex-test";

const app = defineApp();
app.use(ticketsComponent);
app.use(ticketsComponentJs, { name: "helpdesk" });
export default app;

// What \`convex codegen\` writes to convex/_generated/api.d.ts for these mounts and the hook.
declare const components: {
  tickets: ComponentApi<"tickets">;
  helpdesk: ComponentApiJs<"helpdesk">;
};
declare const internal: { hooks: { onEvent: EventHandler } };

const refundFields = {
  amount: { type: "number", required: true },
  currency: { type: "enum", options: ["EUR", "USD"] },
} satisfies FieldsSpec;
const note: FieldSpec = { type: "string" };
const reviewStates = {
  todo: { category: "unstarted" },
  doing: { category: "started" },
  blocked: { category: "waiting", on: "external" },
  done: { category: "done" },
} satisfies StatesSpec;
const firstState: StateSpec = reviewStates.todo;
const policy: PolicyInput = { leaseMs: 5 * 60_000, maxHops: DEFAULT_POLICY.maxHops };
const engOptions: PresetOptions<{ estimate: FieldSpec }, FieldsSpec> = { fields: { estimate: { type: "number" } } };

const queues = {
  billing: defineQueue(
    agentQueue({ fields: refundFields, result: { refunded: { type: "boolean", required: true } }, policy }),
  ),
  support: defineQueue(deskQueue({ fields: { note } })),
  eng: defineQueue(projectQueue(engOptions)),
  review: defineQueue({ states: reviewStates, policy: { leaseMs: null } }),
} satisfies QueueMap;

const options: TicketsOptions<typeof queues> = {
  queues,
  onEvent: internal.hooks.onEvent,
  limits: { opensPerMinute: DEFAULT_LIMITS.opensPerMinute, maxBlockers: LIMIT_CEILINGS.maxBlockers },
  retentionMs: 30 * 24 * 60 * 60_000,
};
const tickets = new Tickets(components.tickets, options);
const desk = new Tickets(components.helpdesk, { queues: { inbox: defineQueue({}) } });

const agent: Party = { ref: "agent:billing", kind: "agent" };
const binding: ToolBinding = { party: agent, view: "internal" };
const tools: TicketTools = ticketTools(tickets, binding);

type RefundValues = FieldValues<typeof refundFields>;
type RefundPatch = PartialFieldValues<typeof refundFields>;
type ReviewState = StateName<typeof queues.review>;
type Billing = QueueDefinition<undefined, typeof refundFields>;
type Refund = TypedTicket<typeof queues.billing>;

const anyQueue: AnyQueue = queues.billing;
const billing: Billing = queues.billing;
const reviewState: ReviewState = "doing";
const values: RefundValues = { amount: 12, currency: "EUR" };
const patch: RefundPatch = { currency: null };
const storedValues: ScalarRecord | undefined = toValues({ ...values, ...patch });
const firstValue: Scalar | undefined = storedValues?.amount;
const limits: Limits = DEFAULT_LIMITS;
const kinds: PartyKind[] = [agent.kind, SYSTEM_PARTY.kind];
const categories: readonly Category[] = CATEGORIES;
const transitions: readonly TransitionType[] = TRANSITION_TYPES;
const codes: readonly TicketsErrorCode[] = ERROR_CODES;
const waiting: WaitingOn = "blockers";
const resolution: Resolution = "completed";
const defaultStates: readonly string[] = DEFAULT_STATES.map((state) => state.name);
const toolNames: readonly (keyof TicketTools)[] = TOOL_NAMES;
const definition = toQueueDef("billing", anyQueue);

export const summary = {
  billing,
  reviewState,
  firstState,
  firstValue,
  limits,
  kinds,
  categories,
  transitions,
  codes,
  waiting,
  defaultStates,
  toolNames,
  definition,
  desk: DESK_STATES,
  project: PROJECT_STATES,
};

function errorData(error: unknown): TicketsErrorData | null {
  return isTicketsError(error) ? error.data : null;
}

function describeTool<A extends PropertyValidators, R>(tool: TicketTool<A, R>): string {
  return tool.name + ": " + tool.description;
}

async function work(ctx: RunMutationCtx, ticketId: string): Promise<MoveResult | null> {
  const claim: ClaimResult = await tickets.claim(ctx, { actor: agent, ticketId, queue: "billing" });
  if (!claim.ok) return null;
  const holder = { ticketId, actor: agent, claimSeq: claim.claimSeq };
  const visibility: Visibility = "internal";
  const reply: ReplyResult = await tickets.reply(ctx, { ticketId, actor: agent, body: "on it", visibility });
  if (!reply.ok) return null;
  const handoff: HandoffResult = await tickets.handoff(ctx, { ...holder, toQueue: "support", reason: "needs a person" });
  if (handoff.ok) return null;
  return await tickets.resolve(ctx, { ...holder, queue: "billing", resolution, result: { refunded: true } });
}

async function readRefund(ctx: RunQueryCtx, ticketId: string): Promise<Refund | null> {
  const detail: TicketDetail | null = await tickets.get(ctx, { ticketId, view: "internal" });
  const ticket: TicketView | undefined = detail?.ticket;
  return ticket !== undefined && tickets.isIn(ticket, "billing") ? ticket : null;
}

export const openRefund = mutationGeneric({
  args: { amount: v.number(), requester: partyValidator, extra: v.optional(scalarRecordValidator) },
  returns: v.string(),
  handler: async (ctx, { amount, requester }): Promise<string> => {
    await tickets.sync(ctx);
    await desk.sync(ctx);
    try {
      return await tickets.open(ctx, { queue: "billing", actor: requester, title: "Refund", fields: { amount } });
    } catch (error: unknown) {
      throw new Error(errorData(error)?.code ?? "unknown");
    }
  },
});

export const runAgent = mutationGeneric({
  args: { ticketId: v.string(), value: scalarValidator },
  handler: async (ctx, { ticketId }): Promise<string | null> => {
    const moved = await work(ctx, ticketId);
    const page: ListToolResult = await tools.list.handler(ctx, { by: "queue", value: "billing" });
    return moved ? moved.state + page.page.length + describeTool(tools.claim) : null;
  },
});

export const refund = queryGeneric({
  args: { ticketId: v.string() },
  handler: async (ctx, { ticketId }): Promise<number | null> => {
    const filter: ListFilter = { by: "queue", queue: "billing", category: "unstarted" };
    await tickets.list(ctx, { filter, paginationOpts: { numItems: 10, cursor: null } });
    const ticket = await readRefund(ctx, ticketId);
    return ticket ? (ticket.fields.amount ?? null) : null;
  },
});

export const onEvent = internalMutationGeneric({
  args: ticketEvent,
  returns: v.null(),
  handler: async (ctx, event: TicketEvent): Promise<null> => {
    if (event.type === "input_provided" && event.assigneeRef === agent.ref) {
      await ctx.db.insert("notes", { body: event.ticketId });
    }
    return null;
  },
});

export const eventLog = v.array(ticketEventValidator);

const schema = defineSchema({ notes: defineTable({ body: v.string() }) });

export function setupTest() {
  const t = convexTest(schema, {});
  register(t);
  ticketsTest.register(t, "helpdesk");
  return t;
}
`;

// The compiler options `npx convex dev` writes to convex/tsconfig.json, plus
// noUnusedLocals so every imported export must be used.
const COMPILER_OPTIONS = {
  forceConsistentCasingInFileNames: true,
  isolatedModules: true,
  lib: ["ES2023", "dom"],
  module: "ESNext",
  moduleResolution: "Bundler",
  noEmit: true,
  noUnusedLocals: true,
  skipLibCheck: true,
  strict: true,
  target: "ESNext",
};

// Every `exports` subpath must be imported, resolved or type-checked above.
const specifier = new RegExp(`["']${NAME}(/[^"']+)?["']`, "g");
const covered = new Set(
  [...(RUNTIME + CONSUMER).matchAll(specifier)].map(([, sub]) =>
    sub ? `.${sub}` : ".",
  ),
);
const exported = new Set(Object.keys(package_.exports));
const gaps = [
  ...[...exported]
    .filter((sub) => !covered.has(sub))
    .map((sub) => `exports subpath ${sub} is not covered`),
  ...[...covered]
    .filter((sub) => !exported.has(sub))
    .map((sub) => `${sub} is covered but not in exports`),
];

/**
 * @param {ts.ImportDeclaration} statement an import of the consumer
 * @returns {Set<string>} the names it imports; `default` for a default import
 */
function importedNames(statement) {
  /** @type {Set<string>} */
  const imported = new Set();
  const clause = statement.importClause;
  if (clause?.name) imported.add("default");
  if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    clause.namedBindings.elements.forEach((element) => {
      imported.add((element.propertyName ?? element.name).text);
    });
  }
  return imported;
}

/**
 * @param {ts.TypeChecker} checker consumer type checker
 * @param {ts.Symbol} symbol an export
 * @returns {boolean} true when the export has a runtime value
 */
function isValueExport(checker, symbol) {
  const target =
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  return (target.flags & ts.SymbolFlags.Value) !== 0;
}

/**
 * @param {ts.TypeChecker} checker consumer type checker
 * @param {ts.ImportDeclaration} statement an import of the consumer
 * @param {Record<string, string[]>} runtimeKeys runtime export names by subpath
 * @returns {string[]} the gaps of this import when it reads the package
 */
function importGaps(checker, statement, runtimeKeys) {
  const specifierNode = statement.moduleSpecifier;
  if (!ts.isStringLiteral(specifierNode)) return [];
  const from = specifierNode.text;
  if (from !== NAME && !from.startsWith(`${NAME}/`)) return [];
  const sub = from === NAME ? "." : `.${from.slice(NAME.length)}`;
  const imported = importedNames(statement);
  const moduleSymbol = checker.getSymbolAtLocation(specifierNode);
  if (!moduleSymbol) return [`${from} does not resolve for the type checker`];
  const exports = checker.getExportsOfModule(moduleSymbol);
  const unused = exports
    .filter((symbol) => !imported.has(symbol.name))
    .map(
      (symbol) =>
        `${from} exports ${symbol.name}, which the consumer does not use`,
    );
  const keys = runtimeKeys[sub];
  if (!keys) return unused;
  const missing = exports
    .filter(
      (symbol) => isValueExport(checker, symbol) && !keys.includes(symbol.name),
    )
    .map((symbol) => `${from}: ${symbol.name} is typed but missing at runtime`);
  return [...unused, ...missing];
}

// Every export of every entry point the consumer imports must be imported by
// name (tsc's noUnusedLocals then proves each one is used), and every value
// export of a runtime entry point must exist at runtime.
/**
 * @param {string} directory consumer project
 * @param {Record<string, string[]>} runtimeKeys runtime export names by subpath
 * @returns {string[]} every gap
 */
function exportGaps(directory, runtimeKeys) {
  const file = join(directory, "consumer.ts");
  const { options } = ts.convertCompilerOptionsFromJson(
    COMPILER_OPTIONS,
    directory,
  );
  const program = ts.createProgram([file], options);
  const checker = program.getTypeChecker();
  return (program.getSourceFile(file)?.statements ?? [])
    .filter((statement) => ts.isImportDeclaration(statement))
    .flatMap((statement) => importGaps(checker, statement, runtimeKeys));
}

let step = "build";
if (gaps.length > 0) {
  gaps.forEach((gap) => {
    console.error(`FAIL consumer: ${gap}`);
  });
  process.exitCode = 1;
} else {
  const directory = mkdtempSync(join(tmpdir(), "consumer-"));
  try {
    rmSync(join(ROOT, "dist"), { force: true, recursive: true });
    execFileSync(
      join(ROOT, "node_modules/.bin/tsc"),
      ["--project", "tsconfig.build.json"],
      {
        cwd: ROOT,
        stdio: "inherit",
      },
    );
    step = "pnpm pack";
    execFileSync("pnpm", ["pack", "--pack-destination", directory], {
      cwd: ROOT,
      stdio: "ignore",
    });
    const tarball = readdirSync(directory).find((file) =>
      file.endsWith(".tgz"),
    );
    if (tarball === undefined) throw new Error("pnpm pack wrote no tarball");

    step = "pnpm install";
    const manifest = {
      dependencies: { convex: pin("convex"), [NAME]: `file:./${tarball}` },
      devDependencies: {
        "convex-test": pin("convex-test"),
        // The `tsc` that `pnpm build` and `pnpm typecheck` run.
        typescript: pin("@typescript/native"),
        vite: pin("vite"),
      },
      name: "consumer",
      // The repo's pnpm, so the release-age setting is read as in the repo.
      packageManager: package_.packageManager,
      // Same override and build-script policy as the repo.
      pnpm: package_.pnpm,
      private: true,
      type: "module",
    };
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify(manifest, undefined, 2),
    );
    // Same release-age policy: pnpm 10 reads it only from pnpm-workspace.yaml.
    copyFileSync(
      join(ROOT, "pnpm-workspace.yaml"),
      join(directory, "pnpm-workspace.yaml"),
    );
    execFileSync(
      "pnpm",
      ["install", "--no-frozen-lockfile", "--loglevel=error"],
      { cwd: directory, stdio: "inherit" },
    );

    step = "runtime import";
    writeFileSync(join(directory, "runtime.mjs"), RUNTIME);
    /** @type {Record<string, string[]>} */
    const runtimeKeys = JSON.parse(
      execFileSync(process.execPath, ["runtime.mjs"], {
        cwd: directory,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );

    step = "type-check";
    writeFileSync(join(directory, "consumer.ts"), CONSUMER);
    writeFileSync(
      join(directory, "tsconfig.json"),
      JSON.stringify(
        { compilerOptions: COMPILER_OPTIONS, include: ["consumer.ts"] },
        undefined,
        2,
      ),
    );
    execFileSync(
      join(directory, "node_modules/.bin/tsc"),
      ["--project", "tsconfig.json"],
      { cwd: directory, stdio: "inherit" },
    );

    step = "export coverage";
    const missing = exportGaps(directory, runtimeKeys);
    if (missing.length > 0) {
      missing.forEach((gap) => {
        console.error(`FAIL consumer: ${gap}`);
      });
      throw new Error(`${String(missing.length)} export(s) not covered`);
    }
  } catch (error) {
    console.error(
      `FAIL consumer: ${step} failed in a clean project with the packed tarball`,
    );
    const message = error instanceof Error ? error.message : String(error);
    console.error(`      ${message.split("\n")[0] ?? ""}`);
    process.exitCode = 1;
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}
if (process.exitCode !== 1) {
  console.info(
    "OK    consumer: packed tarball installs, imports, type-checks and uses every export in a clean project",
  );
}
