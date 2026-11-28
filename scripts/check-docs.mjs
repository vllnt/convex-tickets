import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Agent-first docs check, run by `pnpm test:package` (and so by CI's Test job
// and the publish quality gate). Fails when:
// - the README loses a required section or its order, or the install command
//   or the first Quick start example moves below line 40;
// - a code block has no language tag or a `...` gap;
// - a relative link or anchor in README, docs/API.md, llms.txt or CHANGELOG breaks;
// - a public export of an entry point (or a `Tickets` method) has no TSDoc
//   summary, no README "## API" row linking into docs/API.md, or no mention in
//   docs/API.md;
// - an `ERROR_CODES` code or a result-union refusal reason is missing from the
//   README "## Errors and fixes" table or from docs/API.md;
// - a README or docs/API.md TypeScript example stops type-checking against the
//   built package (see "Examples" below for how the examples form apps);
// - the description differs between package.json, the README intro and the
//   llms.txt summary, or is longer than 160 characters;
// - the README Links section, the footer, the Related packages list or the
//   llms.txt Ecosystem block drift from the fixed vllnt text;
// - a tracked or shipped file names the forbidden domain.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(ROOT, file), "utf8");
const errors = [];
const fail = (message) => errors.push(message);

const README = read("README.md");
const API = read("docs/API.md");
const LLMS = read("llms.txt");
const pkg = JSON.parse(read("package.json"));
const NAME = pkg.name.replace(/^@[^/]+\//, "");
const REPO = `https://github.com/vllnt/${NAME}`;
const readmeLines = README.split("\n");

function headings(markdown) {
  const out = [];
  let fenced = false;
  markdown.split("\n").forEach((line, index) => {
    if (line.startsWith("```")) fenced = !fenced;
    const match = !fenced && /^(#{1,6}) (.+)$/.exec(line);
    if (match) out.push({ level: match[1].length, text: match[2].trim(), line: index + 1 });
  });
  return out;
}

function section(markdown, name) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l === `## ${name}`);
  if (start === -1) return "";
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

// ── Sections ─────────────────────────────────────────────────────────────────
const REQUIRED = [
  "For coding agents",
  "When to use",
  "Install",
  "Quick start",
  "API",
  "Common tasks",
  "Errors and fixes",
  "Limits and gotchas",
  "Compatibility",
];
const AFTER = ["Testing", "Security", "Related packages", "Contributing", "Links", "License"];

const readmeHeadings = headings(README);
if (readmeLines[0] !== `# ${pkg.name}`) fail(`README line 1 must be "# ${pkg.name}"`);
const h2 = readmeHeadings.filter((h) => h.level === 2).map((h) => h.text);
if (JSON.stringify(h2.slice(0, REQUIRED.length)) !== JSON.stringify(REQUIRED)) {
  fail(`README must start with sections ${REQUIRED.join(" > ")}; found ${h2.slice(0, REQUIRED.length).join(" > ")}`);
}
if (JSON.stringify(h2.slice(REQUIRED.length)) !== JSON.stringify(AFTER)) {
  fail(`README must continue with exactly ${AFTER.join(" > ")}; found ${h2.slice(REQUIRED.length).join(" > ")}`);
}

const agentsNote = section(README, "For coding agents").trim().split("\n").filter(Boolean);
if (agentsNote.length === 0 || agentsNote.length > 3) {
  fail(`"For coding agents" must be 1 to 3 lines (has ${agentsNote.length})`);
}
const whenToUse = section(README, "When to use");
const useBullets = (whenToUse.match(/^- Use it when /gm) ?? []).length;
const avoidBullets = (whenToUse.match(/^- Do not use it /gm) ?? []).length;
if (useBullets < 2 || useBullets > 4) fail(`"When to use" needs 2 to 4 "- Use it when" bullets (has ${useBullets})`);
if (avoidBullets < 1 || avoidBullets > 3) fail(`"When to use" needs 1 to 3 "- Do not use it" bullets (has ${avoidBullets})`);

const INSTALL = new RegExp(`^(npm install|pnpm add|yarn add|bun add) .*${pkg.name.replace("/", "\\/")}\\b`);
const installIndex = readmeLines.findIndex((l) => INSTALL.test(l));
if (installIndex === -1 || installIndex + 1 > 40) {
  fail(`the install command must be within README lines 1-40 (line ${installIndex + 1 || "none"})`);
} else if (!LLMS.includes(readmeLines[installIndex])) {
  fail(`llms.txt must give the README install command: ${readmeLines[installIndex]}`);
}
const quickStart = readmeHeadings.find((h) => h.text === "Quick start" && h.level === 2);
const firstExample = quickStart ? readmeLines.findIndex((l, i) => i >= quickStart.line && l.startsWith("```ts")) + 1 : 0;
if (!firstExample || firstExample > 40) {
  fail(`the first Quick start example must start within README lines 1-40 (line ${firstExample || "none"})`);
}
const badge = readmeLines.findIndex((l) => /!\[[^\]]*\]\((https:\/\/img\.shields\.io\/|[^)]*badge\.svg)/.test(l)) + 1;
const apiHeading = readmeHeadings.find((h) => h.text === "API" && h.level === 2);
if (badge && apiHeading && badge < apiHeading.line) fail(`badges must sit below the Quick start (line ${badge})`);

// ── package.json metadata and the one description ───────────────────────────
const description = pkg.description;
if (
  typeof description !== "string" ||
  description.length > 160 ||
  !description.endsWith(".") ||
  description.includes(". ") ||
  !description.includes("Convex")
) {
  fail('package.json description must be one sentence (ends with ".", no ". " inside) of at most 160 characters that names Convex');
}
if (!Array.isArray(pkg.keywords) || pkg.keywords.length < 8 || pkg.keywords.length > 12) {
  fail("package.json keywords must have 8 to 12 entries");
}
const intro = readmeLines.slice(1).find((l) => l.trim() !== "");
if (intro !== description) fail("the first line after the README title must be the package.json description");
const llmsLines = LLMS.split("\n");
const llmsTitle = llmsLines.findIndex((l) => l.startsWith("# "));
if (llmsLines[llmsTitle] !== `# ${pkg.name}`) fail(`llms.txt must start with "# ${pkg.name}"`);
const summary = llmsLines.slice(llmsTitle + 1).find((l) => l.trim() !== "");
if (summary !== `> ${description}`) {
  fail('llms.txt "> " summary must be the first line after the title and equal the package.json description');
}
const SHAPE = {
  homepage: `https://oss.vllnt.com/packages/${NAME}`,
  license: "MIT",
  repository: { type: "git", url: `git+${REPO}.git` },
  bugs: { url: `${REPO}/issues` },
  funding: { type: "github", url: "https://github.com/sponsors/bntvllnt" },
  author: { name: "bntvllnt", url: "https://bntvllnt.com" },
};
for (const [field, value] of Object.entries(SHAPE)) {
  if (JSON.stringify(pkg[field]) !== JSON.stringify(value)) fail(`package.json ${field} must be ${JSON.stringify(value)}`);
}

// ── Backlinks ────────────────────────────────────────────────────────────────
const FOOTER = `---\n\nPart of [vllnt open source](https://oss.vllnt.com) · [Package page](https://oss.vllnt.com/packages/${NAME}) · [vllnt.com](https://vllnt.com) · Built by [bntvllnt](https://bntvllnt.com)\n`;
if (!README.endsWith(`\n\n${FOOTER}`)) fail('README must end with the vllnt footer ("---", then the "Part of [vllnt open source]..." line)');
const LINKS = [
  "",
  `- Docs and changelog: [oss.vllnt.com/packages/${NAME}](https://oss.vllnt.com/packages/${NAME}) · [release feed](https://oss.vllnt.com/packages/${NAME}/rss.xml)`,
  "- All @vllnt packages: [oss.vllnt.com](https://oss.vllnt.com) · [search packages and docs on index.vllnt.com](https://index.vllnt.com)",
  `- Source and issues: [GitHub](${REPO}) · [issues](${REPO}/issues) · [npm](https://www.npmjs.com/package/${pkg.name})`,
  "- Questions and updates: [Discord](https://bntvllnt.com/discord) · [X @bntvllnt](https://x.com/bntvllnt)",
  "- Company and author: [vllnt.com](https://vllnt.com) · [bntvllnt.com](https://bntvllnt.com) · [GitHub @bntvllnt](https://github.com/bntvllnt) · [LinkedIn](https://linkedin.com/in/bntvllnt)",
  "- Sponsor: [GitHub Sponsors](https://github.com/sponsors/bntvllnt)",
  "",
].join("\n");
if (section(README, "Links") !== LINKS) fail('README "## Links" must be exactly the vllnt Links list');
const ECOSYSTEM = [
  "## Ecosystem",
  "",
  `- [Package page](https://oss.vllnt.com/packages/${NAME})`,
  `- [Release feed](https://oss.vllnt.com/packages/${NAME}/rss.xml)`,
  "- [All @vllnt packages](https://oss.vllnt.com/llms.txt)",
  "- [Search vllnt packages and docs](https://index.vllnt.com)",
  "- [vllnt](https://vllnt.com/llms.txt)",
  "- [Author](https://bntvllnt.com)",
  "",
].join("\n");
if (!LLMS.endsWith(`\n\n${ECOSYSTEM}`)) fail("llms.txt must end with exactly the vllnt Ecosystem block");
if (LLMS.split("## Ecosystem").length !== 2) fail('llms.txt must have one "## Ecosystem" section');

// A link to another @vllnt package goes to its package page.
for (const file of ["README.md", "docs/API.md", "llms.txt", "CHANGELOG.md"]) {
  for (const [, label, url] of read(file).matchAll(/\[`?(@vllnt\/[a-z0-9-]+)`?\]\(([^)]+)\)/g)) {
    if (label === pkg.name) continue;
    const other = label.slice("@vllnt/".length);
    if (url !== `https://oss.vllnt.com/packages/${other}`) fail(`${file}: ${label} must link https://oss.vllnt.com/packages/${other}`);
  }
}

