# Migration guide: 0.16 session keys, stored wallets and payments

This guide covers connect-lib 0.16.0 and connect-appkit 0.17.0. Update both together: appkit 0.17 needs connect-lib 0.16.

## Who is affected

| You use | What changes |
|---|---|
| EVM session keys | Keys from 0.15 and earlier stop signing. Users authorize a new key once |
| `sessionKeyX402Signer`, `sessionKeyMppSigner` | A third argument is required |
| The embedded wallet with `autoSave` | Creating or importing over a stored wallet that does not open is refused |
| `LocalStorageAdapter` | Damaged data throws instead of reading as "no wallet" |
| `periodSpentSoFar` | Replaced by `periodUsage` |
| `signTransactionDelegationRedemption` with `periodLimits` | Needs `chainTime` |
| `sendWithSession` with an eip7702 key | The RPC must answer `eth_getBlockByNumber` |
| The embedded wallet in React Native | Needs `react-native-quick-crypto` |

## EVM session keys

A key is now sealed to its scope. Older keys have no such seal, so they are listed as `expired` and signing throws `session_key_expired`. An app that asks for a new grant when a key expires needs no change.

Before you ship, read [upgrading session keys](guides/session-key-binding.md). On-chain delegations of old keys stay valid until revoked, and the old key's address may hold funds.

## x402 and MPP signers

Both signers now verify the owner's grant before every payment. Without the third argument they throw `invalid_input`.

Before:

```ts
const signer = await sessionKeyX402Signer(manager, sessionId);
```

After:

```ts
import { verifyMessage } from "viem";

const ownerAuthorization = {
  // The exact message the owner signed for setAuthorization().
  expectedMessage: (policy) => grantMessage(policy),
  verify: ({ message, signature, signerAddress }) =>
    verifyMessage({ address: signerAddress, message, signature }),
};
const x402 = await sessionKeyX402Signer(manager, sessionId, { ownerAuthorization });
const mpp = await sessionKeyMppSigner(manager, sessionId, { ownerAuthorization });
```

`grantMessage` is your own function. Use the same one when the owner signs and here. It must cover the session id, the session key address and the whole scope: an edit to a field it leaves out goes unnoticed.

A grant that was signed over some other text does not pass. Ask the owner to sign again, which the new session keys need anyway.

`{ unsafeSkipOwnerAuthorization: true }` keeps the old behavior. Use it only in tests, or where nobody else can write the manager's storage.

## Stored wallets that do not open

`generate()` and `importMnemonic()` on the wallet, `generateWallet()` and `importFromMnemonic()` on the connector, and `useEmbeddedWallet` in appkit now fail with `stored_wallet_unreadable` and change nothing when a stored wallet does not open. Before, they replaced it.

```ts
try {
  await wallet.generate();
} catch (error) {
  if (error.code !== "stored_wallet_unreadable") throw error;
  // Offer another passphrase or recovery first. Replacing the record is final.
  if (await userConfirmsReplacing()) {
    await wallet.generate({ overwriteUnreadable: true });
  }
}
```

`LocalStorageAdapter.load()` throws `decryption_failed` for damaged data. Only `null` means that there is no wallet. See [wallet recovery](guides/wallet-recovery.md).

## Period limits

- Pass `periodUsage: { periodIndex, spent }` where you passed `periodSpentSoFar`. See [periodic authorization](guides/periodic-authorization.md).
- Pass `chainTime` as the last argument of `signTransactionDelegationRedemption` when the scope has `periodLimits`. `timestamp` is the latest block's, in seconds:

```ts
await manager.signTransactionDelegationRedemption(sessionId, tx, outerTx, execution, {
  timestamp,
  inclusionMarginSeconds: 60,
});
```

`sendWithSession` does this for you. It reads the latest block before every eip7702 redemption, and refuses the send with `invalid_input` when the RPC gives no usable timestamp.

## React Native

Hermes has no `crypto.subtle`, so the embedded wallet could not be saved. Install `react-native-quick-crypto` and call its `install()` in the entry file. Without it the error is `storage_unavailable`.

## Checklist

1. Update connect-lib and appkit packages together.
2. Handle expired session keys by asking for a new grant.
3. Pass `ownerAuthorization` to the x402 and MPP signers.
4. Handle `stored_wallet_unreadable`, and never treat a failed load as "no wallet".
5. Replace `periodSpentSoFar`, and pass `chainTime` for period-limited redemptions.
6. In React Native, install `react-native-quick-crypto`.
