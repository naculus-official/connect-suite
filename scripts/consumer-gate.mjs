#!/usr/bin/env node
/**
 * Clean consumer gate.
 *
 * `dependency-matrix.mjs` answers "does each package install alone and import".
 * This gate answers "can an application compile, bundle and load everything the
 * packages export", from the packed tarballs and with a pinned lockfile, so two
 * runs on the same commit see the same third-party code. Nothing is published
 * and nothing under @naculus/* comes from the registry.
 *
 * For each lane in scripts/consumer-gate/lanes (one set of third-party
 * versions each):
 *
 *   lock     - `npm ci --ignore-scripts` from the committed package-lock.json.
 *              A tarball whose third-party dependencies differ from the lock
 *              fails until the lock is refreshed.
 *   exports  - every `exports` target exists; every subpath loads through
 *              `import`, and through `require` when it declares that condition.
 *   types    - every typed subpath compiles as ESM and CommonJS (nodenext) and
 *              with bundler resolution, and does not resolve to `any`.
 *   build    - every subpath bundles for the browser with esbuild.
 *   zod      - an application's own schemas work on SDK values with the lane's
 *              Zod major, and everything still loads with Zod removed.
 *
 *   node scripts/consumer-gate.mjs                 # all lanes
 *   node scripts/consumer-gate.mjs --lane=floor    # one lane
 *   node scripts/consumer-gate.mjs --update-lock   # refresh the lockfiles
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandExports, lockProblems, pinTarballs, zodProblems } from "./consumer-gate/lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LANES = join(ROOT, "scripts/consumer-gate/lanes");
const GROUPS = ["packages/lib/packages", "packages/appkit/packages"];
const UPDATE = process.argv.includes("--update-lock");
const ONLY = process.argv.find((a) => a.startsWith("--lane="))?.slice("--lane=".length);

/**
 * Entry points that need a host this gate does not install. Types are still
 * checked; loading them is not. Listed in docs/guides/consumer-compatibility.md.
 */
const NEEDS_HOST = new Map([["@naculus/connect-native/ui", "react-native"]]);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
}

/** Runs a command; returns its output when it fails, otherwise undefined. */
function failure(cmd, args, options) {
  try {
    run(cmd, args, options);
    return undefined;
  } catch (error) {
    return `${error.stdout ?? ""}${error.stderr ?? ""}`.trim() || error.message;
  }
}

/** Packs every publishable package under a version-free name, so locks survive a release. */
function packAll(outDir) {
  const names = [];
  for (const group of GROUPS) {
    for (const dir of readdirSync(join(ROOT, group))) {
      const pkgDir = join(ROOT, group, dir);
      if (!existsSync(join(pkgDir, "package.json"))) continue;
      const { name, private: isPrivate } = readJson(join(pkgDir, "package.json"));
      if (isPrivate) continue;
      const work = mkdtempSync(join(tmpdir(), "connect-pack-"));
      run("pnpm", ["pack", "--pack-destination", work], { cwd: pkgDir });
      const [tarball] = readdirSync(work);
      copyFileSync(join(work, tarball), join(outDir, `${name.split("/")[1]}.tgz`));
      rmSync(work, { recursive: true, force: true });
      names.push(name);
    }
  }
  return names.sort();
}

const fileSpec = (name) => `file:tarballs/${name.split("/")[1]}.tgz`;

/** The packed manifest is the one that ships: workspace ranges are already rewritten. */
function packedManifest(tarballs, name) {
  return JSON.parse(run("tar", ["-xzOf", join(tarballs, `${name.split("/")[1]}.tgz`), "package/package.json"]));
}

function createConsumer(lane, tarballs, names) {
  const consumer = mkdtempSync(join(tmpdir(), `connect-consumer-${lane}-`));
  cpSync(tarballs, join(consumer, "tarballs"), { recursive: true });
  const manifest = readJson(join(LANES, lane, "package.json"));
  // Direct file dependencies satisfy every @naculus/* range between packages.
  manifest.dependencies = { ...Object.fromEntries(names.map((n) => [n, fileSpec(n)])), ...manifest.dependencies };
  writeJson(join(consumer, "package.json"), manifest);
  return consumer;
}

