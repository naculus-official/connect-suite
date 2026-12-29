/**
 * One application flow, three kinds of wallet.
 *
 * The flow below knows only `ConnectorManager`. It runs unchanged against an
 * injected (external) wallet, WalletConnect and the embedded wallet, each the
 * real connector over a mock transport, so an app can swap one provider for
 * another and none of them is required.
 */
import {
  type ConnectorManager,
  createConnectorManager,
  isWalletError,
  setLogLevel,
  setLogSink,
  type UniversalConnector,
} from "@naculus/connect-core";
import {
  createEIP6963Connector,
  type Eip6963EthereumProvider,
} from "@naculus/connector-evm-injected";
import { WalletConnectConnector } from "@naculus/connector-walletconnect";
import type { StorageAdapter, WalletData } from "@naculus/wallet-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPocketConnector } from "./index";

// BIP-39's published all-zero-entropy vector. Never funded.
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSPHRASE = "synthetic-passphrase";
const EXTERNAL = "0x1234567890abcdef1234567890abcdef12345678";
const STRANGER = "0x000000000000000000000000000000000000dEaD";
const SIGNATURE = `0x${"11".repeat(65)}`;

interface Fixture {
  connector: UniversalConnector;
  connectInput?: unknown;
  /** Every method the wallet was asked for, where there is a transport. */
  requested: string[];
}

function injected(): Fixture {
  const requested: string[] = [];
  const provider: Eip6963EthereumProvider = {
    async request({ method }) {
      requested.push(method);
      if (method === "eth_chainId") return "0x1";
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [EXTERNAL];
      if (method === "personal_sign") return SIGNATURE;
      return [];
    },
    on() {},
    removeListener() {},
  };
  const connector = createEIP6963Connector();
  connector.registerProvider(
    { uuid: "mock", name: "Mock", icon: "data:,", rdns: "example.mock" },
    provider,
  );
  return { connector, connectInput: "mock", requested };
}

function walletConnect(): Fixture {
  const requested: string[] = [];
  const topic = "topic-1";
  const namespaces = {
    eip155: {
      chains: ["eip155:1"],
      accounts: [`eip155:1:${EXTERNAL}`],
      methods: ["personal_sign", "eth_sendTransaction"],
      events: ["accountsChanged", "chainChanged"],
    },
  };
  const live = {
    topic,
    namespaces,
    expiry: Math.floor(Date.now() / 1000) + 3600,
    peer: { metadata: { name: "Mock" } },
  };
  const client = {
    init: vi.fn(),
    connect: vi.fn(async () => ({
      uri: `wc:${topic}@2?relay-protocol=irn&symKey=00`,
      approval: async () => live,
    })),
    request: vi.fn(async (args: { request: { method: string } }) => {
      requested.push(args.request.method);
      return SIGNATURE;
    }),
    disconnect: vi.fn(async () => {}),
    session: { get: vi.fn(() => live), getAll: vi.fn(() => [live]) },
    on: vi.fn(),
  };
  const connector = new WalletConnectConnector({
    projectId: "test",
    metadata: { name: "t", description: "t", url: "https://t", icons: [] },
    client: client as never,
  });
  return { connector, requested };
}

function memoryStorage(): StorageAdapter {
  let record: WalletData | null = null;
  return {
    type: "custom",
    isAvailable: () => true,
    load: async () => record,
    save: async (data) => {
      record = JSON.parse(JSON.stringify(data));
    },
    clear: async () => {
      record = null;
    },
  };
}

async function embedded(): Promise<Fixture> {
  const connector = createPocketConnector({
    storage: memoryStorage(),
    encryptionPassphrase: async () => PASSPHRASE,
  });
  await connector.importFromMnemonic(MNEMONIC);
  return { connector, requested: [] };
}

const PROVIDERS: Array<[string, () => Fixture | Promise<Fixture>]> = [
  ["injected", injected],
  ["WalletConnect", walletConnect],
  ["embedded", embedded],
];

