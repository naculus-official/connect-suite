import { describe, expect, it } from "vitest";
import { WalletError } from "./errors";
import { EncryptedStorageAdapter } from "./storage/encrypted";
import type { StorageAdapter } from "./storage/types";
import { migrateWalletData, PocketWallet, type WalletData } from "./wallet";

/**
 * WalletData version 2: one wallet, one account per namespace.
 *
 * The migration is the highest-risk part of this change — a mistake there
 * costs someone their wallet, not a render — so it is tested as its own pure
 * function before anything touches storage.
 */

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const EVM_ADDRESS = "0x9858eFFd232B4033E47d90003D41EC34EcaEda94";
const testPassphrase = async () => "test-passphrase-only";

function memoryStorage() {
  let held: unknown = null;
  const adapter: StorageAdapter = {
      type: "custom",
      isAvailable: () => true,
      save: async (d: unknown) => {
        held = JSON.parse(JSON.stringify(d));
      },
      load: async () => held as WalletData | null,
      clear: async () => {
        held = null;
      },
    };
  return {
    adapter,
    peek: () => held as Record<string, unknown> | null,
    seed: async (record: WalletData) => {
      await new EncryptedStorageAdapter(adapter, testPassphrase).save(record);
    },
  };
}

describe("migrateWalletData", () => {
  const v1 = {
    mnemonic: MNEMONIC,
    privateKey: `0x${"11".repeat(32)}`,
    address: EVM_ADDRESS,
    createdAt: 1_700_000_000_000,
    chainId: "eip155:137",
  };

  it("wraps a version 1 record without changing its key", () => {
    const migrated = migrateWalletData(v1);
    expect(migrated?.version).toBe(2);
    expect(migrated?.accounts).toHaveLength(1);
    expect(migrated?.accounts[0]).toMatchObject({
      namespace: "eip155",
      privateKey: v1.privateKey,
      address: v1.address,
    });
    expect(migrated?.activeNamespace).toBe("eip155");
  });

  it("keeps the mnemonic and chain", () => {
    const migrated = migrateWalletData(v1);
    expect(migrated?.mnemonic).toBe(MNEMONIC);
    expect(migrated?.chainId).toBe("eip155:137");
  });

  it("does not derive a Solana account during migration", () => {
    // Deriving needs async work. This has to stay pure and total: a migration
    // that can fail partway is a migration that can lose a wallet.
    const migrated = migrateWalletData(v1);
    expect(migrated?.accounts.some((a) => a.namespace === "solana")).toBe(
      false,
    );
  });

  it("passes a version 2 record through untouched", () => {
    const v2 = migrateWalletData(v1);
    expect(migrateWalletData(v2)).toBe(v2);
  });

  it.each([null, undefined, 42, "text", {}, { mnemonic: "x" }])(
    "refuses %o rather than inventing an account",
    (bad) => {
      expect(migrateWalletData(bad)).toBeNull();
    },
  );

  it("survives a version 1 record with no mnemonic", () => {
    // A raw-key import. It has no phrase and never will.
    const migrated = migrateWalletData({ ...v1, mnemonic: "" });
    expect(migrated?.mnemonic).toBe("");
    expect(migrated?.accounts).toHaveLength(1);
  });
});

describe("a wallet from a mnemonic holds both namespaces", () => {
  it("derives an account for each", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    const data = await wallet.importMnemonic(MNEMONIC);
    expect(data.accounts.map((a) => a.namespace).sort()).toEqual([
      "eip155",
      "solana",
    ]);
  });

  it("gives the EVM account the address every other wallet derives", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importMnemonic(MNEMONIC);
    expect(wallet.account("eip155")?.address.toLowerCase()).toBe(
      EVM_ADDRESS.toLowerCase(),
    );
  });

  it("keeps the two keys independent", async () => {
    // Not variants of one key. Holding one must not reveal the other.
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importMnemonic(MNEMONIC);
    expect(wallet.account("eip155")?.privateKey).not.toBe(
      wallet.account("solana")?.privateKey,
    );
  });

  it("records where each was derived", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importMnemonic(MNEMONIC);
    expect(wallet.account("eip155")?.derivationPath).toBe("m/44'/60'/0'/0/0");
    expect(wallet.account("solana")?.derivationPath).toBe("m/44'/501'/0'/0'");
  });

  it("starts on EVM and can switch", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importMnemonic(MNEMONIC);
    expect(wallet.address?.toLowerCase()).toBe(EVM_ADDRESS.toLowerCase());
    wallet.setActiveNamespace("solana");
    expect(wallet.address).toBe(wallet.account("solana")?.address);
  });

  it("refuses to activate a namespace it holds no account for", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importPrivateKey(`0x${"11".repeat(32)}`);
    expect(() => wallet.setActiveNamespace("solana")).toThrow(
      /holds no solana account/,
    );
  });
});