// Related packages: exactly the runtime dependencies plus any @vllnt package
// imported in src/ or example/. Each entry is `- [\`<name>\`](<url>) — <how>`.
const codeFiles = execFileSync("git", ["ls-files", "src", "example"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((f) => /\.[cm]?[jt]sx?$/.test(f));
const vllntUsed = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }).filter((n) => n.startsWith("@vllnt/")));
for (const file of codeFiles) {
  for (const [, used] of read(file).matchAll(/\b(?:from|import|require)\s*\(?\s*["'](@vllnt\/[a-z0-9-]+)/g)) vllntUsed.add(used);
}
vllntUsed.delete(pkg.name);
const expectedRelated = new Set([...Object.keys(pkg.dependencies ?? {}), ...vllntUsed]);
const related = section(README, "Related packages");
const listedRelated = new Set();
for (const line of related.split("\n").filter((l) => l.startsWith("- "))) {
  const match = /^- \[`(@[a-z0-9-]+\/[a-z0-9-]+)`\]\((https:\/\/[^)]+)\) — \S/.exec(line);
  if (!match) {
    fail(`README "## Related packages" entries must be "- [\`<name>\`](<url>) — <how they work together>": ${line}`);
    continue;
  }
  listedRelated.add(match[1]);
  if (!expectedRelated.has(match[1])) fail(`README "## Related packages" lists ${match[1]}, which is not a dependency or imported in code`);
}
for (const name of expectedRelated) {
  if (!listedRelated.has(name)) fail(`README "## Related packages" has no entry for ${name}`);
}
if (vllntUsed.size === 0 && !related.includes("No @vllnt package is used in code")) {
  fail('README "## Related packages" must say "No @vllnt package is used in code" when none is imported');
}

// ── Code blocks ──────────────────────────────────────────────────────────────
const LANGUAGES = new Set(["ts", "bash", "text"]);
function codeBlocks(markdown, file) {
  const blocks = [];
  const lines = markdown.split("\n");
  let heading = "";
  for (let i = 0; i < lines.length; i++) {
    if (/^## /.test(lines[i])) heading = lines[i].slice(3).trim();
    if (!lines[i].startsWith("```")) continue;
    const lang = lines[i].slice(3).trim();
    const end = lines.findIndex((l, j) => j > i && l.startsWith("```"));
    if (end === -1) {
      fail(`${file}:${i + 1} code block is not closed`);
      break;
    }
    blocks.push({ lang, code: lines.slice(i + 1, end).join("\n"), line: i + 1, file, heading });
    i = end;
  }
  return blocks;
}
const readmeBlocks = codeBlocks(README, "README.md");
const apiBlocks = codeBlocks(API, "docs/API.md");
for (const block of [...readmeBlocks, ...apiBlocks]) {
  if (!LANGUAGES.has(block.lang)) {
    fail(`${block.file}:${block.line} code block needs a language tag (ts, bash or text), has "${block.lang}"`);
  }
  if (/\.\.\.(?![\w$({[])/.test(block.code) || /(\/\/|\/\*|#).*\.\.\./.test(block.code) || block.code.includes("…")) {
    fail(`${block.file}:${block.line} code block has a "..." gap`);
  }
}

// ── Relative links and anchors ───────────────────────────────────────────────
const slug = (text) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
const anchorCache = new Map();
function anchors(file) {
  if (!anchorCache.has(file)) {
    const seen = new Map();
    const set = new Set();
    for (const h of headings(read(file))) {
      const base = slug(h.text);
      const count = seen.get(base) ?? 0;
      set.add(count === 0 ? base : `${base}-${count}`);
      seen.set(base, count + 1);
    }
    anchorCache.set(file, set);
  }
  return anchorCache.get(file);
}
for (const file of ["README.md", "docs/API.md", "llms.txt", "CHANGELOG.md"]) {
  const text = read(file).replace(/```[\s\S]*?```/g, "");
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    const [path, hash] = target.split("#");
    const dest = path ? posix.normalize(posix.join(posix.dirname(file), path)) : file;
    if (!existsSync(join(ROOT, dest))) fail(`${file}: link ${target} does not resolve`);
    else if (hash && dest.endsWith(".md") && !anchors(dest).has(hash)) fail(`${file}: link ${target} has no heading #${hash}`);
  }
}

// ── llms.txt carries the same facts ──────────────────────────────────────────
for (const needle of ["## When to use", "](./docs/API.md", "](./README.md#errors-and-fixes)"]) {
  if (!LLMS.includes(needle)) fail(`llms.txt must contain ${needle}`);
}

// ── Exports: TSDoc, README API table, docs/API.md ────────────────────────────
const ENTRIES = {
  [pkg.name]: "src/client/index.ts",
  [`${pkg.name}/presets`]: "src/client/presets.ts",
  [`${pkg.name}/tools`]: "src/client/tools.ts",
  [`${pkg.name}/test`]: "src/test.ts",
  [`${pkg.name}/convex.config`]: "src/component/convex.config.ts",
  [`${pkg.name}/_generated/component`]: "src/component/_generated/component.ts",
};
const GENERATED = /\/_generated\//;
const exportPaths = new Set(Object.keys(pkg.exports).map((sub) => (sub === "." ? pkg.name : `${pkg.name}/${sub.slice(2)}`).replace(/\.js$/, "")));
for (const entry of Object.keys(ENTRIES)) {
  if (!exportPaths.has(entry)) fail(`check-docs ENTRIES has ${entry}, which package.json exports does not`);
}
const program = ts.createProgram(
  Object.values(ENTRIES).map((f) => join(ROOT, f)),
  {
    strict: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    types: ["vite/client"],
    skipLibCheck: true,
    noEmit: true,
  },
);
const checker = program.getTypeChecker();
const apiSection = section(README, "API");
const apiRows = apiSection.split("\n").filter((l) => l.startsWith("|") && /\]\(\.\/docs\/API\.md#[^)]+\)/.test(l));
for (const path of exportPaths) {
  if (!apiRows.some((row) => row.includes(`\`${path}\``) || row.includes(`\`${path}.js\``))) {
    fail(`README "## API" table has no row for the import path ${path}`);
  }
}
const mentions = (text, name) => [`\`${name}\``, `\`${name}(`, `\`${name}<`, `\`${name}.`].some((n) => text.includes(n));
const hasDoc = (symbol) => ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim().length > 0;
function hasExportDoc(symbol) {
  if (hasDoc(symbol)) return true;
  return (symbol.declarations ?? []).some((decl) => ts.getJSDocCommentsAndTags(decl).length > 0);
}
let exportCount = 0;
for (const [entry, file] of Object.entries(ENTRIES)) {
  const source = program.getSourceFile(join(ROOT, file));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) {
    fail(`cannot read the exports of ${file}`);
    continue;
  }
  for (let symbol of checker.getExportsOfModule(moduleSymbol)) {
    exportCount++;
    const name = symbol.getName();
    const label = name === "default" ? `${entry} default export` : `${name} (${entry})`;
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    if (!GENERATED.test(file) && !hasExportDoc(symbol)) fail(`TSDoc summary missing: ${label}`);
    const row = apiRows.find((l) =>
      name === "default"
        ? l.includes(`\`${entry}\``) && /default export/.test(l)
        : mentions(l.split("|")[1] ?? "", name) && (entry === pkg.name || l.includes(`\`${entry}\``)),
    );
    if (!row) fail(`README "## API" table has no row (linking into docs/API.md) for ${label}`);
    if (name !== "default" && !mentions(API, name)) fail(`docs/API.md does not document ${label}`);
    if (name !== "Tickets" || entry !== pkg.name) continue;
    const ctor = symbol.members?.get("__constructor");
    if (!ctor || !hasDoc(ctor)) fail("TSDoc summary missing: Tickets constructor");
    for (const member of checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol))) {
      const decl = member.valueDeclaration;
      const modifiers = decl && ts.canHaveModifiers(decl) ? (ts.getModifiers(decl) ?? []) : [];
      if (modifiers.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) continue;
      const method = member.getName();
      exportCount++;
      if (!hasDoc(member)) fail(`TSDoc summary missing: Tickets.${method}`);
      const isMethod = decl && ts.isMethodDeclaration(decl);
      const token = isMethod ? `\`${method}(` : `\`tickets.${method}\``;
      if (!apiRows.some((l) => (l.split("|")[1] ?? "").includes(token))) fail(`README "## API" table has no row for Tickets.${method}`);
      if (isMethod ? !API.includes(`### ${method}(`) : !mentions(API, method)) {
        fail(`docs/API.md does not document Tickets.${method}${isMethod ? ` (no "### ${method}(" heading)` : ""}`);
      }
    }
  }
}

// ── Errors: every error code and refusal reason is in the tables ─────────────
function sourceFile(file) {
  return ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true);
}
const codes = [];
const shared = sourceFile("src/shared.ts");
ts.forEachChild(shared, function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText() === "ERROR_CODES") {
    const array = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
    for (const element of array.elements) codes.push(element.text);
  }
  ts.forEachChild(node, visit);
});
if (codes.length === 0) fail("cannot read ERROR_CODES from src/shared.ts");
const reasons = new Set();
ts.forEachChild(sourceFile("src/component/validators.ts"), function visit(node) {
  if (ts.isPropertyAssignment(node) && node.name.getText() === "reason") {
    (function literal(inner) {
      if (ts.isCallExpression(inner) && inner.expression.getText() === "v.literal" && ts.isStringLiteral(inner.arguments[0])) {
        reasons.add(inner.arguments[0].text);
      }
      ts.forEachChild(inner, literal);
    })(node.initializer);
  }
  ts.forEachChild(node, visit);
});
if (reasons.size === 0) fail("cannot read the refusal reasons from src/component/validators.ts");
const errorRows = section(README, "Errors and fixes")
  .split("\n")
  .filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l))
  .slice(1);