function install(lane, consumer, manifests) {
  const lockPath = join(LANES, lane, "package-lock.json");
  const quiet = ["--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"];
  if (UPDATE) {
    const error = failure("npm", ["install", ...quiet], { cwd: consumer });
    if (error) return [`install failed\n${error}`];
    const lock = readJson(join(consumer, "package-lock.json"));
    // Tarball hashes change with every build; pinTarballs fills them from the packed files.
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (/^node_modules\/@naculus\/[^/]+$/.test(path)) delete entry.integrity;
      // npm leaves the hash out for packages nested below a file: tarball.
      else if (path && !entry.integrity && !entry.inBundle) {
        const spec = `${entry.name ?? path.split("node_modules/").pop()}@${entry.version}`;
        entry.integrity = run("npm", ["view", spec, "dist.integrity"]).trim();
      }
    }
    writeJson(lockPath, lock);
    return [];
  }
  if (!existsSync(lockPath)) return ["no package-lock.json; run with --update-lock"];
  const lock = readJson(lockPath);
  const problems = lockProblems(lock, manifests);
  if (problems.length) return [...problems, "refresh the lock: pnpm run test:consumer --update-lock"];
  writeJson(join(consumer, "package-lock.json"), pinTarballs(lock, manifests));
  const error = failure("npm", ["ci", ...quiet], { cwd: consumer });
  return error ? [`npm ci failed\n${error}`] : [];
}

const isStyles = (specifier) => /\/styles(\/|$)/.test(specifier);
const loads = ({ conditions }, condition) => conditions.includes(condition) || conditions.includes("default");
/** Node prints the message above the stack; keep it and drop the frames. */
const reason = (text) => text.split("\n").find((line) => /Error\b.*:/.test(line)) ?? text.split("\n").slice(0, 6).join("\n");

function checkRuntime(consumer, entries) {
  const problems = [];
  for (const { specifier, conditions } of entries) {
    if (NEEDS_HOST.has(specifier)) continue;
    for (const [condition, code] of [
      ["import", `await import(${JSON.stringify(specifier)});process.exit(0)`],
      ["require", `require(${JSON.stringify(specifier)});process.exit(0)`],
    ]) {
      if (isStyles(specifier) || !loads({ conditions }, condition)) continue;
      const type = condition === "import" ? "module" : "commonjs";
      const error = failure("node", [`--input-type=${type}`, "-e", code], { cwd: consumer });
      if (error) problems.push(`${condition}("${specifier}") failed\n${reason(error)}`);
    }
  }
  return problems;
}

function checkTypes(consumer, entries) {
  const problems = [];
  const source = (list) =>
    [
      "type IsAny<T> = 0 extends 1 & T ? true : false;",
      "type Typed<T> = IsAny<T> extends true ? never : true;",
      ...list.map(({ specifier }, i) => `import * as m${i} from ${JSON.stringify(specifier)};\nexport const t${i}: Typed<typeof m${i}> = true;`),
    ].join("\n");
  const typed = entries.filter((e) => e.conditions.includes("types"));
  const base = { strict: true, noEmit: true, target: "ES2022", lib: ["ES2022", "DOM", "DOM.Iterable"], jsx: "react-jsx", skipLibCheck: true, types: [] };
  const modes = [
    ["nodenext-esm", "mts", typed.filter((e) => loads(e, "import")), { module: "NodeNext", moduleResolution: "NodeNext" }],
    ["nodenext-cjs", "cts", typed.filter((e) => loads(e, "require")), { module: "NodeNext", moduleResolution: "NodeNext" }],
    ["bundler", "ts", typed.filter((e) => loads(e, "import")), { module: "ESNext", moduleResolution: "Bundler" }],
  ];
  for (const [mode, extension, list, options] of modes) {
    const file = `types-${mode}.${extension}`;
    writeFileSync(join(consumer, file), source(list));
    const config = `tsconfig.${mode}.json`;
    writeJson(join(consumer, config), { compilerOptions: { ...base, ...options }, files: [file] });
    const error = failure("node_modules/.bin/tsc", ["-p", config], { cwd: consumer });
    if (error) problems.push(`types (${mode}) failed\n${error.split("\n").slice(0, 20).join("\n")}`);
  }
  return problems;
}

