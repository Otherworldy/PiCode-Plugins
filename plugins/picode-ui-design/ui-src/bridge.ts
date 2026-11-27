export const NATIVE_PLUGIN_PAGE_PROTOCOL = "picode-native-plugin-page" as const;
export const NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION = 1 as const;
export const UI_DESIGN_REVIEW_SURFACE_ID = "ui-design-review";

export interface UiDesignReviewState {
  status: "idle" | "pending" | "approved" | "changes_requested" | "dismissed";
  revision: number;
  filePath: string;
  title: string;
  summary: string;
  html: string;
  previousHtml?: string;
  hasPrototype: boolean;
  badge?: string;
  modeActive?: boolean;
  updatedAt?: number;
  locale?: string;
}

export interface HostAppearance {
  theme: "light" | "dark";
  locale?: string;
}

export interface PreviewConfig {
  available: boolean;
  bridgeScriptUrl?: string;
}

export interface GuiCallResponse {
  status?: string;
  commandId?: string;
  outcome?: "ok" | "error" | "rejected";
  code?: string;
  message?: string;
  data?: unknown;
}

export interface PageIdentity {
  instanceId: string;
  channel: string;
}

export function resolvePageIdentity(
  loc: Pick<Location, "pathname" | "search" | "hash"> = window.location,
): PageIdentity | null {
  // Exact PiCode isolated document URL shape: /page/<generation>/<instanceId>/<token>/<entry...>
  const segments = loc.pathname.split("/").filter(Boolean);
  if (segments.length >= 4 && segments[0] === "page") {
    try {
      const instanceId = decodeURIComponent(segments[2] ?? "");
      const channel = decodeURIComponent(segments[3] ?? "");
      if (instanceId && channel) {
        return { instanceId, channel };
      }
    } catch {
      // Fall through to query/hash fallback
    }
  }

  // Fallback for local harness or test pages passing query/hash parameters
  const searchParams = new URLSearchParams(loc.search);
  const hashRaw = loc.hash.startsWith("#") ? loc.hash.slice(1) : loc.hash;
  const hashParams = new URLSearchParams(hashRaw.includes("=") ? hashRaw : "");
  const instanceId = searchParams.get("instanceId") || hashParams.get("instanceId") || "";
  const channel =
    searchParams.get("token") ||
    searchParams.get("channel") ||
    hashParams.get("token") ||
    hashParams.get("channel") ||
    "";
  if (instanceId && channel) {
    return { instanceId, channel };
  }
  return null;
}

export interface UiDesignReviewBridge {
  readonly connected: boolean;
  call(method: string, params?: Record<string, unknown>): Promise<GuiCallResponse>;
  registerHtmlPreview(html: string): Promise<string | null>;
  close(reason?: string): void;
  dispose(): void;
}

interface ActiveHostSession {
  readonly port: MessagePort;
  readonly envelope: {
    protocol: typeof NATIVE_PLUGIN_PAGE_PROTOCOL;
    version: typeof NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION;
    channel: string;
    instanceId: string;
  };
  readonly surfaceId: string;
  readonly stateListeners: Set<(state: UiDesignReviewState, revision: number) => void>;
  readonly appearanceListeners: Set<(appearance: HostAppearance) => void>;
  readonly previewConfigListeners: Set<(config: PreviewConfig) => void>;
  readonly pendingCalls: Map<string, { resolve: (value: GuiCallResponse) => void; timer: number }>;
  readonly pendingPreviews: Map<string, { resolve: (value: string | null) => void; timer: number }>;
  lastState: { state: UiDesignReviewState; revision: number } | null;
  lastAppearance: HostAppearance | null;
  lastPreviewConfig: PreviewConfig | null;
  seq: number;
}

let activeSession: ActiveHostSession | null = null;

