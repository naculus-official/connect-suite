/**
 * Connector Manager
 *
 * Manages multiple wallet connectors and provides a unified interface
 * for connecting, disconnecting, and managing wallet connections.
 */

import type {
  BatchCall,
  ConnectorSupport,
  SendCallsOptions,
  UniversalConnector,
  WalletCapabilities,
} from "./connector";
import { extractAccounts } from "./connector";
import { WalletError } from "./errors";
import { isMobileDevice } from "./platform";
import type { UniversalWalletSession } from "./session";

export type ConnectorId = string;

/** The address half of a CAIP-10 account, or a plain address unchanged. */
function accountAddress(account: string): string {
  return account.slice(account.lastIndexOf(":") + 1);
}

/** EVM hex is case-insensitive; base58 and other encodings are not. */
function isSameAccount(held: string, requested: string): boolean {
  const address = accountAddress(held);
  const wanted = accountAddress(requested);
  const same = /^0x/i.test(address)
    ? address.toLowerCase() === wanted.toLowerCase()
    : address === wanted;
  // A CAIP-10 request names a chain as well, and that has to match too.
  return (
    same && (!requested.includes(":") || chainOf(held) === chainOf(requested))
  );
}

function chainOf(account: string): string {
  return account.slice(0, account.lastIndexOf(":"));
}

export interface ConnectorEntry {
  id: ConnectorId;
  connector: UniversalConnector;
  priority: number;
}

export interface ConnectorManagerConfig {
  autoSelect?: boolean;
  preferOrder?: ConnectorId[];
}

export class ConnectorManager {
  private connectors: Map<ConnectorId, UniversalConnector> = new Map();
  private entries: Map<ConnectorId, ConnectorEntry> = new Map();
  private activeConnectorId: ConnectorId | null = null;
  private activeSession: UniversalWalletSession | null = null;
  private config: ConnectorManagerConfig;

  /** Prevent concurrent connect() calls from overwriting sessions */
  private _connecting = false;

  constructor(config: ConnectorManagerConfig = {}) {
    this.config = {
      autoSelect: config.autoSelect ?? true,
      preferOrder: config.preferOrder ?? [],
    };
  }

  register(id: ConnectorId, connector: UniversalConnector, priority = 0): void {
    this.connectors.set(id, connector);
    this.entries.set(id, { id, connector, priority });
  }

  unregister(id: ConnectorId): void {
    this.connectors.delete(id);
    this.entries.delete(id);
    if (this.activeConnectorId === id) {
      this.activeConnectorId = null;
      // The session belonged to that connector. Keeping it would let the next
      // active connector be asked to act on a session it never issued.
      this.activeSession = null;
    }
  }

  get(id: ConnectorId): UniversalConnector | undefined {
    return this.connectors.get(id);
  }

  getActive(): UniversalConnector | undefined {
    if (!this.activeConnectorId) return undefined;
    return this.connectors.get(this.activeConnectorId);
  }

  getActiveSession(): UniversalWalletSession | null {
    return this.activeSession;
  }

  /**
   * Adopt a session that a connector/UI layer has already established.
   * Keeping this transition in ConnectorManager ensures its convenience APIs
   * (sign, send, switch, request) address the same connector as SessionManager.
   */
  adopt(session: UniversalWalletSession): void {
    const connectorId = session.connectorId ?? session.walletType;
    if (!this.connectors.has(connectorId)) {
      throw new Error(`Connector "${connectorId}" not found`);
    }
    session.connectorId = connectorId;
    this.activeConnectorId = connectorId;
    this.activeSession = session;
  }

  list(): ConnectorEntry[] {
    return Array.from(this.entries.values()).sort(
      (a, b) => b.priority - a.priority,
    );
  }

  listBySupport(support: keyof ConnectorSupport): UniversalConnector[] {
    return this.list()
      .map((entry) => entry.connector)
      .filter((connector) => connector.supports[support]);
  }