describe("a wallet from a raw key holds only that namespace", () => {
  it("does not invent a Solana account", async () => {
    // A raw key is on one curve. Showing a Solana account would show an
    // address the key cannot control and the user cannot recover.
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    const data = await wallet.importPrivateKey(`0x${"11".repeat(32)}`);
    expect(data.accounts).toHaveLength(1);
    expect(data.accounts[0].namespace).toBe("eip155");
  });

  it("records no derivation path, because there is none", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importPrivateKey(`0x${"11".repeat(32)}`);
    expect(wallet.account("eip155")?.derivationPath).toBeUndefined();
  });

  it("backfills nothing, and says so", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importPrivateKey(`0x${"11".repeat(32)}`);
    expect(await wallet.backfillAccounts()).toEqual([]);
  });
});

describe("loading a version 1 record", () => {
  const legacy = {
    mnemonic: MNEMONIC,
    privateKey:
      "0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727",
    address: EVM_ADDRESS.toLowerCase(),
    createdAt: 1_700_000_000_000,
  };

  it("opens without rewriting storage", async () => {
    // A read that writes is a read that can fail. The migrated shape is
    // persisted on the next explicit save instead.
    const storage = memoryStorage();
    await storage.seed(legacy as unknown as WalletData);
    const beforeLoad = storage.peek();
    const wallet = new PocketWallet({
      storage: storage.adapter as never,
      autoSave: false,
      encryptionPassphrase: testPassphrase,
    });

    expect(await wallet.load()).toBe(true);
    expect(wallet.address?.toLowerCase()).toBe(EVM_ADDRESS.toLowerCase());
    expect(storage.peek()).toEqual(beforeLoad);
  });

  it("gains its Solana account only when asked", async () => {
    // The account already exists — the same phrase in Phantom shows it — so
    // hiding it would mean the balance is visible everywhere except here.
    const storage = memoryStorage();
    await storage.seed(legacy as unknown as WalletData);
    const wallet = new PocketWallet({
      storage: storage.adapter as never,
      autoSave: false,
      encryptionPassphrase: testPassphrase,
    });
    await wallet.load();
    expect(wallet.account("solana")).toBeNull();

    const added = await wallet.backfillAccounts();
    expect(added.map((a) => a.namespace)).toEqual(["solana"]);
    expect(wallet.account("solana")?.address).toBeTruthy();
  });

  it("leaves the active namespace alone when backfilling", async () => {
    // Shown, not switched to. A user who had an Ethereum wallet yesterday
    // should not find themselves on Solana today.
    const storage = memoryStorage();
    await storage.seed(legacy as unknown as WalletData);
    const wallet = new PocketWallet({
      storage: storage.adapter as never,
      autoSave: false,
      encryptionPassphrase: testPassphrase,
    });
    await wallet.load();
    await wallet.backfillAccounts();
    expect(wallet.address?.toLowerCase()).toBe(EVM_ADDRESS.toLowerCase());
  });

  it("backfills at most once", async () => {
    const storage = memoryStorage();
    await storage.seed(legacy as unknown as WalletData);
    const wallet = new PocketWallet({
      storage: storage.adapter as never,
      autoSave: false,
      encryptionPassphrase: testPassphrase,
    });
    await wallet.load();
    await wallet.backfillAccounts();
    expect(await wallet.backfillAccounts()).toEqual([]);
    expect(wallet.accounts()).toHaveLength(2);
  });

  it("still rejects a record whose address does not match its key", async () => {
    // The integrity check predates this change and must survive it: signing
    // with a mismatched pair means transactions from an account the user does
    // not control.
    const storage = memoryStorage();
    await storage.seed({ ...legacy, address: `0x${"22".repeat(20)}` } as unknown as WalletData);
    const wallet = new PocketWallet({
      storage: storage.adapter as never,
      autoSave: false,
      encryptionPassphrase: testPassphrase,
    });
    await expect(wallet.load()).rejects.toThrow(
      /does not match its private key/,
    );
  });
});

