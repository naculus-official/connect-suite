/**
 * SessionKeyManager
 *
 * Manages ephemeral session keys for automated transaction signing
 * without wallet popups. Session keys are:
 *
 * - Short-lived (configurable expiry, default 24h)
 * - Scoped (limits on value, gas, contracts, methods, chain)
 * - Revocable (local revoke instantly invalidates)
 * - Encrypted at rest (AES-256-GCM via @noble/ciphers, PBKDF2-SHA256 key)
 *
 * Uses standard secp256k1 key pairs generated client-side.
 * Private keys are encrypted before storage and decrypted only in memory.
 *
 * @see docs/features/session-keys.md
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils.js";
import { isValidAddress, isZeroAddress } from "../address-validation";
import {
  snapshotTransaction,
  TransactionInputError,
  type TransactionRequest,
  transactionSigningHash,
} from "../signing";
import type { StorageAdapter } from "../storage";
import {
  buildDelegation,
  DELEGATION_FRAMEWORK,
  delegationHash,
  delegationSigningDigest,
  encodePermissionContext,
  encodeRedeemDelegationsWithContext,
  encodeSingleExecution,
  type FrameworkDelegation,
  type FrameworkExecution,
} from "./delegation-framework";
import { createSessionKeyError } from "./errors";
import { openSessionKey, SessionKeyStorage, sealSessionKey } from "./storage";
import {
  type SessionKeyTypedDataRequest,
  sessionKeyAddress,
  snapshotTypedDataRequest,
  typedDataAsTransaction,
  typedDataDigest,
  validateTypedDataRequest,
} from "./typed-data";
import type {
  ScopeCheckResult,
  SessionKeyBundle,
  SessionKeyInfo,
  SessionKeyManagerConfig,
  SessionKeyRail,
  SessionKeyScope,
  SessionKeyTransaction,
  SignedAuthorization,
  StoredSessionKey,
} from "./types";
import { DEFAULT_SESSION_KEY_CONFIG } from "./types";

const SESSION_KEY_RAILS: readonly SessionKeyRail[] = [
  "transfer",
  "x402-exact",
  "mpp-charge",
];
/** Rails whose payment is an EIP-3009 TransferWithAuthorization signature. */
const EIP3009_RAILS: readonly SessionKeyRail[] = ["x402-exact", "mpp-charge"];

function hasValidSessionKeyRails(value: unknown): value is SessionKeyRail[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    new Set(value).size === value.length &&
    value.every((rail) => SESSION_KEY_RAILS.includes(rail))
  );
}

type OffchainAuthorizationVerifier = (input: {
  message: string;
  signature: `0x${string}`;
  signerAddress: `0x${string}`;
}) => boolean | Promise<boolean>;

/** The time a period-limited spend is counted at, in seconds. */
type PeriodClock = { at: number; marginSeconds: number };

type TokenSpend = {
  tokenAddress: `0x${string}`;
  amount: bigint;
  allowance: bigint;
  /** Decoded transfer destination, for the recipient allowlist. */
  recipient: `0x${string}`;
};

type TokenSpendDecodeResult =
  | { spend: TokenSpend; reason?: never }
  | { spend?: never; reason: string }
  | { spend?: never; reason?: never };

const UNBOUND_KEY =
  "It was created by an earlier release and has to be authorized again.";
const ERC20_TRANSFER_SELECTOR = "0xa9059cbb";
const ERC20_TRANSFER_FROM_SELECTOR = "0x23b872dd";

// ─── Helpers ───────────────────────────────────────────────────────────

/**
 * Generate a UUID v4 string (pure JS, no deps).
 */
