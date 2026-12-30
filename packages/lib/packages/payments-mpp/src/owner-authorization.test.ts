import {
  type SessionKeyInfo,
  SessionKeyManager,
  type StorageAdapter,
  sessionKeyAddress,
} from "@naculus/connect-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import {
  buildChargeAuthorization,
  type MppOwnerAuthorization,
  type SelectedEvmCharge,
  sessionKeyMppSigner,
} from "./index";

/**
 * The MPP signer must not pay on a policy its owner did not sign. These
 * tests edit the stored policy the way anyone with write access to the
 * manager's storage could, and check the payment is refused.
 */

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const PAYEE = "0x2222222222222222222222222222222222222222" as const;
const ATTACKER = "0x3333333333333333333333333333333333333333" as const;
const OWNER_KEY = new Uint8Array(32).fill(0x42);
const OWNER_PUBLIC_KEY = secp256k1.getPublicKey(OWNER_KEY);
const OWNER = sessionKeyAddress(`0x${bytesToHex(OWNER_PUBLIC_KEY)}`);

/** Storage whose raw records the test can rewrite. */
class EditableStorage implements StorageAdapter {
  readonly records = new Map<string, unknown>();
  isAvailable() {
    return true;
  }
  async get<T>(key: string): Promise<T | null> {
    const value = this.records.get(key);
    if (value === undefined) return null;
    return value as T;
  }
  async set<T>(key: string, value: T) {
    this.records.set(
      key,
      typeof value === "string" ? value : JSON.stringify(value),
    );
  }
  async remove(key: string) {
    this.records.delete(key);
  }
  async clear() {
    this.records.clear();
  }
  async has(key: string) {
    return this.records.has(key);
  }
  /** Rewrite every stored EVM session key's scope. */
  editScopes(edit: (scope: Record<string, unknown>) => void): number {
    let edited = 0;
    for (const [key, value] of this.records) {
      if (typeof value !== "string" || !value.includes('"scope"')) continue;
      const parsed = JSON.parse(value);
      for (const record of Array.isArray(parsed) ? parsed : [parsed]) {
        if (record?.scope) {
          edit(record.scope);
          edited++;
        }
      }
      this.records.set(key, JSON.stringify(parsed));
    }
    return edited;
  }
}

