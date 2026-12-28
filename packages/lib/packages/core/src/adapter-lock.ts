import type { StorageAdapter } from "./storage";

export type AsyncOperation<T> = () => Promise<T>;

/**
 * A process-local fallback for runtimes without the Web Locks API. Browser
 * tabs use navigator.locks below, while this map keeps multiple managers in
 * the same process serialized (including tests and SSR).
 */
const processLocks = new WeakMap<StorageAdapter, Map<string, Promise<void>>>();

/**
 * Serialize `operation` under `processKey` within this runtime (per storage
 * adapter) and under the Web Lock `webLockName` across browser tabs, where
 * navigator.locks exists. Shared by the EVM and Solana session-key stores.
 */
export async function withAdapterLock<T>(
  adapter: StorageAdapter,
  processKey: string,
  webLockName: string,
  operation: AsyncOperation<T>,
): Promise<T> {
  const runInProcess = async (): Promise<T> => {
    let locks = processLocks.get(adapter);
    if (!locks) {
      locks = new Map();
      processLocks.set(adapter, locks);
    }

    const previous = locks.get(processKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(processKey, gate);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(processKey) === gate) locks.delete(processKey);
    }
  };

  const locks = (
    globalThis as typeof globalThis & {
      navigator?: {
        locks?: {
          request<T>(name: string, callback: () => Promise<T>): Promise<T>;
        };
      };
    }
  ).navigator?.locks;
  if (locks) {
    return locks.request(webLockName, runInProcess);
  }
  return runInProcess();
}