function uuidv4(): string {
  const bytes = randomBytes(16);
  // Set version 4
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  // Set variant
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Compute a deterministic encryption password from a config salt or entropy.
 */
function deriveEncryptionPassword(config: SessionKeyManagerConfig): string {
  if (config.encryptionKey && config.encryptionKey.length > 0) {
    return config.encryptionKey;
  }
  // `encryptionKey` should be supplied by the host wallet. The deterministic
  // fallback is retained for backwards compatibility with existing records,
  // but is intentionally documented as unsuitable for high-value storage.
  const prefix =
    config.storagePrefix ?? DEFAULT_SESSION_KEY_CONFIG.storagePrefix;
  // Preserve the pre-0.2 derivation when no salt is supplied so existing
  // encrypted records remain decryptable after upgrading.
  const base = config.encryptionSalt
    ? `${prefix}::${config.encryptionSalt}::session_key_encryption_v1`
    : `${prefix}::session_key_encryption_v1`;
  // @noble/hashes 2.x takes bytes only. 1.x accepted a string and UTF-8
  // encoded it internally, so encoding here explicitly produces the identical
  // digest — which it must: this salt derives the key that existing encrypted
  // session records were sealed with.
  return sha256(new TextEncoder().encode(base)).reduce(
    (s, b) => s + b.toString(16).padStart(2, "0"),
    "",
  );
}

function decodeScopedTokenSpend(
  scope: SessionKeyScope,
  tx: SessionKeyTransaction,
): TokenSpendDecodeResult {
  if (!tx.to || !scope.tokenAllowances) return {};

  const allowanceEntry = Object.entries(scope.tokenAllowances).find(
    ([tokenAddress]) => tokenAddress.toLowerCase() === tx.to?.toLowerCase(),
  );
  if (!allowanceEntry) return {};

  const [tokenAddress, allowance] = allowanceEntry as [`0x${string}`, bigint];
  const data = tx.data;
  if (!data || !/^0x[0-9a-fA-F]+$/.test(data)) {
    return {
      reason: `ERC-20 calldata is required for token allowance ${tokenAddress}`,
    };
  }

  const selector = data.slice(0, 10).toLowerCase();
  let amountStart: number;
  let expectedLength: number;
  let recipientStart: number;
  if (selector === ERC20_TRANSFER_SELECTOR) {
    recipientStart = 10;
    amountStart = 74;
    expectedLength = 138;
  } else if (selector === ERC20_TRANSFER_FROM_SELECTOR) {
    recipientStart = 74;
    amountStart = 138;
    expectedLength = 202;
  } else {
    return {
      reason: `Method ${selector} is not permitted for token allowance ${tokenAddress}`,
    };
  }

  if (data.length !== expectedLength) {
    return {
      reason: `ERC-20 ${selector} calldata must use the exact ABI length`,
    };
  }

  return {
    spend: {
      tokenAddress,
      amount: BigInt(`0x${data.slice(amountStart, amountStart + 64)}`),
      allowance,
      recipient: `0x${data.slice(recipientStart + 24, recipientStart + 64)}`,
    },
  };
}

/**
 * The digest a transaction is signed under, as 0x-hex. Invalid input is
 * refused as session_key_invalid_input, not passed through.
 */
function transactionDigest(tx: TransactionRequest): `0x${string}` {
  try {
    return `0x${bytesToHex(transactionSigningHash(tx))}`;
  } catch (err) {
    if (err instanceof TransactionInputError) {
      throw createSessionKeyError("session_key_invalid_input", err.message);
    }
    throw err;
  }
}

const PLAIN_TRANSACTION_EIP7702_REFUSAL =
  "A plain session transaction cannot be an EIP-7702 transaction; delegation redemptions use signTransactionDelegationRedemption.";

const REDEMPTION_EIP7702_REFUSAL =
  "The redemption transaction must not carry an EIP-7702 authorization list.";

/**
 * A type-4 transaction carries an authorization list that sets code on the
 * signer's account. Only a delegation redemption may be signed for an eip7702
 * key, so every other bound path refuses it before the digest is computed.
 */
function refuseEip7702Transaction(
  tx: TransactionRequest,
  message: string,
): void {
  if (tx.type === "eip7702" || tx.authorizationList !== undefined) {
    throw createSessionKeyError("session_key_scope_exceeded", message);
  }
}

/**
 * One snapshot of a caller transaction. The guard, the digest and the scope
 * facts all read this copy, so a getter on the caller's object is read once
 * and cannot give the guard one value and the hash another. Invalid input is
 * refused as session_key_invalid_input, the same as `transactionDigest`.
 */
function snapshotSessionTransaction(
  tx: TransactionRequest,
): TransactionRequest {
  try {
    return snapshotTransaction(tx);
  } catch (err) {
    if (err instanceof TransactionInputError) {
      throw createSessionKeyError("session_key_invalid_input", err.message);
    }
    throw err;
  }
}

/** The scope-check facts of a transaction, taken from that same transaction. */
function transactionFacts(tx: TransactionRequest): SessionKeyTransaction {
  return {
    to: tx.to,
    value: tx.value ?? "0x0",
    data: tx.data ?? "0x",
    chainId: tx.chainId,
    gas: tx.gas,
  };
}

/**
 * Snapshot `tx`, refuse it if it is an EIP-7702 transaction, then derive the
 * digest and the scope facts from that one snapshot.
 */
function deriveSessionTransaction(
  tx: TransactionRequest,
  eip7702Refusal: string,
): { digest: `0x${string}`; facts: SessionKeyTransaction } {
  const snapshot = snapshotSessionTransaction(tx);
  refuseEip7702Transaction(snapshot, eip7702Refusal);
  return {
    digest: transactionDigest(snapshot),
    facts: transactionFacts(snapshot),
  };
}

function accumulatedTokenSpend(
  spends: StoredSessionKey["accumulatedTokenSpends"],
  tokenAddress: string,
): bigint {
  if (!spends) return 0n;
  const entry = Object.entries(spends).find(
    ([address]) => address.toLowerCase() === tokenAddress.toLowerCase(),
  );
  return entry?.[1] ?? 0n;
}

// ─── SessionKeyManager ─────────────────────────────────────────────────

export class SessionKeyManager {
  private config: Required<SessionKeyManagerConfig>;
  private storage: SessionKeyStorage;
  private encryptionPassword: string;
  private activeBundle: SessionKeyBundle | null = null;
  private cache: Map<string, StoredSessionKey> = new Map();
  private sessionLocks: Map<string, Promise<void>> = new Map();

  constructor(
    config?: SessionKeyManagerConfig,
    storageAdapter?: StorageAdapter,
  ) {
    this.config = { ...DEFAULT_SESSION_KEY_CONFIG, ...config };
    if (
      !Number.isSafeInteger(this.config.maxExpiryMs) ||
      this.config.maxExpiryMs <= 0 ||
      !Number.isSafeInteger(this.config.defaultExpiryMs) ||
      this.config.defaultExpiryMs <= 0 ||
      this.config.defaultExpiryMs > this.config.maxExpiryMs
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "defaultExpiryMs and maxExpiryMs must be positive safe integers, and defaultExpiryMs cannot exceed maxExpiryMs",
      );
    }
    this.storage = new SessionKeyStorage(storageAdapter);
    this.encryptionPassword = deriveEncryptionPassword(this.config);
  }

  /**
   * Check whether the storage backend is available.
   */
  isStorageAvailable(): boolean {
    return this.storage.isAvailable();
  }

  // ─── Create ──────────────────────────────────────────────────────────

  /**
   * Create a new session key (secp256k1 keypair).
   *
   * Generates a fresh key pair, encrypts the private key,
   * persists to storage, and returns public session info.
   *
   * @param scope - Optional scope overrides. Missing fields use defaults.
   * @param signerAddress - The main wallet address that authorizes this session
   * @returns Public session key info (no private key exposed)
   */
  async createSessionKey(
    scope?: Partial<SessionKeyScope>,
    signerAddress?: `0x${string}`,
  ): Promise<SessionKeyInfo> {
    // Validate scope
    const fullScope = this.resolveScope(scope);
    this.validateScopeInput(fullScope);

    if (
      signerAddress !== undefined &&
      (!isValidAddress(signerAddress, "eip155") || isZeroAddress(signerAddress))
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "signerAddress must be a non-zero EVM address",
      );
    }

    if (
      this.config.requireAllowedContracts &&
      (!fullScope.allowedContracts ||
        fullScope.allowedContracts.length === 0) &&
      fullScope.nativeTransfer !== "empty-calldata-to-recipients"
    ) {
      throw createSessionKeyError(
        "session_key_required_fields_missing",
        "allowedContracts is required when requireAllowedContracts is enabled",
      );
    }

    // Generate secp256k1 key pair
    const privateKeyBytes = secp256k1.utils.randomSecretKey();
    const publicKeyBytes = secp256k1.getPublicKey(privateKeyBytes);
    const publicKeyHex = `0x${bytesToHex(publicKeyBytes)}` as `0x${string}`;
    const privateKeyHex = `0x${bytesToHex(privateKeyBytes)}` as `0x${string}`;

    const now = Date.now();
    const fixed = { id: uuidv4(), createdAt: now, scope: fullScope };
    const stored: StoredSessionKey = {
      ...fixed,
      keyPair: sealSessionKey(
        fixed,
        privateKeyHex,
        publicKeyHex,
        this.encryptionPassword,
        this.config.pbkdf2Iterations,
        { unsafeAllowWeakKdf: this.config.unsafeAllowWeakKdf },
      ),
      authorization: {
        signerAddress:
          signerAddress ??
          ("0x0000000000000000000000000000000000000000" as `0x${string}`),
        type: fullScope.mode,
        rawSignature: undefined,
      },
      status: "active",
      lastUsedAt: now,
      useCount: 0,
    };

    // Persist
    await this.storage.save(stored);
    this.cache.set(stored.id, stored);

    // Return public info
    return this.toSessionKeyInfo(stored);
  }

  // ─── List ────────────────────────────────────────────────────────────

  /**
   * List all session keys (active, revoked, or expired).
   * Automatically marks expired keys. A key made by 0.15 or earlier, whose scope is
   * not bound to the key, is listed as expired: it no longer signs.
   */
  async listSessions(): Promise<SessionKeyInfo[]> {
    const keys = await this.refreshCache();
    return keys.map((k) => this.toSessionKeyInfo(k));
  }

  /**
   * List only active session keys.
   */
  async listActiveSessions(): Promise<SessionKeyInfo[]> {
    const keys = await this.refreshCache();
    return keys
      .filter((k) => k.status === "active")
      .map((k) => this.toSessionKeyInfo(k));
  }

  // ─── Revoke ──────────────────────────────────────────────────────────

  /**
   * Revoke a session key by ID.
   * Sets status to "revoked" and invalidates the cached bundle.
   *
   * Revocation is device-local: it stops this manager (and any other tab
   * sharing its storage) from signing with the key. A `SessionKeyBundle`
   * already handed out by `getSessionBundle()` holds the raw private key and
   * cannot be recalled; nor can anything the host did with it. For a key that
   * must be revocable after export, use an on-chain (EIP-7702 / AA module)
   * policy instead of an off-chain one.
   */
  async revokeSession(sessionId: string): Promise<void> {
    await this.storage.withKeyLock(sessionId, async () => {
      await this.storage.updateStatus(sessionId, "revoked");
      this.cache.delete(sessionId);

      if (this.activeBundle?.id === sessionId) {
        this.activeBundle = null;
      }
    });
  }

  // ─── Get Bundle (decrypted, for signing) ─────────────────────────────

  /**
   * Get a decrypted session key bundle for transaction signing.
   * Validates expiry and status before returning.
   *
   * The bundle contains the raw private key. Once returned, `revokeSession()`
   * can no longer stop its use — only this manager's own signing paths honour
   * revocation. Refused for every session key (keys always carry rails since
   * 0.14), since the raw key could sign any digest. Use
   * `signTransactionWithSessionKey()`, which never releases the key.
   *
   * @param sessionId - The session key ID
   * @returns Decrypted SessionKeyBundle or throws
   */
  async getSessionBundle(sessionId: string): Promise<SessionKeyBundle> {
    // Always re-read the record before returning a cached private key. A
    // second tab may have revoked or changed authorization since the last
    // call; returning a stale bundle would bypass that lifecycle decision.
    const stored = await this.readStoredSession(sessionId);
    if (!stored) {
      throw createSessionKeyError("session_key_not_found", sessionId);
    }

    this.validateSessionStatus(stored);
    // The raw key signs any digest. Every session key is refused here, so the
    // private key is never decrypted or returned.
    this.refuseRawDigest(stored);
  }

  // ─── Use Session Key (sign transaction) ──────────────────────────────

  /**
   * Sign a caller-supplied digest using a session key.
   *
   * Refused for every key with rails. Nothing ties `messageHash` to `tx`, so
   * the signature could cover a different transaction than the one the scope
   * checked. Use `signTransactionWithSessionKey()` (transactions) or
   * `signTypedDataWithSessionKey()` (EIP-3009), which derive the digest.
   *
   * @param sessionId - The session key ID
   * @param messageHash - The 32-byte message hash to sign (0x-prefixed hex)
   * @returns secp256k1 signature as hex
   */
  async signWithSessionKey(
    sessionId: string,
    messageHash: `0x${string}`,
    tx: SessionKeyTransaction = {},
  ): Promise<`0x${string}`> {
    // Refused for every scope with rails: a caller digest cannot be bound to
    // the transaction it signs. Use signTransactionWithSessionKey.
    return this.refuseRawDigestFor(sessionId);
  }

  /**
   * Revalidate a signed off-chain policy, then refuse the caller-supplied
   * digest exactly as `signWithSessionKey()` does for every key with rails.
   * Use `signTypedDataWithVerifiedOffchainAuthorization()` or the bound
   * transaction paths instead.
   */
  async signWithVerifiedOffchainAuthorization(
    sessionId: string,
    buildExpectedMessage: (policy: SessionKeyInfo) => string,
    verify: OffchainAuthorizationVerifier,
    messageHash: `0x${string}`,
    tx: SessionKeyTransaction = {},
  ): Promise<`0x${string}`> {
    return this.storage.withKeyLock(sessionId, () =>
      this.withSessionLock(sessionId, async () => {
        this.assertMessageHash(messageHash);
        const stored = await this.readStoredSession(sessionId);
        if (!stored) {
          throw createSessionKeyError("session_key_not_found", sessionId);
        }
        await this.assertStoredOffchainPolicyCurrent(
          stored,
          buildExpectedMessage,
          verify,
        );
        this.refuseRawDigest(stored);
      }),
    );
  }

  /**
   * Sign EIP-712 typed data with a session key. Only EIP-3009
   * `TransferWithAuthorization` is understood; the manager computes the
   * digest from the request it checked, so nothing else can be signed under
   * this name. Policy is applied to the equivalent `transfer(to, value)` on
   * the token, plus: `from` must be the session key's own address,
   * `validBefore` must fall inside the session's lifetime.
   */
  async signTypedDataWithSessionKey(
    sessionId: string,
    request: SessionKeyTypedDataRequest,
    rail: "x402-exact" | "mpp-charge",
  ): Promise<`0x${string}`> {
    return this.withStoredSession(sessionId, (stored) =>
      this.signTypedDataStored(stored, request, rail),
    );
  }

  /** As signTypedDataWithSessionKey, revalidating the off-chain policy first. */
  async signTypedDataWithVerifiedOffchainAuthorization(
    sessionId: string,
    buildExpectedMessage: (policy: SessionKeyInfo) => string,
    verify: OffchainAuthorizationVerifier,
    request: SessionKeyTypedDataRequest,
    rail: "x402-exact" | "mpp-charge",
  ): Promise<`0x${string}`> {
    return this.withStoredSession(sessionId, async (stored) => {
      await this.assertStoredOffchainPolicyCurrent(
        stored,
        buildExpectedMessage,
        verify,
      );
      return this.signTypedDataStored(stored, request, rail);
    });
  }

  /**
   * Typed-data checks, then signing. Callers hold the key and session locks
   * and have already loaded `stored`.
   */
  private async signTypedDataStored(
    stored: StoredSessionKey,
    request: SessionKeyTypedDataRequest,
    rail: "x402-exact" | "mpp-charge",
  ): Promise<`0x${string}`> {
    // One copy for the check, the scope mapping and the digest.
    if (stored.scope.mode === "eip7702") {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "An eip7702 session key signs only delegation redemptions (signDelegationRedemption).",
      );
    }
    const snapshot = snapshotTypedDataRequest(request);
    const tx = this.typedDataToScopedTransaction(stored, snapshot, rail);
    return this.signStoredSessionKey(stored, typedDataDigest(snapshot), tx);
  }

  /**
   * A raw digest cannot be tied to the transaction it is signed for: the
   * manager would sign the 32 bytes it is handed, while the scope check sees
   * whatever `tx` the caller describes. A harmless `transfer(payee, 0)` could
   * accompany the digest of a transfer to anyone (independent review,
   * 2026-09-23). So every key with valid rails refuses a caller-supplied
   * digest: `signWithSessionKey`, `signWithVerifiedOffchainAuthorization`,
   * `signDelegationRedemption` and `getSessionBundle`. Only paths where the
   * manager derives the digest itself may sign: `signTransactionWithSessionKey`,
   * `signTransactionDelegationRedemption` and `signTypedDataWithSessionKey`.
   */
  private refuseRawDigest(stored: StoredSessionKey): never {
    if (!hasValidSessionKeyRails(stored.scope.rails)) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        `rails must list distinct values from ${SESSION_KEY_RAILS.join(", ")}`,
      );
    }
    // An eip7702 key signs only its delegation redemptions; a raw digest or
    // its exported key would let it sign anything its address can send.
    if (stored.scope.mode === "eip7702") {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "An eip7702 session key signs only delegation redemptions (signDelegationRedemption).",
      );
    }
    if (
      stored.scope.allowedRecipients &&
      stored.scope.allowedRecipients.length > 0
    ) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "This session key limits recipients; a raw digest cannot be bound to a recipient. Use signTransactionWithSessionKey.",
      );
    }
    throw createSessionKeyError(
      "session_key_scope_exceeded",
      "A raw digest cannot be bound to the transaction it signs. Use signTransactionWithSessionKey (or signTransactionDelegationRedemption for a delegation redemption, signTypedDataWithSessionKey for EIP-3009).",
    );
  }

  /** Typed-data-specific refusals, then the transaction the scope check sees. */
  private typedDataToScopedTransaction(
    stored: StoredSessionKey,
    request: SessionKeyTypedDataRequest,
    rail: "x402-exact" | "mpp-charge",
  ): SessionKeyTransaction {
    const structural = validateTypedDataRequest(request);
    if (structural) {
      throw createSessionKeyError("session_key_scope_exceeded", structural);
    }
    // Default-deny: a scope that names no EIP-3009 rail (including one with
    // no `rails` at all) never signs a TransferWithAuthorization, so a
    // transfer-only grant cannot become an x402/MPP charge signature.
    if (!EIP3009_RAILS.includes(rail) || !stored.scope.rails?.includes(rail)) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        `TransferWithAuthorization needs the ${rail} rail in the session scope`,
      );
    }
    // The amount must count against something. Without a tokenAllowances
    // entry for this token the equivalent transfer has no budget, and the
    // scope check would let any value through.
    const token = request.domain.verifyingContract.toLowerCase();
    if (
      !stored.scope.tokenAllowances ||
      !Object.keys(stored.scope.tokenAllowances).some(
        (address) => address.toLowerCase() === token,
      )
    ) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "TransferWithAuthorization requires a tokenAllowances entry for the token",
      );
    }
    const selfAddress = sessionKeyAddress(stored.keyPair.publicKey);
    if (request.message.from.toLowerCase() !== selfAddress.toLowerCase()) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "TransferWithAuthorization.from must be the session key's own address",
      );
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const validBefore = Number(request.message.validBefore);
    const validAfter = Number(request.message.validAfter);
    if (validBefore <= nowSec) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "TransferWithAuthorization.validBefore is already in the past",
      );
    }
    if (validBefore > stored.scope.expiry) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "TransferWithAuthorization.validBefore outlives the session key",
      );
    }
    if (validAfter >= validBefore) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "TransferWithAuthorization validity window is empty",
      );
    }
    return typedDataAsTransaction(request);
  }

  /**
   * Check whether a session key's scope allows a given transaction.
   * Reads the authoritative usage counters before returning.
   */
  async checkSessionScope(
    sessionId: string,
    tx: SessionKeyTransaction,
  ): Promise<ScopeCheckResult> {
    let stored: StoredSessionKey | null;
    try {
      stored = await this.readStoredSession(sessionId);
    } catch (error) {
      return {
        valid: false,
        reason:
          error instanceof Error
            ? error.message
            : "Session key storage unavailable",
      };
    }
    if (!stored) {
      return { valid: false, reason: "Session key not found" };
    }

    try {
      this.validateSessionStatus(stored);
    } catch (e: any) {
      return { valid: false, reason: e.message ?? "Session key invalid" };
    }

    return this.checkScopeAgainstTx(
      stored.scope,
      stored.useCount,
      tx,
      stored.accumulatedValue,
      stored.accumulatedGas,
      stored.accumulatedTokenSpends,
      stored.periodUsage,
    );
  }

  // ─── Update Authorization ────────────────────────────────────────────

  /**
   * Attach a signed authorization (e.g., EIP-7702 or off-chain signature)
   * to an existing session key.
   */
  async setAuthorization(
    sessionId: string,
    authorization: SignedAuthorization,
  ): Promise<void> {
    await this.storage.withKeyLock(sessionId, async () => {
      const stored = await this.readStoredSession(sessionId);
      if (!stored) {
        throw createSessionKeyError("session_key_not_found", sessionId);
      }
      // A revoked or expired key is not brought back by a new signature:
      // reauthorizing means a new key with its own scope and budget.
      this.validateSessionStatus(stored);
      if (
        authorization.type !== stored.scope.mode ||
        !isValidAddress(authorization.signerAddress, "eip155") ||
        isZeroAddress(authorization.signerAddress) ||
        (stored.authorization.signerAddress !==
          "0x0000000000000000000000000000000000000000" &&
          authorization.signerAddress.toLowerCase() !==
            stored.authorization.signerAddress.toLowerCase())
      ) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "Authorization type or signer address does not match the session key",
        );
      }
      if (authorization.type === "eip7702") {
        // Unverified bytes here used to authorize the key. An eip7702 key is
        // authorized only by a delegation whose signature and caveats were
        // checked: prepareDelegation → owner signs → attachDelegation.
        throw createSessionKeyError(
          "session_key_invalid_input",
          "EIP-7702 session keys are authorized with attachDelegation, not setAuthorization",
        );
      }
      if (
        authorization.type === "offchain" &&
        !/^0x[0-9a-fA-F]{130}$/.test(authorization.rawSignature ?? "")
      ) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "Off-chain authorization requires a 65-byte EVM signature",
        );
      }
      stored.authorization = authorization;
      await this.storage.save(stored);
      this.cache.set(stored.id, stored);
    });
  }

  // ─── EIP-7702 delegation (MetaMask Delegation Framework) ──────────────

  /**
   * The unsigned delegation from the session's owner to its session key, for
   * `chainId`. The owner signs `delegationTypedData(delegation)` (or its
   * digest) and hands the signature to `attachDelegation`. Refuses a scope the
   * chain cannot enforce (see caveatsFromScope).
   */
  async prepareDelegation(
    sessionId: string,
    chainId: number,
    salt?: bigint,
  ): Promise<FrameworkDelegation> {
    const stored = await this.readStoredSession(sessionId);
    if (!stored) {
      throw createSessionKeyError("session_key_not_found", sessionId);
    }
    this.validateSessionStatus(stored);
    return this.delegationFor(stored, chainId, salt);
  }

  private delegationFor(
    stored: StoredSessionKey,
    chainId: number,
    salt: bigint | undefined,
  ): FrameworkDelegation {
    if (stored.scope.mode !== "eip7702") {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "Only an eip7702 session key has a delegation",
      );
    }
    const owner = stored.authorization.signerAddress;
    if (!isValidAddress(owner, "eip155") || isZeroAddress(owner)) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "An eip7702 session key needs its owner address (createSessionKey signerAddress)",
      );
    }
    return buildDelegation({
      delegator: owner,
      delegate: sessionKeyAddress(stored.keyPair.publicKey),
      scope: stored.scope,
      chainId,
      salt,
      forbiddenMethods: this.config.forbiddenMethods,
    });
  }

  /**
   * Authorize an eip7702 session key with the owner's signed delegation.
   *
   * The delegation must be exactly the one `prepareDelegation` builds for
   * this key, scope and chain (compared by hash), and the signature must
   * recover to the owner over its EIP-712 digest — the same check the
   * owner's EIP7702StatelessDeleGator makes on chain (ECDSA.recover ==
   * address(this)), so a delegation accepted here is one the chain accepts.
   */
  async attachDelegation(
    sessionId: string,
    delegation: FrameworkDelegation,
    signature: `0x${string}`,
  ): Promise<void> {
    await this.storage.withKeyLock(sessionId, async () => {
      const stored = await this.readStoredSession(sessionId);
      if (!stored) {
        throw createSessionKeyError("session_key_not_found", sessionId);
      }
      this.validateSessionStatus(stored);
      if (
        !delegation ||
        typeof delegation.salt !== "bigint" ||
        !Number.isSafeInteger(delegation.chainId)
      ) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "A delegation from prepareDelegation is required",
        );
      }
      const expected = this.delegationFor(
        stored,
        delegation.chainId,
        delegation.salt,
      );
      if (delegationHash(expected) !== delegationHash(delegation)) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "The delegation does not match this session key's scope",
        );
      }
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature ?? "")) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "The delegation signature must be 65 bytes",
        );
      }
      const sig = hexToBytes(signature.slice(2));
      const v = sig[64] as number;
      let recovered: string | null = null;
      try {
        if (v === 27 || v === 28) {
          const signatureObject = secp256k1.Signature.fromBytes(
            sig.slice(0, 64),
            "compact",
          );
          // OpenZeppelin ECDSA (used by the DeleGator) rejects high-s.
          if (!signatureObject.hasHighS()) {
            const point = signatureObject
              .addRecoveryBit(v - 27)
              .recoverPublicKey(
                hexToBytes(delegationSigningDigest(expected).slice(2)),
              );
            recovered = sessionKeyAddress(`0x${point.toHex(true)}`);
          }
        }
      } catch {
        recovered = null;
      }
      const owner = stored.authorization.signerAddress;
      if (!recovered || recovered.toLowerCase() !== owner.toLowerCase()) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "The delegation signature does not recover to the owner",
        );
      }
      stored.authorization = {
        type: "eip7702",
        signerAddress: owner,
        authorization: encodePermissionContext([{ ...expected, signature }]),
        delegationChainId: expected.chainId,
      };
      await this.storage.save(stored);
      this.cache.set(stored.id, stored);
    });
  }

  /**
   * The `DelegationManager.redeemDelegations` call that has the owner's
   * account run `execution`, for an authorized eip7702 session key. The
   * session key sends it as its own transaction (to, value 0, data).
   */
  async buildDelegationRedemption(
    sessionId: string,
    execution: FrameworkExecution,
  ): Promise<{
    to: `0x${string}`;
    value: "0x0";
    data: `0x${string}`;
    chainId: number;
  }> {
    const stored = await this.readStoredSession(sessionId);
    if (!stored) {
      throw createSessionKeyError("session_key_not_found", sessionId);
    }
    this.validateSessionStatus(stored);
    const { chainId, data } = this.redemptionFor(stored, execution);
    return {
      to: DELEGATION_FRAMEWORK.delegationManager,
      value: "0x0",
      data,
      chainId,
    };
  }

  private redemptionFor(
    stored: StoredSessionKey,
    execution: FrameworkExecution,
  ): { chainId: number; data: `0x${string}` } {
    const auth = stored.authorization;
    if (
      stored.scope.mode !== "eip7702" ||
      auth.type !== "eip7702" ||
      !auth.authorization ||
      auth.delegationChainId === undefined
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "This session key has no attached delegation",
      );
    }
    // The stored context is a single signed root delegation; re-encode the
    // call around it rather than trusting a caller's calldata.
    const context = auth.authorization;
    const executionData = encodeSingleExecution(execution);
    const data = encodeRedeemDelegationsWithContext(context, executionData);
    return { chainId: auth.delegationChainId, data };
  }

  /**
   * Raw-digest redemption signing. Refused for every key with rails: the
   * digest is not derived here, so a caller holding the manager could have
   * the key sign another transaction from its own address. Use
   * `signTransactionDelegationRedemption`, which derives the digest from the
   * transaction it checks.
   */
  async signDelegationRedemption(
    sessionId: string,
    digest: `0x${string}`,
    outerTx: {
      to?: string;
      value?: string;
      data?: string;
      chainId?: number;
      /** The redemption's gas limit, checked against maxGasPerTx / maxTotalGas. */
      gas?: string;
    },
    execution: FrameworkExecution,
  ): Promise<`0x${string}`> {
    return this.refuseRawDigestFor(sessionId);
  }

  /**
   * Sign the session key's redemption of `execution`, with `digest` as the
   * signing hash of `outerTx`. Reached only from
   * `signTransactionDelegationRedemption`, which derives both from one `tx`.
   *
   * What is checked: `outerTx` is exactly the redemption of this key's
   * delegation for `execution` on its chain, with value 0; `execution` passes
   * the session scope off chain; usage is recorded before the signature is
   * returned. The owner's assets still move only through the delegation,
   * whose caveats — including RedeemerEnforcer pinning this key as the only
   * redeemer — the chain enforces regardless of what the key signs.
   */
  private signRedemptionWithDigest(
    sessionId: string,
    digest: `0x${string}`,
    outerTx: {
      to?: string;
      value?: string;
      data?: string;
      chainId?: number;
      gas?: string;
    },
    execution: FrameworkExecution,
    chainTime?: { timestamp: number; inclusionMarginSeconds: number },
  ): Promise<`0x${string}`> {
    return this.withStoredSession(sessionId, async (stored) => {
      this.validateSessionStatus(stored);
      if (!stored.scope.rails?.includes("transfer")) {
        throw createSessionKeyError(
          "session_key_scope_exceeded",
          "A delegation redemption needs the transfer rail in the session scope",
        );
      }
      const { chainId, data } = this.redemptionFor(stored, execution);
      if (
        outerTx.chainId !== chainId ||
        !outerTx.to ||
        outerTx.to.toLowerCase() !==
          DELEGATION_FRAMEWORK.delegationManager.toLowerCase() ||
        BigInt(outerTx.value ?? "0") !== 0n ||
        (outerTx.data ?? "").toLowerCase() !== data.toLowerCase()
      ) {
        throw createSessionKeyError(
          "session_key_scope_exceeded",
          "The transaction is not this key's redemption for the execution",
        );
      }
      const hasPeriods =
        Object.keys(stored.scope.periodLimits ?? {}).length > 0;
      if (
        hasPeriods &&
        (chainTime === undefined ||
          !Number.isSafeInteger(chainTime.timestamp) ||
          chainTime.timestamp <= 0 ||
          !Number.isSafeInteger(chainTime.inclusionMarginSeconds) ||
          chainTime.inclusionMarginSeconds < 0)
      ) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          "A period-limited redemption needs chainTime { timestamp, inclusionMarginSeconds } from the chain",
        );
      }
      if (hasPeriods && chainTime) {
        // A far-future chain timestamp would store a period index ahead of
        // the real chain period and lock the key; bound it to one period
        // (the shortest in the scope) ahead of the device clock.
        const shortestPeriod = Math.min(
          ...Object.values(stored.scope.periodLimits ?? {}).flatMap((limit) =>
            limit ? [limit.seconds] : [],
          ),
        );
        const nowSec = Math.floor(Date.now() / 1000);
        if (chainTime.timestamp > nowSec + shortestPeriod) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "chainTime.timestamp is more than one period ahead of the device clock",
          );
        }
      }
      // The execution is what the scope governs; gas is the key's own spend
      // on the transaction it sends, so it comes from the outer transaction.
      return this.signStoredSessionKey(
        stored,
        digest,
        {
          to: execution.target,
          value: `0x${execution.value.toString(16)}`,
          data: execution.callData,
          chainId,
          ...(outerTx.gas !== undefined ? { gas: outerTx.gas } : {}),
        },
        hasPeriods && chainTime
          ? {
              at: chainTime.timestamp,
              marginSeconds: chainTime.inclusionMarginSeconds,
            }
          : undefined,
      );
    });
  }

  /**
   * Sign a transaction with a session key. The digest is derived here from
   * `tx`, and the scope check runs on the facts of that same `tx`, so the
   * signature cannot be bound to one transaction while the policy checks
   * another.
   *
   * Refused for eip7702 keys (they sign only redemptions). A plain transaction
   * needs the `transfer` rail, so a key with only `x402-exact` or
   * `mpp-charge` cannot sign one (default-deny).
   *
   * `allowedRecipients` (recipient-limited keys) is permitted here, unlike on
   * the raw-digest methods: the signed facts are bound to the digest, so the
   * recipient check runs on what is actually signed. A transaction to a
   * recipient outside the list is refused by the same scope check.
   */
  async signTransactionWithSessionKey(
    sessionId: string,
    tx: TransactionRequest,
  ): Promise<`0x${string}`> {
    const { digest, facts } = deriveSessionTransaction(
      tx,
      PLAIN_TRANSACTION_EIP7702_REFUSAL,
    );
    return this.signTransactionDigest(sessionId, digest, facts);
  }

  /**
   * Sign a transaction with a session key, after revalidating the stored
   * off-chain authorization. Same arguments and failure behavior as
   * `signWithVerifiedOffchainAuthorization`, but the digest and the scope
   * facts are both derived from `tx`; no caller digest is accepted.
   */
  async signTransactionWithVerifiedOffchainAuthorization(
    sessionId: string,
    buildExpectedMessage: (policy: SessionKeyInfo) => string,
    verify: OffchainAuthorizationVerifier,
    tx: TransactionRequest,
  ): Promise<`0x${string}`> {
    const { digest, facts } = deriveSessionTransaction(
      tx,
      PLAIN_TRANSACTION_EIP7702_REFUSAL,
    );
    return this.withStoredSession(sessionId, async (stored) => {
      await this.assertStoredOffchainPolicyCurrent(
        stored,
        buildExpectedMessage,
        verify,
      );
      return this.signTransactionStored(stored, digest, facts);
    });
  }

  /**
   * The bound transaction path's routine: `digest` is the hash of the
   * transaction `facts` describe, derived by the caller from that one `tx`.
   * Same locking, validation, scope check and accounting as every other
   * signing path. Not reachable with a caller-supplied digest.
   */
  private signTransactionDigest(
    sessionId: string,
    digest: `0x${string}`,
    facts: SessionKeyTransaction,
  ): Promise<`0x${string}`> {
    return this.withStoredSession(sessionId, (stored) =>
      this.signTransactionStored(stored, digest, facts),
    );
  }

  /**
   * Transaction-specific checks, then signing. Callers hold the key and
   * session locks and have already loaded `stored`.
   */
  private async signTransactionStored(
    stored: StoredSessionKey,
    digest: `0x${string}`,
    facts: SessionKeyTransaction,
  ): Promise<`0x${string}`> {
    this.validateSessionStatus(stored);
    if (stored.scope.mode === "eip7702") {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "An eip7702 session key signs only delegation redemptions (signTransactionDelegationRedemption).",
      );
    }
    if (!stored.scope.rails?.includes("transfer")) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "A transaction needs the transfer rail in the session scope",
      );
    }
    return this.signStoredSessionKey(stored, digest, facts);
  }

  /**
   * Sign the redemption transaction `tx` for `execution`. The digest and the
   * outer-transaction facts are both derived from `tx`, so the caller cannot
   * pass an outer transaction other than the one hashed. `outerTx.gas`, when
   * given, must equal `tx.gas`.
   *
   * `chainTime` is required when the scope has `periodLimits`: the on-chain
   * period enforcers pick the window from `block.timestamp`, so the device
   * must count the spend against the same window. `timestamp` is the latest
   * block's timestamp (seconds); signing is refused when
   * `timestamp + inclusionMarginSeconds` reaches the next window, so a
   * redemption included within the margin is charged by the chain to the
   * window the device records. A `timestamp` more than the shortest period
   * ahead of the device clock is refused.
   */
  async signTransactionDelegationRedemption(
    sessionId: string,
    tx: TransactionRequest,
    outerTx: { gas?: string },
    execution: FrameworkExecution,
    chainTime?: { timestamp: number; inclusionMarginSeconds: number },
  ): Promise<`0x${string}`> {
    const { digest, facts } = deriveSessionTransaction(
      tx,
      REDEMPTION_EIP7702_REFUSAL,
    );
    if (outerTx.gas !== undefined && outerTx.gas !== facts.gas) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "outerTx.gas must equal the gas of the transaction being signed",
      );
    }
    return this.signRedemptionWithDigest(
      sessionId,
      digest,
      facts,
      execution,
      chainTime,
    );
  }

  /**
   * Verify a persisted off-chain authorization without exposing its signature
   * through the public session model.
   *
   * The caller supplies the chain-specific verifier. Core first binds the
   * stored signature to the exact expected message and signer, so altered
   * scope/origin metadata cannot become authorized merely because a signature
   * field is present in browser storage.
   */
  async verifyOffchainAuthorization(
    sessionId: string,
    expectedMessage: string,
    verify: OffchainAuthorizationVerifier,
  ): Promise<boolean> {
    const stored = await this.readStoredSession(sessionId);
    if (!stored) return false;
    return this.verifyStoredOffchainAuthorization(
      stored,
      expectedMessage,
      verify,
    );
  }

  private async verifyStoredOffchainAuthorization(
    stored: StoredSessionKey,
    expectedMessage: string,
    verify: OffchainAuthorizationVerifier,
  ): Promise<boolean> {
    const authorization = stored.authorization;
    if (
      !hasValidSessionKeyRails(stored.scope.rails) ||
      authorization.type !== "offchain" ||
      authorization.message !== expectedMessage ||
      !/^0x[0-9a-fA-F]{130}$/.test(authorization.rawSignature ?? "") ||
      !isValidAddress(authorization.signerAddress, "eip155") ||
      isZeroAddress(authorization.signerAddress)
    ) {
      return false;
    }

    try {
      return Boolean(
        await verify({
          message: authorization.message,
          signature: authorization.rawSignature as `0x${string}`,
          signerAddress: authorization.signerAddress,
        }),
      );
    } catch {
      return false;
    }
  }

  private assertMessageHash(messageHash: `0x${string}`): void {
    if (!/^0x[0-9a-fA-F]{64}$/.test(messageHash)) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "messageHash must be exactly 32 bytes",
      );
    }
  }

  /** Sign and account for one authoritative record while its key lock is held. */
  private async signStoredSessionKey(
    stored: StoredSessionKey,
    messageHash: `0x${string}`,
    tx: SessionKeyTransaction,
    periodClock?: PeriodClock,
  ): Promise<`0x${string}`> {
    this.assertMessageHash(messageHash);
    // One clock reading for both the check and the record, so a boundary
    // between them cannot check one window and charge another.
    const clock: PeriodClock = periodClock ?? {
      at: Math.floor(Date.now() / 1000),
      marginSeconds: 0,
    };
    this.validateSessionStatus(stored);
    if (
      !this.config.unsafeAllowUnauthorizedSigning &&
      !stored.authorization.rawSignature &&
      !stored.authorization.authorization
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "Owner authorization must be attached before signing",
      );
    }
    const check = this.checkScopeAgainstTx(
      stored.scope,
      stored.useCount,
      tx,
      stored.accumulatedValue,
      stored.accumulatedGas,
      stored.accumulatedTokenSpends,
      stored.periodUsage,
      clock,
    );
    if (!check.valid) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        check.reason ?? stored.id,
      );
    }

    const privateKey = openSessionKey(stored, this.encryptionPassword);
    this.activeBundle = {
      id: stored.id,
      privateKey,
      scope: stored.scope,
      authorization: stored.authorization,
      signerAddress: stored.authorization.signerAddress,
    };
    // `prehash: false` because messageHash is already a hash; on 2.x's default
    // the curve would hash it again and sign bytes no verifier expects.
    // `format: "recovered"` returns 65 bytes laid out [recovery, r, s] — 1.x
    // carried it on a Signature object that 2.x no longer returns.
    const sig = secp256k1.sign(
      hexToBytes(messageHash.slice(2)),
      hexToBytes(privateKey.slice(2)),
      { prehash: false, format: "recovered" },
    );
    const compact = Array.from(sig.subarray(1))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const v = sig[0]! + 27;
    const signature =
      `0x${compact}${v.toString(16).padStart(2, "0")}` as `0x${string}`;

    // Usage accounting is part of authorization, not best-effort telemetry.
    // If it cannot be persisted, do not return a usable signature.
    const tokenSpend = decodeScopedTokenSpend(stored.scope, tx).spend;
    const periodUsage = this.periodUsageFor(
      stored.scope,
      tx,
      stored.periodUsage,
      tokenSpend,
      clock,
    );
    await this.storage.incrementUsageUnlocked(
      stored.id,
      tx,
      tokenSpend,
      periodUsage ?? undefined,
    );
    this.cache.delete(stored.id);
    return signature;
  }

  // ─── Clear ───────────────────────────────────────────────────────────

  /**
   * Remove all session keys from storage.
   */
  async clearAll(): Promise<void> {
    await this.storage.clear();
    this.cache.clear();
    this.activeBundle = null;
  }

  // ─── Private Helpers ─────────────────────────────────────────────────

  /** Read the authoritative record; never authorize from a stale cache. */
  private async readStoredSession(
    sessionId: string,
  ): Promise<StoredSessionKey | null> {
    if (!this.storage.isAvailable()) {
      throw createSessionKeyError("session_key_storage_unavailable");
    }
    try {
      return await this.storage.get(sessionId);
    } catch (error) {
      throw createSessionKeyError("session_key_storage_unavailable", error);
    }
  }

  /**
   * Run `operation` on the stored record while holding the key lock and the
   * session lock. A missing record is refused before `operation` runs.
   */
  private withStoredSession<T>(
    sessionId: string,
    operation: (stored: StoredSessionKey) => Promise<T>,
  ): Promise<T> {
    return this.storage.withKeyLock(sessionId, () =>
      this.withSessionLock(sessionId, async () => {
        const stored = await this.readStoredSession(sessionId);
        if (!stored) {
          throw createSessionKeyError("session_key_not_found", sessionId);
        }
        return operation(stored);
      }),
    );
  }

  /** Refuse a caller-supplied digest for the stored session; never signs. */
  private refuseRawDigestFor(sessionId: string): Promise<never> {
    return this.withStoredSession(sessionId, async (stored) =>
      this.refuseRawDigest(stored),
    );
  }

  /**
   * Validate the session status, then refuse unless the stored off-chain
   * policy still verifies against the message built from its current state.
   */
  private async assertStoredOffchainPolicyCurrent(
    stored: StoredSessionKey,
    buildExpectedMessage: (policy: SessionKeyInfo) => string,
    verify: OffchainAuthorizationVerifier,
  ): Promise<void> {
    this.validateSessionStatus(stored);
    const expectedMessage = buildExpectedMessage(this.toSessionKeyInfo(stored));
    if (
      !(await this.verifyStoredOffchainAuthorization(
        stored,
        expectedMessage,
        verify,
      ))
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "Off-chain authorization no longer matches the signed policy",
      );
    }
  }

  /**
   * Resolve the final scope by merging user-provided overrides with defaults.
   */
  private resolveScope(scope?: Partial<SessionKeyScope>): SessionKeyScope {
    const defaultExpiry = Math.floor(
      (Date.now() + this.config.defaultExpiryMs) / 1000,
    );

    return {
      expiry: scope?.expiry ?? defaultExpiry,
      maxTotalValue: scope?.maxTotalValue ?? this.config.defaultMaxTotalValue,
      maxTotalGas: scope?.maxTotalGas ?? undefined,
      maxGasPerTx: scope?.maxGasPerTx ?? undefined,
      maxValuePerTx: scope?.maxValuePerTx ?? undefined,
      maxTxCount: scope?.maxTxCount ?? this.config.defaultMaxTxCount,
      allowedContracts:
        scope?.allowedContracts ??
        (this.config.requireAllowedContracts ? [] : undefined),
      allowedMethods: scope?.allowedMethods ?? undefined,
      tokenAllowances: scope?.tokenAllowances ?? undefined,
      tokenMaxPerTx: scope?.tokenMaxPerTx ?? undefined,
      periodLimits: scope?.periodLimits ?? undefined,
      allowedChainIds: scope?.allowedChainIds ?? undefined,
      allowedRecipients: scope?.allowedRecipients ?? undefined,
      nativeTransfer: scope?.nativeTransfer ?? undefined,
      rails: scope?.rails ? [...scope.rails] : [],
      mode: scope?.mode ?? "offchain",
    };
  }

  /** Reject scope values that cannot represent a canonical EVM policy. */
  private validateScopeInput(scope: SessionKeyScope): void {
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(scope.expiry) || scope.expiry <= nowSec) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "Session expiry must be a future Unix timestamp",
      );
    }
    const maxExpirySec = Math.floor(
      (Date.now() + this.config.maxExpiryMs) / 1000,
    );
    if (scope.expiry > maxExpirySec) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        `Session expiry cannot exceed ${this.config.maxExpiryMs}ms from creation`,
      );
    }
    if (
      scope.maxTxCount !== undefined &&
      (!Number.isSafeInteger(scope.maxTxCount) || scope.maxTxCount <= 0)
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "maxTxCount must be a positive safe integer",
      );
    }
    for (const [name, value] of [
      ["maxTotalGas", scope.maxTotalGas],
      ["maxGasPerTx", scope.maxGasPerTx],
      ["maxTotalValue", scope.maxTotalValue],
      ["maxValuePerTx", scope.maxValuePerTx],
    ] as const) {
      if (value !== undefined && value < 0n) {
        throw createSessionKeyError(
          "session_key_invalid_input",
          `${name} cannot be negative`,
        );
      }
    }
    if (!hasValidSessionKeyRails(scope.rails)) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        `rails must list distinct values from ${SESSION_KEY_RAILS.join(", ")}`,
      );
    }
    if (
      scope.allowedChainIds?.some(
        (chainId) => !Number.isSafeInteger(chainId) || chainId <= 0,
      )
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "allowedChainIds must contain positive safe integers",
      );
    }
    if (scope.periodLimits !== undefined) {
      for (const [asset, period] of Object.entries(scope.periodLimits)) {
        const cumulativeLimit =
          asset === "native"
            ? scope.maxTotalValue
            : Object.entries(scope.tokenAllowances ?? {}).find(
                ([token]) => token.toLowerCase() === asset.toLowerCase(),
              )?.[1];
        if (
          (asset !== "native" && !isValidAddress(asset, "eip155")) ||
          typeof period !== "object" ||
          period === null ||
          typeof period.amount !== "bigint" ||
          period.amount <= 0n ||
          !Number.isSafeInteger(period.seconds) ||
          period.seconds <= 0 ||
          !Number.isSafeInteger(period.start) ||
          period.start < 0 ||
          cumulativeLimit === undefined ||
          period.amount > cumulativeLimit
        ) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "periodLimits must contain valid fixed-window limits",
          );
        }
      }
    }
    if (
      scope.allowedContracts?.some(
        (address) =>
          !isValidAddress(address, "eip155") || isZeroAddress(address),
      )
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "allowedContracts must contain non-zero EVM addresses",
      );
    }
    if (
      scope.allowedRecipients?.some(
        (address) =>
          !isValidAddress(address, "eip155") || isZeroAddress(address),
      )
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "allowedRecipients must contain non-zero EVM addresses",
      );
    }
    if (
      scope.allowedMethods?.some(
        (selector) => !/^0x[0-9a-fA-F]{8}$/.test(selector),
      )
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "allowedMethods must contain 4-byte hex selectors",
      );
    }
    if (scope.tokenAllowances) {
      const normalizedAddresses = new Set<string>();
      for (const [address, amount] of Object.entries(scope.tokenAllowances)) {
        if (
          !isValidAddress(address, "eip155") ||
          isZeroAddress(address) ||
          amount < 0n
        ) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "tokenAllowances must contain non-negative values keyed by non-zero EVM addresses",
          );
        }
        const normalizedAddress = address.toLowerCase();
        if (normalizedAddresses.has(normalizedAddress)) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "tokenAllowances cannot contain duplicate token addresses",
          );
        }
        normalizedAddresses.add(normalizedAddress);
      }
    }
    if (scope.tokenMaxPerTx) {
      const normalizedAddresses = new Set<string>();
      for (const [address, amount] of Object.entries(scope.tokenMaxPerTx)) {
        const normalizedAddress = address.toLowerCase();
        const allowanceEntry = Object.entries(scope.tokenAllowances ?? {}).find(
          ([token]) => token.toLowerCase() === normalizedAddress,
        );
        if (
          !isValidAddress(address, "eip155") ||
          isZeroAddress(address) ||
          typeof amount !== "bigint" ||
          amount < 0n
        ) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "tokenMaxPerTx must contain non-negative bigint values keyed by non-zero EVM addresses",
          );
        }
        if (normalizedAddresses.has(normalizedAddress)) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "tokenMaxPerTx cannot contain duplicate token addresses",
          );
        }
        if (!allowanceEntry || amount > allowanceEntry[1]) {
          throw createSessionKeyError(
            "session_key_invalid_input",
            "tokenMaxPerTx entries must have a matching tokenAllowances entry and not exceed its allowance",
          );
        }
        normalizedAddresses.add(normalizedAddress);
      }
    }
    if (
      scope.nativeTransfer !== undefined &&
      scope.nativeTransfer !== "empty-calldata-to-recipients"
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        'nativeTransfer must be "empty-calldata-to-recipients"',
      );
    }
    if (
      scope.nativeTransfer === "empty-calldata-to-recipients" &&
      (!scope.allowedRecipients || scope.allowedRecipients.length === 0)
    ) {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "nativeTransfer requires at least one allowed recipient",
      );
    }
  }

  /**
   * Validate that a session key is active and not expired.
   */
  private validateSessionStatus(stored: StoredSessionKey): void {
    if (stored.status === "revoked") {
      throw createSessionKeyError("session_key_revoked", stored.id);
    }

    if (stored.status === "expired") {
      throw createSessionKeyError("session_key_expired", stored.id);
    }

    if (stored.keyPair.binding !== "record-v1") {
      throw createSessionKeyError("session_key_expired", UNBOUND_KEY);
    }

    // Only "active" signs. A record with a missing or unknown status is
    // damaged or from another release, and neither is a permission.
    if (stored.status !== "active") {
      throw createSessionKeyError(
        "session_key_invalid_input",
        "The stored session key has no recognizable status",
      );
    }

    if (!hasValidSessionKeyRails(stored.scope.rails)) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        `rails must list distinct values from ${SESSION_KEY_RAILS.join(", ")}`,
      );
    }

    // Auto-expire if past expiry
    const nowSec = Math.floor(Date.now() / 1000);
    // Written so that a missing or NaN expiry counts as expired, not endless.
    if (!(stored.scope.expiry > nowSec)) {
      // Update stored status to expired (fire-and-forget)
      this.storage.updateStatus(stored.id, "expired").catch(() => {});
      throw createSessionKeyError("session_key_expired", stored.id);
    }

    // Check max tx count
    if (
      stored.scope.maxTxCount !== undefined &&
      stored.useCount >= stored.scope.maxTxCount
    ) {
      throw createSessionKeyError(
        "session_key_max_tx_count_exceeded",
        stored.id,
      );
    }
  }

  /**
   * Check whether a transaction falls within the session key's scope.
   */
  private checkScopeAgainstTx(
    scope: SessionKeyScope,
    currentUseCount: number,
    tx: SessionKeyTransaction,
    accumulatedValue = 0n,
    accumulatedGas = 0n,
    accumulatedTokenSpends?: StoredSessionKey["accumulatedTokenSpends"],
    periodUsage?: StoredSessionKey["periodUsage"],
    clock: PeriodClock = {
      at: Math.floor(Date.now() / 1000),
      marginSeconds: 0,
    },
  ): ScopeCheckResult {
    const result: ScopeCheckResult = { valid: true };
    let txValue = 0n;
    let txGas = 0n;
    try {
      txValue = tx.value ? BigInt(tx.value) : 0n;
      txGas = tx.gas ? BigInt(tx.gas) : 0n;
    } catch {
      return {
        valid: false,
        reason: "Transaction value and gas must be valid integers",
      };
    }
    if (txValue < 0n || txGas < 0n) {
      return {
        valid: false,
        reason: "Transaction value and gas cannot be negative",
      };
    }
    if (
      tx.chainId !== undefined &&
      (!Number.isSafeInteger(tx.chainId) || tx.chainId <= 0)
    ) {
      return {
        valid: false,
        reason: "Transaction chain ID must be a positive safe integer",
      };
    }

    if (
      (scope.maxGasPerTx !== undefined || scope.maxTotalGas !== undefined) &&
      !tx.gas
    ) {
      return { valid: false, reason: "Transaction gas is required by scope" };
    }

    // Chain check
    if (
      scope.allowedChainIds &&
      scope.allowedChainIds.length > 0 &&
      tx.chainId !== undefined
    ) {
      if (!scope.allowedChainIds.includes(tx.chainId)) {
        return {
          valid: false,
          reason: `Chain ${tx.chainId} not in allowed list: ${scope.allowedChainIds.join(", ")}`,
        };
      }
    } else if (scope.allowedChainIds?.length) {
      return {
        valid: false,
        reason: "Transaction chain ID is required by scope",
      };
    }

    const hasCalldata = Boolean(tx.data && tx.data !== "0x");
    const nativeRecipientTransfer =
      scope.nativeTransfer === "empty-calldata-to-recipients" &&
      txValue > 0n &&
      !hasCalldata &&
      Boolean(
        tx.to &&
          scope.allowedRecipients?.some(
            (recipient) => recipient.toLowerCase() === tx.to?.toLowerCase(),
          ),
      );

    // Contract check. The native-transfer mode bypasses it only for its exact
    // positive-value, empty-calldata, recipient-bounded shape.
    if (nativeRecipientTransfer) {
      // The recipient check below still runs, along with all value limits.
    } else if (
      scope.allowedContracts &&
      scope.allowedContracts.length > 0 &&
      tx.to
    ) {
      const txToLower = tx.to.toLowerCase();
      const allowed = scope.allowedContracts.some(
        (c) => c.toLowerCase() === txToLower,
      );
      if (!allowed) {
        return {
          valid: false,
          reason: `Contract ${tx.to} not in allowed list`,
        };
      }
    } else if (
      scope.allowedContracts?.length ||
      scope.nativeTransfer === "empty-calldata-to-recipients"
    ) {
      return {
        valid: false,
        reason: "Transaction target is required by scope",
      };
    }

    // Forbidden methods check (MUST come before allowed methods — a method
    // can be both forbidden AND in the allowed list; forbidden always wins)
    if (
      this.config.forbiddenMethods.length > 0 &&
      tx.data &&
      tx.data.length >= 10
    ) {
      const methodId = tx.data.slice(0, 10).toLowerCase();
      if (
        this.config.forbiddenMethods.some(
          (method) => method.toLowerCase() === methodId,
        )
      ) {
        return {
          valid: false,
          reason: `Method ${methodId} is forbidden for session keys`,
        };
      }
    }

    const tokenSpendResult = decodeScopedTokenSpend(scope, tx);
    if (tokenSpendResult.reason) {
      return { valid: false, reason: tokenSpendResult.reason };
    }
    if (tokenSpendResult.spend) {
      const { tokenAddress, amount, allowance } = tokenSpendResult.spend;
      const perTxEntry = Object.entries(scope.tokenMaxPerTx ?? {}).find(
        ([token]) => token.toLowerCase() === tokenAddress.toLowerCase(),
      );
      if (perTxEntry && amount > perTxEntry[1]) {
        return {
          valid: false,
          reason: `Token spend ${amount} exceeds max per-tx amount ${perTxEntry[1]} for ${tokenAddress}`,
        };
      }
      const spent = accumulatedTokenSpend(accumulatedTokenSpends, tokenAddress);
      if (spent + amount > allowance) {
        return {
          valid: false,
          reason: `Cumulative token spend ${spent + amount} exceeds allowance ${allowance} for ${tokenAddress}`,
        };
      }
    }
    let periodCheck: ReturnType<SessionKeyManager["periodUsageFor"]>;
    try {
      periodCheck = this.periodUsageFor(
        scope,
        tx,
        periodUsage,
        tokenSpendResult.spend,
        clock,
      );
    } catch (error) {
      return {
        valid: false,
        reason: error instanceof Error ? error.message : "Invalid period usage",
      };
    }
    if (periodCheck) {
      const limit =
        scope.periodLimits?.[
          periodCheck.asset as keyof NonNullable<
            SessionKeyScope["periodLimits"]
          >
        ];
      const current = periodUsage?.[periodCheck.asset];
      const spent =
        current?.periodIndex === periodCheck.periodIndex
          ? current.periodSpent
          : 0n;
      if (spent + periodCheck.amount > limit!.amount) {
        return {
          valid: false,
          reason: `Period spend ${spent + periodCheck.amount} exceeds limit ${limit!.amount} for ${periodCheck.asset}`,
        };
      }
    }
    if (scope.allowedRecipients && scope.allowedRecipients.length > 0) {
      // The recipient is knowable for exactly two shapes; anything else is
      // refused rather than guessed.
      const recipient = tokenSpendResult.spend
        ? tokenSpendResult.spend.recipient
        : hasCalldata
          ? undefined
          : tx.to;
      if (!recipient) {
        return {
          valid: false,
          reason:
            "Recipient allowlist is set but this call has no recognizable recipient",
        };
      }
      const lower = recipient.toLowerCase();
      if (!scope.allowedRecipients.some((r) => r.toLowerCase() === lower)) {
        return {
          valid: false,
          reason: `Recipient ${recipient} not in allowed list`,
        };
      }
    }

    // Method check (from data field)
    if (
      scope.allowedMethods &&
      scope.allowedMethods.length > 0 &&
      tx.data &&
      tx.data.length >= 10
    ) {
      const methodId = tx.data.slice(0, 10).toLowerCase();
      if (
        !scope.allowedMethods.some(
          (method) => method.toLowerCase() === methodId,
        )
      ) {
        return {
          valid: false,
          reason: `Method ${methodId} not in allowed list`,
        };
      }
    } else if (scope.allowedMethods?.length && !nativeRecipientTransfer) {
      return { valid: false, reason: "Transaction data is required by scope" };
    }

    // Value checks
    if (scope.maxValuePerTx !== undefined && txValue > scope.maxValuePerTx) {
      return {
        valid: false,
        reason: `Transaction value ${txValue} exceeds max per-tx value ${scope.maxValuePerTx}`,
      };
    }

    if (
      scope.maxTotalValue !== undefined &&
      accumulatedValue + txValue > scope.maxTotalValue
    ) {
      return {
        valid: false,
        reason: `Cumulative value ${accumulatedValue + txValue} exceeds max total value ${scope.maxTotalValue}`,
      };
    }

    // Gas checks
    if (scope.maxGasPerTx !== undefined && txGas > scope.maxGasPerTx) {
      return {
        valid: false,
        reason: `Gas ${txGas} exceeds max per-tx gas ${scope.maxGasPerTx}`,
      };
    }

    if (
      scope.maxTotalGas !== undefined &&
      accumulatedGas + txGas > scope.maxTotalGas
    ) {
      return {
        valid: false,
        reason: `Cumulative gas ${accumulatedGas + txGas} exceeds max total gas ${scope.maxTotalGas}`,
      };
    }

    // Tx count check
    if (scope.maxTxCount !== undefined && currentUseCount >= scope.maxTxCount) {
      return {
        valid: false,
        reason: `Tx count ${currentUseCount} exceeds max ${scope.maxTxCount}`,
      };
    }

    // Populate remaining budgets
    if (scope.maxTotalValue !== undefined) {
      result.remainingValue = scope.maxTotalValue - accumulatedValue - txValue;
    }
    if (scope.maxGasPerTx !== undefined) {
      result.remainingGas = scope.maxGasPerTx - txGas;
    }
    if (scope.maxTxCount !== undefined) {
      result.remainingTxCount = scope.maxTxCount - currentUseCount - 1;
    }

    return result;
  }

  private periodUsageFor(
    scope: SessionKeyScope,
    tx: SessionKeyTransaction,
    usage: StoredSessionKey["periodUsage"],
    tokenSpend: { tokenAddress: `0x${string}`; amount: bigint } | undefined,
    clock: PeriodClock,
  ): { asset: string; periodIndex: number; amount: bigint } | null {
    const asset = tokenSpend
      ? Object.keys(scope.periodLimits ?? {}).find(
          (key) => key.toLowerCase() === tokenSpend.tokenAddress.toLowerCase(),
        )
      : scope.periodLimits?.native
        ? "native"
        : undefined;
    if (!asset) return null;
    const period =
      scope.periodLimits?.[
        asset as keyof NonNullable<SessionKeyScope["periodLimits"]>
      ];
    if (!period) return null;
    const { at, marginSeconds } = clock;
    if (at < period.start) {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "The period has not started",
      );
    }
    const periodIndex = Math.floor((at - period.start) / period.seconds);
    if (
      marginSeconds > 0 &&
      at + marginSeconds >= period.start + (periodIndex + 1) * period.seconds
    ) {
      // The chain could include this in the next window while the device
      // records it in this one; wait for the boundary instead.
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "The redemption could land in the next period; retry after the boundary",
      );
    }
    if (usage !== undefined) {
      if (typeof usage !== "object" || usage === null || Array.isArray(usage)) {
        throw createSessionKeyError(
          "session_key_scope_exceeded",
          "The stored period usage is malformed",
        );
      }
      const current = usage[asset];
      if (
        current !== undefined &&
        (typeof current !== "object" ||
          current === null ||
          !Number.isSafeInteger(current.periodIndex) ||
          current.periodIndex < 0 ||
          current.periodIndex > periodIndex ||
          typeof current.periodSpent !== "bigint" ||
          current.periodSpent < 0n)
      ) {
        throw createSessionKeyError(
          "session_key_scope_exceeded",
          "The stored period usage is malformed",
        );
      }
    }
    let amount: bigint;
    try {
      amount = tokenSpend?.amount ?? (tx.value ? BigInt(tx.value) : 0n);
    } catch {
      throw createSessionKeyError(
        "session_key_scope_exceeded",
        "Transaction value must be a valid integer",
      );
    }
    return { asset, periodIndex, amount };
  }

  /** Serialize sign/check/usage updates per key within this manager instance. */
  private async withSessionLock<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sessionLocks.set(sessionId, gate);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === gate) {
        this.sessionLocks.delete(sessionId);
      }
    }
  }

  /**
   * Reload the cache from storage, auto-marking expired keys.
   */
  private async refreshCache(): Promise<StoredSessionKey[]> {
    const keys = await this.storage.loadAll();
    const nowSec = Math.floor(Date.now() / 1000);

    for (const key of keys) {
      // Listed as expired so that hosts ask for a new grant. The stored
      // record keeps its status: an older release can still use it.
      if (key.status === "active" && key.keyPair.binding !== "record-v1") {
        key.status = "expired";
      }
      if (key.status === "active" && !(key.scope.expiry > nowSec)) {
        key.status = "expired";
        // The status alone: writing this whole snapshot back would undo
        // whatever another tab stored since it was read. A key removed in
        // the meantime needs no update.
        await this.storage.updateStatus(key.id, "expired").catch(() => {});
      }
      this.cache.set(key.id, key);
    }

    return keys;
  }

  /**
   * Convert a StoredSessionKey to a public SessionKeyInfo.
   */
  private toSessionKeyInfo(stored: StoredSessionKey): SessionKeyInfo {
    return {
      id: stored.id,
      publicKey: stored.keyPair.publicKey,
      scope: stored.scope,
      status: stored.status,
      createdAt: stored.createdAt,
      expiresAt: stored.scope.expiry * 1000,
      useCount: stored.useCount,
      signerAddress: stored.authorization.signerAddress,
      authorized: Boolean(
        stored.authorization.rawSignature || stored.authorization.authorization,
      ),
      authorizationType: stored.authorization.type,
      ...(stored.authorization.message
        ? { authorizationMessage: stored.authorization.message }
        : {}),
      ...(stored.accumulatedValue !== undefined ||
      stored.accumulatedTokenSpends !== undefined
        ? {
            usage: {
              valueSpent: stored.accumulatedValue ?? 0n,
              tokenSpent: { ...(stored.accumulatedTokenSpends ?? {}) },
              txCount: stored.useCount,
            },
          }
        : {}),
    };
  }
}
