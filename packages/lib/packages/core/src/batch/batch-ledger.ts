import type { BatchCall, CallsStatus } from "../connector";
import { WalletError } from "../errors";
import { withAdapterLock } from "../session-keys/storage";
import type { SettlementRpc } from "../settlement-verification";
import type { StorageAdapter } from "../storage";
import { classifyFailedSend, getPartialSendDetails } from "./send-in-order";

/**
 * What is known about one call.
 *
 * - `not_sent`: the wallet was never asked, or refused.
 * - `unknown`: the wallet was asked and no usable answer came back. The call
 *   may be on chain. It is never sent again until this is settled.
 * - `sent`: the wallet returned a hash or a bundle identifier; no receipt yet.
 * - `confirmed`, `reverted`: decided by a receipt.
 */
export type BatchCallState =
  | "not_sent"
  | "unknown"
  | "sent"
  | "confirmed"
  | "reverted";

/** State of the whole batch, derived from its calls by {@link getBatchState}. */
export type BatchState =
  | "not_sent"
  | "unknown"
  | "pending"
  | "partial"
  | "confirmed"
  | "failed";

export interface BatchCallRecord {
  call: BatchCall;
  state: BatchCallState;
  transactionHash?: `0x${string}`;
  /** Hashes of earlier attempts that reverted. */
  revertedHashes?: `0x${string}`[];
}

/** One batch as stored. Holds no key material, only calls and hashes. */
export interface BatchRecord {
  version: 1;
  id: string;
  account: `0x${string}`;
  /** CAIP-2 chain identifier. */
  chainId: string;
  /** EIP-5792 bundle identifier, when the wallet took the calls as a bundle. */
  bundleId?: string;
  calls: BatchCallRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface BatchSendContext {
  account: `0x${string}`;
  chainId: string;
}

export interface BatchTransport {
  /** Send one call and return its transaction hash. */
  sendCall(call: BatchCall, context: BatchSendContext): Promise<string>;
  /** `wallet_sendCalls`. Used for batches of two or more calls when present. */
  sendBundle?(calls: BatchCall[], context: BatchSendContext): Promise<string>;
  /** `wallet_getCallsStatus`. Needed to settle a bundle. */
  getBundleStatus?(bundleId: string): Promise<CallsStatus>;
  /** Read-only JSON-RPC for the batch's chain. */
  rpc: SettlementRpc;
}

export interface BatchLedgerOptions {
  storage: StorageAdapter;
  transport: BatchTransport;
  /** Blocks, the including one counted, before a receipt is final. Default 1. */
  minConfirmations?: number;
  now?: () => number;
}

export interface BatchRequest extends BatchSendContext {
  /**
   * Chosen by the application, one per user intent (an order number, say).
   * Submitting the same identifier twice never sends twice.
   */
  id: string;
  calls: BatchCall[];
}

/** How the application settles a call whose outcome is `unknown`. */
export type BatchEvidence =
  /** The transaction was found. It is compared with the call before use. */
  | { transactionHash: `0x${string}` }
  /** The user checked the wallet's history and the call is not there. */
  | { confirmedNotSent: true };

const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const STATES: readonly unknown[] = [
  "not_sent",
  "unknown",
  "sent",
  "confirmed",
  "reverted",
];

const quantity = (value: unknown): bigint | null => {
  try {
    return typeof value === "string" && value !== "" ? BigInt(value) : null;
  } catch {
    return null;
  }
};

const isHash = (value: unknown): value is `0x${string}` =>
  typeof value === "string" && HASH.test(value);

/** The fields that decide what a call does, in one comparable form. */
function fingerprint(call: BatchCall): string {
  return JSON.stringify([
    call.to?.toLowerCase() ?? null,
    (quantity(call.value ?? "0x0") ?? call.value)?.toString(),
    (call.data ?? "0x").toLowerCase(),
  ]);
}

/** Derive the state of a batch. `unknown` wins: nothing else is safe to act on. */
export function getBatchState(record: Pick<BatchRecord, "calls">): BatchState {
  const states = new Set(record.calls.map((call) => call.state));
  if (states.has("unknown")) return "unknown";
  const live = states.has("sent") || states.has("confirmed");
  const missing = states.has("not_sent") || states.has("reverted");
  if (live && missing) return "partial";
  if (states.has("sent")) return "pending";
  if (states.has("confirmed")) return "confirmed";
  return states.has("reverted") ? "failed" : "not_sent";
}

/**
 * Durable record of non-atomic batches.
 *
 * Every call is stored as `unknown` before the wallet is asked and updated
 * after it answers, so a crash, a reload or a lost response leaves a record
 * that says "may have been sent" instead of nothing. `retry` sends only calls
 * known not to have taken effect and refuses while any call is `unknown`.
 */
export class BatchLedger {
  private readonly storage: StorageAdapter;
  private readonly transport: BatchTransport;
  private readonly minConfirmations: bigint;
  private readonly now: () => number;

