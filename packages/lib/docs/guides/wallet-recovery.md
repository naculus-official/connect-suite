# Wallet recovery

What the embedded wallet does when a restore goes wrong, and what an app
should show. Covered by `packages/wallet-engine/src/__tests__/recovery.test.ts`
with published BIP-39 test phrases.

Two rules hold in every row below: the stored record is never changed by a
failed `load()`, and a wallet that was already loaded stays loaded.

| Situation | Result | What to do |
|---|---|---|
| Wrong passphrase, or a damaged record | `decryption_failed` | Ask again, then offer import from the recovery phrase |
| Record from a newer release | `decryption_failed` or `invalid_key`; the message names the version | Update the app. Do not overwrite the record |
| Stored address does not match the phrase | `invalid_key` | Import from the recovery phrase |
| Version 1 record made with a custom path | Opens when the same `derivationPath` is configured | Keep the old `derivationPath` in the config |
| Passkey lost or replaced | Opens with the passphrase | Nothing; the next save adds a wrap for the new passkey |
| React Native: app data restored to another phone | `decryption_failed`: the key was this-device-only | Import from the recovery phrase |
| Wallet imported from a raw private key | Never stored | The user must keep the key |

Session keys are not part of the recovery phrase:

- On a new device they are gone. Create and authorize new ones. A lost
  `eip7702` key's delegation is still valid on chain until it expires or is
  revoked there.
- On the same device a key that was revoked stays revoked.
- Another phrase restored on the same device cannot list, use or revoke the
  previous wallet's keys.

`generate()` and `importMnemonic()` replace the stored record when `autoSave`
is on, including one that could not be opened. Confirm with the user first.
