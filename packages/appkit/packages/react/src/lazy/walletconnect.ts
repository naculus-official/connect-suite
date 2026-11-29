import type {
  WalletConnectConfig,
  WalletConnectConnector,
} from "@naculus/connector-walletconnect";

/**
 * Lazy stand-in for the WalletConnect connector. The real package (and
 * `@walletconnect/sign-client` behind it) is imported on first use, so it
 * stays out of the entry chunk. The constants below are copies; the drift test
 * compares them with the real class.
 *
 * Async methods forward after load. Sync calls made before load (event
 * subscriptions, session expiry, pairing cancel) queue and replay in order.
 */

type Real = WalletConnectConnector;
type Op = (real: Real) => void;
type Queue = Op[] & { r?: Real; p?: Promise<Real> };
type Self = { _l(): Promise<Real>; _q: Queue };

/** Methods installed on the prototype below, typed as on the real class. */
type Installed =
  | "connect"
  | "reconnect"
  | "disconnect"
  | "getAccounts"
  | "signMessage"
  | "signTransaction"
  | "sendTransaction"
  | "sendRawTransaction"
  | "switchChain"
  | "sendCalls"
  | "getCapabilities"
  | "showCallsStatus"
  | "getCallsStatus"
  | "request"
  | "getBalance"
  | "deepLink"
  | "signTypedData"
  | "startPairing"
  | "completePairing"
  | "onSessionChanged"
  | "onChainChanged"
  | "onAccountsChanged"
  | "onSessionExpiry"
  | "cancelPairing";
export interface LazyWalletConnectConnector extends Pick<Real, Installed> {}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: types the methods installed on the prototype below
export class LazyWalletConnectConnector {
  readonly id = "walletconnect";
  readonly name = "WalletConnect";
  readonly kind: "walletconnect" = "walletconnect";
  readonly namespaces = ["eip155", "solana"];
  readonly supports = {
    desktop: true,
    mobile: true,
    deepLink: true,
    qr: true,
    trustedReconnect: true,
  } as const;

  // Before load: collects sync calls, and holds the import promise. After
  // load: `push` is overridden to run the call at once, and `r` is the real
  // connector.
  private _q: Queue = [];

  constructor(readonly config: WalletConnectConfig) {
    // Any other string key is an async method: forward it after load.
    // biome-ignore lint/correctness/noConstructorReturn: the Proxy forwards unknown keys
    return new Proxy(this, {
      get: (t, k) =>
        typeof k !== "string" || k === "then" || k in t
          ? t[k as "id"]
          : async (...a: unknown[]) =>
              (
                (await t._l()) as never as Record<
                  string,
                  (...a: unknown[]) => unknown
                >
              )[k](...a),
    });
  }

  /** Import the real connector once, then replay the queued sync calls. */
  private _l(): Promise<Real> {
    const q = this._q;
    q.p ??= import("@naculus/connector-walletconnect").then((m) => {
      const r = m.createWalletConnectConnector(this.config);
      for (const op of q) op(r);
      Object.assign(q, { push: (op: Op) => op(r), r });
      return r;
    });
    return q.p;
  }

  get uri(): string | undefined {
    return this._q.r?.uri;
  }
}

// Sync calls: queue until load, then replay in order. Each returns an
// unsubscribe (the event methods hand it out; the other two ignore it).
for (const k of [
  "onSessionChanged",
  "onChainChanged",
  "onAccountsChanged",
  "onSessionExpiry",
  "cancelPairing",
] as const) {
  Object.assign(LazyWalletConnectConnector.prototype, {
    [k](this: Self, ...a: never[]) {
      // undefined: not yet subscribed; null: unsubscribed (a queued op is skipped).
      let off: (() => void) | null | undefined;
      this._q.push((r) => {
        if (off !== null) off = (r[k] as (...a: unknown[]) => never)(...a);
      });
      return () => {
        off?.();
        off = null;
      };
    },
  });
}