  async connect(
    id?: ConnectorId,
    input?: unknown,
  ): Promise<UniversalWalletSession> {
    if (this._connecting) {
      throw new Error("Connection already in progress");
    }
    this._connecting = true;

    try {
      let entry: ConnectorEntry | undefined;

      if (id) {
        entry = this.entries.get(id);
        if (!entry) {
          throw new Error(`Connector "${id}" not found`);
        }
      } else if (this.config.autoSelect) {
        entry = this.selectBestConnector();
        if (!entry) {
          throw new Error("No connectors available");
        }
      } else {
        throw new Error("No connector specified and autoSelect is disabled");
      }

      const session = await entry.connector.connect(input);
      // The registered id, not `connector.id`: every lookup here is keyed by
      // it, and an app may register a provider under a name of its own.
      this.activeConnectorId = entry.id;
      this.activeSession = session;
      session.connectorId = entry.id;
      return session;
    } finally {
      this._connecting = false;
    }
  }

  async reconnect(
    session: UniversalWalletSession,
  ): Promise<UniversalWalletSession> {
    if (this._connecting) {
      throw new Error("Connection already in progress");
    }
    this._connecting = true;

    try {
      if (!session.topic) {
        throw new Error("Reconnection not supported for this session type");
      }

      // The session names its own provider. The active one is only a guess for
      // records saved before connectorId existed: preferring it would hand one
      // wallet's session to another.
      const connectorId =
        session.connectorId ?? this.activeConnectorId ?? session.walletType;
      const connector = connectorId ? this.get(connectorId) : null;

      if (connector?.reconnect) {
        const newSession = await connector.reconnect(session);
        this.activeConnectorId = connectorId!;
        this.activeSession = newSession;
        newSession.connectorId = connectorId!;
        return newSession;
      }

      throw new Error(
        `Reconnection not supported by connector "${connectorId ?? "unknown"}"`,
      );
    } finally {
      this._connecting = false;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.activeConnectorId || !this.activeSession) {
      return;
    }

    const connector = this.connectors.get(this.activeConnectorId);
    const session = this.activeSession;
    // Dropped before the wallet is told: a provider that fails to hang up, or
    // never answers, must not leave this app able to keep using the session.
    this.activeConnectorId = null;
    this.activeSession = null;
    if (connector) {
      await connector.disconnect(session);
    }
  }

  async getAccounts(): Promise<string[]> {
    if (!this.activeConnectorId || !this.activeSession) {
      return [];
    }

    const connector = this.connectors.get(this.activeConnectorId);
    if (!connector) {
      return [];
    }

    return connector.getAccounts(this.activeSession);
  }

  /**
   * Sign a message with whichever provider is active.
   *
   * `account` may be a plain address or CAIP-10 and must be one the session
   * holds. Providers disagree on whether they read `account` or `address`, so
   * both are forwarded and the caller does not have to know which wallet it
   * is talking to. Left out, it is filled in only when the session holds a
   * single address; with several, the provider's own active account decides.
   */
  async signMessage(input: {
    message: string;
    account?: string;
  }): Promise<unknown> {
    if (!this.activeConnectorId || !this.activeSession) {
      throw new WalletError("no_active_session", "No active session");
    }

    const connector = this.connectors.get(this.activeConnectorId);
    if (!connector?.signMessage) {
      throw new WalletError(
        "method_unsupported",
        "signMessage not supported by this connector",
      );
    }

    const held = extractAccounts(this.activeSession.namespaces);
    const named =
      input.account ?? (input as { address?: string | undefined }).address;
    if (
      named !== undefined &&
      held.length > 0 &&
      !held.some((account) => isSameAccount(account, named))
    ) {
      throw new WalletError(
        "invalid_input",
        "The requested account is not part of the active session.",
      );
    }
    const distinct = new Set(held.map(accountAddress));
    const account = named ?? (distinct.size === 1 ? held[0] : undefined);
    return connector.signMessage(
      this.activeSession,
      account === undefined
        ? input
        : { ...input, account, address: accountAddress(account) },
    );
  }

