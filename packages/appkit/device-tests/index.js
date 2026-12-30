/**
 * The app under test. It has no logic of its own: it asks the driver (run.mjs)
 * for a command, runs it against the real native modules and posts the result.
 *
 * The same code is also installed under a second id ending in `.wallet`, as
 * the "wallet app" a deep link opens. Synthetic values only.
 */
import "@walletconnect/react-native-compat";
import {
  asyncStorageSessionStorage,
  installedWallets,
  keystoreWalletStorage,
  nativeWalletConnect,
  setupNaculusNative,
} from "@naculus/connect-native";
import { WalletConnectConnector } from "@naculus/connector-walletconnect";
import { PocketWallet } from "@naculus/wallet-engine";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { registerRootComponent } from "expo";
import * as Application from "expo-application";
import * as SecureStore from "expo-secure-store";
import { createElement, useEffect, useState } from "react";
import { Linking, Platform, Text, View } from "react-native";
import { install } from "react-native-quick-crypto";

const DRIVER = "http://localhost:8765";
const APP = Application.applicationId?.endsWith(".wallet") ? "wallet" : "app";
const WALLET = {
  id: "test",
  name: "Test wallet",
  deepLink: "naculuswallet://wc",
};

// Hermes has no crypto.subtle; the embedded wallet needs it.
const hermesSubtle = typeof globalThis.crypto?.subtle;
install();
setupNaculusNative(Platform.OS);

const storage = () =>
  keystoreWalletStorage({
    secureStore: SecureStore,
    asyncStorage: AsyncStorage,
  });
const sessions = () => asyncStorageSessionStorage(AsyncStorage);
const pocket = () =>
  new PocketWallet({
    storage: storage(),
    encryptionPassphrase: async () => "synthetic-passphrase",
  });

/** A connector whose pairing never reaches a relay. */
async function pairing(uri) {
  const connector = new WalletConnectConnector({
    projectId: "synthetic",
    ...nativeWalletConnect(Linking),
    client: {
      on() {},
      off() {},
      connect: async () => ({ uri, approval: () => new Promise(() => {}) }),
    },
  });
  await connector.startPairing();
  return connector;
}

const commands = {
  env: async () => ({
    os: Platform.OS,
    version: Platform.Version,
    hermesSubtle,
    subtle: typeof globalThis.crypto?.subtle,
    randomUUID: typeof globalThis.crypto?.randomUUID,
  }),
  saveRecord: ({ record }) => storage().save(record),
  loadRecord: () => storage().load(),
  clearRecord: () => storage().clear(),
  rawRecord: () => AsyncStorage.getItem("naculus_wallet.sealed"),
  putRawRecord: ({ value }) =>
    AsyncStorage.setItem("naculus_wallet.sealed", value),
  hasKey: async () =>
    (await SecureStore.getItemAsync("naculus_wallet.key")) !== null,
  importWallet: async ({ mnemonic }) => {
    const wallet = pocket();
    await wallet.importMnemonic(mnemonic);
    return wallet.address;
  },
  loadWallet: async () => {
    const wallet = pocket();
    return (await wallet.load()) ? wallet.address : null;
  },
  saveSession: ({ session }) => sessions().save(session),
  loadSession: () => sessions().load(),
  installed: async () => (await installedWallets(Linking, [WALLET])).length,
  deepLink: async ({ target, uri }) => (await pairing(uri)).deepLink(target),
  openUrl: ({ url }) => Linking.openURL(url).then(() => null),
};

const post = (path, body) =>
  fetch(`${DRIVER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app: APP, ...body }),
  });

async function run({ id, name, args }) {
  try {
    const value = await commands[name](args ?? {});
    return { id, ok: true, value: value ?? null };
  } catch (error) {
    return {
      id,
      ok: false,
      code: error?.code ?? null,
      message: String(error?.message ?? error),
      cause: error?.cause?.code ?? null,
    };
  }
}

// The driver holds /next open until it has a command, so this needs no timer:
// React Native pauses timers while the app is in the background.
async function serve(onCommand) {
  for (;;) {
    try {
      const command = await (await fetch(`${DRIVER}/next?app=${APP}`)).json();
      if (!command.name) continue;
      onCommand(command.name);
      await post("/result", await run(command));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

const opened = (url, how) => {
  if (url) post("/event", { url, how }).catch(() => {});
};

function App() {
  const [last, setLast] = useState("waiting for the driver");
  useEffect(() => {
    Linking.getInitialURL().then((url) => opened(url, "launched"));
    const listener = Linking.addEventListener("url", ({ url }) =>
      opened(url, "resumed"),
    );
    void serve(setLast);
    return () => listener.remove();
  }, []);
  return createElement(
    View,
    { style: { flex: 1, justifyContent: "center", alignItems: "center" } },
    createElement(Text, null, `${APP}: ${last}`),
  );
}

registerRootComponent(App);
