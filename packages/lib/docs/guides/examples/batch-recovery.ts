import {
  type BatchCall,
  type ConnectorManager,
  LocalStorageAdapter,
  type SettlementRpc,
  WalletError,
} from "@naculus/connect-core";
import {
  BatchLedger,
  type BatchRecord,
  getBatchState,
} from "@naculus/connect-core/batch";

export function createLedger(
  manager: ConnectorManager,
  rpc: SettlementRpc,
): BatchLedger {
  return new BatchLedger({
    storage: new LocalStorageAdapter("my-app:"),
    minConfirmations: 2,
    transport: {
      rpc,
      async sendCall(call, { chainId }) {
        const sent: unknown = await manager.sendTransaction({
          transaction: call,
          chainId,
        });
        // Some connectors return the hash, others an object around it.
        return typeof sent === "string"
          ? sent
          : String((sent as { hash?: unknown } | null)?.hash ?? "");
      },
    },
  });
}

export async function pay(
  ledger: BatchLedger,
  orderId: string,
  account: `0x${string}`,
  calls: BatchCall[],
): Promise<BatchRecord> {
  // Safe to run again after a reload: a known id is never sent twice.
  await ledger.submit({
    id: orderId,
    account,
    chainId: "eip155:11155111",
    calls,
  });
  return ledger.reconcile(orderId);
}

export async function resume(
  ledger: BatchLedger,
  orderId: string,
  /** Asks the user for the transaction hash, or null if the wallet has none. */
  askUser: (callIndex: number) => Promise<`0x${string}` | null>,
): Promise<BatchRecord> {
  let record = await ledger.reconcile(orderId);
  for (const [index, entry] of record.calls.entries()) {
    if (entry.state !== "unknown") continue;
    const transactionHash = await askUser(index);
    record = await ledger.resolve(
      orderId,
      index,
      transactionHash ? { transactionHash } : { confirmedNotSent: true },
    );
  }
  if (getBatchState(record) === "failed") {
    throw new WalletError("tx_failed", "Every call of this order reverted.");
  }
  return ledger.retry(orderId);
}
