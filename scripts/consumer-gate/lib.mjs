import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const isInternal = (name) => name.startsWith("@naculus/");

/** Third-party part of a dependency map, in a stable order. */
function external(map = {}) {
  return JSON.stringify(
    Object.entries(map)
      .filter(([name]) => !isInternal(name))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/** Packages that ask for Zod. None does: an application picks its own version, or none. */
export function zodProblems(manifests) {
  const fields = ["dependencies", "peerDependencies", "optionalDependencies"];
  return [...manifests]
    .filter(([, manifest]) => fields.some((field) => manifest[field]?.zod))
    .map(([name]) => `${name} depends on zod; document its range in consumer-compatibility.md first`);
}

/** Reasons the committed lock no longer describes the packed manifests. */
export function lockProblems(lock, manifests) {
  const problems = [];
  for (const [name, manifest] of manifests) {
    const entry = lock.packages?.[`node_modules/${name}`];
    if (!entry) {
      problems.push(`${name} is not in the lock`);
      continue;
    }
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      if (external(entry[field]) !== external(manifest[field])) problems.push(`${name}: ${field} differ from the lock`);
    }
  }
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const name = path.split("node_modules/").pop();
    if (isInternal(name)) {
      if (!manifests.has(name)) problems.push(`${name} is in the lock but is no longer packed`);
      else if (path !== `node_modules/${name}`) problems.push(`${name} is installed twice (${path})`);
    } else if (path && !entry.link && !entry.inBundle && !entry.integrity) {
      problems.push(`${path} has no integrity hash`);
    }
  }
  return problems;
}

/** The lock with each @naculus/* entry at the version and ranges that were just packed. */
export function pinTarballs(lock, manifests) {
  const packages = { ...lock.packages };
  for (const [name, manifest] of manifests) {
    const path = `node_modules/${name}`;
    const { integrity: _stale, ...entry } = packages[path];
    entry.version = manifest.version;
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      if (manifest[field]) entry[field] = manifest[field];
    }
    packages[path] = entry;
  }
  return { ...lock, packages };
}

/** Shared chunks the web component build names by content hash; internal, untyped. */
const BUILD_CHUNK = /^p-[\w-]{8}$/;

/** Files under `dir` (relative, posix) that a one-star pattern target matches, with the star's value. */
function matchPattern(root, target) {
  const [before, after] = target.split("*");
  const dir = before.slice(0, before.lastIndexOf("/") + 1);
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => `./${join(f.parentPath, f.name).slice(root.length + 1)}`)
    .filter((f) => f.startsWith(before) && f.endsWith(after) && f.length > before.length + after.length)
    .map((f) => f.slice(before.length, f.length - after.length));
}

/**
 * Every specifier a manifest exports, with the conditions it declares.
 *
 * `./name/*` patterns are expanded from the files that ship. A raw file
 * passthrough (`"./dist/*": "./dist/*"`) is not an entry point: it exposes build
 * output, so it is only checked for matching something.
 */
export function expandExports(root, manifest) {
  const entries = [];
  const problems = [];
  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    const conditions = typeof target === "string" ? { default: target } : target;
    const add = (specifier, star) => {
      for (const [condition, file] of Object.entries(conditions)) {
        const path = star === undefined ? file : file.replace("*", star);
        if (!existsSync(join(root, path))) problems.push(`${specifier}: ${condition} target ${path} is not in the package`);
      }
      entries.push({ specifier, conditions: Object.keys(conditions) });
    };
    const id = `${manifest.name}${key.slice(1)}`;
    if (!key.includes("*")) {
      add(id);
      continue;
    }
    const stars = matchPattern(root, conditions.import ?? conditions.default);
    if (!stars.length) problems.push(`${id}: matches no file`);
    if (key.startsWith("./dist/")) continue;
    for (const star of stars.filter((s) => !BUILD_CHUNK.test(s))) add(id.replace("*", star), star);
  }
  return { entries, problems };
}
