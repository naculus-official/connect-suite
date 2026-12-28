import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorSupport, UniversalConnector } from "./connector";
import { ConnectorManager, createConnectorManager } from "./connector-manager";

const createMockConnector = (
  id: string,
  support?: Partial<ConnectorSupport>,
) => {
  const supports: ConnectorSupport = {
    desktop: support?.desktop ?? true,
    mobile: support?.mobile ?? true,
    deepLink: support?.deepLink ?? true,
    qr: support?.qr ?? false,
    trustedReconnect: support?.trustedReconnect ?? false,
  };

  const mock: UniversalConnector = {
    id,
    name: `Mock ${id}`,
    kind: "mock" as const,
    namespaces: ["eip155"],
    supports,
    async connect() {
      return {
        id: `session-${id}-${Date.now()}`,
        walletId: id,
        walletType: "mock",
        namespaces: {
          eip155: {
            chains: ["eip155:1"],
            accounts: [`eip155:0x123`],
            methods: [],
            events: [],
          },
        },
        platform: "desktop-web",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
    async disconnect() {},
    async getAccounts() {
      return [`eip155:0x123`];
    },
  };
  return mock;
};

describe("ConnectorManager", () => {
  let manager: ConnectorManager;

  beforeEach(() => {
    manager = createConnectorManager();
  });

  it("should create manager with default config", () => {
    expect(manager).toBeInstanceOf(ConnectorManager);
  });

  it("should register and retrieve connector", () => {
    const connector = createMockConnector("wc");
    manager.register("wc", connector);

    expect(manager.get("wc")).toBe(connector);
  });

  it("should unregister connector", () => {
    const connector = createMockConnector("wc");
    manager.register("wc", connector);
    manager.unregister("wc");

    expect(manager.get("wc")).toBeUndefined();
  });

  it("should list connectors by priority", () => {
    const connector1 = createMockConnector("wc1");
    const connector2 = createMockConnector("wc2");
    const connector3 = createMockConnector("wc3");

    manager.register("wc1", connector1, 1);
    manager.register("wc2", connector2, 3);
    manager.register("wc3", connector3, 2);

    const list = manager.list();
    expect(list[0].id).toBe("wc2");
    expect(list[1].id).toBe("wc3");
    expect(list[2].id).toBe("wc1");
  });

  it("should connect to registered connector", async () => {
    const connector = createMockConnector("wc");
    manager.register("wc", connector);

    const session = await manager.connect("wc");
    expect(session.walletType).toBe("mock");
    expect(manager.getActiveSession()).not.toBeNull();
  });

  it("should throw when connecting to non-existent connector", async () => {
    await expect(manager.connect("nonexistent")).rejects.toThrow("not found");
  });

  it("should disconnect active session", async () => {
    const connector = createMockConnector("wc");
    manager.register("wc", connector);

    await manager.connect("wc");
    await manager.disconnect();

    expect(manager.getActiveSession()).toBeNull();
  });

  it("should list connectors by support", () => {
    const desktopOnly = createMockConnector("desktop", {
      desktop: true,
      mobile: false,
    });
    const mobileOnly = createMockConnector("mobile", {
      desktop: false,
      mobile: true,
    });
    const both = createMockConnector("both", { desktop: true, mobile: true });

    manager.register("desktop", desktopOnly);
    manager.register("mobile", mobileOnly);
    manager.register("both", both);

    const desktop = manager.listBySupport("desktop");
    const mobile = manager.listBySupport("mobile");

    expect(desktop).toHaveLength(2);
    expect(mobile).toHaveLength(2);
    expect(mobile.find((c) => c.id === "desktop")).toBeUndefined();
  });

  it("should clear all connectors", () => {
    manager.register("wc1", createMockConnector("wc1"));
    manager.register("wc2", createMockConnector("wc2"));

    manager.clear();

    expect(manager.list()).toHaveLength(0);
  });

  it("should prefer order in selection", async () => {
    const manager = createConnectorManager({
      preferOrder: ["preferred", "fallback"],
    });

    manager.register("preferred", createMockConnector("preferred"));
    manager.register("fallback", createMockConnector("fallback"));
    manager.register("other", createMockConnector("other"));

    const _session = await manager.connect();
    expect(manager.getActive()).toBeDefined();
  });

  it("should get accounts from active session", async () => {
    const connector = createMockConnector("wc");
    manager.register("wc", connector);

    await manager.connect("wc");
    const accounts = await manager.getAccounts();

    expect(accounts.length).toBeGreaterThan(0);
  });

  it("forwards sendCalls options to the active connector", async () => {
    const connector = createMockConnector("wc");
    connector.sendCalls = vi.fn().mockResolvedValue("bundle-id");
    manager.register("wc", connector);
    const session = await manager.connect("wc");
    const options = {
      paymasterService: {
        url: "https://paymaster.example/rpc",
        context: { policy: "checkout" },
      },
    };

    await expect(
      manager.sendCalls(
        session,
        [{ to: "0x0000000000000000000000000000000000000001" }],
        "eip155:1",
        options,
      ),
    ).resolves.toBe("bundle-id");
    expect(connector.sendCalls).toHaveBeenCalledWith(
      session,
      [{ to: "0x0000000000000000000000000000000000000001" }],
      "eip155:1",
      options,
    );
  });
});

describe("ConnectorManager keeps a session with its own provider", () => {
  const ALICE = `0x${"a1".repeat(20)}`;
  const BOB = `0x${"b0".repeat(20)}`;

  it("reconnects through the provider the session names, not the active one", async () => {
    const manager = createConnectorManager();
    const external = createMockConnector("external");
    const embedded = createMockConnector("embedded");
    external.reconnect = vi.fn(async (session) => session);
    embedded.reconnect = vi.fn(async (session) => session);
    manager.register("external", external);
    manager.register("embedded", embedded);

    const session = { ...(await manager.connect("external")), topic: "t" };
    await manager.connect("embedded");
    await manager.reconnect(session);

    expect(external.reconnect).toHaveBeenCalledOnce();
    expect(embedded.reconnect).not.toHaveBeenCalled();
    expect(manager.getActive()).toBe(external);
  });

  it("still uses the active provider for a record without a connector id", async () => {
    const manager = createConnectorManager();
    const external = createMockConnector("external");
    external.reconnect = vi.fn(async (session) => session);
    manager.register("external", external);
    const session = { ...(await manager.connect("external")), topic: "t" };
    delete session.connectorId;

    const restored = await manager.reconnect(session);
    expect(external.reconnect).toHaveBeenCalledOnce();
    expect(restored.connectorId).toBe("external");
  });

  it("addresses a provider by the name it was registered under", async () => {
    const manager = createConnectorManager();
    const connector = createMockConnector("vendor-id");
    manager.register("my-wallet", connector);

    const session = await manager.connect("my-wallet");
    expect(session.connectorId).toBe("my-wallet");
    expect(manager.getActive()).toBe(connector);
    expect(() => manager.adopt(session)).not.toThrow();
  });

  it("drops the session when its provider is unregistered", async () => {
    const manager = createConnectorManager();
    manager.register("external", createMockConnector("external"));
    await manager.connect("external");
    manager.unregister("external");
    expect(manager.getActiveSession()).toBeNull();
  });

  it("forgets the session even when the wallet fails to disconnect", async () => {
    const manager = createConnectorManager();
    const connector = createMockConnector("external");
    connector.disconnect = vi.fn(async () => {
      throw new Error("relay down");
    });
    manager.register("external", connector);
    await manager.connect("external");

    await expect(manager.disconnect()).rejects.toThrow("relay down");
    expect(manager.getActiveSession()).toBeNull();
    expect(manager.getActive()).toBeUndefined();
  });

  it("reports unsupported operations with one error code", async () => {
    const manager = createConnectorManager();
    manager.register("bare", createMockConnector("bare"));
    const session = await manager.connect("bare");
    const calls: Array<() => Promise<unknown>> = [
      () => manager.signMessage({ message: "hi" }),
      () => manager.sendTransaction({}),
      () => manager.switchChain("eip155:1"),
      () => manager.sendCalls(session, []),
      () => manager.getCapabilities(session),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        name: "WalletError",
        code: "method_unsupported",
      });
    }
    await manager.disconnect();
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        name: "WalletError",
        code: "no_active_session",
      });
    }
  });

  it("signs only for accounts the session holds", async () => {
    const manager = createConnectorManager();
    const connector = createMockConnector("external");
    const connect = connector.connect;
    connector.connect = async () => {
      const session = await connect();
      session.namespaces.eip155.accounts = [
        `eip155:1:${ALICE}`,
        `eip155:1:${BOB}`,
      ];
      return session;
    };
    const signMessage = vi.fn(
      async (_session: unknown, _input: unknown) => "0x",
    );
    connector.signMessage = signMessage;
    manager.register("external", connector);
    await manager.connect("external");

    const stranger = `0x${"cc".repeat(20)}`;
    for (const account of [stranger, `eip155:137:${ALICE}`]) {
      await expect(
        manager.signMessage({ message: "hi", account }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(signMessage).not.toHaveBeenCalled();

    await manager.signMessage({
      message: "hi",
      account: ALICE.toUpperCase().replace("0X", "0x"),
    });
    await manager.signMessage({ message: "hi", account: `eip155:1:${BOB}` });
    expect(signMessage.mock.calls[1][1]).toMatchObject({ address: BOB });

    // Two accounts and none named: the wallet decides, nothing is guessed.
    await manager.signMessage({ message: "hi" });
    expect(signMessage.mock.calls[2][1]).toEqual({ message: "hi" });
  });
});

describe("createConnectorManager", () => {
  it("should create manager with config", () => {
    const manager = createConnectorManager({ autoSelect: false });
    expect(manager).toBeInstanceOf(ConnectorManager);
  });
});
