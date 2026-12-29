# Platform capabilities: secure storage and deep links

What each platform offers, which API uses it, and what stays with the application and the user. Results of a spike for browsers, iOS and Android.

Two kinds of statement appear below. **Tested** means an automated test in this repository covers it, with synthetic storage, keystore and link stand-ins. **Platform** means it is documented by the operating system or the native library and has not been confirmed on a device here.

## Secure storage

| | Browser | iOS | Android |
|---|---|---|---|
| Where the wallet record lives | IndexedDB, or localStorage as a fallback | AsyncStorage, sealed | AsyncStorage, sealed |
| What protects it | A passphrase, plus passkey PRF where the authenticator supports it. Only with `EncryptedStorageAdapter` | A random key in the Keychain | A random key protected by the Keystore |
| API | `EncryptedStorageAdapter` over `IndexedDbStorageAdapter` (`@naculus/wallet-engine`) | `keystoreWalletStorage` (`@naculus/connect-native`) | `keystoreWalletStorage` |
| Readable by other code in the app | Yes for an unencrypted adapter: any script on the same origin | JavaScript in the app can ask for the key while the phone is unlocked | Same as iOS |
| Survives a reinstall | Not when site data is cleared | The Keychain key may, the record does not (platform) | Neither (platform) |
| Moves to a new device with a backup | No | No: the key is device-only, so a restored record does not open | Same as iOS |

`IndexedDbStorageAdapter` and `LocalStorageAdapter` do **not** encrypt. Wrap them.

### When storage refuses

| Situation | Result | Status |
|---|---|---|
| Phone locked, keystore not readable | `load` and `save` reject. The record is unchanged and opens after unlocking | Tested |
| Read or write denied | The error reaches the application. It is never reported as "no wallet" | Tested |
| Record present, key gone (restored to another phone) | `decryption_failed` | Tested |
| Stored session unreadable | Treated as no session; the user connects again | Tested |

An application must not create a wallet because loading one failed. Only `null` means that there is none. See [wallet recovery](../../lib/docs/guides/wallet-recovery.md).

## Deep links

| | Browser | iOS | Android |
|---|---|---|---|
| Opened with | `window.location.assign` | `Linking.openURL` | `Linking.openURL` |
| Can tell whether a wallet is installed | No | Only for schemes in `LSApplicationQueriesSchemes` (platform) | Only for those in the manifest's `<queries>` (platform) |
| If the app is missing | The browser decides; the page is not told | `openURL` rejects (platform) | `openURL` rejects (platform) |
| Another app can claim the same scheme | Yes | Yes, prefer `https://` universal links (platform) | Yes, prefer `https://` app links (platform) |

- `connector.deepLink(target)` accepts an app scheme (`wallet://`) or an `https://` link without a fragment. `http:`, `javascript:`, `data:`, `file:` and the like are refused with `invalid_input`, because the pairing URI is appended to the link and lets its reader join the session. Tested.
- When the app does not open, the error is `wallet_unavailable`. It leaves out the URL, which contains the pairing key. Tested.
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

## Not verified

- No test here ran on an iOS or Android device or simulator, or opened a real wallet app.
- Keychain and Keystore behavior after a reinstall, a backup restore, or a change of screen lock or biometrics.
- Returning from the wallet to the app, including when the system stopped the app in between.
- `expo-secure-store`, `@react-native-async-storage/async-storage` and `react-native` themselves. The tests use objects with the same methods.
