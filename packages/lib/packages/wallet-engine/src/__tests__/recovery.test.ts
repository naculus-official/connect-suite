/**
 * Recovery paths, with synthetic wallets only.
 *
 * What has to hold when a restore goes wrong: the failure is a typed
 * WalletError, the stored bytes are untouched (another release or the right
 * passphrase may still open them), and whatever wallet was loaded before is
 * still the one that signs.
 */
import { MemoryStorageAdapter, WalletError } from "@naculus/connect-core";
import { describe, expect, it, vi } from "vitest";
import {
  KeyStoreStorageAdapter,
  type WalletBlobStore,
  type WalletKeyStore,
} from "../storage/key-store";
import type { StorageAdapter } from "../storage/types";
import type { WalletData } from "../wallet";
import { type PocketConfig, PocketWallet } from "../wallet";

// Published BIP-39 test vectors. Never funded.
const PHRASE_A =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PHRASE_B =
  "legal winner thank year wave sausage worth useful legal winner thank yellow";
const ADDRESS_A = "0x9858effd232b4033e47d90003d41ec34ecaeda94";
const PASSPHRASE = "synthetic-passphrase";

class RecordStore implements StorageAdapter {
  readonly type = "custom" as const;
  writes = 0;
  // biome-ignore lint/suspicious/noExplicitAny: tests damage arbitrary fields
  constructor(public record: any = null) {}
  isAvailable() {
    return true;
  }
  async load() {
    return this.record && JSON.parse(JSON.stringify(this.record));
  }
  async save(data: WalletData) {
    this.writes++;
    this.record = JSON.parse(JSON.stringify(data));
  }
  async clear() {
    this.record = null;
  }
}

function open(storage: StorageAdapter, extra: Partial<PocketConfig> = {}) {
  return new PocketWallet({
    storage,
    encryptionPassphrase: async () => PASSPHRASE,
    ...extra,
  });
}

async function backup(phrase = PHRASE_A, extra: Partial<PocketConfig> = {}) {
  const store = new RecordStore();
  await open(store, extra).importMnemonic(phrase);
  store.writes = 0;
  return store;
}

/** A backup whose decrypted contents are exactly `plain`. */
async function sealed(plain: unknown) {
  const { EncryptedStorageAdapter } = await import("../storage/encrypted");
  const store = new RecordStore();
  await new EncryptedStorageAdapter(store, async () => PASSPHRASE).save(
    plain as WalletData,
  );
  store.writes = 0;
  return store;
}

async function expectSafeFailure(store: RecordStore, code: string) {
  const before = JSON.stringify(store.record);
  const wallet = open(store);
  const error = await wallet.load().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe(code);
  expect((error as WalletError).message).not.toContain("abandon");
  expect(wallet.hasWallet).toBe(false);
  expect(store.writes).toBe(0);
  expect(JSON.stringify(store.record)).toBe(before);
  return error as WalletError;
}

