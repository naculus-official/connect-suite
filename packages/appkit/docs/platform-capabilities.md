# Platform capabilities: secure storage and deep links

What each platform offers, which API uses it, and what stays with the application and the user. Results of a spike for browsers, iOS and Android.

Three kinds of statement appear below. **Tested** means an automated test in this repository covers it, with synthetic storage, keystore and link stand-ins. **Emulator** means the [device tests](../device-tests/README.md) also saw it with the real native modules on an Android emulator or an iOS simulator; the versions are [listed below](#verified-on-an-emulator-and-a-simulator). **Platform** means it is documented by the operating system or the native library and has not been confirmed here.

## Secure storage

| | Browser | iOS | Android |
|---|---|---|---|
| Where the wallet record lives | IndexedDB, or localStorage as a fallback | AsyncStorage, sealed | AsyncStorage, sealed |
| What protects it | A passphrase, plus passkey PRF where the authenticator supports it. Only with `EncryptedStorageAdapter` | A random key in the Keychain | A random key protected by the Keystore |
| API | `EncryptedStorageAdapter` over `IndexedDbStorageAdapter` (`@naculus/wallet-engine`) | `keystoreWalletStorage` (`@naculus/connect-native`) | `keystoreWalletStorage` |
| Readable by other code in the app | Yes for an unencrypted adapter: any script on the same origin | JavaScript in the app can ask for the key while the phone is unlocked | JavaScript in the app can ask for the key at any time, also while the phone is locked (emulator) |
| Survives a reinstall | Not when site data is cleared | The key does, the record does not (emulator) | Neither, unless Android restores a backup (emulator) |
| Moves to a new device with a backup | No | No: the key is device-only, so a restored record does not open (platform) | No. With the backup rules `expo-secure-store` adds by default, AsyncStorage is not backed up and the app starts with no wallet. With rules that include it, the record comes back without its key and does not open (emulator) |

`IndexedDbStorageAdapter` and `LocalStorageAdapter` do **not** encrypt. Wrap them.

### When storage refuses

| Situation | Result | Status |
|---|---|---|
| iOS: phone locked, Keychain not readable | `load` and `save` reject. The record is unchanged and opens after unlocking | Tested, not yet on a phone |
| Android: phone locked | Nothing refuses: `expo-secure-store` does not tie its key to the lock screen. Lock the wallet in the application if it must stay closed | Emulator |
| Screen lock set, changed or removed | The record still opens | Emulator (Android) |
| `crypto.subtle` missing, as in Hermes | The embedded wallet fails with `storage_unavailable`. Install `react-native-quick-crypto`, see the [package README](../packages/native/README.md) | Tested, emulator |
| Read or write denied | The error reaches the application. It is never reported as "no wallet" | Tested |
| Record present, key gone (restored to another phone) | `decryption_failed`. Creating a wallet over it is refused with `stored_wallet_unreadable` | Tested, emulator |
| Stored session unreadable | Treated as no session; the user connects again | Tested |

An application must not create a wallet because loading one failed. Only `null` means that there is none. See [wallet recovery](../../lib/docs/guides/wallet-recovery.md).

## Deep links

| | Browser | iOS | Android |
|---|---|---|---|
| Opened with | `window.location.assign` | `Linking.openURL` | `Linking.openURL` |
| Can tell whether a wallet is installed | No | Only for schemes in `LSApplicationQueriesSchemes` (platform) | Only for those in the manifest's `<queries>` (platform) |
| If the app is missing | The browser decides; the page is not told | `openURL` rejects (emulator) | `openURL` rejects (emulator) |
| Another app can claim the same scheme | Yes | Yes, prefer `https://` universal links (platform) | Yes, prefer `https://` app links (platform) |

- `connector.deepLink(target)` accepts an app scheme (`wallet://`) or an `https://` link without a fragment. `http:`, `javascript:`, `data:`, `file:` and the like are refused with `invalid_input`, because the pairing URI is appended to the link and lets its reader join the session. Tested.
- When the app does not open, the error is `wallet_unavailable`. It leaves out the URL, which contains the pairing key. Tested, emulator.
- `installedWallets` only asks; it opens nothing. A wallet whose scheme is not declared reads as not installed, so always offer a QR code or a full list too. Tested.

## What the user controls

The packages never act on these alone. The application calls them, in answer to the user:

| Action | API |
|---|---|
| Choose the wallet and leave the app | `deepLink(target)` |
| Choose where the wallet is stored | `embeddedConfig.storage` |
| Choose where the session is stored | `config.sessionStorage` |
| Unlock with a passphrase or passkey | the `EncryptedStorageAdapter` options |
| Forget the session | `disconnect()` |
| Delete the wallet and its key | the storage adapter's `clear()`. There is no undo without the recovery phrase |

## Verified on an emulator and a simulator

Android 15 (API 35) emulator and iOS 26.5 simulator, in December 2026, with `react-native` 0.88.2, `expo-secure-store` 58.0.4, `@react-native-async-storage/async-storage` 2.2.0 and `react-native-quick-crypto` 1.1.12. The wallet app was a second build of the test app.

| | Android | iOS |
|---|---|---|
| Record and session open after a restart | Yes | Yes |
| Embedded wallet saves and opens again | Yes | Yes |
| Key after a reinstall | Gone | Still there |
| Record without its key, on "another phone" | Refused, bytes unchanged | Refused, bytes unchanged |
| `deepLink` opens the wallet with the whole pairing URI | App scheme and `https://` | App scheme |
| Returning to the app, running or stopped | Yes. The session is still stored | Yes. The session is still stored |

## Not verified

- A real phone. A simulator does not enforce the iOS lock screen on the Keychain, and has no Secure Enclave.
- A change of Face ID, Touch ID or fingerprints.
- An iCloud or cable restore to another iPhone.
- `https://` universal links on iOS, which need a domain that names the wallet.
- A real wallet app and relay: approving a pairing and returning, also after the system stopped the app.
