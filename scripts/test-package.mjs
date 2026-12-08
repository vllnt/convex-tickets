import { execFileSync } from "node:child_process";
import console from "node:console";
import { readFileSync } from "node:fs";
import process from "node:process";

// Fail when the npm tarball misses a file consumers and coding agents read from
// node_modules, ships a contributor-only file, or llms.txt links a shipped file
// by URL instead of a path inside the tarball. Needs no build; dist/ contents
// are checked by check-package-contents.sh in the publish jobs.
const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "llms.txt",
  "docs/API.md",
  "src/client/index.ts",
  "src/test.ts",
];
const FORBIDDEN = [
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
  /^docs\/(?!API\.md$)/,
  /^specs\//,
  /^scripts\//,
  /^example\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
];
const REPO_BLOB =
  /^https:\/\/github\.com\/vllnt\/convex-tickets\/blob\/[^/]+\/(.+)$/;

const output = execFileSync("pnpm", ["pack", "--dry-run", "--json"], {
  encoding: "utf8",
});
/** @type {{ files: { path: string }[] }} */
const packResult = JSON.parse(output);
const packed = new Set(packResult.files.map((file) => file.path));

/** @type {string[]} */
const errors = [];
REQUIRED.forEach((path) => {
  if (!packed.has(path)) errors.push(`missing from tarball: ${path}`);
});
packed.forEach((path) => {
  if (FORBIDDEN.some((pattern) => pattern.test(path)))
    errors.push(`must not ship: ${path}`);
});
[...readFileSync("llms.txt", "utf8").matchAll(/\]\(([^)\s]+)\)/g)].forEach(
  ([, target = ""]) => {
    const shipped = REPO_BLOB.exec(target)?.[1];
    if (shipped !== undefined && packed.has(shipped)) {
      errors.push(
        `llms.txt: ${target} ships in the tarball; link ./${shipped}`,
      );
    }
    if (/^[a-z]+:/i.test(target) || target.startsWith("#")) return;
    const path = (target.split("#")[0] ?? "").replace(/^\.\//, "");
    if (!packed.has(path))
      errors.push(`llms.txt: ${target} is not in the tarball`);
  },
);

if (errors.length > 0) {
  errors.forEach((error) => {
    console.error(`FAIL ${error}`);
  });
  process.exitCode = 1;
} else
  console.info(
    `OK    package: ${packed.size} files, required docs present, llms.txt links resolve`,
  );
