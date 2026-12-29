/**
 * A session key opens only with the scope it was created with.
 *
 * The records sit in storage as plain JSON. Whoever can write there must not
 * be able to widen a permission by editing it. Synthetic keys only.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { beforeEach, describe, expect, it } from "vitest";
import type { TransactionRequest } from "../../signing";
import { MemoryStorageAdapter } from "../../storage";
import { SessionKeyManager } from "../SessionKeyManager";
import {
  decryptPrivateKey,
  encryptPrivateKey,
  openSessionKey,
  SessionKeyStorage,
} from "../storage";
import type { SessionKeyInfo, StoredSessionKey } from "../types";

const OWNER = `0x${"a1".repeat(20)}` as const;
const PAYEE = `0x${"22".repeat(20)}` as const;
const STRANGER = `0x${"33".repeat(20)}` as const;
const TOKEN = `0x${"70".repeat(20)}` as const;
const KEY = "synthetic-encryption-key";
const kdf = { pbkdf2Iterations: 10, unsafeAllowWeakKdf: true };

const authorization = {
  signerAddress: OWNER,
  type: "offchain" as const,
  rawSignature: `0x${"12".repeat(65)}` as const,
  message: "synthetic",
};

const pay = (to: string = PAYEE, value = "0x1"): TransactionRequest => ({
  to,
  value,
  data: "0x",
  chainId: 1,
  nonce: "0x1",
  gas: "0x5208",
  maxFeePerGas: "0x1",
  maxPriorityFeePerGas: "0x1",
  type: "eip1559",
});

describe("session key record binding", () => {
  let adapter: MemoryStorageAdapter;
  let storage: SessionKeyStorage;
  let manager: SessionKeyManager;
  let key: SessionKeyInfo;

  const managerWith = (encryptionKey = KEY) =>
    new SessionKeyManager({ ...kdf, encryptionKey }, adapter);

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    storage = new SessionKeyStorage(adapter);
    manager = managerWith();
    key = await manager.createSessionKey(
      {
        mode: "offchain",
        rails: ["transfer"],
        allowedContracts: [PAYEE],
        allowedRecipients: [PAYEE],
        nativeTransfer: "empty-calldata-to-recipients",
        allowedChainIds: [1],
        maxValuePerTx: 5n,
        maxTotalValue: 10n,
        tokenAllowances: { [TOKEN]: 7n },
      },
      OWNER,
    );
    await manager.setAuthorization(key.id, authorization);
  });

  async function edit(change: (record: StoredSessionKey) => void) {
    const record = (await storage.get(key.id)) as StoredSessionKey;
    change(record);
    await storage.save(record);
  }

  it("signs with an untouched record, also from another manager", async () => {
    const sign = (m: SessionKeyManager) =>
      m.signTransactionWithSessionKey(key.id, pay());
    await expect(sign(manager)).resolves.toMatch(/^0x/);
    await expect(sign(managerWith())).resolves.toMatch(/^0x/);
  });

  it("does not depend on the order the scope was stored in", async () => {
    await edit((r) => {
      r.scope = Object.fromEntries(
        Object.entries(r.scope).reverse(),
      ) as unknown as StoredSessionKey["scope"];
    });
    await expect(
      manager.signTransactionWithSessionKey(key.id, pay()),
    ).resolves.toMatch(/^0x/);
  });

  it.each<[string, (r: StoredSessionKey) => void, TransactionRequest]>([
    [
      "per-payment limit",
      (r) => {
        r.scope.maxValuePerTx = 9n;
      },
      pay(PAYEE, "0x8"),
    ],
    [
      "total limit",
      (r) => {
        r.scope.maxTotalValue = 1_000n;
      },
      pay(),
    ],
    [
      "recipients",
      (r) => {
        r.scope.allowedRecipients = [STRANGER];
        r.scope.allowedContracts = [STRANGER];
      },
      pay(STRANGER),
    ],
    [
      "a removed limit",
      (r) => {
        delete r.scope.maxValuePerTx;
      },
      pay(PAYEE, "0x8"),
    ],
    [
      "chains",
      (r) => {
        r.scope.allowedChainIds = [1, 10];
      },
      pay(),
    ],
    [
      "expiry",
      (r) => {
        r.scope.expiry += 86_400;
      },
      pay(),
    ],
    [
      "token allowance",
      (r) => {
        r.scope.tokenAllowances = { [TOKEN]: 700n };
      },
      pay(),
    ],
    [
      "creation time",
      (r) => {
        r.createdAt += 1;
      },
      pay(),
    ],
  ])("refuses after a change to: %s", async (_name, change, tx) => {
    await edit(change);
    await expect(
      manager.signTransactionWithSessionKey(key.id, tx),
    ).rejects.toMatchObject({
      name: "WalletError",
      code: "session_key_encryption_failed",
    });
    expect((await storage.get(key.id))?.useCount).toBe(0);
  });

  it("refuses a key moved into another record", async () => {
    const other = await manager.createSessionKey(
      { ...key.scope, maxValuePerTx: 1_000n, maxTotalValue: 1_000n },
      OWNER,
    );
    await manager.setAuthorization(other.id, authorization);
    const { keyPair } = (await storage.get(key.id)) as StoredSessionKey;
    const target = (await storage.get(other.id)) as StoredSessionKey;
    await storage.save({ ...target, keyPair });
    await expect(
      manager.signTransactionWithSessionKey(other.id, pay()),
    ).rejects.toMatchObject({ code: "session_key_encryption_failed" });
  });

  it("refuses another encryption key with the same typed error", async () => {
    await expect(
      managerWith("other").signTransactionWithSessionKey(key.id, pay()),
    ).rejects.toMatchObject({ code: "session_key_encryption_failed" });
  });

  it("refuses a record whose binding marker was removed", async () => {
    await edit((r) => {
      delete r.keyPair.binding;
    });
    await expect(
      manager.signTransactionWithSessionKey(key.id, pay()),
    ).rejects.toMatchObject({ code: "session_key_expired" });
  });

  describe("records from 0.15 and earlier", () => {
    let secret: `0x${string}`;

    beforeEach(async () => {
      secret = `0x${bytesToHex(secp256k1.utils.randomSecretKey())}`;
      await edit((r) => {
        r.keyPair = encryptPrivateKey(secret, KEY, undefined, 10, undefined, {
          unsafeAllowWeakKdf: true,
        });
      });
    });

    it("no longer sign and cannot be authorized again", async () => {
      const refused = {
        code: "session_key_expired",
        message: expect.stringContaining("authorized again"),
      };
      await expect(
        manager.signTransactionWithSessionKey(key.id, pay()),
      ).rejects.toMatchObject(refused);
      await expect(
        manager.setAuthorization(key.id, authorization),
      ).rejects.toMatchObject(refused);
      expect(await manager.checkSessionScope(key.id, pay())).toMatchObject({
        valid: false,
      });
    });

    it("are listed as expired but keep their stored bytes", async () => {
      const before = await adapter.get("session_keys");
      expect(await manager.listActiveSessions()).toEqual([]);
      expect(await manager.listSessions()).toMatchObject([
        { id: key.id, status: "expired" },
      ]);
      expect(await adapter.get("session_keys")).toEqual(before);
    });

    it("can still be revoked", async () => {
      await manager.revokeSession(key.id);
      expect(await manager.listSessions()).toMatchObject([
        { id: key.id, status: "revoked" },
      ]);
    });

    it("still give up their private key, so funds can be moved", async () => {
      const record = (await storage.get(key.id)) as StoredSessionKey;
      expect(() => openSessionKey(record, KEY)).toThrow();
      expect(decryptPrivateKey(record.keyPair, KEY)).toBe(secret);
    });
  });
});