function ensureHostSession(surfaceId: string): ActiveHostSession | null {
  if (activeSession) return activeSession;
  const identity = resolvePageIdentity();
  if (!identity || typeof window === "undefined" || window.parent === window) {
    return null;
  }

  const envelope = {
    protocol: NATIVE_PLUGIN_PAGE_PROTOCOL,
    version: NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION,
    channel: identity.channel,
    instanceId: identity.instanceId,
  };

  const guiChannel = new MessageChannel();
  const port = guiChannel.port1;
  const session: ActiveHostSession = {
    port,
    envelope,
    surfaceId,
    stateListeners: new Set(),
    appearanceListeners: new Set(),
    previewConfigListeners: new Set(),
    pendingCalls: new Map(),
    pendingPreviews: new Map(),
    lastState: null,
    lastAppearance: null,
    lastPreviewConfig: null,
    seq: 0,
  };

  const notifyPreviewConfig = (next: PreviewConfig) => {
    session.lastPreviewConfig = next;
    for (const listener of session.previewConfigListeners) {
      listener(next);
    }
  };

  port.onmessage = (event: MessageEvent) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (
      data.protocol !== NATIVE_PLUGIN_PAGE_PROTOCOL ||
      data.version !== NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION ||
      data.channel !== identity.channel ||
      data.instanceId !== identity.instanceId
    ) {
      return;
    }

    if (data.type === "hostAppearance") {
      const theme = data.theme === "light" ? "light" : data.theme === "dark" ? "dark" : null;
      const locale =
        typeof data.locale === "string" && data.locale.trim() ? data.locale.trim() : undefined;
      if (theme) {
        const nextAppearance: HostAppearance = locale ? { theme, locale } : { theme };
        session.lastAppearance = nextAppearance;
        for (const listener of session.appearanceListeners) {
          listener(nextAppearance);
        }
      }
      return;
    }

    if (data.type === "guiPreviewConfig") {
      const available = data.available === true;
      const bridgeScriptUrl =
        typeof data.bridgeScriptUrl === "string" && data.bridgeScriptUrl.trim()
          ? data.bridgeScriptUrl.trim()
          : undefined;
      notifyPreviewConfig(bridgeScriptUrl ? { available, bridgeScriptUrl } : { available });
      return;
    }

    if (data.type === "guiState") {
      if (data.surfaceId && data.surfaceId !== session.surfaceId) return;
      const next = normalizeReviewState(data.state);
      const rev = typeof data.stateRevision === "number" ? data.stateRevision : 0;
      session.lastState = { state: next, revision: rev };
      for (const listener of session.stateListeners) {
        listener(next, rev);
      }
      return;
    }

    if (data.type === "guiCallResult" && typeof data.requestId === "string") {
      const waiter = session.pendingCalls.get(data.requestId);
      if (!waiter) return;
      session.pendingCalls.delete(data.requestId);
      window.clearTimeout(waiter.timer);
      waiter.resolve(
        (data.result && typeof data.result === "object"
          ? data.result
          : { outcome: "ok" }) as GuiCallResponse,
      );
      return;
    }

    if (data.type === "guiRegisterHtmlPreviewResult" && typeof data.requestId === "string") {
      const waiter = session.pendingPreviews.get(data.requestId);
      if (!waiter) return;
      session.pendingPreviews.delete(data.requestId);
      window.clearTimeout(waiter.timer);
      if (data.ok === true && typeof data.previewUrl === "string" && data.previewUrl.trim()) {
        if (typeof data.bridgeScriptUrl === "string" && data.bridgeScriptUrl.trim()) {
          notifyPreviewConfig({
            available: true,
            bridgeScriptUrl: data.bridgeScriptUrl.trim(),
          });
        }
        waiter.resolve(data.previewUrl.trim());
      } else {
        waiter.resolve(null);
      }
    }
  };
  port.start();

  // Handshake once per document lifecycle: send ready { guiBridge: true } transferring port2 to host.
  window.parent.postMessage(
    {
      ...envelope,
      type: "ready",
      guiBridge: true,
    },
    "*",
    [guiChannel.port2],
  );

  // Subscribe immediately over the adopted MessagePort.
  port.postMessage({
    ...envelope,
    type: "guiSubscribe",
    surfaceId,
  });

  activeSession = session;
  return session;
}

