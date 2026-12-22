import { describe, expect, it } from "vitest";
// The real class, not a mock: this file must never call vi.mock.
import { WalletConnectConnector } from "@naculus/connector-walletconnect";
import { LazyWalletConnectConnector } from "./walletconnect";

describe("lazy walletconnect proxy drift", () => {
  it("copies id, name, kind, namespaces and supports from the real class", () => {
    const real = new WalletConnectConnector({
      projectId: "p",
      metadata: { name: "n", description: "d", url: "https://x.test", icons: [] },
    } as never);
    const lazy = new LazyWalletConnectConnector({} as never);
    expect(lazy.id).toBe(real.id);
    expect(lazy.name).toBe(real.name);
    expect(lazy.kind).toBe(real.kind);
    expect(lazy.namespaces).toEqual(real.namespaces);
    expect(lazy.supports).toEqual(real.supports);
  });
});
