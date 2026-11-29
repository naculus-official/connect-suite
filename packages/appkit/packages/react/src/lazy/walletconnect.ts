import type {
  UniversalWalletSession,
} from "@naculus/connect-core";
import type {
  WalletConnectConfig,
  WalletConnectConnector,
} from "@naculus/connector-walletconnect";

/**
 * Lazy stand-in for the WalletConnect connector. The real package (and
 * `@walletconnect/sign-client` behind it) is imported on first use, so it
 * stays out of the entry chunk. The constants below are copies; the drift test
 * compares them with the real class.
 */

type Real = WalletConnectConnector;
type Fn = (...args: never[]) => unknown;
type Args<K extends keyof Real> = Real[K] extends Fn ? Parameters<Real[K]> : never;
type Ret<K extends keyof Real> = Real[K] extends Fn ? ReturnType<Real[K]> : never;

type Sub = {
  kind: "onSessionChanged" | "onChainChanged" | "onAccountsChanged";
  session: UniversalWalletSession;
  handler: (...args: never[]) => void;
  off: (() => void) | undefined;
  cancelled: boolean;
};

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

  readonly config: WalletConnectConfig;

  private real: Real | undefined;
  private loading: Promise<Real> | undefined;
  private subs: Sub[] = [];
  private expiry: (() => void) | undefined;
  private expirySet = false;
  private cancels = 0;

  constructor(config: WalletConnectConfig) {
    this.config = config;
  }

  private load(): Promise<Real> {
    this.loading ??= import("@naculus/connector-walletconnect").then((mod) => {
      const real = mod.createWalletConnectConnector(this.config);
      this.real = real;
      for (const sub of this.subs) {
        if (sub.cancelled) continue;
        sub.off = (real[sub.kind] as (s: unknown, h: unknown) => () => void)(
          sub.session,
          sub.handler,
        );
      }
      if (this.expirySet && this.expiry) real.onSessionExpiry(this.expiry);
      for (let i = 0; i < this.cancels; i += 1) real.cancelPairing();
      this.cancels = 0;
      return real;
    });
    return this.loading;
  }

  private async fwd<K extends keyof Real>(
    key: K,
    args: Args<K>,
  ): Promise<Awaited<Ret<K>>> {
    const real = await this.load();
    return (real[key] as (...a: unknown[]) => Promise<Awaited<Ret<K>>>)(
      ...(args as unknown[]),
    );
  }

  get uri(): string | undefined {
    return this.real?.uri;
  }

  cancelPairing(): void {
    if (this.real) this.real.cancelPairing();
    else this.cancels += 1;
  }

  private subscribe(
    kind: Sub["kind"],
    session: UniversalWalletSession,
    handler: (...args: never[]) => void,
  ): () => void {
    const sub: Sub = { kind, session, handler, off: undefined, cancelled: false };
    if (this.real) {
      sub.off = (
        this.real[kind] as (s: unknown, h: unknown) => () => void
      )(session, handler);
    } else {
      this.subs.push(sub);
    }
    return () => {
      sub.cancelled = true;
      sub.off?.();
      sub.off = undefined;
      this.subs = this.subs.filter((s) => s !== sub);
    };
  }

  onSessionChanged(...a: Args<"onSessionChanged">): () => void {
    return this.subscribe("onSessionChanged", a[0], a[1] as never);
  }
  onChainChanged(...a: Args<"onChainChanged">): () => void {
    return this.subscribe("onChainChanged", a[0], a[1] as never);
  }
  onAccountsChanged(...a: Args<"onAccountsChanged">): () => void {
    return this.subscribe("onAccountsChanged", a[0], a[1] as never);
  }
  onSessionExpiry(handler: () => void): void {
    this.expiry = handler;
    this.expirySet = true;
    this.real?.onSessionExpiry(handler);
  }

  connect(...a: Args<"connect">) { return this.fwd("connect", a); }
  reconnect(...a: Args<"reconnect">) { return this.fwd("reconnect", a); }
  disconnect(...a: Args<"disconnect">) { return this.fwd("disconnect", a); }
  getAccounts(...a: Args<"getAccounts">) { return this.fwd("getAccounts", a); }
  signMessage(...a: Args<"signMessage">) { return this.fwd("signMessage", a); }
  signTransaction(...a: Args<"signTransaction">) { return this.fwd("signTransaction", a); }
  sendTransaction(...a: Args<"sendTransaction">) { return this.fwd("sendTransaction", a); }
  sendRawTransaction(...a: Args<"sendRawTransaction">) { return this.fwd("sendRawTransaction", a); }
  switchChain(...a: Args<"switchChain">) { return this.fwd("switchChain", a); }
  sendCalls(...a: Args<"sendCalls">) { return this.fwd("sendCalls", a); }
  getCapabilities(...a: Args<"getCapabilities">) { return this.fwd("getCapabilities", a); }
  showCallsStatus(...a: Args<"showCallsStatus">) { return this.fwd("showCallsStatus", a); }
  getCallsStatus(...a: Args<"getCallsStatus">) { return this.fwd("getCallsStatus", a); }
  request(...a: Args<"request">) { return this.fwd("request", a); }
  getBalance(...a: Args<"getBalance">) { return this.fwd("getBalance", a); }
  deepLink(...a: Args<"deepLink">) { return this.fwd("deepLink", a); }
  signTypedData(...a: Args<"signTypedData">) { return this.fwd("signTypedData", a); }
  startPairing() { return this.fwd("startPairing", [] as never); }
  completePairing() { return this.fwd("completePairing", [] as never); }
}

export function createLazyWalletConnectConnector(
  config: WalletConnectConfig,
): WalletConnectConnector {
  return new LazyWalletConnectConnector(config) as unknown as WalletConnectConnector;
}