export function connectUiDesignReviewBridge(options: {
  surfaceId?: string;
  onState: (state: UiDesignReviewState, revision: number) => void;
  onAppearance?: (appearance: HostAppearance) => void;
  onPreviewConfig?: (config: PreviewConfig) => void;
  onStatusChange?: (connected: boolean) => void;
}): UiDesignReviewBridge {
  const surfaceId = options.surfaceId ?? UI_DESIGN_REVIEW_SURFACE_ID;
  const session = ensureHostSession(surfaceId);
  if (!session) {
    options.onStatusChange?.(false);
    return {
      connected: false,
      async call() {
        return { outcome: "error", code: "disconnected" };
      },
      async registerHtmlPreview() {
        return null;
      },
      close() {},
      dispose() {},
    };
  }

  session.stateListeners.add(options.onState);
  if (options.onAppearance) {
    session.appearanceListeners.add(options.onAppearance);
  }
  if (options.onPreviewConfig) {
    session.previewConfigListeners.add(options.onPreviewConfig);
  }
  options.onStatusChange?.(true);

  if (session.lastAppearance && options.onAppearance) {
    options.onAppearance(session.lastAppearance);
  }
  if (session.lastPreviewConfig && options.onPreviewConfig) {
    options.onPreviewConfig(session.lastPreviewConfig);
  }
  if (session.lastState) {
    options.onState(session.lastState.state, session.lastState.revision);
  }

  return {
    connected: true,
    call(method: string, params?: Record<string, unknown>): Promise<GuiCallResponse> {
      session.seq += 1;
      const requestId = `ui-design-call-${Date.now()}-${session.seq}`;
      return new Promise<GuiCallResponse>((resolve) => {
        const timer = window.setTimeout(() => {
          session.pendingCalls.delete(requestId);
          resolve({ outcome: "error", code: "timeout" });
        }, 30_000);
        session.pendingCalls.set(requestId, { resolve, timer });
        session.port.postMessage({
          ...session.envelope,
          type: "guiCall",
          requestId,
          method,
          ...(params ? { params } : {}),
        });
      });
    },
    registerHtmlPreview(html: string): Promise<string | null> {
      if (typeof html !== "string" || html.length === 0) {
        return Promise.resolve(null);
      }
      session.seq += 1;
      const requestId = `ui-design-preview-${Date.now()}-${session.seq}`;
      return new Promise<string | null>((resolve) => {
        const timer = window.setTimeout(() => {
          session.pendingPreviews.delete(requestId);
          resolve(null);
        }, 30_000);
        session.pendingPreviews.set(requestId, { resolve, timer });
        session.port.postMessage({
          ...session.envelope,
          type: "guiRegisterHtmlPreview",
          requestId,
          html,
        });
      });
    },
    close(reason?: string) {
      if (typeof window === "undefined" || window.parent === window) return;
      const trimmed = typeof reason === "string" ? reason.trim().slice(0, 64) : "";
      window.parent.postMessage(
        {
          ...session.envelope,
          type: "close",
          ...(trimmed ? { reason: trimmed } : {}),
        },
        "*",
      );
    },
    dispose() {
      session.stateListeners.delete(options.onState);
      if (options.onAppearance) {
        session.appearanceListeners.delete(options.onAppearance);
      }
      if (options.onPreviewConfig) {
        session.previewConfigListeners.delete(options.onPreviewConfig);
      }
    },
  };
}

function normalizeReviewState(raw: unknown): UiDesignReviewState {
  if (!raw || typeof raw !== "object") {
    return {
      status: "idle",
      revision: 0,
      filePath: "",
      title: "",
      summary: "",
      html: "",
      hasPrototype: false,
    };
  }
  const rec = raw as Record<string, unknown>;
  const status =
    rec.status === "pending" ||
    rec.status === "approved" ||
    rec.status === "changes_requested" ||
    rec.status === "dismissed"
      ? rec.status
      : "idle";
  const html = typeof rec.html === "string" ? rec.html : "";
  const revision =
    typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : 0;
  return {
    status,
    revision,
    filePath: typeof rec.filePath === "string" ? rec.filePath : "",
    title: typeof rec.title === "string" ? rec.title : "",
    summary: typeof rec.summary === "string" ? rec.summary : "",
    html,
    previousHtml: typeof rec.previousHtml === "string" ? rec.previousHtml : "",
    hasPrototype: Boolean(rec.hasPrototype ?? (revision > 0 && html.trim().length > 0)),
    badge: typeof rec.badge === "string" ? rec.badge : "",
    modeActive: Boolean(rec.modeActive),
    updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : undefined,
    locale: typeof rec.locale === "string" ? rec.locale : undefined,
  };
}