describe("corrupted backup", () => {
  type Damage = [string, (enc: Record<string, any>) => void];
  const damage: Damage[] = [
    ["no iv", (e) => delete e.iv],
    ["no ciphertext", (e) => delete e.ciphertext],
    ["non-hex ciphertext", (e) => (e.ciphertext = "zz")],
    ["truncated ciphertext", (e) => (e.ciphertext = e.ciphertext.slice(0, -8))],
    ["flipped byte", (e) => (e.ciphertext = `00${e.ciphertext.slice(2)}`)],
    ["no wraps", (e) => (e.wraps = {})],
    ["null wraps", (e) => (e.wraps = null)],
    ["wrap is a string", (e) => (e.wraps.passphrase = "x")],
    ["wrap without key", (e) => delete e.wraps.passphrase.key],
    ["iterations 0", (e) => (e.wraps.passphrase.iterations = 0)],
    ["iterations NaN", (e) => (e.wraps.passphrase.iterations = "many")],
    ["absurd iterations", (e) => (e.wraps.passphrase.iterations = 2 ** 31)],
    ["version removed", (e) => delete e.v],
  ];
  it.each(damage)("fails safely: %s", async (_name, apply) => {
    const store = await backup();
    apply(store.record._encrypted);
    await expectSafeFailure(store, "decryption_failed");
  });

  it("fails safely when the envelope itself is not an object", async () => {
    await expectSafeFailure(
      new RecordStore({ _encrypted: "garbage" }),
      "decryption_failed",
    );
  });

  it("opens through the passphrase when only the passkey wrap is damaged", async () => {
    const store = await backup();
    store.record._encrypted.wraps.prf = { salt: null };
    const derive = vi.fn(async () => new Uint8Array(32).fill(7));
    const wallet = open(store, { prfUnlock: { derive } });
    expect(await wallet.load()).toBe(true);
    expect(wallet.address?.toLowerCase()).toBe(ADDRESS_A);
  });

  it("keeps the loaded wallet signing after a failed restore", async () => {
    const store = await backup();
    const wallet = open(store);
    await wallet.load();
    const { signature } = await wallet.signMessage("hello");
    store.record._encrypted.ciphertext = "00";
    await expect(wallet.load()).rejects.toMatchObject({
      code: "decryption_failed",
    });
    expect((await wallet.signMessage("hello")).signature).toBe(signature);
  });
});

describe("version compatibility", () => {
  const v2 = {
    mnemonic: PHRASE_A,
    accounts: [{ namespace: "eip155", address: ADDRESS_A }],
    activeNamespace: "eip155",
    createdAt: 1,
    version: 2,
  };

  it("names a newer storage format instead of blaming the passphrase", async () => {
    const store = await backup();
    store.record._encrypted.v = 3;
    const error = await expectSafeFailure(store, "decryption_failed");
    expect(error.message).toMatch(/format 3.*Update the app/);
  });

  it("names a newer record version, even one that resembles version 1", async () => {
    const store = await sealed({
      ...v2,
      version: 3,
      privateKey: "0x01",
      address: ADDRESS_A,
    });
    const error = await expectSafeFailure(store, "invalid_key");
    expect(error.message).toMatch(/version 3.*Update the app/);
  });

  it.each([
    ["accounts holds null", { ...v2, accounts: [null] }],
    ["accounts is empty", { ...v2, accounts: [] }],
    ["active namespace has no account", { ...v2, activeNamespace: "solana" }],
    ["no mnemonic", { ...v2, mnemonic: "" }],
    ["bad checksum", { ...v2, mnemonic: PHRASE_A.replace("about", "abandon") }],
    ["record is a string", "nonsense"],
  ])("refuses a malformed record: %s", async (_name, plain) => {
    await expectSafeFailure(await sealed(plain), "invalid_key");
  });

  it("opens a version 1 record made with a custom derivation path", async () => {
    const derivationPath = "m/44'/60'/1'/0/0";
    const original = open(new RecordStore(), { derivationPath });
    const data = await original.importMnemonic(PHRASE_A);
    const store = await sealed({
      mnemonic: PHRASE_A,
      privateKey: data.privateKey,
      address: data.address,
      createdAt: 1,
    });

    const wallet = open(store, { derivationPath });
    expect(await wallet.load()).toBe(true);
    expect(wallet.address).toBe(data.address);
    expect(wallet.account("eip155")?.derivationPath).toBe(derivationPath);
    // Without the path there is no way to reach that address: say no.
    await expectSafeFailure(store, "invalid_key");
  });
});

describe("account mismatch", () => {
  it("refuses a record whose address is not the phrase's", async () => {
    const store = await sealed({
      mnemonic: PHRASE_B,
      accounts: [{ namespace: "eip155", address: ADDRESS_A }],
      activeNamespace: "eip155",
      createdAt: 1,
      version: 2,
    });
    await expectSafeFailure(store, "invalid_key");
  });
});