  async sendTransaction(input: unknown): Promise<unknown> {
    if (!this.activeConnectorId || !this.activeSession) {
      throw new WalletError("no_active_session", "No active session");
    }

    const connector = this.connectors.get(this.activeConnectorId);
    if (!connector?.sendTransaction) {
      throw new WalletError(
        "method_unsupported",
        "sendTransaction not supported by this connector",
      );
    }

    return connector.sendTransaction(this.activeSession, input);
  }

  async switchChain(chainId: string): Promise<void> {
    if (!this.activeConnectorId || !this.activeSession) {
      throw new WalletError("no_active_session", "No active session");
    }

    const connector = this.connectors.get(this.activeConnectorId);
    if (!connector?.switchChain) {
      throw new WalletError(
        "method_unsupported",
        "switchChain not supported by this connector",
      );
    }

    await connector.switchChain(this.activeSession, chainId);
  }

  async request(request: {
    method: string;
    params: unknown[];
  }): Promise<unknown> {
    const connector = this.getActive();
    if (!connector?.request)
      throw new WalletError(
        "method_not_allowed",
        "RPC requests not supported by active connector",
      );
    return connector.request(request);
  }

  async getBalance(chainId?: string): Promise<string> {
    const connector = this.getActive();
    if (!connector?.getBalance)
      throw new WalletError(
        "method_not_allowed",
        "Balance queries not supported by active connector",
      );
    return connector.getBalance(chainId);
  }

  async sendCalls(
    _session: UniversalWalletSession,
    calls: BatchCall[],
    chainId?: string,
    options?: SendCallsOptions,
  ): Promise<string> {
    if (!this.activeConnectorId || !this.activeSession) {
      throw new WalletError("no_active_session", "No active session");
    }
    if (this.activeSession && _session !== this.activeSession) {
      throw new Error(
        "sendCalls: provided session does not match active session",
      );
    }

    const connector = this.connectors.get(this.activeConnectorId);
    if (!connector?.sendCalls) {
      throw new WalletError(
        "method_unsupported",
        "sendCalls not supported by this connector",
      );
    }

    return connector.sendCalls(this.activeSession, calls, chainId, options);
  }

  async getCapabilities(
    _session: UniversalWalletSession,
  ): Promise<Record<string, WalletCapabilities>> {
    if (!this.activeConnectorId || !this.activeSession) {
      throw new WalletError("no_active_session", "No active session");
    }
    if (this.activeSession && _session !== this.activeSession) {
      throw new Error(
        "getCapabilities: provided session does not match active session",
      );
    }

    const connector = this.connectors.get(this.activeConnectorId);
    if (!connector?.getCapabilities) {
      throw new WalletError(
        "method_unsupported",
        "getCapabilities not supported by this connector",
      );
    }

    return connector.getCapabilities(this.activeSession);
  }

  clear(): void {
    this.connectors.clear();
    this.entries.clear();
    this.activeConnectorId = null;
    this.activeSession = null;
  }

  private selectBestConnector(): ConnectorEntry | undefined {
    const available = this.list();

    if (this.config.preferOrder && this.config.preferOrder.length > 0) {
      for (const preferredId of this.config.preferOrder) {
        const entry = this.entries.get(preferredId);
        if (entry) {
          return entry;
        }
      }
    }

    const isMobile = isMobileDevice();

    for (const entry of available) {
      const support = entry.connector.supports;
      if (isMobile && support.mobile) {
        return entry;
      }
      if (!isMobile && support.desktop) {
        return entry;
      }
    }

    return available[0];
  }
}

export function createConnectorManager(
  config?: ConnectorManagerConfig,
): ConnectorManager {
  return new ConnectorManager(config);
}