describe("secure wipe covers every account", () => {
  it("overwrites all keys, not just the active one", async () => {
    const wallet = new PocketWallet({ autoSave: false, encryptionPassphrase: testPassphrase });
    await wallet.importMnemonic(MNEMONIC);
    const before = wallet.accounts().map((a) => a.privateKey);
    const held = wallet.getWalletData();

    wallet.destroySession();

    expect(held?.accounts.every((a, i) => a.privateKey !== before[i])).toBe(
      true,
    );
  });

  it("does not corrupt what was already persisted", async () => {
    // Wiping the live account objects must not mutate persisted ciphertext.
    const storage = memoryStorage();
    const wallet = new PocketWallet({
  encryptionPassphrase: async () => "test-passphrase-only",
      storage: storage.adapter as never,
      autoSave: true,
    });
    await wallet.generate();
    const savedRecord = storage.peek();
    expect(savedRecord).not.toBeNull();

    wallet.destroySession();

    expect(storage.peek()).toEqual(savedRecord);
  });

  it("leaves a wallet loadable again after destroySession", async () => {
    const storage = memoryStorage();
    const first = new PocketWallet({
  encryptionPassphrase: async () => "test-passphrase-only",
      storage: storage.adapter as never,
      autoSave: true,
    });
    await first.generate();
    const address = first.address;
    first.destroySession();

    const second = new PocketWallet({
      storage: storage.adapter as never,
      autoSave: false,
      encryptionPassphrase: testPassphrase,
    });
    expect(await second.load()).toBe(true);
    expect(second.address).toBe(address);
  });
});

/**
 * Migration and backup round-trip (P0 evidence).
 *
 * Each case walks one restore route end to end through real serialization
 * (JSON clone) and the real encrypted adapter, then proves the restored wallet
 * holds the same keys by comparing addresses, exported keys and signatures.
 */
