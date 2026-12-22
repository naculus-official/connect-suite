import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const state: { release: () => void; gate: Promise<void> } = {
    release: () => {},
    gate: Promise.resolve(),
  };
  const real = {
    handlers: new Set<(c: string) => void>(),
    connect: vi.fn(async () => ({ id: "real-session" })),
    onChainChanged: vi.fn((_s: unknown, h: (c: string) => void) => {
      real.handlers.add(h);
      return () => real.handlers.delete(h);
    }),
    onSessionExpiry: vi.fn(),
    cancelPairing: vi.fn(),
    uri: "wc:real",
  };
  return { state, real };
});

vi.mock("@naculus/connector-walletconnect", async () => {
  await hoisted.state.gate;
  return { createWalletConnectConnector: vi.fn(() => hoisted.real) };
});

import { LazyWalletConnectConnector } from "./walletconnect";

const cfg = { projectId: "p", metadata: {} } as never;
const session = { id: "s" } as never;

describe("lazy walletconnect proxy", () => {
  it("resolves an async call made before load with the real result", async () => {
    const c = new LazyWalletConnectConnector(cfg);
    expect(c.uri).toBeUndefined();
    expect(c.config).toBe(cfg);
    const p = c.connect();
    expect(hoisted.real.connect).not.toHaveBeenCalled();
    await expect(p).resolves.toEqual({ id: "real-session" });
    expect(c.uri).toBe("wc:real");
  });

  it("delivers events to a pre-load subscription, and unsubscribe stops it", async () => {
    hoisted.real.handlers.clear();
    const c = new LazyWalletConnectConnector(cfg);
    const kept = vi.fn();
    const dropped = vi.fn();
    c.onChainChanged(session, kept);
    const offBefore = c.onChainChanged(session, dropped);
    offBefore();
    await c.connect();
    for (const h of hoisted.real.handlers) h("eip155:1");
    expect(kept).toHaveBeenCalledWith("eip155:1");
    expect(dropped).not.toHaveBeenCalled();

    const late = vi.fn();
    const offAfter = c.onChainChanged(session, late);
    for (const h of hoisted.real.handlers) h("eip155:2");
    expect(late).toHaveBeenCalledTimes(1);
    offAfter();
    for (const h of hoisted.real.handlers) h("eip155:3");
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes a pre-load subscription after load", async () => {
    hoisted.real.handlers.clear();
    const c = new LazyWalletConnectConnector(cfg);
    const h = vi.fn();
    const off = c.onChainChanged(session, h);
    await c.connect();
    off();
    for (const x of hoisted.real.handlers) x("eip155:9");
    expect(h).not.toHaveBeenCalled();
  });

  it("queues cancelPairing and session expiry until load", async () => {
    hoisted.real.cancelPairing.mockClear();
    const c = new LazyWalletConnectConnector(cfg);
    const expiry = vi.fn();
    c.onSessionExpiry(expiry);
    c.cancelPairing();
    expect(hoisted.real.cancelPairing).not.toHaveBeenCalled();
    await c.connect();
    expect(hoisted.real.cancelPairing).toHaveBeenCalledTimes(1);
    expect(hoisted.real.onSessionExpiry).toHaveBeenCalledWith(expiry);
  });
});