const documented = errorRows.flatMap((l) => [...(l.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]));
const known = new Set([...codes, ...[...reasons].map((r) => `reason: "${r}"`)]);
for (const code of codes) {
  if (!documented.includes(code)) fail(`README "## Errors and fixes" does not list the error code ${code}`);
  if (!mentions(API, code)) fail(`docs/API.md does not document the error code ${code}`);
}
for (const reason of reasons) {
  if (!documented.includes(`reason: "${reason}"`)) fail(`README "## Errors and fixes" does not list reason: "${reason}"`);
  if (!mentions(API, reason)) fail(`docs/API.md does not document the refusal reason ${reason}`);
}
for (const token of documented) {
  if (!known.has(token)) fail(`README "## Errors and fixes" lists ${token}, which is not an error code or a refusal reason`);
}

// ── Examples: README and docs/API.md TypeScript blocks type-check ────────────
// Against the built package (dist/, resolved through package.json "exports").
// The blocks form Convex apps the way `npx convex codegen` sees them. A block
// whose first line is `// convex/<path>.ts` is that file; any other block is a
// file of its own. App 1 is the README Quick start. App 2 is app 1 plus the
// rest of the README, where a block may replace a Quick start file. App 3 is
// app 2 plus docs/API.md, where a block may replace a README file. Each app
// gets a generated `_generated/{api,server,dataModel}.d.ts` built from its
// files and the mounts in its `convex/convex.config.ts`, and an empty
// `convex/schema.ts` when it has none.
rmSync(join(ROOT, "dist"), { recursive: true, force: true });
execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["--project", "tsconfig.build.json"], { cwd: ROOT, stdio: "inherit" });