describe("migration and backup round-trip", () => {
  const EVM_KEY =
    "0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727";
  const wrongPassphrase = async () => "not-the-passphrase";

  function rtStorage() {
    const s = memoryStorage();
    return {
      ...s,
      read: () => new EncryptedStorageAdapter(s.adapter, testPassphrase).load(),
    };
  }

  function rtWallet(storage: StorageAdapter, pass = testPassphrase) {
    return new PocketWallet({
      storage,
      autoSave: false,
      encryptionPassphrase: pass,
    });
  }

  function keysOf(w: PocketWallet) {
    return w
      .accounts()
      .map((a) => ({
        namespace: a.namespace,
        address: a.address,
        privateKey: a.privateKey,
        derivationPath: a.derivationPath,
      }))
      .sort((a, b) => a.namespace.localeCompare(b.namespace));
  }

  const legacyV1 = {
    mnemonic: MNEMONIC,
    privateKey: EVM_KEY,
    address: EVM_ADDRESS.toLowerCase(),
    createdAt: 1_700_000_000_000,
    chainId: "eip155:137",
  };

  it("v1 -> load -> backfill -> save -> reopen keeps the same keys", async () => {
    const storage = rtStorage();
    await storage.seed(legacyV1 as unknown as WalletData);

    const first = rtWallet(storage.adapter);
    expect(await first.load()).toBe(true);
    expect(first.account("solana")).toBeNull();
    expect((await first.backfillAccounts()).map((a) => a.namespace)).toEqual([
      "solana",
    ]);
    const signed = await first.signMessage("migration proof");
    await first.save();

    const stored = (await storage.read()) as unknown as Record<string, unknown>;
    expect(stored.version).toBe(2);
    expect(stored.mnemonic).toBe(MNEMONIC);
    expect(stored.chainId).toBe("eip155:137");
    expect(stored.createdAt).toBe(legacyV1.createdAt);
    expect(stored).not.toHaveProperty("privateKey");
    expect(stored).not.toHaveProperty("address");
    const storedAccounts = stored.accounts as Array<Record<string, unknown>>;
    expect(storedAccounts.map((a) => a.namespace).sort()).toEqual([
      "eip155",
      "solana",
    ]);
    for (const account of storedAccounts) {
      expect(account).not.toHaveProperty("privateKey");
    }
    expect(JSON.stringify(storage.peek())).not.toContain("abandon");

    const reopened = rtWallet(storage.adapter);
    expect(await reopened.load()).toBe(true);
    expect(keysOf(reopened)).toEqual(keysOf(first));
    expect(reopened.exportPrivateKey("eip155")).toBe(EVM_KEY);
    expect(await reopened.signMessage("migration proof")).toEqual(signed);
  });

  it("the migrated record does not open with the wrong passphrase", async () => {
    const storage = rtStorage();
    await storage.seed(legacyV1 as unknown as WalletData);
    const first = rtWallet(storage.adapter);
    await first.load();
    await first.backfillAccounts();
    await first.save();

    const intruder = rtWallet(storage.adapter, wrongPassphrase);
    await expect(intruder.load()).rejects.toBeInstanceOf(WalletError);
    expect(intruder.hasWallet).toBe(false);
  });

  it("mnemonic-only restore onto empty storage rebuilds, persists and reopens the same keys", async () => {
    const original = rtWallet(rtStorage().adapter);
    const { mnemonic } = await original.generate();
    const signed = await original.signMessage("backup proof");

    const target = rtStorage();
    const restored = rtWallet(target.adapter);
    expect(await restored.load()).toBe(false);
    await restored.importMnemonic(mnemonic);
    expect(keysOf(restored)).toEqual(keysOf(original));
    expect(await restored.signMessage("backup proof")).toEqual(signed);
    expect(restored.exportSolanaKeypairJson()).toBe(
      original.exportSolanaKeypairJson(),
    );

    await restored.save();
    const reopened = rtWallet(target.adapter);
    expect(await reopened.load()).toBe(true);
    expect(keysOf(reopened)).toEqual(keysOf(original));
  });

  it("refuses a phrase with one changed word", async () => {
    const restored = rtWallet(rtStorage().adapter);
    await expect(
      restored.importMnemonic(MNEMONIC.replace(/about$/, "above")),
    ).rejects.toBeInstanceOf(WalletError);
    expect(restored.hasWallet).toBe(false);
  });

  it("restores an EVM raw-key backup to the same address and signer", async () => {
    const source = rtWallet(rtStorage().adapter);
    await source.importPrivateKey(`0x${"ab".repeat(32)}`);
    const backup = source.exportPrivateKey();
    const signed = await source.signMessage("raw key proof");

    const restored = rtWallet(rtStorage().adapter);
    await restored.importPrivateKey(backup);
    expect(keysOf(restored)).toEqual(keysOf(source));
    expect(restored.account("eip155")?.derivationPath).toBeUndefined();
    expect(restored.account("solana")).toBeNull();
    expect(await restored.signMessage("raw key proof")).toEqual(signed);
  });

  it("restores a Solana raw key from both export formats", async () => {
    const source = rtWallet(rtStorage().adapter);
    await source.importMnemonic(MNEMONIC);
    const base58 = source.exportPrivateKey("solana");
    const json = source.exportSolanaKeypairJson();
    const expected = source.account("solana")?.address;

    for (const backup of [base58, json]) {
      const restored = rtWallet(rtStorage().adapter);
      await restored.importPrivateKey(backup);
      expect(restored.account("solana")?.address).toBe(expected);
      expect(restored.account("eip155")).toBeNull();
      expect(restored.exportPrivateKey("solana")).toBe(base58);
    }
  });

  it("cannot persist a raw-key wallet, so the export is the only backup", async () => {
    const storage = rtStorage();
    const w = rtWallet(storage.adapter);
    await w.importPrivateKey(`0x${"ab".repeat(32)}`);
    await expect(w.save()).rejects.toThrow(
      "A mnemonic is required to persist this wallet.",
    );
    expect(storage.peek()).toBeNull();
  });

  it("KNOWN GAP: refuses a version 1 raw-key record (no mnemonic) on load", async () => {
    // KNOWN GAP (owner decision 2026-11-08: keep current behavior, no code
    // change). A raw-key wallet stored by version 1 cannot be reopened from
    // storage; the user needs their exported key. If a migration path is
    // added later, rewrite this test to assert the new behavior.
    const storage = rtStorage();
    await storage.seed({ ...legacyV1, mnemonic: "" } as unknown as WalletData);
    const w = rtWallet(storage.adapter);
    await expect(w.load()).rejects.toThrow(
      "Stored wallet has no mnemonic to re-derive its accounts.",
    );
    expect(w.hasWallet).toBe(false);
  });

  it.each([
    [
      "an invalid mnemonic",
      { ...legacyV1, mnemonic: "abandon abandon abandon" },
      "Stored wallet mnemonic is invalid.",
    ],
    [
      "a missing address",
      { mnemonic: MNEMONIC, privateKey: EVM_KEY },
      "Stored wallet data is malformed.",
    ],
    [
      "a version 2 record with no accounts",
      {
        mnemonic: MNEMONIC,
        accounts: [],
        activeNamespace: "eip155",
        createdAt: 1,
        version: 2,
      },
      "Stored wallet data is malformed.",
    ],
  ])("refuses %s without half-restoring", async (_label, record, message) => {
    const storage = rtStorage();
    await storage.seed(record as unknown as WalletData);
    const w = rtWallet(storage.adapter);
    const loading = w.load();
    await expect(loading).rejects.toBeInstanceOf(WalletError);
    await expect(loading).rejects.toThrow(message);
    expect(w.hasWallet).toBe(false);
  });
});
