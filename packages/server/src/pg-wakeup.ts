import pg from "pg";

type Wakeup = "notified" | "timeout" | "aborted";

export class PgWakeupListener {
  readonly #connectionString: string;
  readonly #signal?: AbortSignal;
  readonly #onError?: (err: unknown) => void;
  readonly #waiters = new Set<(result: Wakeup) => void>();
  #client?: pg.Client;
  #retry?: NodeJS.Timeout;
  #backoffMs = 1_000;
  #closed = false;
  #closing = Promise.resolve();
  #generation = 0;
  #connected = false;
  #notificationsReceived = 0;
  #reconnects = 0;

  constructor(connectionString: string, signal?: AbortSignal, onError?: (err: unknown) => void) {
    this.#connectionString = connectionString;
    this.#signal = signal;
    this.#onError = onError;
    if (signal?.aborted) {
      this.#closed = true;
      return;
    }
    signal?.addEventListener("abort", this.#stop, { once: true });
    void this.#connect();
  }

  get connected() { return this.#connected; }
  get notificationsReceived() { return this.#notificationsReceived; }
  get reconnects() { return this.#reconnects; }
  get generation() { return this.#generation; }

  waitForWakeup(timeoutMs: number, signal?: AbortSignal): Promise<Wakeup> {
    if (this.#closed || signal?.aborted) return Promise.resolve("aborted");
    return new Promise((resolve) => {
      const finish = (result: Wakeup) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.#waiters.delete(finish);
        resolve(result);
      };
      const abort = () => finish("aborted");
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      this.#waiters.add(finish);
    });
  }

  #wake(result: Wakeup) {
    this.#generation++;
    for (const finish of this.#waiters) finish(result);
  }

  async #connect() {
    let client: pg.Client | undefined;
    const disconnect = (err?: unknown) => {
      if (this.#closed || (client !== undefined && this.#client !== client)) return;
      if (err !== undefined) {
        try { this.#onError?.(err); } catch { /* ignore logger errors */ }
      }
      this.#detach();
      this.#wake("notified");
      const min = Math.max(1_000, this.#backoffMs * 0.8);
      const max = Math.min(30_000, this.#backoffMs * 1.2);
      this.#backoffMs = Math.min(30_000, this.#backoffMs * 2);
      this.#retry = setTimeout(() => {
        this.#reconnects++;
        void this.#connect();
      }, min + Math.random() * (max - min)).unref();
    };
    try {
      client = new pg.Client({
        connectionString: this.#connectionString,
        application_name: "archway-connections-wakeup",
        connectionTimeoutMillis: 5_000,
        query_timeout: 5_000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000,
      });
      this.#client = client;
      client.on("error", (err) => disconnect(err));
      client.on("end", () => disconnect());
      client.on("notification", ({ channel }) => {
        if (this.#client !== client || channel !== "archway_connections_deliveries") return;
        this.#notificationsReceived++;
        this.#wake("notified");
      });
      await client.connect();
      if (this.#client !== client) return;
      await client.query("LISTEN archway_connections_deliveries");
      if (this.#client !== client) return;
      this.#connected = true;
      this.#backoffMs = 1_000;
      this.#wake("notified");
    } catch (err) {
      disconnect(err);
    }
  }

  #detach() {
    const client = this.#client;
    this.#client = undefined;
    this.#connected = false;
    if (client) {
      this.#closing = Promise.race([
        client.end().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
      ]);
    }
  }

  #stop = () => { void this.close(); };

  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#signal?.removeEventListener("abort", this.#stop);
      clearTimeout(this.#retry);
      this.#detach();
      this.#wake("aborted");
    }
    return this.#closing;
  }
}
