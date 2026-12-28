/**
 * What the user consented to is what the key can do.
 *
 * Every case starts from an owner's `Authorization`, compiles it to a session
 * key scope and then tries to exceed it. All keys are generated or synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Authorization,
  compileEvmSessionScope,
} from "../../authorization";
import type { TransactionRequest } from "../../signing";
import { MemoryStorageAdapter } from "../../storage";
import { SessionKeyManager } from "../SessionKeyManager";
import { SessionKeyStorage } from "../storage";
import {
  type SessionKeyTypedDataRequest,
  sessionKeyAddress,
} from "../typed-data";
import type { SessionKeyInfo } from "../types";

const OWNER = `0x${"a1".repeat(20)}` as const;
const TOKEN = `0x${"70".repeat(20)}` as const;
const OTHER_TOKEN = `0x${"71".repeat(20)}` as const;
const PAYEE = `0x${"22".repeat(20)}` as const;
const STRANGER = `0x${"33".repeat(20)}` as const;
const NOW = 1_900_000_000;
const EXPIRES_AT = NOW + 3_600;

const consent: Authorization = {
  version: 1,
  principal: `eip155:1:${OWNER}`,
  grants: [
    {
      asset: `eip155:1/erc20:${TOKEN}`,
      recipients: [PAYEE],
      maxPerPayment: 40n,
      maxTotal: 100n,
      maxCount: 5,
      rails: ["transfer", "x402-exact"],
    },
  ],
  expiresAt: EXPIRES_AT,
};

function managerOn(adapter: MemoryStorageAdapter) {
  return new SessionKeyManager(
    { pbkdf2Iterations: 10, unsafeAllowWeakKdf: true, encryptionKey: "test" },
    adapter,
  );
}

function authorizationFrom(signerAddress: `0x${string}`) {
  return {
    signerAddress,
    type: "offchain" as const,
    rawSignature: `0x${"12".repeat(65)}` as const,
    message: "synthetic",
  };
}

function pay(
  amount: bigint,
  over: { to?: string; token?: string; chainId?: number } = {},
): TransactionRequest {
  const to = (over.to ?? PAYEE).slice(2).padStart(64, "0");
  return {
    to: over.token ?? TOKEN,
    value: "0x0",
    data: `0xa9059cbb${to}${amount.toString(16).padStart(64, "0")}`,
    chainId: over.chainId ?? 1,
    nonce: "0x1",
    gas: "0x186a0",
    maxFeePerGas: "0x1",
    maxPriorityFeePerGas: "0x1",
    type: "eip1559",
  };
}

function x402(
  key: SessionKeyInfo,
  over: Partial<SessionKeyTypedDataRequest["message"]> = {},
  domain: Partial<SessionKeyTypedDataRequest["domain"]> = {},
): SessionKeyTypedDataRequest {
  return {
    domain: {
      name: "Token",
      version: "1",
      chainId: 1,
      verifyingContract: TOKEN,
      ...domain,
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: sessionKeyAddress(key.publicKey),
      to: PAYEE,
      value: "40",
      validAfter: "0",
      validBefore: String(NOW + 60),
      nonce: `0x${"01".repeat(32)}`,
      ...over,
    },
  };
}

describe("grant enforcement", () => {
  let adapter: MemoryStorageAdapter;
  let manager: SessionKeyManager;
  let key: SessionKeyInfo;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);
    adapter = new MemoryStorageAdapter();
    manager = managerOn(adapter);
    key = await grant(consent);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function grant(value: Authorization, authorize = true) {
    const compiled = compileEvmSessionScope(value, 1);
    if (!compiled.ok) throw new Error(compiled.reason);
    const info = await manager.createSessionKey(compiled.scope, OWNER);
    if (authorize) {
      await manager.setAuthorization(info.id, authorizationFrom(OWNER));
    }
    return info;
  }

  const stored = () => new SessionKeyStorage(adapter).get(key.id);
  /** Change the stored record the way damage or another release would. */
  async function tamper(change: (record: Record<string, unknown>) => void) {
    const storage = new SessionKeyStorage(adapter);
    const record = await storage.get(key.id);
    change(record as unknown as Record<string, unknown>);
    await storage.save(record!);
  }

  async function refused(tx: TransactionRequest, code: string, id = key.id) {
    const before = (await stored())?.useCount;
    await expect(
      manager.signTransactionWithSessionKey(id, tx),
    ).rejects.toMatchObject({ code });
    expect((await stored())?.useCount).toBe(before);
  }

  describe("mismatch", () => {
    it("signs a payment inside the grant", async () => {
      expect(
        await manager.signTransactionWithSessionKey(key.id, pay(40n)),
      ).toMatch(/^0x[0-9a-f]{130}$/);
    });

    it.each([
      ["payee", pay(1n, { to: STRANGER })],
      ["token", pay(1n, { token: OTHER_TOKEN })],
      ["chain", pay(1n, { chainId: 8453 })],
      ["native value", { ...pay(1n), value: "0x1" }],
      [
        "unlimited approve",
        {
          ...pay(1n),
          data: `0x095ea7b3${"0".repeat(24)}${"22".repeat(20)}${"f".repeat(64)}`,
        },
      ],
    ])("refuses another %s", async (_name, tx) => {
      await refused(tx, "session_key_scope_exceeded");
    });

    it("refuses an authorization signed by another account", async () => {
      const pending = await grant(consent, false);
      await expect(
        manager.setAuthorization(pending.id, authorizationFrom(STRANGER)),
      ).rejects.toMatchObject({ code: "session_key_invalid_input" });
      // And an unauthorized key signs nothing.
      await refused(pay(1n), "session_key_invalid_input", pending.id);
    });

    it.each<
      [
        string,
        Partial<SessionKeyTypedDataRequest["message"]>,
        Partial<SessionKeyTypedDataRequest["domain"]>,
      ]
    >([
      ["payer", { from: OWNER }, {}],
      ["payee", { to: STRANGER }, {}],
      ["chain", {}, { chainId: 8453 }],
      ["token", {}, { verifyingContract: OTHER_TOKEN }],
      ["validity past the grant", { validBefore: String(EXPIRES_AT + 1) }, {}],
      ["validity already over", { validBefore: String(NOW) }, {}],
      ["amount over the cap", { value: "41" }, {}],
    ])(
      "refuses an x402 payment with another %s",
      async (_n, message, domain) => {
        await expect(
          manager.signTypedDataWithSessionKey(
            key.id,
            x402(key, message, domain),
            "x402-exact",
          ),
        ).rejects.toMatchObject({ code: "session_key_scope_exceeded" });
        expect((await stored())?.useCount).toBe(0);
      },
    );
  });

  describe("caps", () => {
    it("holds the per-payment and total cap across both rails", async () => {
      await refused(pay(41n), "session_key_scope_exceeded");
      await manager.signTransactionWithSessionKey(key.id, pay(40n));
      await manager.signTypedDataWithSessionKey(
        key.id,
        x402(key),
        "x402-exact",
      );
      await refused(pay(21n), "session_key_scope_exceeded");
      await manager.signTransactionWithSessionKey(key.id, pay(20n));
      await refused(pay(1n), "session_key_scope_exceeded");
    });

    it("holds the payment count", async () => {
      for (let i = 0; i < 5; i++)
        await manager.signTransactionWithSessionKey(key.id, pay(1n));
      await refused(pay(1n), "session_key_max_tx_count_exceeded");
    });

    it("previews a used-up period the way signing decides it", async () => {
      key = await grant({
        ...consent,
        grants: [
          {
            ...consent.grants[0]!,
            period: { amount: 40n, seconds: 600, start: NOW },
          },
        ],
      });
      const tx = pay(40n);
      expect((await manager.checkSessionScope(key.id, tx)).valid).toBe(true);
      await manager.signTransactionWithSessionKey(key.id, tx);

      expect(await manager.checkSessionScope(key.id, tx)).toMatchObject({
        valid: false,
        reason: expect.stringContaining("Period spend"),
      });
      await refused(tx, "session_key_scope_exceeded");

      vi.setSystemTime((NOW + 600) * 1000);
      expect((await manager.checkSessionScope(key.id, tx)).valid).toBe(true);
      await manager.signTransactionWithSessionKey(key.id, tx);
    });
  });

  describe("replay", () => {
    it("charges the same payment every time it is signed", async () => {
      const same = x402(key);
      await manager.signTypedDataWithSessionKey(key.id, same, "x402-exact");
      await manager.signTypedDataWithSessionKey(key.id, same, "x402-exact");
      await expect(
        manager.signTypedDataWithSessionKey(key.id, same, "x402-exact"),
      ).rejects.toMatchObject({ code: "session_key_scope_exceeded" });
    });

    it("refuses a payment prepared for another session key", async () => {
      const other = await grant(consent);
      await expect(
        manager.signTypedDataWithSessionKey(other.id, x402(key), "x402-exact"),
      ).rejects.toMatchObject({ code: "session_key_scope_exceeded" });
    });
  });

  describe("concurrency", () => {
    it("lets racing tabs spend the total once", async () => {
      const tabs = Array.from({ length: 8 }, () => managerOn(adapter));
      const results = await Promise.allSettled(
        tabs.map((tab, i) =>
          i % 2
            ? tab.signTransactionWithSessionKey(key.id, pay(40n))
            : tab.signTypedDataWithSessionKey(key.id, x402(key), "x402-exact"),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      expect((await stored())?.accumulatedTokenSpends).toEqual({
        [TOKEN]: 80n,
      });
    });

    it("signs nothing that was asked for after a revocation", async () => {
      const other = managerOn(adapter);
      const before = manager.signTransactionWithSessionKey(key.id, pay(1n));
      const revoke = other.revokeSession(key.id);
      const after = manager.signTransactionWithSessionKey(key.id, pay(1n));
      const [first, , second] = await Promise.allSettled([
        before,
        revoke,
        after,
      ]);
      expect(first.status).toBe("fulfilled");
      expect(second).toMatchObject({
        status: "rejected",
        reason: { code: "session_key_revoked" },
      });
      expect(await stored()).toMatchObject({ status: "revoked", useCount: 1 });
    });
  });

  describe("revocation", () => {
    it("cannot be undone by authorizing the key again", async () => {
      await manager.revokeSession(key.id);
      await expect(
        manager.setAuthorization(key.id, authorizationFrom(OWNER)),
      ).rejects.toMatchObject({ code: "session_key_revoked" });
      await refused(pay(1n), "session_key_revoked");
    });

    it("stays recorded as revoked after the key would have expired", async () => {
      const storage = new SessionKeyStorage(adapter);
      await manager.revokeSession(key.id);
      vi.setSystemTime((EXPIRES_AT + 1) * 1000);
      await storage.updateStatus(key.id, "expired");
      expect((await manager.listSessions())[0]?.status).toBe("revoked");
    });

    it("is not lost to a listing that started before it", async () => {
      vi.setSystemTime((EXPIRES_AT + 1) * 1000);
      const listing = manager.listSessions();
      await managerOn(adapter).revokeSession(key.id);
      await listing;
      expect((await stored())?.status).toBe("revoked");
    });

    it("needs a new key, with its own budget, to grant again", async () => {
      await manager.signTransactionWithSessionKey(key.id, pay(40n));
      await manager.revokeSession(key.id);
      const next = await grant(consent);
      expect(next.id).not.toBe(key.id);
      expect(next.publicKey).not.toBe(key.publicKey);
      await manager.signTransactionWithSessionKey(next.id, pay(40n));
      await refused(pay(1n), "session_key_revoked");
    });
  });

  describe("expiry", () => {
    it("ends at the exact second and cannot be renewed", async () => {
      vi.setSystemTime(EXPIRES_AT * 1000 - 1);
      await manager.signTransactionWithSessionKey(key.id, pay(1n));
      vi.setSystemTime(EXPIRES_AT * 1000);
      await refused(pay(1n), "session_key_expired");
      await expect(
        manager.setAuthorization(key.id, authorizationFrom(OWNER)),
      ).rejects.toMatchObject({ code: "session_key_expired" });
      expect(await manager.listActiveSessions()).toEqual([]);
    });

    it("stays expired when the device clock moves back", async () => {
      vi.setSystemTime(EXPIRES_AT * 1000);
      await manager.listSessions();
      vi.setSystemTime(NOW * 1000);
      await refused(pay(1n), "session_key_expired");
    });
  });

  describe("damaged records", () => {
    it.each([
      ["missing", undefined],
      ["unknown", "paused"],
    ])("refuses a key whose status is %s", async (_name, status) => {
      await tamper((record) => {
        record.status = status;
      });
      await refused(pay(1n), "session_key_invalid_input");
    });

    it("treats a key without an expiry as expired, not endless", async () => {
      await tamper((record) => {
        delete (record.scope as { expiry?: number }).expiry;
      });
      await refused(pay(1n), "session_key_expired");
    });
  });
});
