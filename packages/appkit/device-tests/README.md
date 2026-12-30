# Device tests

Runs `@naculus/connect-native` and the embedded wallet with the real Keychain, Keystore, AsyncStorage and `Linking`. The *Device tests* workflow does this on an Android emulator and an iOS simulator when the native code changes, or by hand. Synthetic values and published test phrases only: never enter a real wallet here.

| File | What it does |
|---|---|
| `index.js` | The app. It runs one command at a time and posts the result |
| `prepare.mjs` | Packs the packages and installs them next to the app, outside the workspace |
| `build.sh` | Builds the app, and a second copy that plays the wallet |
| `run.mjs`, `devices.mjs` | Send the commands, control the device and print the report |

## Run it

With an emulator or a simulator already running:

```sh
pnpm build
node packages/appkit/device-tests/prepare.mjs /tmp/device-app
bash packages/appkit/device-tests/build.sh android /tmp/device-app
node packages/appkit/device-tests/run.mjs android /tmp/device-app/out
```

Use `ios` in place of `android` on a Mac. On an Apple silicon Mac set `ABI=arm64-v8a` for the Android build. The run uninstalls the test app and, on a simulator, resets its keychain, so do not point it at a simulator you use for something else. The Android run sets and removes a screen lock PIN and changes the backup transport.

`pass` and `FAIL` compare with [platform capabilities](../docs/platform-capabilities.md). `seen` records platform behavior the packages do not control.