describe("session keys across a restore", () => {
  const scope = {
    mode: "offchain" as const,
    rails: ["transfer" as const],
    expiry: Math.floor(Date.now() / 1000) + 3600,
    maxValuePerTx: 1n,
    maxTotalValue: 10n,
    allowedContracts: [`0x${"22".repeat(20)}` as `0x${string}`],
  };
  const sessions = (storage: MemoryStorageAdapter): Partial<PocketConfig> => ({
    rpcUrl: "https://rpc.invalid",
    sessionKeys: {
      storage,
      config: { pbkdf2Iterations: 1_000, unsafeAllowWeakKdf: true },
    },
  });
  const tx = { to: scope.allowedContracts[0], value: "0x1" };

  it("does not bring permissions back on a device that never had them", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const old = open(new RecordStore(), sessions(new MemoryStorageAdapter()));
    await old.importMnemonic(PHRASE_A);
    const { id } = await old.createSessionKey(scope);

    const restored = open(
      new RecordStore(),
      sessions(new MemoryStorageAdapter()),
    );
    await restored.importMnemonic(PHRASE_A);
    expect(await restored.listSessions()).toEqual([]);
    await expect(restored.sendWithSession(id, tx)).rejects.toMatchObject({
      code: "session_not_found",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("keeps a revoked permission revoked after restoring the same phrase", async () => {
    const shared = new MemoryStorageAdapter();
    const old = open(new RecordStore(), sessions(shared));
    await old.importMnemonic(PHRASE_A);
    const { id } = await old.createSessionKey(scope);
    await old.revokeSession(id);
    await old.wipe();

    const restored = open(new RecordStore(), sessions(shared));
    await restored.importMnemonic(PHRASE_A);
    expect(await restored.listSessions()).toMatchObject([
      { id, status: "revoked" },
    ]);
    expect(await restored.checkSessionScope(id, tx)).toMatchObject({
      valid: false,
    });
  });

  it("hides and refuses another wallet's permissions on the same device", async () => {
    const shared = new MemoryStorageAdapter();
    const old = open(new RecordStore(), sessions(shared));
    await old.importMnemonic(PHRASE_A);
    const { id } = await old.createSessionKey(scope);

    const other = open(new RecordStore(), sessions(shared));
    await other.importMnemonic(PHRASE_B);
    expect(await other.listSessions()).toEqual([]);
    await expect(other.revokeSession(id)).rejects.toMatchObject({
      code: "session_not_found",
    });
    await expect(other.sendWithSession(id, tx)).rejects.toMatchObject({
      code: "session_not_found",
    });
    // Still there, still active, for the wallet that owns it.
    expect(await old.listSessions()).toMatchObject([{ id, status: "active" }]);
  });
});

describe("key-store recovery (React Native)", () => {
  function device() {
    const slots: { key: string | null; blob: string | null } = {
      key: null,
      blob: null,
    };
    const keyStore: WalletKeyStore = {
      load: async () => slots.key,
      save: async (v) => void (slots.key = v),
      delete: async () => void (slots.key = null),
    };
    const blobStore: WalletBlobStore = {
      read: async () => slots.blob,
      write: async (v) => void (slots.blob = v),
      remove: async () => void (slots.blob = null),
    };
    return {
      slots,
      adapter: new KeyStoreStorageAdapter({ keyStore, blobStore }),
    };
  }

  it.each<[string, (s: { key: string | null; blob: string | null }) => void]>([
    // A cloud backup restores app files but not a this-device-only key.
    ["restored to a new phone", (s) => (s.key = null)],
    ["key replaced", (s) => (s.key = "ab".repeat(32))],
    ["key malformed", (s) => (s.key = "short")],
    ["record is not base64", (s) => (s.blob = "%%%")],
    ["record truncated", (s) => (s.blob = (s.blob as string).slice(0, 24))],
  ])("fails safely: %s", async (_name, apply) => {
    const { slots, adapter } = device();
    await adapter.save({ mnemonic: PHRASE_A } as WalletData);
    apply(slots);
    const before = { ...slots };
    await expect(adapter.load()).rejects.toMatchObject({
      name: "WalletError",
      code: "decryption_failed",
    });
    expect(slots).toEqual(before);
  });
});
