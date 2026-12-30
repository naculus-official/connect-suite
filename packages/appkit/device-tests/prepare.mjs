#!/usr/bin/env node
/**
 * Copies this app out of the workspace and installs it next to the packed
 * `@naculus/*` packages, so it runs what npm users would get.
 *
 *   pnpm build && node packages/appkit/device-tests/prepare.mjs <empty dir>
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const target = process.argv[2] && resolve(process.argv[2]);
if (!target || (existsSync(target) && readdirSync(target).length > 0)) {
  console.error("Give a new or empty directory outside the repository.");
  process.exit(1);
}

// Include every @naculus/* dependency of these: before a release, npm does not
// have the version they ask for.
const PACKAGES = [
  "packages/lib/packages/core",
  "packages/lib/packages/wallet-engine",
  "packages/lib/packages/connector-walletconnect",
  "packages/lib/packages/payments-x402",
  "packages/appkit/packages/core",
  "packages/appkit/packages/native",
];
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });

const tarballs = join(target, "tarballs");
mkdirSync(tarballs, { recursive: true });
for (const path of PACKAGES) {
  run("pnpm", ["pack", "--pack-destination", tarballs], join(root, path));
}
for (const file of [
  "package.json",
  "package-lock.json",
  "app.json",
  "index.js",
]) {
  cpSync(join(here, file), join(target, file));
}
run("npm", ["ci", "--no-audit", "--no-fund"], target);
// Not in the lockfile: the hashes change with every build.
run(
  "npm",
  [
    "install",
    "--no-save",
    "--no-package-lock",
    "--no-audit",
    "--no-fund",
    "--legacy-peer-deps",
    ...readdirSync(tarballs).map((file) => `./tarballs/${file}`),
  ],
  target,
);
console.log(`Ready in ${target}`);
