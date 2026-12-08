import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import process from "node:process";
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

/**
 * @typedef {{
 *   dependencies?: Record<string, string>,
 *   description?: unknown,
 *   exports: Record<string, unknown>,
 *   keywords?: unknown,
 *   name: string,
 *   peerDependencies?: Record<string, string>,
 * } & Record<string, unknown>} PackageJson
 * @typedef {{ level: number, line: number, text: string }} Heading
 * @typedef {{ code: string, file: string, heading: string, lang: string, line: number }} Block
 * @typedef {{ block?: Block, code: string, inherited?: boolean, named?: boolean }} AppFile
 * @typedef {{ files: Map<string, AppFile>, index: number }} App
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** @param {string} file path from the repository root */
const read = (file) => readFileSync(join(ROOT, file), "utf8");
/** @type {string[]} */
const errors = [];
/** @param {string} message what is wrong */
const fail = (message) => {
  errors.push(message);
};

const README = read("README.md");
const API = read("docs/API.md");
const LLMS = read("llms.txt");
const package_ = /** @type {PackageJson} */ (JSON.parse(read("package.json")));
const NAME = package_.name.replace(/^@[^/]+\//, "");
const REPO = `https://github.com/vllnt/${NAME}`;
const readmeLines = README.split("\n");

/**
 * @param {string} markdown document text
 * @returns {Heading[]} the headings outside code fences
 */
function headings(markdown) {
  /** @type {Heading[]} */
  const out = [];
  let fenced = false;
  markdown.split("\n").forEach((line, index) => {
    if (line.startsWith("```")) fenced = !fenced;
    const match = !fenced && /^(#{1,6}) (.+)$/.exec(line);
    if (match)
      out.push({
        level: (match[1] ?? "").length,
        line: index + 1,
        text: (match[2] ?? "").trim(),
      });
  });
  return out;
}

/**
 * @param {string} markdown document text
 * @param {string} name `##` heading text
 * @returns {string} the section body, or "" for a missing section
 */
function section(markdown, name) {
  const lines = markdown.split("\n");
  const start = lines.indexOf(`## ${name}`);
  if (start === -1) return "";
  const end = lines.findIndex(
    (l, index) => index > start && l.startsWith("## "),
  );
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
const AFTER = [
  "Testing",
  "Security",
  "Related packages",
  "Contributing",
  "Links",
  "License",
];

const readmeHeadings = headings(README);
if (readmeLines[0] !== `# ${package_.name}`)
  fail(`README line 1 must be "# ${package_.name}"`);
const h2 = readmeHeadings.filter((h) => h.level === 2).map((h) => h.text);
if (JSON.stringify(h2.slice(0, REQUIRED.length)) !== JSON.stringify(REQUIRED)) {
  fail(
    `README must start with sections ${REQUIRED.join(" > ")}; found ${h2.slice(0, REQUIRED.length).join(" > ")}`,
  );
}
if (JSON.stringify(h2.slice(REQUIRED.length)) !== JSON.stringify(AFTER)) {
  fail(
    `README must continue with exactly ${AFTER.join(" > ")}; found ${h2.slice(REQUIRED.length).join(" > ")}`,
  );
}

const agentsNote = section(README, "For coding agents")
  .trim()
  .split("\n")
  .filter(Boolean);
if (agentsNote.length === 0 || agentsNote.length > 3) {
  fail(`"For coding agents" must be 1 to 3 lines (has ${agentsNote.length})`);
}
const whenToUse = section(README, "When to use");
const useBullets = (whenToUse.match(/^- Use it when /gm) ?? []).length;
const avoidBullets = (whenToUse.match(/^- Do not use it /gm) ?? []).length;
if (useBullets < 2 || useBullets > 4)
  fail(
    `"When to use" needs 2 to 4 "- Use it when" bullets (has ${useBullets})`,
  );
if (avoidBullets < 1 || avoidBullets > 3)
  fail(
    `"When to use" needs 1 to 3 "- Do not use it" bullets (has ${avoidBullets})`,
  );

const INSTALL = new RegExp(
  `^(npm install|pnpm add|yarn add|bun add) .*${package_.name.replace("/", "\\/")}\\b`,
);
const installIndex = readmeLines.findIndex((l) => INSTALL.test(l));
if (installIndex === -1 || installIndex + 1 > 40) {
  fail(
    `the install command must be within README lines 1-40 (line ${installIndex + 1 || "none"})`,
  );
} else if (!LLMS.includes(readmeLines[installIndex] ?? "")) {
  fail(
    `llms.txt must give the README install command: ${readmeLines[installIndex] ?? ""}`,
  );
}
const quickStart = readmeHeadings.find(
  (h) => h.text === "Quick start" && h.level === 2,
);
const firstExample = quickStart
  ? readmeLines.findIndex(
      (l, index) => index >= quickStart.line && l.startsWith("```ts"),
    ) + 1
  : 0;
if (!firstExample || firstExample > 40) {
  fail(
    `the first Quick start example must start within README lines 1-40 (line ${firstExample || "none"})`,
  );
}
const badge =
  readmeLines.findIndex((l) =>
    /!\[[^\]]*\]\((https:\/\/img\.shields\.io\/|[^)]*badge\.svg)/.test(l),
  ) + 1;
const apiHeading = readmeHeadings.find(
  (h) => h.text === "API" && h.level === 2,
);
if (badge && apiHeading && badge < apiHeading.line)
  fail(`badges must sit below the Quick start (line ${badge})`);

// ── package.json metadata and the one description ───────────────────────────
const description = package_.description;
if (
  typeof description !== "string" ||
  description.length > 160 ||
  !description.endsWith(".") ||
  description.includes(". ") ||
  !description.includes("Convex")
) {
  fail(
    'package.json description must be one sentence (ends with ".", no ". " inside) of at most 160 characters that names Convex',
  );
}
if (
  !Array.isArray(package_.keywords) ||
  package_.keywords.length < 8 ||
  package_.keywords.length > 12
) {
  fail("package.json keywords must have 8 to 12 entries");
}
const intro = readmeLines.slice(1).find((l) => l.trim() !== "");
if (intro !== description)
  fail(
    "the first line after the README title must be the package.json description",
  );
const llmsLines = LLMS.split("\n");
const llmsTitle = llmsLines.findIndex((l) => l.startsWith("# "));
if (llmsLines[llmsTitle] !== `# ${package_.name}`)
  fail(`llms.txt must start with "# ${package_.name}"`);
const summary = llmsLines.slice(llmsTitle + 1).find((l) => l.trim() !== "");
if (summary !== `> ${String(description)}`) {
  fail(
    'llms.txt "> " summary must be the first line after the title and equal the package.json description',
  );
}
const SHAPE = {
  author: { name: "bntvllnt", url: "https://bntvllnt.com" },
  bugs: { url: `${REPO}/issues` },
  funding: { type: "github", url: "https://github.com/sponsors/bntvllnt" },
  homepage: `https://oss.vllnt.com/packages/${NAME}`,
  license: "MIT",
  repository: { type: "git", url: `git+${REPO}.git` },
};
Object.entries(SHAPE).forEach(([field, value]) => {
  if (JSON.stringify(package_[field]) !== JSON.stringify(value))
    fail(`package.json ${field} must be ${JSON.stringify(value)}`);
});

// ── Backlinks ────────────────────────────────────────────────────────────────
const FOOTER = `---\n\nPart of [vllnt open source](https://oss.vllnt.com) · [Package page](https://oss.vllnt.com/packages/${NAME}) · [vllnt.com](https://vllnt.com) · Built by [bntvllnt](https://bntvllnt.com)\n`;
if (!README.endsWith(`\n\n${FOOTER}`))
  fail(
    'README must end with the vllnt footer ("---", then the "Part of [vllnt open source]..." line)',
  );
const LINKS = [
  "",
  `- Docs and changelog: [oss.vllnt.com/packages/${NAME}](https://oss.vllnt.com/packages/${NAME}) · [release feed](https://oss.vllnt.com/packages/${NAME}/rss.xml)`,
  "- All @vllnt packages: [oss.vllnt.com](https://oss.vllnt.com) · [search packages and docs on index.vllnt.com](https://index.vllnt.com)",
  `- Source and issues: [GitHub](${REPO}) · [issues](${REPO}/issues) · [npm](https://www.npmjs.com/package/${package_.name})`,
  "- Questions and updates: [Discord](https://bntvllnt.com/discord) · [X @bntvllnt](https://x.com/bntvllnt)",
  "- Company and author: [vllnt.com](https://vllnt.com) · [bntvllnt.com](https://bntvllnt.com) · [GitHub @bntvllnt](https://github.com/bntvllnt) · [LinkedIn](https://linkedin.com/in/bntvllnt)",
  "- Sponsor: [GitHub Sponsors](https://github.com/sponsors/bntvllnt)",
  "",
].join("\n");
if (section(README, "Links") !== LINKS)
  fail('README "## Links" must be exactly the vllnt Links list');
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
if (!LLMS.endsWith(`\n\n${ECOSYSTEM}`))
  fail("llms.txt must end with exactly the vllnt Ecosystem block");
if (LLMS.split("## Ecosystem").length !== 2)
  fail('llms.txt must have one "## Ecosystem" section');

// A link to another @vllnt package goes to its package page.
const LINKED_DOCS = ["README.md", "docs/API.md", "llms.txt", "CHANGELOG.md"];
LINKED_DOCS.forEach((file) => {
  [...read(file).matchAll(/\[`?(@vllnt\/[a-z0-9-]+)`?\]\(([^)]+)\)/g)].forEach(
    ([, label = "", url]) => {
      if (label === package_.name) return;
      const other = label.slice("@vllnt/".length);
      if (url !== `https://oss.vllnt.com/packages/${other}`)
        fail(
          `${file}: ${label} must link https://oss.vllnt.com/packages/${other}`,
        );
    },
  );
});

// Related packages: the runtime dependencies plus any @vllnt package
// imported in src/ or example/. Each entry is `- [\`<name>\`](<url>) — <how>`.
const codeFiles = execFileSync("git", ["ls-files", "src", "example"], {
  cwd: ROOT,
  encoding: "utf8",
})
  .split("\n")
  .filter((f) => /\.[cm]?[jt]sx?$/.test(f));
const vllntUsed = new Set(
  Object.keys({
    ...package_.dependencies,
    ...package_.peerDependencies,
  }).filter((n) => n.startsWith("@vllnt/")),
);
codeFiles.forEach((file) => {
  [
    ...read(file).matchAll(
      /\b(?:from|import|require)\s*\(?\s*["'](@vllnt\/[a-z0-9-]+)/g,
    ),
  ].forEach(([, used = ""]) => vllntUsed.add(used));
});
vllntUsed.delete(package_.name);
const expectedRelated = new Set([
  ...Object.keys(package_.dependencies ?? {}),
  ...vllntUsed,
]);
const related = section(README, "Related packages");
/** @type {Set<string>} */
const listedRelated = new Set();
related
  .split("\n")
  .filter((l) => l.startsWith("- "))
  .forEach((line) => {
    const listed =
      /^- \[`(@[a-z0-9-]+\/[a-z0-9-]+)`\]\((https:\/\/[^)]+)\) — \S/.exec(
        line,
      )?.[1];
    if (listed === undefined) {
      fail(
        `README "## Related packages" entries must be "- [\`<name>\`](<url>) — <how they work together>": ${line}`,
      );
      return;
    }
    listedRelated.add(listed);
    if (!expectedRelated.has(listed))
      fail(
        `README "## Related packages" lists ${listed}, which is not a dependency or imported in code`,
      );
  });
expectedRelated.forEach((name) => {
  if (!listedRelated.has(name))
    fail(`README "## Related packages" has no entry for ${name}`);
});
if (
  vllntUsed.size === 0 &&
  !related.includes("No @vllnt package is used in code")
) {
  fail(
    'README "## Related packages" must say "No @vllnt package is used in code" when none is imported',
  );
}

// ── Code blocks ──────────────────────────────────────────────────────────────
const LANGUAGES = new Set(["ts", "bash", "text"]);
/**
 * @param {string} markdown document text
 * @param {string} file path, for messages
 * @returns {Block[]} the fenced code blocks, with the `##` section each sits in
 */
function codeBlocks(markdown, file) {
  /** @type {Block[]} */
  const blocks = [];
  /** @type {{ heading: string, lang: string, line: number, lines: string[] } | undefined} */
  let open;
  let heading = "";
  markdown.split("\n").forEach((line, index) => {
    if (open) {
      if (line.startsWith("```")) {
        blocks.push({
          code: open.lines.join("\n"),
          file,
          heading: open.heading,
          lang: open.lang,
          line: open.line,
        });
        open = undefined;
      } else open.lines.push(line);
      return;
    }
    if (line.startsWith("## ")) heading = line.slice(3).trim();
    if (!line.startsWith("```")) return;
    open = { heading, lang: line.slice(3).trim(), line: index + 1, lines: [] };
  });
  if (open) fail(`${file}:${String(open.line)} code block is not closed`);
  return blocks;
}
const readmeBlocks = codeBlocks(README, "README.md");
const apiBlocks = codeBlocks(API, "docs/API.md");
[...readmeBlocks, ...apiBlocks].forEach((block) => {
  if (!LANGUAGES.has(block.lang)) {
    fail(
      `${block.file}:${block.line} code block needs a language tag (ts, bash or text), has "${block.lang}"`,
    );
  }
  if (
    /\.\.\.(?![\w$({[])/.test(block.code) ||
    /(\/\/|\/\*|#).*\.\.\./.test(block.code) ||
    block.code.includes("…")
  ) {
    fail(`${block.file}:${block.line} code block has a "..." gap`);
  }
});

// ── Relative links and anchors ───────────────────────────────────────────────
/** @param {string} text heading text */
const slug = (text) =>
  text
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N} _-]/gu, "")
    .replaceAll(" ", "-");
/** @type {Map<string, Set<string>>} */
const anchorCache = new Map();
/**
 * @param {string} file Markdown file
 * @returns {Set<string>} the GitHub anchors of its headings
 */
function anchors(file) {
  const cached = anchorCache.get(file);
  if (cached) return cached;
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {Set<string>} */
  const set = new Set();
  headings(read(file)).forEach((h) => {
    const base = slug(h.text);
    const count = seen.get(base) ?? 0;
    set.add(count === 0 ? base : `${base}-${String(count)}`);
    seen.set(base, count + 1);
  });
  anchorCache.set(file, set);
  return set;
}
LINKED_DOCS.forEach((file) => {
  const text = read(file).replaceAll(/```[\s\S]*?```/g, "");
  [...text.matchAll(/\]\(([^)\s]+)\)/g)].forEach(([, target = ""]) => {
    if (/^[a-z]+:/i.test(target)) return;
    const [path, hash] = target.split("#");
    const destination = path
      ? posix.normalize(posix.join(posix.dirname(file), path))
      : file;
    if (!existsSync(join(ROOT, destination)))
      fail(`${file}: link ${target} does not resolve`);
    else if (
      hash &&
      destination.endsWith(".md") &&
      !anchors(destination).has(hash)
    )
      fail(`${file}: link ${target} has no heading #${hash}`);
  });
});

// ── llms.txt carries the same facts ──────────────────────────────────────────
[
  "## When to use",
  "](./docs/API.md",
  "](./README.md#errors-and-fixes)",
].forEach((needle) => {
  if (!LLMS.includes(needle)) fail(`llms.txt must contain ${needle}`);
});

// ── Exports: TSDoc, README API table, docs/API.md ────────────────────────────
const ENTRIES = {
  [`${package_.name}/_generated/component`]:
    "src/component/_generated/component.ts",
  [`${package_.name}/convex.config`]: "src/component/convex.config.ts",
  [`${package_.name}/presets`]: "src/client/presets.ts",
  [`${package_.name}/test`]: "src/test.ts",
  [`${package_.name}/tools`]: "src/client/tools.ts",
  [package_.name]: "src/client/index.ts",
};
const exportPaths = new Set(
  Object.keys(package_.exports).map((sub) =>
    (sub === "." ? package_.name : `${package_.name}/${sub.slice(2)}`).replace(
      /\.js$/,
      "",
    ),
  ),
);
Object.keys(ENTRIES).forEach((entry) => {
  if (!exportPaths.has(entry))
    fail(
      `check-documentation ENTRIES has ${entry}, which package.json exports does not`,
    );
});
const program = ts.createProgram(
  Object.values(ENTRIES).map((f) => join(ROOT, f)),
  {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    types: ["vite/client"],
  },
);
const checker = program.getTypeChecker();
const apiSection = section(README, "API");
const apiRows = apiSection
  .split("\n")
  .filter((l) => l.startsWith("|") && /\]\(\.\/docs\/API\.md#[^)]+\)/.test(l));
exportPaths.forEach((path) => {
  if (
    !apiRows.some(
      (row) => row.includes(`\`${path}\``) || row.includes(`\`${path}.js\``),
    )
  ) {
    fail(`README "## API" table has no row for the import path ${path}`);
  }
});
/**
 * @param {string} text document text
 * @param {string} name exported name
 */
const mentions = (text, name) =>
  [`\`${name}\``, `\`${name}(`, `\`${name}<`, `\`${name}.`].some((n) =>
    text.includes(n),
  );
/** @param {ts.Symbol} symbol declaration to read */
const hasDocument = (symbol) =>
  ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim()
    .length > 0;
/** @param {ts.Symbol} symbol exported declaration */
function hasExportDocument(symbol) {
  if (hasDocument(symbol)) return true;
  return (symbol.declarations ?? []).some(
    (decl) => ts.getJSDocCommentsAndTags(decl).length > 0,
  );
}
let exportCount = 0;

/** @param {ts.Symbol} member a property or method of the `Tickets` class */
function checkTicketsMember(member) {
  const decl = member.valueDeclaration;
  const modifiers =
    decl && ts.canHaveModifiers(decl) ? (ts.getModifiers(decl) ?? []) : [];
  if (modifiers.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) return;
  const method = member.getName();
  exportCount++;
  if (!hasDocument(member)) fail(`TSDoc summary missing: Tickets.${method}`);
  const isMethod = decl !== undefined && ts.isMethodDeclaration(decl);
  const token = isMethod ? `\`${method}(` : `\`tickets.${method}\``;
  if (!apiRows.some((l) => (l.split("|")[1] ?? "").includes(token)))
    fail(`README "## API" table has no row for Tickets.${method}`);
  if (isMethod ? !API.includes(`### ${method}(`) : !mentions(API, method)) {
    fail(
      `docs/API.md does not document Tickets.${method}${isMethod ? ` (no "### ${method}(" heading)` : ""}`,
    );
  }
}

/** @param {ts.Symbol} symbol the `Tickets` class */
function checkTicketsClass(symbol) {
  const ctor = symbol.members?.get(ts.InternalSymbolName.Constructor);
  if (!ctor || !hasDocument(ctor))
    fail("TSDoc summary missing: Tickets constructor");
  checker
    .getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol))
    .forEach(checkTicketsMember);
}

