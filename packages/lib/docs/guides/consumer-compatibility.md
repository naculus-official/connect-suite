# Consumer compatibility

What an application can expect when it installs the `@naculus/*` packages, how that is checked, and what is not checked.

## How it is checked

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:consumer                  # every lane
pnpm run test:consumer --lane=floor     # one lane
```

The gate packs all publishable packages, installs the tarballs into an empty project with `npm ci` from a committed lockfile, and then, for every entry point in every `exports` map:

- checks that each target file is in the tarball;
- loads it with `import`, and with `require` where the package declares it;
- compiles it with `tsc` as ESM and CommonJS (`nodenext`) and with `bundler` resolution;
- bundles it for the browser with esbuild;
- uses it next to Zod, and without Zod.

It never publishes and never takes an `@naculus/*` package from the registry. The lock files are in `scripts/consumer-gate/lanes/`. When a package changes its third-party dependencies the gate fails until they are refreshed with `pnpm run test:consumer --update-lock`; a version bump of the packages themselves does not need a refresh.

## Compatibility matrix

| | `floor` lane | `current` lane | Declared range |
|---|---|---|---|
| React, React DOM | 18.0.0 | 19.3.1 | `^18.0.0 \|\| ^19.0.0` |
| Vue | 3.5.0 | 3.5.44 | `^3.5.0` |
| viem | 2.57.7 | 2.57.11 | `^2.0.0` as a peer, `^2.57.7` through `@naculus/siwx` |
| wagmi | 3.7.3 | 3.7.9 | `^3.7.3` |
| `@solana/kit` | 8.0.0 | 8.0.0 | `^8.0.0` |
| `@reown/appkit` | not installed | 1.8.23 | `^1.0.0`, optional |
| Zod | 3.22.4 | 4.6.7 | none, see below |
| TypeScript | 5.9.3 | 7.0.2 | none declared |
| Node.js | 22.24, 24 | 22.24, 24 | `>=22` for the repository |

CI runs both lanes on Node.js 22. Node.js 24 was run by hand.

`require()` of `@naculus/connect-appkit-react`, `-ui` and `-wc/components/*` loads ES modules, so it needs a Node.js version where `require(esm)` works without a flag (22.12 or later). `import` has no such limit.

## Zod

No `@naculus/*` package exports a Zod schema, imports Zod or lists it as a dependency or peer. An application can use Zod 3, Zod 4 or none. The gate checks this three ways:

- an application's own schemas, typed against SDK types, accept valid values and refuse malformed ones with Zod 3.22.4 and with Zod 4.6.7;
- every entry point still loads after the application's copy of Zod is removed;
- a package that starts to declare Zod fails the gate until its range is documented here.

Zod can still be in the install tree through others. viem accepts `^3.22.0 || ^4.0.0` as an optional peer, and `@reown/appkit` brings its own 3.22.4. The `zod` override in this repository's `pnpm-workspace.yaml` applies to development here and does not reach applications.

## Not verified

- **`@naculus/connect-native/ui` at run time.** It needs `react-native`, which the gate does not install. Its types are checked; loading and rendering are not.
- **Optional peers of `@naculus/connect-native`** (`expo-secure-store`, `@react-native-async-storage/async-storage`, the mobile wallet adapters) and of `@naculus/siwx` (`@cosmjs/amino`, `@polkadot/util-crypto`, `starknet`). The packages load without them; no version of them is checked.
- **viem below 2.57.7 with connectors alone.** The peer range allows it, but the gate installs every package together, and `@naculus/siwx` needs 2.57.7.
- **`@reown/appkit` below 1.8.23.**
- **Rendering and wallet behavior.** The gate proves that code loads, compiles and bundles. It opens no browser and talks to no wallet.
- **Types inside dependencies.** The compile uses `skipLibCheck`.
- **Zod versions other than the two above**, and the `zod/v4` and `zod/mini` entry points.
- **Other bundlers, Deno, Bun and Cloudflare Workers.**

## Rolling back

The packages of a group share one version. Roll all of them back together; a mix of versions gives an application two copies of the core.

1. Restore the lockfile and manifest from the last good commit and install from it: `npm ci`, `pnpm install --frozen-lockfile` or `yarn install --immutable`. This is the only route that also restores third-party versions.
2. Without a lockfile, set every `@naculus/*` dependency to the earlier exact version (no `^`), then install. `npm ls @naculus/connect-core` must show one version.
3. Check the stored data before rolling back a wallet. An older release may not read a record that a newer one wrote; see [wallet recovery](./wallet-recovery.md). Session keys sealed to their scope do not open in 0.15 or earlier; authorize new ones after rolling back.

Published versions are immutable, so a rollback never needs a new publish.