/** The grant the owner signs: binds session, key and the whole scope. */
function grantMessage(policy: SessionKeyInfo): string {
  const scope = JSON.stringify(policy.scope, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return [
    "Authorize session key",
    `Session: ${policy.id}`,
    `Session key: ${sessionKeyAddress(policy.publicKey)}`,
    `Scope: ${scope}`,
  ].join("\n");
}

function ownerSign(message: string): `0x${string}` {
  const digest = sha256(new TextEncoder().encode(message));
  const signature = secp256k1.sign(digest, OWNER_KEY, {
    prehash: false,
    format: "recovered",
  });
  return `0x${bytesToHex(signature.subarray(1))}${((signature[0] as number) + 27).toString(16)}`;
}

const ownerAuthorization: MppOwnerAuthorization = {
  expectedMessage: grantMessage,
  verify: ({ message, signature, signerAddress }) => {
    if (signerAddress.toLowerCase() !== OWNER.toLowerCase()) return false;
    const digest = sha256(new TextEncoder().encode(message));
    const compact = signature.slice(2, 130);
    return secp256k1.verify(
      Uint8Array.from(Buffer.from(compact, "hex")),
      digest,
      OWNER_PUBLIC_KEY,
      { prehash: false },
    );
  },
};

const charge = (recipient: `0x${string}`): SelectedEvmCharge => ({
  method: "evm",
  challenge: {
    params: {
      id: "synthetic-challenge",
      realm: "api.example.com",
      method: "evm",
      intent: "charge",
      request: "",
    },
    request: {},
  } as SelectedEvmCharge["challenge"],
  request: { amount: "10000", currency: USDC, recipient, chainId: 84532 },
  domain: { chainId: 84532, address: USDC, name: "USDC", version: "2" },
});

async function setup(grant: "signed" | "junk" = "signed") {
  const storage = new EditableStorage();
  const config = {
    pbkdf2Iterations: 1_000,
    unsafeAllowWeakKdf: true,
    encryptionKey: "k",
  };
  const manager = new SessionKeyManager(config, storage);
  const info = await manager.createSessionKey(
    {
      allowedContracts: [USDC],
      allowedChainIds: [84532],
      tokenAllowances: { [USDC]: 1_000_000n },
      allowedRecipients: [PAYEE],
      rails: ["mpp-charge"],
    },
    OWNER,
  );
  const message = grantMessage(info);
  await manager.setAuthorization(info.id, {
    signerAddress: OWNER,
    type: "offchain",
    message,
    rawSignature:
      grant === "signed" ? ownerSign(message) : `0x${"12".repeat(65)}`,
  });
  // A fresh manager reads storage, not the creating manager's cache.
  const reopen = () => new SessionKeyManager(config, storage);
  return { storage, info, reopen };
}

async function pay(
  manager: SessionKeyManager,
  sessionId: string,
  recipient: `0x${string}`,
  options: Parameters<typeof sessionKeyMppSigner>[2] = { ownerAuthorization },
) {
  const signer = await sessionKeyMppSigner(manager, sessionId, options);
  return signer.signTypedData(
    buildChargeAuthorization(charge(recipient), signer.address),
  );
}

describe("sessionKeyMppSigner owner authorization", () => {
  it("requires ownerAuthorization unless the unsafe skip is spelled out", async () => {
    const { info, reopen } = await setup();
    await expect(
      sessionKeyMppSigner(reopen(), info.id, {}),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      sessionKeyMppSigner(reopen(), info.id, undefined as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pays an allowed payee when the owner's grant matches the stored policy", async () => {
    const { info, reopen } = await setup();
    await expect(pay(reopen(), info.id, PAYEE)).resolves.toMatch(
      /^0x[0-9a-f]{130}$/i,
    );
  });

  it("refuses to pay after the stored recipient list is widened", async () => {
    const { storage, info, reopen } = await setup();
    expect(
      storage.editScopes((scope) => {
        scope.allowedRecipients = [PAYEE, ATTACKER];
      }),
    ).toBe(1);
    await expect(pay(reopen(), info.id, ATTACKER)).rejects.toThrow(
      /no longer matches the signed policy/,
    );
    // The original payee is refused too: the policy as a whole is unsigned.
    await expect(pay(reopen(), info.id, PAYEE)).rejects.toThrow(
      /no longer matches the signed policy/,
    );
  });

  it("refuses to pay after the stored token allowance is raised", async () => {
    const { storage, info, reopen } = await setup();
    storage.editScopes((scope) => {
      scope.tokenAllowances = { [USDC]: "1000000000000" };
    });
    await expect(pay(reopen(), info.id, PAYEE)).rejects.toThrow(
      /no longer matches the signed policy/,
    );
  });

  it("refuses a grant whose signature does not verify", async () => {
    const { info, reopen } = await setup("junk");
    await expect(pay(reopen(), info.id, PAYEE)).rejects.toThrow(
      /no longer matches the signed policy/,
    );
  });

  it("unsafeSkipOwnerAuthorization signs without checking the grant", async () => {
    // Documents what the escape hatch gives up: a grant that does not verify pays.
    const { info, reopen } = await setup("junk");
    await expect(
      pay(reopen(), info.id, PAYEE, { unsafeSkipOwnerAuthorization: true }),
    ).resolves.toMatch(/^0x[0-9a-f]{130}$/i);
  });

  it("a scope edited in storage still fails closed with unsafeSkipOwnerAuthorization", async () => {
    // The session key is sealed to its scope, so the edit breaks decryption
    // before any signature is made.
    const { storage, info, reopen } = await setup("junk");
    storage.editScopes((scope) => {
      scope.allowedRecipients = [ATTACKER];
    });
    await expect(
      pay(reopen(), info.id, ATTACKER, { unsafeSkipOwnerAuthorization: true }),
    ).rejects.toMatchObject({ code: "session_key_encryption_failed" });
  });
});