  constructor(options: BatchLedgerOptions) {
    const confirmations = options.minConfirmations ?? 1;
    if (!Number.isSafeInteger(confirmations) || confirmations < 1) {
      throw new WalletError(
        "invalid_input",
        "minConfirmations must be a positive integer.",
      );
    }
    this.storage = options.storage;
    this.transport = options.transport;
    this.minConfirmations = BigInt(confirmations);
    this.now = options.now ?? Date.now;
  }

  /** The stored record, or null if this identifier was never submitted. */
  async get(id: string): Promise<BatchRecord | null> {
    // An unavailable adapter answers null to everything. Reading that as
    // "never submitted" would send the batch again.
    if (!this.storage.isAvailable()) {
      throw new WalletError(
        "storage_unavailable",
        "Batch records need working storage; without it a retry could send twice.",
      );
    }
    const raw = await this.storage.get<unknown>(storageKey(id));
    // Some adapters answer null for an entry they cannot parse. Only a missing
    // entry means the batch was never submitted.
    if (raw == null && !(await this.storage.has(storageKey(id)))) return null;
    const record = parseRecord(raw);
    if (record?.id !== id) {
      throw new WalletError(
        "storage_read_failed",
        `The stored record of batch "${id}" is damaged. Check the account's ` +
          "history before sending these calls again.",
      );
    }
    return record;
  }

  /**
   * Send a batch once.
   *
   * A repeated identifier returns the stored record and sends nothing; with
   * different calls it is refused. A wallet failure does not throw: read it
   * from the returned record. Only a storage failure or invalid input throws.
   */
  submit(request: BatchRequest): Promise<BatchRecord> {
    return this.exclusive(request.id, async () => {
      validateRequest(request);
      const existing = await this.get(request.id);
      if (existing) {
        if (!isSameBatch(existing, request)) {
          throw new WalletError(
            "invalid_input",
            `Batch "${request.id}" was already submitted with other calls.`,
          );
        }
        return existing;
      }
      const at = this.now();
      const record: BatchRecord = {
        version: 1,
        id: request.id,
        account: request.account,
        chainId: request.chainId,
        calls: request.calls.map((call) => ({
          call: { ...call },
          state: "not_sent",
        })),
        createdAt: at,
        updatedAt: at,
      };
      return this.send(
        record,
        record.calls.map((_, index) => index),
      );
    });
  }

  /** Read receipts and bundle status, and store what they settle. Sends nothing. */
  reconcile(id: string): Promise<BatchRecord> {
    return this.exclusive(id, async () => {
      const record = await this.require(id);
      return this.refresh(record);
    });
  }

  /**
   * Send the calls that were not sent, after reconciling.
   *
   * Refused with `batch_unresolved` while any call is `unknown`. A reverted
   * call also stops it, since later calls may depend on that one; pass
   * `includeReverted` to send reverted calls again too.
   */
  retry(
    id: string,
    options: { includeReverted?: boolean } = {},
  ): Promise<BatchRecord> {
    return this.exclusive(id, async () => {
      const record = await this.refresh(await this.require(id));
      const indexes = (state: BatchCallState) =>
        record.calls.flatMap((c, i) => (c.state === state ? [i] : []));

      const unknown = indexes("unknown");
      if (unknown.length > 0) {
        throw new WalletError(
          "batch_unresolved",
          `The outcome of call ${unknown.map((i) => i + 1).join(", ")} is ` +
            "unknown. Settle it with resolve() before retrying.",
          { unknownCallIndexes: unknown },
        );
      }
      const reverted = indexes("reverted");
      if (reverted.length > 0 && !options.includeReverted) {
        throw new WalletError(
          "batch_unresolved",
          `Call ${reverted.map((i) => i + 1).join(", ")} reverted. Pass ` +
            "includeReverted to send it again.",
          { revertedCallIndexes: reverted },
        );
      }
      const pending = [...indexes("not_sent"), ...reverted].sort(
        (a, b) => a - b,
      );
      return pending.length > 0 ? this.send(record, pending) : record;
    });
  }

