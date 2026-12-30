/**
 * What a phone's storage and link APIs do when they refuse: synthetic stand-ins
 * only. No device, no wallet app and no real wallet material is involved, so
 * these tests say how the package reacts, not how a given OS version behaves.
 */
import type { UniversalWalletSession } from "@naculus/connect-core";
import { describe, expect, it, vi } from "vitest";
import { keystoreWalletStorage } from "./keystore";
import { asyncStorageAdapter, asyncStorageSessionStorage } from "./storage";
import type { AsyncStorageLike, SecureStoreLike } from "./types";
import { installedWallets, nativeWalletConnect } from "./walletconnect";

const denied = (what: string) => new Error(`${what}: permission denied`);

/** AsyncStorage whose reads and writes can be switched off. */
function phoneStorage() {
  const data = new Map<string, string>();
  const allow = { read: true, write: true };
  const guard = (ok: boolean, what: string) => {
    if (!ok) throw denied(what);
  };
  const storage: AsyncStorageLike = {
    getItem: async (key) => {
      guard(allow.read, "read");
      return data.get(key) ?? null;
    },
    setItem: async (key, value) => {
      guard(allow.write, "write");
      data.set(key, value);
    },
    removeItem: async (key) => {
      guard(allow.write, "write");
      data.delete(key);
    },
    getAllKeys: async () => [...data.keys()],
    multiRemove: async (keys) => {
      guard(allow.write, "write");
      for (const key of keys) data.delete(key);
    },
  };
  return { data, allow, storage };
}

/** Keychain / Keystore that throws while the phone is locked. */
function phoneKeystore() {
  const data = new Map<string, string>();
  const phone = { locked: false };
  const unlocked = <T>(run: () => T) => {
    if (phone.locked) throw denied("keystore locked");
    return run();
  };
  const secureStore: SecureStoreLike = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItemAsync: async (key) => unlocked(() => data.get(key) ?? null),
    setItemAsync: async (key, value) =>
      unlocked(() => void data.set(key, value)),
    deleteItemAsync: async (key) => unlocked(() => void data.delete(key)),
  };
  return { data, phone, secureStore };
}

// Not a mnemonic: a marker to search for in what gets stored.
const record = { mnemonic: "synthetic-marker", version: 2 } as never;

describe("wallet storage on a phone that refuses", () => {
  function wallet() {
    const disk = phoneStorage();
    const keys = phoneKeystore();
    const open = () =>
      keystoreWalletStorage({
        secureStore: keys.secureStore,
        asyncStorage: disk.storage,
      });
    return { disk, keys, open };
  }

  it("a locked keystore is an error, not a missing wallet", async () => {
    const { disk, keys, open } = wallet();
    await open().save(record);
    const sealed = [...disk.data.values()];

    keys.phone.locked = true;
    await expect(open().load()).rejects.toThrow(/locked/);
    await expect(open().save(record)).rejects.toThrow(/locked/);
    expect([...disk.data.values()]).toEqual(sealed);

    keys.phone.locked = false;
    expect(await open().load()).toEqual(record);
  });

  it("the same instance works again after the phone is unlocked", async () => {
    const { keys, open } = wallet();
    const storage = open();
    keys.phone.locked = true;
    await expect(storage.save(record)).rejects.toThrow(/locked/);
    keys.phone.locked = false;
    await storage.save(record);
    expect(await storage.load()).toEqual(record);
  });

  it("a refused write never leaves readable material behind", async () => {
    const { disk, open } = wallet();
    disk.allow.write = false;
    await expect(open().save(record)).rejects.toThrow(/denied/);
    expect(disk.data.size).toBe(0);

    disk.allow.write = true;
    await open().save(record);
    expect([...disk.data.values()].join()).not.toContain("synthetic-marker");
  });

  it("a refused read is an error, not a missing wallet", async () => {
    const { disk, open } = wallet();
    await open().save(record);
    disk.allow.read = false;
    await expect(open().load()).rejects.toThrow(/denied/);
  });

  it("a record restored to another phone does not open", async () => {
    const { disk, open } = wallet();
    await open().save(record);
    // Device-only keys do not travel with a backup.
    const other = keystoreWalletStorage({
      secureStore: phoneKeystore().secureStore,
      asyncStorage: disk.storage,
    });
    await expect(other.load()).rejects.toMatchObject({
      code: "decryption_failed",
    });
  });
});

describe("session storage on a phone that refuses", () => {
  const session = { id: "s" } as UniversalWalletSession;

  it("passes a refused read or write on to the app", async () => {
    const { allow, storage } = phoneStorage();
    const sessions = asyncStorageSessionStorage(storage);
    const adapter = asyncStorageAdapter(storage);
    allow.write = false;
    await expect(sessions.save(session)).rejects.toThrow(/denied/);
    await expect(adapter.set("a", 1)).rejects.toThrow(/denied/);
    allow.read = false;
    await expect(sessions.load()).rejects.toThrow(/denied/);
    await expect(adapter.get("a")).rejects.toThrow(/denied/);
  });

  it("starts without a session when an unreadable one cannot be removed", async () => {
    const { data, allow, storage } = phoneStorage();
    data.set("s", "{broken");
    allow.write = false;
    expect(await asyncStorageSessionStorage(storage, "s").load()).toBeNull();
  });
});

describe("deep links", () => {
  const wallets = [
    { id: "a", name: "A", deepLink: "wallet-a://wc" },
    { id: "b", name: "B", deepLink: "wallet-b://wc" },
  ];

  it("asking which wallets are installed opens nothing", async () => {
    const openURL = vi.fn();
    const canOpenURL = vi.fn(async (url: string) => {
      // iOS and Android refuse schemes the app did not declare.
      if (url.startsWith("wallet-b")) throw denied("undeclared scheme");
      return true;
    });
    const found = await installedWallets({ openURL, canOpenURL }, wallets);
    expect(found.map((w) => w.id)).toEqual(["a"]);
    expect(openURL).not.toHaveBeenCalled();
  });

  it("creating the options opens nothing, and a refusal reaches the caller", async () => {
    const openURL = vi.fn().mockRejectedValue(denied("no app"));
    const options = nativeWalletConnect({ openURL, canOpenURL: vi.fn() });
    expect(openURL).not.toHaveBeenCalled();
    await expect(options.openUrl?.("wallet-a://wc?uri=x")).rejects.toThrow();
    expect(openURL).toHaveBeenCalledTimes(1);
  });
});