/**
 * @param {string} entry import path
 * @param {string} file source file of the entry
 * @param {ts.Symbol} exported one export of the entry
 */
function checkExport(entry, file, exported) {
  exportCount++;
  const name = exported.getName();
  const label =
    name === "default" ? `${entry} default export` : `${name} (${entry})`;
  const symbol =
    exported.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(exported)
      : exported;
  if (!file.includes("/_generated/") && !hasExportDocument(symbol))
    fail(`TSDoc summary missing: ${label}`);
  const hasRow = apiRows.some((l) =>
    name === "default"
      ? l.includes(`\`${entry}\``) && l.includes("default export")
      : mentions(l.split("|")[1] ?? "", name) &&
        (entry === package_.name || l.includes(`\`${entry}\``)),
  );
  if (!hasRow)
    fail(
      `README "## API" table has no row (linking into docs/API.md) for ${label}`,
    );
  if (name !== "default" && !mentions(API, name))
    fail(`docs/API.md does not document ${label}`);
  if (name === "Tickets" && entry === package_.name) checkTicketsClass(symbol);
}

Object.entries(ENTRIES).forEach(([entry, file]) => {
  const source = program.getSourceFile(join(ROOT, file));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) {
    fail(`cannot read the exports of ${file}`);
    return;
  }
  checker.getExportsOfModule(moduleSymbol).forEach((exported) => {
    checkExport(entry, file, exported);
  });
});