  /**
   * Settle one `unknown` call with evidence from outside the wallet's answer.
   *
   * A transaction hash is read from the chain and must match the call's
   * account, destination, value and data. The same hash may also replace that
   * of a `sent` call the user sped up in the wallet.
   */
  resolve(
    id: string,
    callIndex: number,
    evidence: BatchEvidence,
  ): Promise<BatchRecord> {
    return this.exclusive(id, async () => {
      const record = await this.require(id);
      const entry = record.calls[callIndex];
      if (!entry) {
        throw new WalletError("invalid_input", `No call at ${callIndex}.`);
      }
      if ("transactionHash" in evidence) {
        if (entry.state !== "unknown" && entry.state !== "sent") {
          throw new WalletError(
            "invalid_input",
            `Call ${callIndex + 1} is already ${entry.state}.`,
          );
        }
        await this.verifyTransaction(record, entry, evidence.transactionHash);
        entry.state = "sent";
        entry.transactionHash = evidence.transactionHash;
        await this.save(record);
        return this.refresh(record);
      }
      if (entry.state !== "unknown") {
        throw new WalletError(
          "invalid_input",
          `Call ${callIndex + 1} is ${entry.state}, not unknown.`,
        );
      }
      if (evidence.confirmedNotSent !== true) {
        throw new WalletError("invalid_input", "No evidence was given.");
      }
      entry.state = "not_sent";
      await this.save(record);
      return record;
    });
  }

  /**
   * Forget a batch. Its identifier can then be submitted again, so a batch
   * with `unknown` or `sent` calls is refused unless `abandon` is set.
   */
  remove(id: string, options: { abandon?: boolean } = {}): Promise<void> {
    return this.exclusive(id, async () => {
      // `abandon` must also work on a damaged record, so it skips the read.
      if (!options.abandon) {
        const record = await this.get(id);
        const open = record?.calls.some(
          (c) => c.state === "unknown" || c.state === "sent",
        );
        if (open) {
          throw new WalletError(
            "batch_unresolved",
            `Batch "${id}" still has calls without an outcome.`,
          );
        }
      }
      await this.storage.remove(storageKey(id));
    });
  }

  // ─── Sending ─────────────────────────────────────────────────────────

  private async send(
    record: BatchRecord,
    indexes: number[],
  ): Promise<BatchRecord> {
    const { sendBundle } = this.transport;
    // What is sent now is not part of an earlier bundle. Keeping that
    // identifier would let its old outcome settle the new attempt.
    delete record.bundleId;
    // A record holds one bundle identifier, so only a whole batch is bundled.
    if (
      sendBundle &&
      indexes.length > 1 &&
      indexes.length === record.calls.length
    ) {
      return this.sendAsBundle(record);
    }
    for (const index of indexes) {
      const entry = record.calls[index];
      markRequested(entry);
      await this.save(record);
      try {
        const hash = await this.transport.sendCall(entry.call, context(record));
        // Without a new, well-formed hash there is nothing to follow, but the
        // wallet did answer: the call stays unknown.
        if (isHash(hash) && !isKnownHash(record, hash)) {
          entry.state = "sent";
          entry.transactionHash = hash;
        }
      } catch (error) {
        entry.state = classifyFailedSend(error);
      }
      await this.save(record);
      // Later calls may rely on this one. Leave them for retry().
      if (entry.state !== "sent") break;
    }
    return record;
  }

  private async sendAsBundle(record: BatchRecord): Promise<BatchRecord> {
    for (const entry of record.calls) markRequested(entry);
    await this.save(record);
    try {
      const id = await this.transport.sendBundle?.(
        record.calls.map((entry) => ({ ...entry.call })),
        context(record),
      );
      const hashes = typeof id === "string" ? id.split(",") : [];
      if (hashes.length > 1) {
        // Connectors without wallet_sendCalls send one by one and join the
        // transaction hashes with commas.
        this.applyHashes(record, hashes);
      } else if (id) {
        record.bundleId = id;
        for (const entry of record.calls) entry.state = "sent";
      }
    } catch (error) {
      const partial = getPartialSendDetails(error);
      if (partial && partial.totalCalls === record.calls.length) {
        for (const entry of record.calls.slice(partial.failedCallIndex + 1)) {
          entry.state = "not_sent";
        }
        record.calls[partial.failedCallIndex].state = partial.outcome;
        this.applyHashes(record, partial.sentTransactionHashes);
      } else if (classifyFailedSend(error) === "not_sent") {
        for (const entry of record.calls) entry.state = "not_sent";
      }
    }
    await this.save(record);
    return record;
  }

