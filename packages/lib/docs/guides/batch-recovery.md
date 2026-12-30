# Non-atomic batches: partial and unknown results

A wallet that cannot run a batch atomically sends its calls one at a time. An approval can land while the payment behind it fails, and a lost response can hide a transaction that did go out. `BatchLedger` from `@naculus/connect-core/batch` records what is known about each call, so an application can continue without sending anything twice.

The code is in [examples/batch-recovery.ts](./examples/batch-recovery.ts), which is type-checked with the repository.

If all calls must succeed or fail together, do not use this. Send them with `atomicRequired: true`, and let a wallet that cannot do it refuse.

## What is known about a call

| State | Meaning | Sent again by `retry()` |
|---|---|---|
| `not_sent` | The wallet was never asked, or refused. | Yes |
| `unknown` | The wallet was asked and gave no usable answer. The call may be on chain. | Never, until settled |
| `sent` | The wallet returned a hash or bundle identifier. No receipt yet. | No |
| `confirmed` | A successful receipt with enough confirmations. | No |
| `reverted` | A failed receipt. | Only with `includeReverted` |

`getBatchState(record)` sums this up as `not_sent`, `unknown`, `pending`, `partial`, `confirmed` or `failed`. `unknown` wins over everything else.

Each call is stored as `unknown` *before* the wallet is asked. If the page closes during the request, the record says "may have been sent". Only an explicit refusal (a user rejection, an unsupported method, a check that fails before the wallet is asked) becomes `not_sent`; a timeout or an unrecognized error stays `unknown`.

## The flow

1. `submit({ id, account, chainId, calls })` sends the calls and stops at the first one that is not sent. Use one `id` per user intent, such as an order number. The same `id` never sends twice, also after a reload; with different calls it is refused. A wallet failure does not throw. Read it from the record.
2. `reconcile(id)` reads receipts and bundle status. It sends nothing, and a missing receipt changes nothing.
3. `resolve(id, callIndex, evidence)` settles an `unknown` call:
   - `{ transactionHash }`: the transaction was found. Account, destination, value and data must match the call.
   - `{ confirmedNotSent: true }`: the user looked at the wallet's activity and it is not there. The library cannot check this. Ask the user; do not decide it from elapsed time or a missing receipt.
4. `retry(id)` reconciles, then sends the `not_sent` calls. It throws `batch_unresolved` while any call is `unknown`, and also when a call `reverted`, since the ones after it may depend on it.

`remove(id)` deletes a finished record. After that the same `id` can be sent again, so an open batch needs `{ abandon: true }`.

## EIP-5792 bundles

Pass `sendBundle` and `getBundleStatus` to use `wallet_sendCalls`. A 4xx status means the bundle was not included, so its calls become `not_sent`. After a 6xx (partly reverted) status, receipts are assigned to calls only when there is exactly one transaction per call; otherwise the calls become `unknown`. A connector that falls back to single transactions is followed by the hashes it returns.

## Limits

- **Use persistent storage.** With `MemoryStorageAdapter` a reload forgets the batch. Unavailable storage is refused before anything is sent.
- **Two tabs** are kept apart with the Web Locks API. Where it does not exist, as in React Native or across Node.js processes, only one process may work on a batch.
- **A transaction sped up in the wallet** gets a new hash. Give it to `resolve()`. One that was cancelled never gets a receipt and stays `sent`; check it, then `remove` it with `abandon`.
- **`confirmed` means `minConfirmations` blocks**, 1 by default. A receipt is not read again after that, so choose a number that suits the chain's reorganizations.
- **EVM only.**

Check errors with `isWalletError(error, code)`, not `instanceof`: the `/batch` entry is bundled separately.

Without a ledger, `getPartialSendDetails(error)` from `@naculus/connect-core` still reads the hashes from the error of a `sendCalls` that stopped part way.