const FILE_LINE = /^\/\/ (convex\/[\w/.-]+\.ts)$/;
function buildApp(index, base, blocks) {
  const files = new Map([...base].map(([path, entry]) => [path, { ...entry, inherited: true }]));
  blocks.forEach((block, i) => {
    const named = FILE_LINE.exec(block.code.split("\n")[0])?.[1];
    const path = named ?? `convex/docs_example_${block.file.replace(/\W/g, "_")}_${i}.ts`;
    if (files.has(path) && !files.get(path).inherited) {
      fail(`${block.file}:${block.line} repeats ${path}; give each file one block per document`);
    }
    files.set(path, { code: `${block.code}\n`, block, named: Boolean(named) });
  });
  return { index, files };
}
function generated(app) {
  const out = new Map();
  const modules = [...app.files.keys()].filter((path) => {
    const file = posix.basename(path);
    return (
      app.files.get(path).named &&
      !path.startsWith("convex/_generated/") &&
      !["convex.config.ts", "schema.ts"].includes(posix.relative("convex", path)) &&
      file.split(".").length === 2
    );
  });
  const config = app.files.get("convex/convex.config.ts")?.code;
  if (!config) fail(`docs app ${app.index} has no "// convex/convex.config.ts" block`);
  const mounts = [...(config ?? "").matchAll(/app\.use\(\s*\w+\s*(?:,\s*\{\s*name:\s*"([^"]+)"\s*\})?\s*\)/g)].map((m) => m[1] ?? "tickets");
  const keys = modules.map((path) => posix.relative("convex", path).replace(/\.ts$/, ""));
  out.set(
    "convex/_generated/api.d.ts",
    [
      'import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";',
      ...keys.map((key, i) => `import type * as m${i} from "../${key}.js";`),
      `declare const fullApi: ApiFromModules<{ ${keys.map((key, i) => `${JSON.stringify(key)}: typeof m${i};`).join(" ")} }>;`,
      'export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;',
      'export declare const internal: FilterApi<typeof fullApi, FunctionReference<any, "internal">>;',
      `export declare const components: { ${mounts
        .map((m) => `${JSON.stringify(m)}: import("${pkg.name}/_generated/component.js").ComponentApi<${JSON.stringify(m)}>;`)
        .join(" ")} };`,
    ].join("\n"),
  );
  out.set(
    "convex/_generated/dataModel.d.ts",
    [
      'import type { DataModelFromSchemaDefinition, DocumentByName, TableNamesInDataModel } from "convex/server";',
      'import type { GenericId } from "convex/values";',
      'import schema from "../schema.js";',
      "export type DataModel = DataModelFromSchemaDefinition<typeof schema>;",
      "export type TableNames = TableNamesInDataModel<DataModel>;",
      "export type Doc<T extends TableNames> = DocumentByName<DataModel, T>;",
      "export type Id<T extends TableNames> = GenericId<T>;",
    ].join("\n"),
  );
  out.set(
    "convex/_generated/server.d.ts",
    [
      'import type { ActionBuilder, GenericActionCtx, GenericMutationCtx, GenericQueryCtx, HttpActionBuilder, MutationBuilder, QueryBuilder } from "convex/server";',
      'import type { DataModel } from "./dataModel.js";',
      'export declare const query: QueryBuilder<DataModel, "public">;',
      'export declare const internalQuery: QueryBuilder<DataModel, "internal">;',
      'export declare const mutation: MutationBuilder<DataModel, "public">;',
      'export declare const internalMutation: MutationBuilder<DataModel, "internal">;',
      'export declare const action: ActionBuilder<DataModel, "public">;',
      'export declare const internalAction: ActionBuilder<DataModel, "internal">;',
      "export declare const httpAction: HttpActionBuilder;",
      "export type QueryCtx = GenericQueryCtx<DataModel>;",
      "export type MutationCtx = GenericMutationCtx<DataModel>;",
      "export type ActionCtx = GenericActionCtx<DataModel>;",
    ].join("\n"),
  );
  if (!app.files.has("convex/schema.ts")) {
    out.set("convex/schema.ts", 'import { defineSchema } from "convex/server";\nexport default defineSchema({});');
  }
  return out;
}
const appOne = buildApp(1, new Map(), readmeBlocks.filter((b) => b.lang === "ts" && b.heading === "Quick start"));
const appTwo = buildApp(2, appOne.files, readmeBlocks.filter((b) => b.lang === "ts" && b.heading !== "Quick start"));
const appThree = buildApp(3, appTwo.files, apiBlocks.filter((b) => b.lang === "ts"));
const COMPILER = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  types: ["vite/client"],
  isolatedModules: true,
  forceConsistentCasingInFileNames: true,
};
let exampleCount = 0;
for (const app of [appOne, appTwo, appThree]) {
  const dir = join(ROOT, `.docs-app-${app.index}`);
  const virtual = new Map();
  for (const [path, entry] of app.files) virtual.set(join(dir, path), entry.code);
  for (const [path, code] of generated(app)) virtual.set(join(dir, path), code);
  const host = ts.createCompilerHost(COMPILER);
  const { fileExists, readFile, getSourceFile, directoryExists } = host;
  host.fileExists = (f) => virtual.has(f) || fileExists.call(host, f);
  host.readFile = (f) => virtual.get(f) ?? readFile.call(host, f);
  host.directoryExists = (d) => d === dir || d.startsWith(`${dir}/`) || directoryExists.call(host, d);
  host.getSourceFile = (f, lang, ...rest) =>
    virtual.has(f) ? ts.createSourceFile(f, virtual.get(f), lang) : getSourceFile.call(host, f, lang, ...rest);
  const roots = [...virtual.keys()].filter((f) => f.endsWith(".ts"));
  const examples = ts.createProgram(roots, COMPILER, host);
  for (const diagnostic of ts.getPreEmitDiagnostics(examples)) {
    const file = diagnostic.file?.fileName ?? "";
    const entry = app.files.get(file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : "");
    const at = diagnostic.file && diagnostic.start !== undefined ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line : 0;
    const where = entry?.block ? `${entry.block.file}:${entry.block.line + 1 + at}` : `${file.replace(`${ROOT}/`, "")}:${at + 1}`;
    fail(`docs app ${app.index}: ${where}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
  }
  exampleCount += [...app.files.values()].filter((entry) => !entry.inherited).length;
}

// ── Tracked and shipped files: no forbidden domain; @see on the main entry ──
const FORBIDDEN_DOMAIN = ["vllnt", "ai"].join(".");
const forbidden = new RegExp(FORBIDDEN_DOMAIN.replace(".", "\\."), "i");
const packed = JSON.parse(execFileSync("pnpm", ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8" })).files.map((f) => f.path);
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
for (const file of new Set([...packed, ...tracked])) {
  if (!existsSync(join(ROOT, file))) continue;
  if (forbidden.test(readFileSync(join(ROOT, file), "utf8"))) fail(`${file} names ${FORBIDDEN_DOMAIN}; use the vllnt.com URL`);
}
const SEE = `@see https://oss.vllnt.com/packages/${NAME}`;
if (!read("dist/client/index.d.ts").includes(SEE)) fail(`dist/client/index.d.ts must carry "${SEE}" on the main export`);

if (errors.length > 0) {
  for (const message of errors) console.error(`FAIL docs: ${message}`);
  process.exit(1);
}
console.log(
  `OK    docs: ${REQUIRED.length + AFTER.length} README sections in order, ${readmeBlocks.length + apiBlocks.length} code blocks, ` +
    `${exampleCount} examples type-check, ${exportCount} exports and members documented, ${codes.length} error codes and ${reasons.size} reasons listed`,
);
