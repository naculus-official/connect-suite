import type { BatchCall } from "../connector";
import { isWalletError, WalletError } from "../errors";

/**
 * Whether a call that raised an error can have reached the chain.
 *
 * `"unknown"` is the default. A timeout, a dropped relay connection or an
 * unrecognized wallet error says nothing about the transaction, and sending
 * the call again could execute it twice.
 */
export type FailedSendOutcome = "not_sent" | "unknown";

/** `details` of the error raised when a one-by-one send stops part way. */
export interface PartialSendDetails {
  /** Hashes the wallet returned before the failure, in call order. */
  sentTransactionHashes: string[];
  /** Index of the call that failed. Later calls were never requested. */
  failedCallIndex: number;
  totalCalls: number;
  /** What is known about the failed call itself. */
  outcome: FailedSendOutcome;
}

/** EIP-1193, WalletConnect and JSON-RPC codes that mean "refused, not sent". */
const REFUSED_CODES = new Set<unknown>([
  4001, // user rejected
  4100, // unauthorized
  4200, // unsupported method
  4902, // unrecognized chain
  5000, // WalletConnect: user rejected
  -32601, // method not found
  -32602, // invalid params
]);

/**
 * `WalletError` codes raised by a check that runs before the wallet is asked,
 * or by an explicit refusal.
 *
 * `signature_rejected` is left out on purpose: the WalletConnect connector
 * raises it for every failed request, a relay timeout included. The original
 * error's code decides instead.
 */
const REFUSED_WALLET_CODES = new Set<unknown>([
  "user_rejected",
  "invalid_input",
  "chain_unsupported",
  "chain_mismatch",
  "method_not_allowed",
  "method_unsupported",
]);

/** Classify the error of a single send. */
export function classifyFailedSend(error: unknown): FailedSendOutcome {
  let current = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object") break;
    const { code, cause, data, details } = current as {
      code?: unknown;
      cause?: unknown;
      data?: { originalError?: unknown };
      details?: { originalError?: unknown };
    };
    if (REFUSED_CODES.has(code)) return "not_sent";
    if (isWalletError(current) && REFUSED_WALLET_CODES.has(code)) {
      return "not_sent";
    }
    current = data?.originalError ?? details?.originalError ?? cause;
  }
  return "unknown";
}

/** Read {@link PartialSendDetails} off an error, if it carries them. */
export function getPartialSendDetails(
  error: unknown,
): PartialSendDetails | null {
  if (!isWalletError(error)) return null;
  const details = error.details as Partial<PartialSendDetails> | undefined;
  return details &&
    Array.isArray(details.sentTransactionHashes) &&
    Number.isInteger(details.failedCallIndex) &&
    Number.isInteger(details.totalCalls) &&
    (details.outcome === "not_sent" || details.outcome === "unknown")
    ? (details as PartialSendDetails)
    : null;
}

/** Wallets reject with strings and bare `{ code, message }` objects too. */
function describe(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const { code, message } = error as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : "Unknown error";
  return typeof code === "number" ? `${text} (code ${code})` : text;
}

/**
 * Send calls one at a time, stopping at the first failure.
 *
 * The result is not atomic. When a later call fails, the error keeps the
 * hashes already returned (see {@link PartialSendDetails}); without them the
 * caller cannot tell which transactions exist and may send them again. A
 * failure of the first call is rethrown unchanged.
 */
export async function sendCallsInOrder(
  calls: readonly BatchCall[],
  send: (call: BatchCall, index: number) => Promise<string>,
): Promise<string[]> {
  const hashes: string[] = [];
  for (const [index, call] of calls.entries()) {
    try {
      const hash = await send(call, index);
      if (typeof hash !== "string" || hash === "") {
        throw new WalletError(
          "tx_failed",
          "Wallet did not return a transaction hash.",
        );
      }
      hashes.push(hash);
    } catch (error) {
      if (index === 0) throw error;
      const details: PartialSendDetails = {
        sentTransactionHashes: hashes,
        failedCallIndex: index,
        totalCalls: calls.length,
        outcome: classifyFailedSend(error),
      };
      throw new WalletError(
        isWalletError(error) ? error.code : "tx_failed",
        `Call ${index + 1} of ${calls.length} failed after ${index} already sent: ${describe(error)}`,
        details,
        error,
      );
    }
  }
  return hashes;
}
