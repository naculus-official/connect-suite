import { describe, expect, it, vi } from "vitest";
import type { BatchCall, CallsStatus } from "../connector";
import { WalletError } from "../errors";
import { MemoryStorageAdapter, NoopStorageAdapter } from "../storage";
import {
  BatchLedger,
  type BatchRequest,
  type BatchTransport,
  getBatchState,
} from "./batch-ledger";
import {
  classifyFailedSend,
  getPartialSendDetails,
  sendCallsInOrder,
} from "./send-in-order";

const ACCOUNT = `0x${"a1".repeat(20)}` as const;
const TARGET = `0x${"b2".repeat(20)}` as const;
const BUNDLE = `0x${"cc".repeat(32)}` as const;
const hash = (n: number) =>
  `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
const call = (n: number): BatchCall => ({
  to: TARGET,
  value: "0x0",
  data: `0x0${n}`,
});
const request = (count = 3): BatchRequest => ({
  id: "order-1",
  account: ACCOUNT,
  chainId: "eip155:11155111",
  calls: Array.from({ length: count }, (_, i) => call(i + 1)),
});

/** A chain and wallet in memory. Nothing here signs or reaches a network. */
function fixture() {
  const receipts = new Map<string, "0x0" | "0x1">();
  const transactions = new Map<string, Record<string, unknown>>();
  let served = "0xaa36a7";
  let head = 100n;
  let next = 1;
  const rpc = {
    request: vi.fn(async (method: string, params?: readonly unknown[]) => {
      const key = String(params?.[0]);
      if (method === "eth_chainId") return served;
      if (method === "eth_blockNumber") return `0x${head.toString(16)}`;
      if (method === "eth_getTransactionByHash") {
        return transactions.get(key) ?? null;
      }
      const status = receipts.get(key);
      return status
        ? { transactionHash: key, status, blockNumber: "0x64" }
        : null;
    }),
  };
  const sendCall = vi.fn(async (_call: BatchCall) => hash(next++) as string);
  const transport = { rpc, sendCall } as unknown as BatchTransport & {
    sendCall: typeof sendCall;
  };
  const storage = new MemoryStorageAdapter();
  return {
    storage,
    transport,
    sendCall,
    receipts,
    transactions,
    setChain: (id: string) => {
      served = id;
    },
    setHead: (block: bigint) => {
      head = block;
    },
    /** A new instance over the same storage: what a restart leaves behind. */
    ledger: (options = {}) =>
      new BatchLedger({ storage, transport, ...options }),
  };
}

const states = (record: { calls: { state: string }[] }) =>
  record.calls.map((c) => c.state);

const rejected = () => Object.assign(new Error("denied"), { code: 4001 });

describe("BatchLedger: sending", () => {
  it("confirms every call only once receipts say so", async () => {
    const f = fixture();
    const ledger = f.ledger();
    const sent = await ledger.submit(request());
    expect(getBatchState(sent)).toBe("pending");

    f.receipts.set(hash(1), "0x1").set(hash(2), "0x1");
    expect(states(await ledger.reconcile("order-1"))).toEqual([
      "confirmed",
      "confirmed",
      "sent",
    ]);
    f.receipts.set(hash(3), "0x1");
    expect(getBatchState(await ledger.reconcile("order-1"))).toBe("confirmed");
  });

  it("records a call as unknown before the wallet is asked", async () => {
    const f = fixture();
    let during: string[] | undefined;
    f.sendCall.mockImplementationOnce(async () => {
      const stored = await f.ledger().get("order-1");
      during = stored ? states(stored) : undefined;
      return hash(1);
    });
    await f.ledger().submit(request());
    expect(during).toEqual(["unknown", "not_sent", "not_sent"]);
  });

  it("partial: a refusal stops the rest and retry sends only what is missing", async () => {
    const f = fixture();
    f.sendCall
      .mockResolvedValueOnce(hash(11))
      .mockRejectedValueOnce(rejected());
    const record = await f.ledger().submit(request());
    expect(states(record)).toEqual(["sent", "not_sent", "not_sent"]);
    expect(getBatchState(record)).toBe("partial");
    expect(f.sendCall).toHaveBeenCalledTimes(2);

    f.sendCall.mockClear();
    const after = await f.ledger().retry("order-1");
    expect(f.sendCall.mock.calls.map(([c]) => c.data)).toEqual([
      "0x02",
      "0x03",
    ]);
    expect(states(after)).toEqual(["sent", "sent", "sent"]);
  });

  it("failed: a reverted call is sent again only on request", async () => {
    const f = fixture();
    const ledger = f.ledger();
    await ledger.submit(request(2));
    f.receipts.set(hash(1), "0x0").set(hash(2), "0x1");

    await expect(ledger.retry("order-1")).rejects.toMatchObject({
      code: "batch_unresolved",
      details: { revertedCallIndexes: [0] },
    });
    expect(f.sendCall).toHaveBeenCalledTimes(2);

    const after = await ledger.retry("order-1", { includeReverted: true });
    expect(f.sendCall).toHaveBeenCalledTimes(3);
    expect(after.calls[0]).toMatchObject({
      state: "sent",
      transactionHash: hash(3),
      revertedHashes: [hash(1)],
    });
  });
});

describe("BatchLedger: unknown outcomes", () => {
  it("never sends an unknown call again until it is settled", async () => {
    const f = fixture();
    f.sendCall
      .mockResolvedValueOnce(hash(11))
      .mockRejectedValueOnce(new Error("request timed out"));
    const ledger = f.ledger();
    const record = await ledger.submit(request());
    expect(states(record)).toEqual(["sent", "unknown", "not_sent"]);
    expect(getBatchState(record)).toBe("unknown");

    await expect(ledger.retry("order-1")).rejects.toMatchObject({
      code: "batch_unresolved",
      details: { unknownCallIndexes: [1] },
    });
    await expect(
      ledger.retry("order-1", { includeReverted: true }),
    ).rejects.toMatchObject({ code: "batch_unresolved" });
    expect(f.sendCall).toHaveBeenCalledTimes(2);

    await ledger.resolve("order-1", 1, { confirmedNotSent: true });
    expect(states(await ledger.retry("order-1"))).toEqual([
      "sent",
      "sent",
      "sent",
    ]);
    expect(f.sendCall).toHaveBeenCalledTimes(4);
  });

  it("restart: a send cut off by a crash comes back as unknown", async () => {
    const f = fixture();
    // The wallet never answers this process again.
    f.sendCall.mockImplementationOnce(() => new Promise(() => {}));
    void f.ledger().submit(request());
    await vi.waitFor(() => expect(f.sendCall).toHaveBeenCalledTimes(1));

    // The new process has its own adapter over the same bytes.
    const disk = new MemoryStorageAdapter();
    await disk.set("naculus-batch:order-1", await f.ledger().get("order-1"));
    const restarted = f.ledger({ storage: disk });
    const again = await restarted.submit(request());
    expect(states(again)).toEqual(["unknown", "not_sent", "not_sent"]);
    await expect(restarted.retry("order-1")).rejects.toMatchObject({
      code: "batch_unresolved",
    });
    expect(f.sendCall).toHaveBeenCalledTimes(1);
  });

  it("accepts a found transaction only when it is this call", async () => {
    const f = fixture();
    f.sendCall.mockRejectedValueOnce(new Error("relay closed"));
    const ledger = f.ledger();
    await ledger.submit(request(2));
    const tx = {
      hash: hash(50),
      from: ACCOUNT.toUpperCase().replace("0X", "0x"),
      to: TARGET,
      value: "0x0",
      input: "0x01",
    };
    const settle = (transactionHash: `0x${string}`) =>
      ledger.resolve("order-1", 0, { transactionHash });

    await expect(settle(hash(49))).rejects.toThrow(/not found/);
    for (const wrong of [
      { input: "0x02" },
      { value: "0x1" },
      { to: ACCOUNT },
      { to: null },
      { from: TARGET },
      { hash: hash(51) },
    ]) {
      f.transactions.set(hash(50), { ...tx, ...wrong });
      await expect(settle(hash(50))).rejects.toThrow(/does not match/);
    }
    f.transactions.set(hash(50), tx);
    f.receipts.set(hash(50), "0x1");
    f.setChain("0x1");
    await expect(settle(hash(50))).rejects.toMatchObject({
      code: "chain_mismatch",
    });
    f.setChain("0xaa36a7");
    expect(states(await settle(hash(50)))).toEqual(["confirmed", "not_sent"]);
  });

  it("duplicate: one hash cannot stand for two calls", async () => {
    const f = fixture();
    f.sendCall.mockResolvedValue(hash(7));
    const ledger = f.ledger();
    const record = await ledger.submit(request());
    expect(states(record)).toEqual(["sent", "unknown", "not_sent"]);
    await expect(
      ledger.resolve("order-1", 1, { transactionHash: hash(7) }),
    ).rejects.toThrow(/already belongs/);
  });

  it.each([undefined, null, "", "0x1234", { hash: hash(1) }])(
    "treats a malformed answer (%j) as unknown",
    async (answer) => {
      const f = fixture();
      f.sendCall.mockResolvedValueOnce(answer as string);
      expect(states(await f.ledger().submit(request(1)))).toEqual(["unknown"]);
    },
  );
});

describe("BatchLedger: duplicate requests", () => {
  it("sends once for the same identifier, also when submitted together", async () => {
    const f = fixture();
    const [a, b] = await Promise.all([
      f.ledger().submit(request()),
      f.ledger().submit(request()),
    ]);
    expect(b).toEqual(a);
    expect(f.sendCall).toHaveBeenCalledTimes(3);
  });

  it("sends once when two retries race", async () => {
    const f = fixture();
    f.sendCall.mockRejectedValueOnce(rejected());
    await f.ledger().submit(request());
    f.sendCall.mockClear();
    await Promise.all([
      f.ledger().retry("order-1"),
      f.ledger().retry("order-1"),
    ]);
    expect(f.sendCall).toHaveBeenCalledTimes(3);
  });

  it("refuses an identifier reused for other calls", async () => {
    const f = fixture();
    await f.ledger().submit(request());
    const other = request();
    other.calls[1] = { ...other.calls[1], value: "0x5" };
    await expect(f.ledger().submit(other)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      f.ledger().submit({ ...request(), chainId: "eip155:1" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(f.sendCall).toHaveBeenCalledTimes(3);
  });
});

describe("BatchLedger: delayed receipts", () => {
  it("keeps a call as sent while its receipt is missing, foreign or malformed", async () => {
    const f = fixture();
    const ledger = f.ledger();
    await ledger.submit(request(1));
    for (const receipt of [
      null,
      { transactionHash: hash(9), status: "0x1", blockNumber: "0x64" },
      { transactionHash: hash(1), blockNumber: "0x64" },
      { transactionHash: hash(1), status: "0x1" },
    ]) {
      vi.mocked(f.transport.rpc.request).mockImplementation((async (
        method: string,
      ) => (method === "eth_chainId" ? "0xaa36a7" : receipt)) as never);
      expect(states(await ledger.reconcile("order-1"))).toEqual(["sent"]);
    }
    await ledger.retry("order-1");
    expect(f.sendCall).toHaveBeenCalledTimes(1);
  });

  it("waits for minConfirmations", async () => {
    const f = fixture();
    const ledger = f.ledger({ minConfirmations: 3 });
    await ledger.submit(request(1));
    f.receipts.set(hash(1), "0x1");
    f.setHead(101n);
    expect(states(await ledger.reconcile("order-1"))).toEqual(["sent"]);
    f.setHead(102n);
    expect(states(await ledger.reconcile("order-1"))).toEqual(["confirmed"]);
  });

  it("does not read receipts from another chain", async () => {
    const f = fixture();
    await f.ledger().submit(request(1));
    f.receipts.set(hash(1), "0x1");
    f.setChain("0x1");
    await expect(f.ledger().reconcile("order-1")).rejects.toMatchObject({
      code: "chain_mismatch",
    });
  });
});

describe("BatchLedger: storage", () => {
  it("sends nothing when the record cannot be written", async () => {
    const f = fixture();
    vi.spyOn(f.storage, "set").mockRejectedValueOnce(new Error("quota"));
    await expect(f.ledger().submit(request())).rejects.toMatchObject({
      code: "storage_write_failed",
    });
    expect(f.sendCall).not.toHaveBeenCalled();
  });

  it("stops and hands over the hash when the write after a send fails", async () => {
    const f = fixture();
    const set = f.storage.set.bind(f.storage);
    let writes = 0;
    vi.spyOn(f.storage, "set").mockImplementation(async (key, value) => {
      if (++writes === 2) throw new Error("quota");
      return set(key, value);
    });
    await expect(f.ledger().submit(request())).rejects.toMatchObject({
      code: "storage_write_failed",
      details: { record: { calls: [{ transactionHash: hash(1) }, {}, {}] } },
    });
    expect(f.sendCall).toHaveBeenCalledTimes(1);
    const stored = await f.ledger().get("order-1");
    expect(stored && states(stored)[0]).toBe("unknown");
  });

  it("refuses to work without storage", async () => {
    const f = fixture();
    const ledger = f.ledger({ storage: new NoopStorageAdapter() });
    await expect(ledger.submit(request())).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    expect(f.sendCall).not.toHaveBeenCalled();
  });

  it("does not read a damaged record as a new batch", async () => {
    const f = fixture();
    await f.ledger().submit(request(1));
    const good = await f.ledger().get("order-1");
    f.sendCall.mockClear();
    for (const bad of [
      "text",
      {},
      { ...good, version: 2 },
      { ...good, id: "order-2" },
      { ...good, calls: [] },
      { ...good, calls: [{ call: call(1), state: "done" }] },
    ]) {
      await f.storage.set("naculus-batch:order-1", bad);
      await expect(f.ledger().submit(request(1))).rejects.toMatchObject({
        code: "storage_read_failed",
      });
    }
    // An adapter that reads an unparsable entry as null.
    const get = vi.spyOn(f.storage, "get").mockResolvedValueOnce(null);
    await expect(f.ledger().submit(request(1))).rejects.toMatchObject({
      code: "storage_read_failed",
    });
    get.mockRestore();
    expect(f.sendCall).not.toHaveBeenCalled();
    await f.ledger().remove("order-1", { abandon: true });
    expect(await f.ledger().get("order-1")).toBeNull();
  });

  it("does not forget a batch that still has open calls", async () => {
    const f = fixture();
    const ledger = f.ledger();
    await ledger.submit(request(1));
    await expect(ledger.remove("order-1")).rejects.toMatchObject({
      code: "batch_unresolved",
    });
    f.receipts.set(hash(1), "0x1");
    await ledger.reconcile("order-1");
    await ledger.remove("order-1");
    expect(await ledger.get("order-1")).toBeNull();
  });
});

describe("BatchLedger: EIP-5792 bundles", () => {
  function bundled(status: Partial<CallsStatus>, id: string = BUNDLE) {
    const f = fixture();
    const sendBundle = vi.fn(async () => id);
    const getBundleStatus = vi.fn(async () => status as CallsStatus);
    Object.assign(f.transport, { sendBundle, getBundleStatus });
    return { ...f, sendBundle, getBundleStatus };
  }
  const receipt = (n: number, status: "0x0" | "0x1") =>
    ({ transactionHash: hash(n), status }) as never;

  it.each([
    [100, "pending"],
    [200, "confirmed"],
    [400, "not_sent"],
    [500, "failed"],
    [600, "unknown"],
    [700, "pending"],
    [undefined, "pending"],
  ])("maps status %s to %s", async (status, expected) => {
    const f = bundled({ status });
    await f.ledger().submit(request());
    const record = await f.ledger().reconcile("order-1");
    expect(getBatchState(record)).toBe(expected);
    expect(f.sendCall).not.toHaveBeenCalled();
  });

  it("partial: assigns receipts when there is one transaction per call", async () => {
    const f = bundled({
      status: 600,
      receipts: [receipt(21, "0x1"), receipt(22, "0x0"), receipt(23, "0x1")],
    });
    await f.ledger().submit(request());
    const after = await f.ledger().retry("order-1", { includeReverted: true });
    expect(f.sendCall.mock.calls.map(([c]) => c.data)).toEqual(["0x02"]);
    expect(states(after)).toEqual(["confirmed", "sent", "confirmed"]);
    expect(f.sendBundle).toHaveBeenCalledTimes(1);
  });

  it("duplicate or missing receipts leave the calls unknown", async () => {
    for (const receipts of [
      [receipt(1, "0x1"), receipt(1, "0x1"), receipt(2, "0x0")],
      [receipt(1, "0x1")],
    ]) {
      const f = bundled({ status: 600, receipts });
      await f.ledger().submit(request());
      const record = await f.ledger().reconcile("order-1");
      expect(getBatchState(record)).toBe("unknown");
    }
  });

  it("settling one call of an ambiguous bundle is not undone by the next read", async () => {
    const f = bundled({ status: 600 });
    const ledger = f.ledger();
    await ledger.submit(request(2));
    await ledger.reconcile("order-1");
    await ledger.resolve("order-1", 0, { confirmedNotSent: true });
    expect(states(await ledger.reconcile("order-1"))).toEqual([
      "not_sent",
      "unknown",
    ]);
  });

  it("an earlier bundle's outcome never settles a later attempt", async () => {
    const f = bundled({ status: 500 });
    const ledger = f.ledger();
    await ledger.submit(request(2));
    await ledger.reconcile("order-1");
    f.sendBundle.mockRejectedValueOnce(new Error("timeout"));
    const retried = await ledger.retry("order-1", { includeReverted: true });
    expect(states(retried)).toEqual(["unknown", "unknown"]);
    await expect(
      ledger.retry("order-1", { includeReverted: true }),
    ).rejects.toMatchObject({ code: "batch_unresolved" });
    expect(f.sendBundle).toHaveBeenCalledTimes(2);
  });

  it("follows the hashes of a connector that fell back to single sends", async () => {
    const f = bundled({}, [hash(1), hash(2), hash(3)].join(","));
    f.receipts.set(hash(1), "0x1").set(hash(2), "0x1").set(hash(3), "0x0");
    await f.ledger().submit(request());
    const record = await f.ledger().reconcile("order-1");
    expect(states(record)).toEqual(["confirmed", "confirmed", "reverted"]);
    expect(f.getBundleStatus).not.toHaveBeenCalled();
  });

  it("keeps the hashes of a fallback that stopped part way", async () => {
    const f = bundled({});
    f.sendBundle.mockImplementationOnce(async () => {
      const send = vi
        .fn()
        .mockResolvedValueOnce(hash(1))
        .mockRejectedValueOnce(new Error("timeout"));
      return (await sendCallsInOrder(request().calls, send)).join(",");
    });
    const record = await f.ledger().submit(request());
    expect(states(record)).toEqual(["sent", "unknown", "not_sent"]);
    expect(record.calls[0].transactionHash).toBe(hash(1));
  });

  it("refuses the status of another bundle", async () => {
    const f = bundled({ status: 200, id: hash(1) });
    await f.ledger().submit(request());
    await expect(f.ledger().reconcile("order-1")).rejects.toMatchObject({
      code: "rpc_error",
    });
  });
});

describe("sendCallsInOrder", () => {
  it("keeps earlier hashes, the code and the cause when a later call fails", async () => {
    const cause = new WalletError("signature_rejected", "relay timeout", {
      originalError: new Error("relay timeout"),
    });
    const send = vi
      .fn()
      .mockResolvedValueOnce(hash(1))
      .mockRejectedValueOnce(cause);
    const error = await sendCallsInOrder(request().calls, send).catch((e) => e);
    expect(error).toMatchObject({ code: "signature_rejected", cause });
    expect(getPartialSendDetails(error)).toEqual({
      sentTransactionHashes: [hash(1)],
      failedCallIndex: 1,
      totalCalls: 3,
      outcome: "unknown",
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("rethrows a failure of the first call unchanged", async () => {
    const cause = rejected();
    await expect(
      sendCallsInOrder([call(1)], () => Promise.reject(cause)),
    ).rejects.toBe(cause);
  });
});

describe("classifyFailedSend", () => {
  it.each([
    [rejected(), "not_sent"],
    [{ code: -32603, data: { originalError: { code: 4001 } } }, "not_sent"],
    [new WalletError("tx_failed", "x", undefined, rejected()), "not_sent"],
    [new WalletError("user_rejected"), "not_sent"],
    [
      new WalletError("signature_rejected", "x", {
        originalError: { code: 5000 },
      }),
      "not_sent",
    ],
    // WalletConnect raises this code for a timeout too.
    [new WalletError("signature_rejected", "expired"), "unknown"],
    [new WalletError("tx_failed", "x"), "unknown"],
    [new Error("user rejected"), "unknown"],
    [{ code: -32000, message: "already known" }, "unknown"],
    ["boom", "unknown"],
    [undefined, "unknown"],
  ])("%s is %s", (error, expected) => {
    expect(classifyFailedSend(error)).toBe(expected);
  });
});
