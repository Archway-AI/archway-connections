import { ConnectionsWebClient } from "./client.ts";
import type { ConnectionsWebOptions } from "./client.ts";
import { attempt } from "./storage.ts";
import type { ConsentState, WireEvent } from "./types.ts";

export interface DeviceEvent {
  readonly event_id: string;
  readonly event_name: string;
  readonly occurred_at: string;
  readonly properties: Readonly<Record<string, string | number | boolean>>;
}

export type DeviceSend = (event: DeviceEvent) => void | Promise<void>;

export interface DevicePlugin {
  readonly name: string;
  readonly enabled: boolean;
  /** Exact track names, including 'purchase' for order(). */
  readonly events: readonly string[];
  readonly properties?: readonly string[];
  /** Stop requests and clear any device state on abort. */
  load(signal: AbortSignal): DeviceSend | Promise<DeviceSend>;
}

export interface DeviceWebOptions extends ConnectionsWebOptions {
  readonly devicePlugins: readonly DevicePlugin[];
  onDeviceError?: (name: string, stage: "load" | "send" | "overflow") => void;
}

interface Session {
  controller: AbortController;
  ready: Promise<DeviceSend | undefined>;
  pending: number;
}

/** Marketing device actions run alongside the collector. Neither consent replay nor cloud retries call onCapture. */
export class DeviceWebClient extends ConnectionsWebClient {
  private readonly plugins: readonly DevicePlugin[];
  private readonly report: DeviceWebOptions["onDeviceError"];
  private readonly sessions = new Map<DevicePlugin, Session>();

  constructor(options: DeviceWebOptions) {
    const names = options.devicePlugins.map(p => p.name.trim());
    if (names.includes("") || new Set(names).size !== names.length) throw new TypeError("device plugin names must be unique and nonempty");
    const plugins = options.devicePlugins.filter(p => p.enabled === true);
    for (const plugin of plugins) {
      const keys = plugin.properties ?? [];
      if (!Array.isArray(plugin.events) || !plugin.events.length || !Array.isArray(keys)
        || ![...plugin.events, ...keys].every(key => typeof key === "string" && key.trim())) {
        throw new TypeError("device event and property names must be explicit lists");
      }
    }
    super(options);
    this.plugins = plugins;
    this.report = options.onDeviceError;
  }

  private allowed(): boolean {
    const c = this.consent;
    return c.scope === "marketing" && !this.win.navigator?.globalPrivacyControl &&
      [c.analytics_storage, c.ad_storage, c.ad_user_data, c.ad_personalization].every(v => v === undefined || v === "granted");
  }

  protected override applyConsent(next: ConsentState): void {
    super.applyConsent(next);
    if (!this.allowed()) this.endDeviceSession();
  }

  protected override endDeviceSession(): void {
    // The CMP can emit while the parent constructor is starting.
    if (!this.sessions) return;
    const active = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of active) session.controller.abort();
  }

  private start(plugin: DevicePlugin): Session {
    const controller = new AbortController();
    const ready = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      try {
        if (this.allowed()) return await plugin.load(controller.signal);
      } catch {
        if (!controller.signal.aborted) attempt(() => this.report?.(plugin.name, "load"));
      }
      if (this.sessions.get(plugin)?.controller === controller) this.sessions.delete(plugin);
      controller.abort();
    });
    const session = { controller, ready, pending: 0 };
    this.sessions.set(plugin, session);
    return session;
  }

  protected override onCapture(event: WireEvent): void {
    if (event.type !== "track") return;
    if (!this.allowed()) return this.endDeviceSession();
    for (const plugin of this.plugins) {
      if (!plugin.events.includes(event.event_name)) continue;
      const session = this.sessions.get(plugin) ?? this.start(plugin);
      if (session.pending >= 100) {
        attempt(() => this.report?.(plugin.name, "overflow"));
        continue;
      }
      const { event_id, event_name, occurred_at } = event;
      const properties: Record<string, string | number | boolean> = Object.create(null);
      for (const key of plugin.properties ?? []) {
        const value = event.properties?.[key];
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") properties[key] = value;
      }
      void this.deliver(plugin, session, { event_id, event_name, occurred_at, properties });
    }
  }

  private async deliver(plugin: DevicePlugin, session: Session, event: DeviceEvent): Promise<void> {
    session.pending++;
    try {
      const send = await session.ready;
      if (session.controller.signal.aborted || !this.allowed()) return;
      await send?.(event);
    } catch {
      if (!session.controller.signal.aborted) attempt(() => this.report?.(plugin.name, "send"));
    } finally {
      session.pending--;
    }
  }
}