// ── Errors: every error code and refusal reason is in the tables ─────────────
/** @param {string} file path from the repository root */
function sourceFile(file) {
  return ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true);
}
/** @type {string[]} */
const codes = [];
/** @param {ts.Node} node a node of src/shared.ts */
function collectCodes(node) {
  if (
    ts.isVariableDeclaration(node) &&
    node.name.getText() === "ERROR_CODES" &&
    node.initializer
  ) {
    const array = ts.isAsExpression(node.initializer)
      ? node.initializer.expression
      : node.initializer;
    if (ts.isArrayLiteralExpression(array))
      array.elements.forEach((element) => {
        if (ts.isStringLiteral(element)) codes.push(element.text);
      });
  }
  ts.forEachChild(node, collectCodes);
}
collectCodes(sourceFile("src/shared.ts"));
if (codes.length === 0) fail("cannot read ERROR_CODES from src/shared.ts");
/** @type {Set<string>} */
const reasons = new Set();
/** @param {ts.Node} node a node inside a `reason` validator */
function collectLiterals(node) {
  if (ts.isCallExpression(node) && node.expression.getText() === "v.literal") {
    const [first] = node.arguments;
    if (first && ts.isStringLiteral(first)) reasons.add(first.text);
  }
  ts.forEachChild(node, collectLiterals);
}
/** @param {ts.Node} node a node of src/component/validators.ts */
function collectReasons(node) {
  if (ts.isPropertyAssignment(node) && node.name.getText() === "reason")
    collectLiterals(node.initializer);
  ts.forEachChild(node, collectReasons);
}
collectReasons(sourceFile("src/component/validators.ts"));
if (reasons.size === 0)
  fail("cannot read the refusal reasons from src/component/validators.ts");