function checkBundle(consumer, entries) {
  const list = entries.filter((e) => loads(e, "import"));
  const dir = join(consumer, "bundle");
  mkdirSync(dir);
  const inputs = list.map(({ specifier }, i) => {
    const css = isStyles(specifier);
    const file = join(dir, `entry${i}.${css ? "css" : "js"}`);
    writeFileSync(file, css ? `@import ${JSON.stringify(specifier)};` : `import * as m from ${JSON.stringify(specifier)};\nglobalThis.entry${i} = m;`);
    return file;
  });
  const error = failure(
    "node_modules/.bin/esbuild",
    [...inputs, "--bundle", "--platform=browser", "--format=esm", "--outdir=bundle/out", "--log-level=error", ...[...new Set(NEEDS_HOST.values())].map((h) => `--external:${h}`)],
    { cwd: consumer },
  );
  return error ? [`browser bundle failed\n${error.split("\n").slice(0, 30).join("\n")}`] : [];
}

function checkZod(consumer, entries) {
  const file = "zod-interop.mts";
  copyFileSync(join(ROOT, "scripts/consumer-gate", file), join(consumer, file));
  writeJson(join(consumer, "tsconfig.zod.json"), {
    compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "NodeNext", skipLibCheck: true, types: ["node"] },
    files: [file],
  });
  const problems = [];
  const types = failure("node_modules/.bin/tsc", ["-p", "tsconfig.zod.json"], { cwd: consumer });
  if (types) problems.push(`zod interop does not compile\n${types.split("\n").slice(0, 20).join("\n")}`);
  const error = failure("node", ["--experimental-strip-types", file], { cwd: consumer });
  if (error) problems.push(`zod interop failed\n${error.split("\n").slice(0, 20).join("\n")}`);
  // Last, because it changes the installation: nothing may need the
  // application's copy. Dependencies that bring their own keep it.
  rmSync(join(consumer, "node_modules/zod"), { recursive: true });
  problems.push(...checkRuntime(consumer, entries).map((p) => `without zod: ${p}`));
  return problems;
}

const lanes = readdirSync(LANES).filter((lane) => !ONLY || lane === ONLY);
if (!lanes.length) {
  console.error(`No lane named ${ONLY}`);
  process.exit(1);
}

const tarballs = mkdtempSync(join(tmpdir(), "connect-gate-tarballs-"));
const names = packAll(tarballs);
const manifests = new Map(names.map((name) => [name, packedManifest(tarballs, name)]));
console.log(`Packed ${names.length} packages`);

let failed = 0;
for (const lane of lanes) {
  const consumer = createConsumer(lane, tarballs, names);
  const problems = install(lane, consumer, manifests);
  if (!problems.length && !UPDATE) {
    const expanded = names.map((name) => expandExports(join(consumer, "node_modules", name), manifests.get(name)));
    const entries = expanded.flatMap((e) => e.entries);
    problems.push(...zodProblems(manifests), ...expanded.flatMap((e) => e.problems));
    problems.push(...checkRuntime(consumer, entries), ...checkTypes(consumer, entries), ...checkBundle(consumer, entries));
    problems.push(...checkZod(consumer, entries));
    if (!problems.length) {
      const pins = Object.entries(readJson(join(LANES, lane, "package.json")).dependencies).map(([n, v]) => `${n}@${v}`);
      console.log(`  ✓ ${lane}: ${entries.length} entry points checked, ${NEEDS_HOST.size} of them types only (node ${process.version}, ${pins.join(", ")})`);
    }
  } else if (!problems.length) {
    console.log(`  ✓ ${lane}: package-lock.json refreshed`);
  }
  for (const problem of problems) console.error(`  ✗ ${lane}: ${problem}`);
  failed += problems.length;
  if (process.env.KEEP_CONSUMER) console.log(`  kept ${consumer}`);
  else rmSync(consumer, { recursive: true, force: true });
}
rmSync(tarballs, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} problem(s).`);
  process.exit(1);
}