  private applyHashes(record: BatchRecord, hashes: string[]): void {
    hashes.forEach((hash, index) => {
      const entry = record.calls[index];
      if (!entry || !isHash(hash) || isKnownHash(record, hash)) return;
      entry.state = "sent";
      entry.transactionHash = hash;
    });
  }

  // ─── Reconciling ─────────────────────────────────────────────────────

  private async refresh(record: BatchRecord): Promise<BatchRecord> {
    const before = JSON.stringify(record);
    if (record.bundleId) await this.refreshBundle(record, record.bundleId);
    const open = record.calls.filter(
      (entry) => entry.state === "sent" && entry.transactionHash,
    );
    if (open.length > 0) {
      await this.requireChain(record);
      for (const entry of open) await this.refreshCall(entry);
    }
    if (JSON.stringify(record) !== before) await this.save(record);
    return record;
  }

  private async refreshCall(entry: BatchCallRecord): Promise<void> {
    const hash = entry.transactionHash;
    const receipt = await this.transport.rpc.request<Record<
      string,
      unknown
    > | null>("eth_getTransactionReceipt", [hash]);
    // No receipt means not mined yet, or a node that lags. Not a failure.
    if (!receipt || !sameHex(receipt.transactionHash, hash)) return;
    const status = quantity(receipt.status);
    const block = quantity(receipt.blockNumber);
    if (block === null || (status !== 0n && status !== 1n)) return;
    if (this.minConfirmations > 1n) {
      const latest = quantity(
        await this.transport.rpc.request("eth_blockNumber", []),
      );
      if (latest === null || latest - block + 1n < this.minConfirmations) {
        return;
      }
    }
    entry.state = status === 1n ? "confirmed" : "reverted";
  }

  private async refreshBundle(
    record: BatchRecord,
    bundleId: string,
  ): Promise<void> {
    // Calls followed by their own hash are settled by receipts instead.
    const open = record.calls.filter(
      (entry) =>
        !entry.transactionHash &&
        (entry.state === "sent" || entry.state === "unknown"),
    );
    if (open.length === 0 || !this.transport.getBundleStatus) return;
    const result = await this.transport.getBundleStatus(bundleId);
    if (!result || typeof result !== "object") return;
    const code = Number(result.status);
    const receipts = Array.isArray(result.receipts) ? result.receipts : [];
    if (
      (result.id !== undefined && !sameHex(result.id, bundleId)) ||
      (result.chainId !== undefined &&
        quantity(result.chainId) !== chainReference(record.chainId))
    ) {
      throw new WalletError(
        "rpc_error",
        "The wallet answered with the status of another bundle.",
      );
    }
    if (code >= 200 && code < 300) {
      // Atomic, or one confirmed receipt per call: EIP-5792 2xx covers all.
      if (receipts.some((r) => quantity(r?.status) === 0n)) {
        this.applyReceipts(record, open, receipts);
      } else for (const entry of open) entry.state = "confirmed";
    } else if (code >= 400 && code < 500) {
      // Not included on chain, and the wallet will not try again.
      for (const entry of open) entry.state = "not_sent";
      delete record.bundleId;
    } else if (code >= 500 && code < 600) {
      for (const entry of open) entry.state = "reverted";
    } else if (code >= 600 && code < 700) {
      this.applyReceipts(record, open, receipts);
    }
  }

  /**
   * Assign the receipts of a partly executed bundle to calls.
   *
   * Only possible when there is exactly one distinct transaction per call.
   * Otherwise nothing says which calls ran, and they become `unknown`.
   */
  private applyReceipts(
    record: BatchRecord,
    open: BatchCallRecord[],
    receipts: NonNullable<CallsStatus["receipts"]>,
  ): void {
    const distinct = new Set(
      receipts
        .map((r) => r?.transactionHash)
        .filter(isHash)
        .map((hash) => hash.toLowerCase()),
    );
    const oneEach =
      receipts.length === record.calls.length &&
      distinct.size === receipts.length;
    record.calls.forEach((entry, index) => {
      if (!open.includes(entry)) return;
      const status = oneEach ? quantity(receipts[index].status) : null;
      if (status !== 0n && status !== 1n) {
        entry.state = "unknown";
        return;
      }
      entry.state = status === 1n ? "confirmed" : "reverted";
      entry.transactionHash = receipts[index].transactionHash;
    });
  }

