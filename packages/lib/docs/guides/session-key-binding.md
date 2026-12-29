# Upgrading session keys: scope binding

An EVM session key is now sealed to the permission it was created with: its
scope, id, creation time and public key. If any of them changes in storage, the
key does not open and signing fails with `session_key_encryption_failed`.

Keys created by 0.15 and earlier are not sealed this way, so there is no proof
that their stored scope is the one the user approved. They no longer sign. There
is no automatic migration: re-sealing them would vouch for a scope nobody
checked.

## What the user sees

- `listSessions()` reports an old key as `expired`, and `listActiveSessions()`
  leaves it out.
- Signing, `setAuthorization`, `prepareDelegation` and `attachDelegation` throw
  `session_key_expired`.
- Creating and authorizing a new key once restores the feature.

An app that already asks for a new grant when a key expires needs no change.
Revoking an old key still works, and its stored record is not changed or
deleted.

Solana session keys were already sealed to their scope and keep working.

## Before the old key is forgotten

**On-chain delegations.** An `eip7702` key's delegation stays valid on chain
until it expires or the owner disables it. The new release will not use it, but
revoke it on chain if the key may have been copied.

**Funds on the key's address.** A key that sends its own transactions pays gas
from its own address. To move what is left, open the key and send from it:

```ts
import {
  decryptPrivateKey,
  openSessionKey,
  SessionKeyStorage,
} from "@naculus/connect-core";

const record = await new SessionKeyStorage(adapter).get(id);
const privateKey = record.keyPair.binding
  ? openSessionKey(record, encryptionKey)
  : decryptPrivateKey(record.keyPair, encryptionKey);
```

`encryptionKey` is the one passed to `SessionKeyManager`. For the embedded
wallet it is `sessionKeyEncryptionKey(seed)` from `@naculus/wallet-engine`, and
the records are in localStorage under `EMBEDDED_SESSION_KEYS_PREFIX`. Treat the
private key like any other: do not log or store it.

## What the binding does not cover

- Spend counters, status and the owner's authorization change after creation
  and are stored as plain data.
- A manager created without `encryptionKey` seals with a password anyone can
  derive, so the binding protects nothing there. Always pass one.