const errorRows = section(README, "Errors and fixes")
  .split("\n")
  .filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l))
  .slice(1);
const documented = errorRows.flatMap((l) =>
  [...(l.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""),
);
const known = new Set([...codes, ...[...reasons].map((r) => `reason: "${r}"`)]);
codes.forEach((code) => {
  if (!documented.includes(code))
    fail(`README "## Errors and fixes" does not list the error code ${code}`);
  if (!mentions(API, code))
    fail(`docs/API.md does not document the error code ${code}`);
});
reasons.forEach((reason) => {
  if (!documented.includes(`reason: "${reason}"`))
    fail(`README "## Errors and fixes" does not list reason: "${reason}"`);
  if (!mentions(API, reason))
    fail(`docs/API.md does not document the refusal reason ${reason}`);
});
documented.forEach((token) => {
  if (!known.has(token))
    fail(
      `README "## Errors and fixes" lists ${token}, which is not an error code or a refusal reason`,
    );
});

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
rmSync(join(ROOT, "dist"), { force: true, recursive: true });
execFileSync(
  join(ROOT, "node_modules/.bin/tsc"),
  ["--project", "tsconfig.build.json"],
  { cwd: ROOT, stdio: "inherit" },
);

const FILE_LINE = /^\/\/ (convex\/[\w/.-]+\.ts)$/;
/**
 * @param {number} index app number, for messages
 * @param {Map<string, AppFile>} base files of the previous app
 * @param {Block[]} blocks code blocks this app adds
 * @returns {App} the app's files
 */
function buildApp(index, base, blocks) {
  /** @type {Map<string, AppFile>} */
  const files = new Map(
    [...base].map(([path, entry]) => [path, { ...entry, inherited: true }]),
  );
  blocks.forEach((block, index_) => {
    const named = FILE_LINE.exec(block.code.split("\n")[0] ?? "")?.[1];
    const path =
      named ??
      `convex/docs_example_${block.file.replaceAll(/\W/g, "_")}_${String(index_)}.ts`;
    const existing = files.get(path);
    if (existing && !existing.inherited) {
      fail(
        `${block.file}:${String(block.line)} repeats ${path}; give each file one block per document`,
      );
    }
    files.set(path, { block, code: `${block.code}\n`, named: Boolean(named) });
  });
  return { files, index };
}
/**
 * @param {App} app docs app
 * @returns {string[]} the module keys of its named Convex function files
 */
function moduleKeys(app) {
  return [...app.files]
    .filter(([path, entry]) => {
      const file = posix.basename(path);
      return (
        entry.named === true &&
        !path.startsWith("convex/_generated/") &&
        !["convex.config.ts", "schema.ts"].includes(
          posix.relative("convex", path),
        ) &&
        file.split(".").length === 2
      );
    })
    .map(([path]) => posix.relative("convex", path).replace(/\.ts$/, ""));
}
/**
 * @param {App} app docs app
 * @returns {string[]} the component names its `convex/convex.config.ts` mounts
 */
function componentMounts(app) {
  const config = app.files.get("convex/convex.config.ts")?.code;
  if (!config)
    fail(
      `docs app ${String(app.index)} has no "// convex/convex.config.ts" block`,
    );
  return [
    ...(config ?? "").matchAll(
      /app\.use\(\s*\w+\s*(?:,\s*\{\s*name:\s*"([^"]+)"\s*\})?\s*\)/g,
    ),
  ].map((m) => m[1] ?? "tickets");
}
/**
 * @param {string[]} keys module keys
 * @param {string[]} mounts component names
 * @returns {string} `convex/_generated/api.d.ts`
 */
function apiDts(keys, mounts) {
  return [
    'import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";',
    ...keys.map(
      (key, index) => `import type * as m${String(index)} from "../${key}.js";`,
    ),
    `declare const fullApi: ApiFromModules<{ ${keys.map((key, index) => `${JSON.stringify(key)}: typeof m${String(index)};`).join(" ")} }>;`,
    'export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;',
    'export declare const internal: FilterApi<typeof fullApi, FunctionReference<any, "internal">>;',
    `export declare const components: { ${mounts
      .map(
        (m) =>
          `${JSON.stringify(m)}: import("${package_.name}/_generated/component.js").ComponentApi<${JSON.stringify(m)}>;`,
      )
      .join(" ")} };`,
  ].join("\n");
}
const DATA_MODEL_DTS = [
  'import type { DataModelFromSchemaDefinition, DocumentByName, TableNamesInDataModel } from "convex/server";',
  'import type { GenericId } from "convex/values";',
  'import schema from "../schema.js";',
  "export type DataModel = DataModelFromSchemaDefinition<typeof schema>;",
  "export type TableNames = TableNamesInDataModel<DataModel>;",
  "export type Doc<T extends TableNames> = DocumentByName<DataModel, T>;",
  "export type Id<T extends TableNames> = GenericId<T>;",
].join("\n");
const SERVER_DTS = [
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
].join("\n");
/**
 * @param {App} app docs app
 * @returns {Map<string, string>} the `_generated` files, and an empty schema when the app has none
 */
function generated(app) {
  const out = new Map([
    [
      "convex/_generated/api.d.ts",
      apiDts(moduleKeys(app), componentMounts(app)),
    ],
    ["convex/_generated/dataModel.d.ts", DATA_MODEL_DTS],
    ["convex/_generated/server.d.ts", SERVER_DTS],
  ]);
  if (!app.files.has("convex/schema.ts")) {
    out.set(
      "convex/schema.ts",
      'import { defineSchema } from "convex/server";\nexport default defineSchema({});',
    );
  }
  return out;
}
const appOne = buildApp(
  1,
  new Map(),
  readmeBlocks.filter((b) => b.lang === "ts" && b.heading === "Quick start"),
);
const appTwo = buildApp(
  2,
  appOne.files,
  readmeBlocks.filter((b) => b.lang === "ts" && b.heading !== "Quick start"),
);
const appThree = buildApp(
  3,
  appTwo.files,
  apiBlocks.filter((b) => b.lang === "ts"),
);
const COMPILER = {
  forceConsistentCasingInFileNames: true,
  isolatedModules: true,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
  target: ts.ScriptTarget.ESNext,
  types: ["vite/client"],
};
/**
 * @param {string} directory virtual root of the app
 * @param {Map<string, string>} virtual file contents by absolute path
 * @returns {ts.CompilerHost} a host that reads the virtual files first
 */
function virtualHost(directory, virtual) {
  const host = ts.createCompilerHost(COMPILER);
  const { directoryExists, fileExists, getSourceFile, readFile } = host;
  host.fileExists = (f) => virtual.has(f) || fileExists.call(host, f);
  host.readFile = (f) => virtual.get(f) ?? readFile.call(host, f);
  host.directoryExists = (d) =>
    d === directory ||
    d.startsWith(`${directory}/`) ||
    (directoryExists?.call(host, d) ?? false);
  host.getSourceFile = (f, lang, ...rest) => {
    const code = virtual.get(f);
    return code === undefined
      ? getSourceFile.call(host, f, lang, ...rest)
      : ts.createSourceFile(f, code, lang);
  };
  return host;
}
/**
 * @param {App} app docs app
 * @param {string} directory virtual root of the app
 * @param {ts.Diagnostic} diagnostic a type error
 */
function reportDiagnostic(app, directory, diagnostic) {
  const file = diagnostic.file?.fileName ?? "";
  const entry = app.files.get(
    file.startsWith(`${directory}/`) ? file.slice(directory.length + 1) : "",
  );
  const at =
    diagnostic.file && diagnostic.start !== undefined
      ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line
      : 0;
  const where = entry?.block
    ? `${entry.block.file}:${String(entry.block.line + 1 + at)}`
    : `${file.replace(`${ROOT}/`, "")}:${String(at + 1)}`;
  fail(
    `docs app ${String(app.index)}: ${where}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
  );
}
/**
 * Type-check one docs app.
 *
 * @param {App} app docs app
 * @returns {number} the number of examples the app adds
 */
function checkApp(app) {
  const directory = join(ROOT, `.docs-app-${String(app.index)}`);
  /** @type {Map<string, string>} */
  const virtual = new Map();
  app.files.forEach((entry, path) =>
    virtual.set(join(directory, path), entry.code),
  );
  generated(app).forEach((code, path) =>
    virtual.set(join(directory, path), code),
  );
  const roots = [...virtual.keys()].filter((f) => f.endsWith(".ts"));
  const examples = ts.createProgram(
    roots,
    COMPILER,
    virtualHost(directory, virtual),
  );
  ts.getPreEmitDiagnostics(examples).forEach((diagnostic) => {
    reportDiagnostic(app, directory, diagnostic);
  });
  return [...app.files.values()].filter((entry) => !entry.inherited).length;
}
const exampleCount = [appOne, appTwo, appThree]
  .map((app) => checkApp(app))
  .reduce((sum, count) => sum + count, 0);

// ── Tracked and shipped files: no forbidden domain; @see on the main entry ──
const FORBIDDEN_DOMAIN = ["vllnt", "ai"].join(".");
const forbidden = new RegExp(FORBIDDEN_DOMAIN.replace(".", "\\."), "i");
/** @type {{ files: { path: string }[] }} */
const packResult = JSON.parse(
  execFileSync("pnpm", ["pack", "--dry-run", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
  }),
);
const packed = packResult.files.map((f) => f.path);
const tracked = execFileSync("git", ["ls-files"], {
  cwd: ROOT,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);
new Set([...packed, ...tracked]).forEach((file) => {
  if (!existsSync(join(ROOT, file))) return;
  if (forbidden.test(readFileSync(join(ROOT, file), "utf8")))
    fail(`${file} names ${FORBIDDEN_DOMAIN}; use the vllnt.com URL`);
});
const SEE = `@see https://oss.vllnt.com/packages/${NAME}`;
if (!read("dist/client/index.d.ts").includes(SEE))
  fail(`dist/client/index.d.ts must carry "${SEE}" on the main export`);

if (errors.length > 0) {
  errors.forEach((message) => {
    console.error(`FAIL docs: ${message}`);
  });
  process.exitCode = 1;
} else
  console.info(
    `OK    docs: ${REQUIRED.length + AFTER.length} README sections in order, ${readmeBlocks.length + apiBlocks.length} code blocks, ` +
      `${exampleCount} examples type-check, ${exportCount} exports and members documented, ${codes.length} error codes and ${reasons.size} reasons listed`,
  );