  private async verifyTransaction(
    record: BatchRecord,
    entry: BatchCallRecord,
    hash: unknown,
  ): Promise<void> {
    if (!isHash(hash)) {
      throw new WalletError("invalid_input", "Invalid transaction hash.");
    }
    if (isKnownHash(record, hash)) {
      throw new WalletError(
        "invalid_input",
        "This transaction already belongs to a call of the batch.",
      );
    }
    await this.requireChain(record);
    const tx = await this.transport.rpc.request<Record<string, unknown> | null>(
      "eth_getTransactionByHash",
      [hash],
    );
    if (!tx) {
      throw new WalletError("invalid_input", "Transaction not found.");
    }
    const actual = fingerprint({
      to: (tx.to ?? undefined) as `0x${string}` | undefined,
      value: tx.value as string,
      data: tx.input as `0x${string}`,
    });
    if (
      !sameHex(tx.hash, hash) ||
      !sameHex(tx.from, record.account) ||
      actual !== fingerprint(entry.call)
    ) {
      throw new WalletError(
        "invalid_input",
        "The transaction does not match this call.",
      );
    }
  }

  private async requireChain(record: BatchRecord): Promise<void> {
    const served = quantity(await this.transport.rpc.request("eth_chainId"));
    if (served !== chainReference(record.chainId)) {
      throw new WalletError(
        "chain_mismatch",
        `The RPC endpoint does not serve ${record.chainId}.`,
      );
    }
  }

  // ─── Storage ─────────────────────────────────────────────────────────

  private async require(id: string): Promise<BatchRecord> {
    const record = await this.get(id);
    if (!record) throw new WalletError("invalid_input", `No batch "${id}".`);
    return record;
  }

  private async save(record: BatchRecord): Promise<void> {
    record.updatedAt = this.now();
    try {
      await this.storage.set(storageKey(record.id), record);
    } catch (error) {
      throw new WalletError(
        "storage_write_failed",
        `Could not store batch "${record.id}"; sending stopped.`,
        // The hashes would otherwise be lost with the failed write.
        { record: structuredClone(record) },
        error,
      );
    }
  }

  private exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const key = storageKey(id);
    return withAdapterLock(this.storage, key, key, operation);
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────

const storageKey = (id: string) => `naculus-batch:${id}`;

const chainReference = (chainId: string) =>
  BigInt(chainId.slice("eip155:".length));

const context = ({ account, chainId }: BatchRecord): BatchSendContext => ({
  account,
  chainId,
});

function sameHex(a: unknown, b: unknown): boolean {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a.toLowerCase() === b.toLowerCase()
  );
}

function markRequested(entry: BatchCallRecord): void {
  if (entry.state === "reverted" && entry.transactionHash) {
    entry.revertedHashes = [
      ...(entry.revertedHashes ?? []),
      entry.transactionHash,
    ];
  }
  delete entry.transactionHash;
  entry.state = "unknown";
}

function isKnownHash(record: BatchRecord, hash: string): boolean {
  return record.calls.some((entry) =>
    [entry.transactionHash, ...(entry.revertedHashes ?? [])].some((known) =>
      sameHex(known, hash),
    ),
  );
}

function isSameBatch(record: BatchRecord, request: BatchRequest): boolean {
  return (
    sameHex(record.account, request.account) &&
    record.chainId === request.chainId &&
    record.calls.length === request.calls.length &&
    record.calls.every(
      (entry, i) => fingerprint(entry.call) === fingerprint(request.calls[i]),
    )
  );
}

function validateRequest(request: BatchRequest): void {
  const problem = !request.id
    ? "A batch needs an identifier."
    : !ADDRESS.test(request.account)
      ? "A batch needs the sending EVM account."
      : !/^eip155:[1-9][0-9]*$/.test(request.chainId)
        ? "A batch needs an EIP-155 chain."
        : !Array.isArray(request.calls) || request.calls.length === 0
          ? "At least one call is required."
          : null;
  if (problem) throw new WalletError("invalid_input", problem);
}

function parseRecord(raw: unknown): BatchRecord | null {
  const record = raw as BatchRecord;
  const valid =
    typeof raw === "object" &&
    raw !== null &&
    record.version === 1 &&
    typeof record.id === "string" &&
    ADDRESS.test(record.account) &&
    /^eip155:[1-9][0-9]*$/.test(record.chainId) &&
    Array.isArray(record.calls) &&
    record.calls.length > 0 &&
    record.calls.every(
      (entry) =>
        entry &&
        typeof entry.call === "object" &&
        entry.call !== null &&
        STATES.includes(entry.state) &&
        (entry.transactionHash === undefined || isHash(entry.transactionHash)),
    );
  return valid ? record : null;
}