describe.each(PROVIDERS)("provider-neutral flow: %s", (_name, make) => {
  const output: string[] = [];
  const record = (...args: unknown[]) => {
    output.push(
      args
        .map((a) =>
          a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a),
        )
        .join(" "),
    );
  };
  let manager: ConnectorManager;
  let fixture: Fixture;

  beforeEach(async () => {
    output.length = 0;
    setLogLevel("debug");
    setLogSink((_level, ns, ...args) => record(ns, ...args));
    for (const level of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, level).mockImplementation(record);
    fixture = await make();
    manager = createConnectorManager();
    manager.register("wallet", fixture.connector);
  });

  afterEach(() => {
    setLogSink(null);
    setLogLevel("warn");
    vi.restoreAllMocks();
    // No provider may write key material or the passphrase to a log.
    const written = output.join("\n");
    expect(written).not.toContain("abandon");
    expect(written).not.toContain(PASSPHRASE);
    // Nor may connecting or signing ask for spending rights on the side.
    for (const method of fixture.requested)
      expect(method).not.toMatch(/sendTransaction|sendCalls|signTypedData/);
  });

  it("binds the session to an account and chain, and signs with it", async () => {
    const session = await manager.connect("wallet", fixture.connectInput);
    const [account] = session.namespaces.eip155.accounts;
    expect(session.connectorId).toBe("wallet");
    expect(session.namespaces.eip155.chains).toEqual(["eip155:1"]);
    expect(account).toMatch(/^eip155:1:0x[0-9a-fA-F]{40}$/);
    expect(await manager.getAccounts()).toContain(account);

    expect(await manager.signMessage({ message: "hello", account })).toMatch(
      /^0x[0-9a-f]{130}$/i,
    );
  });

  it("refuses an account the session does not hold", async () => {
    await manager.connect("wallet", fixture.connectInput);
    const before = fixture.requested.length;
    await expect(
      manager.signMessage({ message: "hello", account: STRANGER }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(fixture.requested.length).toBe(before);
  });

  it("cannot sign after disconnect, and can connect again", async () => {
    const session = await manager.connect("wallet", fixture.connectInput);
    const [account] = session.namespaces.eip155.accounts;
    await manager.disconnect();
    await expect(
      manager.signMessage({ message: "hello", account }),
    ).rejects.toMatchObject({ code: "no_active_session" });

    const again = await manager.connect("wallet", fixture.connectInput);
    expect(again.namespaces.eip155.accounts).toEqual([account]);
  });

  it("answers an unsupported request with a typed error, not a crash", async () => {
    await manager.connect("wallet", fixture.connectInput);
    const error = await manager.switchChain("eip155:999999").then(
      () => null,
      (e: unknown) => e,
    );
    // A mock that accepts the switch is fine; a failure has to be typed.
    if (error !== null) expect(isWalletError(error)).toBe(true);
  });
});

describe("provider substitution", () => {
  it("never signs one provider's session with another", async () => {
    const manager = createConnectorManager();
    const external = injected();
    manager.register("external", external.connector);
    manager.register("embedded", (await embedded()).connector);

    const first = await manager.connect("external", external.connectInput);
    const second = await manager.connect("embedded");
    const [externalAccount] = first.namespaces.eip155.accounts;
    const [embeddedAccount] = second.namespaces.eip155.accounts;

    await expect(
      manager.signMessage({ message: "hello", account: externalAccount }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(external.requested).not.toContain("personal_sign");
    await manager.signMessage({ message: "hello", account: embeddedAccount });
    expect(external.requested).not.toContain("personal_sign");
  });

  it("reports a batch the embedded wallet cannot do as unsupported", async () => {
    const manager = createConnectorManager();
    manager.register("embedded", (await embedded()).connector);
    const session = await manager.connect("embedded");
    await expect(
      manager.sendCalls(session, [{ to: STRANGER }]),
    ).rejects.toMatchObject({ code: "method_unsupported" });
  });
});
