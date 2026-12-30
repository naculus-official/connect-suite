# @naculus/connect-appkit-wc

## 0.17.0

### Patch Changes

- `require()` works again. React and UI need Node.js 22.12 or later for it; `import` is unchanged. The `components/*` type path of the Web Components package is fixed.

## 0.16.0

### Patch Changes

- Fix embedded wallet connect: the WalletConnect connector is now lazy-loaded behind a proxy, passphrasePrompt is forwarded to createClient, the mount-time embedded restore is skipped when no passphrase source exists, and the client bundle now fits its size budget.

## 0.15.0 — 2026-10-26

- Version bump only.

## 0.14.1 — 2026-10-25

### Patch Changes

- Depend on connect-lib 0.14 everywhere: all @naculus/* dependencies move from ^0.13.0 to ^0.14.0. 0.14.0 shipped with connector, wallet-engine, siwx and payment packages still on ^0.13.0, which mixed 0.13 and 0.14 code.

## 0.14.0

### Minor Changes

- Require connect-lib 0.14: `@naculus/connect-core` range moves from `^0.13.0` to `^0.14.0`.
  Breaking changes are inherited from connect-lib 0.14.0: wallet storage requires an `encryptionPassphrase` in every runtime, and session-key scopes and grants must list valid, distinct `rails`. See connect-lib `docs/MIGRATION-0.14.md`.

## 0.13.0

### Minor Changes

- Require connect-lib 0.13: every `@naculus/connect-*`, connector, payments, siwx and wallet-engine range moves from `^0.12.0` to `^0.13.0`.
  
  Breaking, inherited from connect-lib 0.13.0: a session-key scope that should sign x402 exact or MPP charge payments must now list them in `rails`; a scope without `rails` refuses EIP-3009 signing. The shared session-key manager passes scopes through unchanged, so re-create affected grants. See the connect-lib 0.13.0 changelog.

## 0.12.1

### Patch Changes

- Version bump only to keep all appkit packages in lockstep at 0.12.1.

## 0.12.0

### Minor Changes

- Require connect-lib 0.12 (`@naculus/connect` and its packages). Every connect-lib dependency and peer range is now `^0.12.0` (0.12 makes `MppSessionPolicy.mint` required; see the connect-lib 0.12.0 changelog). Install connect-lib 0.12 alongside this release.

## 0.11.1

### Patch Changes

- Require connect-lib 0.11. Every `@naculus/*` connect-lib dependency and peer range is now `^0.11.0` (was `^0.10.0`, which in 0.x excludes 0.11.0). With appkit 0.11.0, installing `@naculus/connect-core@0.11.0` next to it left several copies of `@naculus/connect-core` (0.10.0 nested under the connectors, 0.11.0 at the root). connect-lib packages pin each other to one exact version, so appkit cannot span two lib minors: with 0.11.1, a project still on connect-lib 0.10 gets an explicit npm ERESOLVE instead of duplicate copies; upgrade every `@naculus/*` connect-lib package to 0.11. No code change; `@naculus/connect-appkit-wc` is version bump only.

## 0.11.0

No changes in this release.

## 0.10.0

No changes in this release.

## 0.9.0

No changes in this release.

## 0.8.1

### Patch Changes

- 8e15e9d: appkit-tabs: on narrow screens the tab list scrolls sideways instead of widening the page (280 px foldable cover screens overflowed by 25 px).
- 67ff65c: Keep dialogs and payment authorization actions reachable in short, zoomed, and
  foldable viewports, and enlarge compact copy and reveal controls' touch areas.
  
  appkit-button never grows wider than its container, and the connected wallet badge truncates a long balance with an ellipsis instead of overflowing on very narrow screens (e.g. a 280 px foldable cover screen).

## 0.8.0

No changes in this release.

## 0.7.0

### Patch Changes

- bf0c026: appkit-dropdown-menu and appkit-popover: `aria-haspopup` / `aria-expanded` now
  sit on the slotted trigger element, where screen readers read them, instead of
  a role-less wrapper. The dropdown menu moves real focus between items
  (ArrowUp/ArrowDown/Home/End, skipping separators and disabled items), no
  longer swallows Enter/Space on its trigger, and returns focus to the trigger
  on Escape or selection. The popover's Escape now actually returns focus to the
  trigger.
- 5204dcb: Improve destructive badge contrast in light and dark themes.

## 0.6.0

### Minor Changes

- 1d13406: Requires connect-lib 0.6.0: every connect-lib dependency and peer range moves
  to `^0.6.0` (a `^0.5` range does not admit 0.6.0).

## 0.5.0

No changes in this release.

## 0.4.0

### Minor Changes

- 4f99028: EIP-7702 delegation policies. `createDelegationPolicyFlow().createPolicy({ mode: "eip7702", … })` has the connected account — already delegated to MetaMask's EIP7702StatelessDeleGatorImpl — sign a Delegation to the session key (`signTypedData`, `chainId` inputs on `useDelegationPolicy` in React and Vue); connect-core checks the signature and caveats before attaching it. `createDelegationFrameworkAdapter({ manager, rpc, codec })` is the `eip7702` execution adapter: the session key redeems the delegation from its own address and the chain enforces the caveats; transaction encoding comes from the app (`codec`, e.g. viem). An `eip7702` policy signs only its redemptions (`signPolicyDigest` refuses it). Requires connect-lib 0.4.0: every connect-lib peer and dependency range moves to `^0.4.0` (a `^0.3` range does not admit 0.4.0).

## 0.3.0

### Minor Changes

- Require connect-lib 0.3.0. The `@naculus/connect-core` peer ranges of appkit-core and appkit-ui move from `^0.2.x` to `^0.3.0` (a `^0.2` range does not admit 0.3.0), and the React and Vue dependencies on connect-lib packages follow. No appkit API change: this release keeps the two SDKs in lockstep. connect-lib 0.3.0 is breaking only for apps that use `@naculus/wallet-engine` session keys directly — see its CHANGELOG.

## 0.2.8

### Patch Changes

- Require connect-lib 0.2.8, which binds session-key recipient limits to what is signed. `createDelegationPolicyFlow().createPolicy` now refuses a scope with `allowedRecipients`: this flow's executions sign raw digests, which connect-core 0.2.8 refuses while recipients are limited, so such a policy could be created and previewed as valid yet never sign.

## 0.2.7

No changes in this release.

## 0.2.6

No changes in this release.

## 0.2.5

### Patch Changes

- 46e710d: Detect MetaMask and Phantom providers that were injected before EIP-6963 discovery or do not announce. Apply theme tokens inside the Web Component shadow root.

## 0.2.4

### Patch Changes

- 9cd817d: Correct the published component count from 24 to 28. `packages/wc/src` defines
  28 `@Component` tags and both the React and Vue wrappers generate 28 proxies,
  so the number in the READMEs and in the `wc` package description — which npm
  and market analyses read — was three releases stale.

## 0.2.2

> These entries were written as changesets during 0.2.0 and 0.2.1 but never
> consumed at those releases, so they accumulated. They describe work shipped
> across 0.2.0, 0.2.1 and 0.2.2 rather than 0.2.2 alone, and are collected here
> because deleting them would have thrown away the only written record of what
> those releases contained.

No changes in this release.
