import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { expandExports, lockProblems, pinTarballs, zodProblems } from "./lib.mjs";

const manifest = { name: "@naculus/a", version: "2.0.0", dependencies: { "@naculus/b": "^2.0.0", viem: "^2.1.0" } };
const manifests = new Map([["@naculus/a", manifest]]);
const lockWith = (extra = {}, viem = "^2.1.0") => ({
  packages: {
    "": {},
    "node_modules/@naculus/a": { version: "1.0.0", integrity: "sha512-old", dependencies: { viem, "@naculus/b": "^1.0.0" } },
    "node_modules/viem": { version: "2.1.0", integrity: "sha512-x" },
    ...extra,
  },
});

test("a release bump alone does not make the lock stale", () => {
  assert.deepEqual(lockProblems(lockWith(), manifests), []);
  const pinned = pinTarballs(lockWith(), manifests).packages["node_modules/@naculus/a"];
  assert.equal(pinned.version, "2.0.0");
  assert.equal(pinned.dependencies["@naculus/b"], "^2.0.0");
  assert.equal("integrity" in pinned, false);
});

test("a changed third-party range, a missing hash and a second copy are reported", () => {
  assert.match(lockProblems(lockWith({}, "^2.0.0"), manifests).join(), /dependencies differ/);
  assert.match(lockProblems(lockWith({ "node_modules/x": { version: "1.0.0" } }), manifests).join(), /no integrity/);
  assert.match(lockProblems(lockWith({ "node_modules/x/node_modules/@naculus/a": {} }), manifests).join(), /installed twice/);
  assert.match(lockProblems({ packages: {} }, manifests).join(), /not in the lock/);
});

test("a package that starts to depend on zod is reported", () => {
  assert.deepEqual(zodProblems(manifests), []);
  const peer = { ...manifest, peerDependencies: { zod: "^4.0.0" } };
  assert.match(zodProblems(new Map([["@naculus/a", peer]])).join(), /depends on zod/);
});

test("exports are expanded from shipped files and missing targets are reported", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-lib-"));
  for (const file of ["dist/index.js", "dist/c/one.js", "dist/c/one.d.ts", "dist/c/two.js", "dist/c/p-AbCdEf12.js"]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  const { entries, problems } = expandExports(root, {
    name: "@naculus/a",
    exports: {
      ".": { import: "./dist/index.js", require: "./dist/index.cjs" },
      "./c/*": { types: "./dist/c/*.d.ts", default: "./dist/c/*.js" },
      "./none/*": "./dist/none/*.js",
    },
  });
  rmSync(root, { recursive: true });
  assert.deepEqual(entries.map((e) => e.specifier).sort(), ["@naculus/a", "@naculus/a/c/one", "@naculus/a/c/two"]);
  assert.deepEqual(problems, [
    "@naculus/a: require target ./dist/index.cjs is not in the package",
    "@naculus/a/c/two: types target ./dist/c/two.d.ts is not in the package",
    "@naculus/a/none/*: matches no file",
  ]);
});
