export const NATIVE_PLUGIN_PAGE_PROTOCOL = "picode-native-plugin-page" as const;
export const NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION = 1 as const;
export const UI_DESIGN_REVIEW_SURFACE_ID = "ui-design-review";

export interface UiDesignReviewPage {
  path: string;
  title: string;
}

export interface UiDesignReviewState {
  status: "idle" | "pending" | "approved" | "changes_requested" | "dismissed";
  revision: number;
  filePath: string;
  title: string;
  summary: string;
  pages: UiDesignReviewPage[];
  pageCount?: number;
  reviewKey?: string;
  exitPending?: boolean;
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

export type ReviewConnection = "syncing" | "ready" | "unavailable" | "closed";

export interface UiDesignReviewBridge {
  refreshState(): void;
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
  readonly statusListeners: Set<(status: ReviewConnection) => void>;
  readonly stateListeners: Set<(state: UiDesignReviewState) => void>;
  readonly appearanceListeners: Set<(appearance: HostAppearance) => void>;
  readonly previewConfigListeners: Set<(config: PreviewConfig) => void>;
  readonly pendingCalls: Map<string, { resolve: (value: GuiCallResponse) => void; timer: number }>;
  readonly pendingPreviews: Map<string, { resolve: (value: string | null) => void; timer: number }>;
  lastState: UiDesignReviewState | null;
  lastAppearance: HostAppearance | null;
  lastPreviewConfig: PreviewConfig | null;
  status: ReviewConnection;
  refreshState(): void;
  seq: number;
}

let activeSession: ActiveHostSession | null = null;

function callHost(session: ActiveHostSession, method: string, params?: Record<string, unknown>, timeout = 30_000): Promise<GuiCallResponse> {
  if (session.status === "closed") return Promise.resolve({ outcome: "error", code: "disconnected" });
  let wireParams: Record<string, unknown> | undefined;
  if (params !== undefined) {
    // The port's structured clone keeps undefined annotation fields, but the host accepts JSON only.
    try {
      const json = JSON.stringify(params);
      if (new TextEncoder().encode(json).byteLength > 65_536) return Promise.resolve({ outcome: "error", code: "params_too_large" });
      wireParams = JSON.parse(json);
    } catch {
      return Promise.resolve({ outcome: "error", code: "invalid_params" });
    }
  }
  const requestId = `ui-design-call-${Date.now()}-${++session.seq}`;
  return new Promise(resolve => {
    const timer = window.setTimeout(() => {
      session.pendingCalls.delete(requestId);
      resolve({ outcome: "error", code: "timeout" });
    }, timeout);
    session.pendingCalls.set(requestId, { resolve, timer });
    session.port.postMessage({ ...session.envelope, type: "guiCall", requestId, method, ...(wireParams ? { params: wireParams } : {}) });
  });
}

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
    status: "syncing",
    statusListeners: new Set(),
    refreshState,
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

  let generation = 0;
  let probeTimer: number;
  let wireRevision = -1;
  let recoveredByRead = false;
  const setStatus = (status: ReviewConnection) => {
    if (session.status === status) return;
    session.status = status;
    for (const listener of session.statusListeners) listener(status);
  };
  const acceptState = (state: UiDesignReviewState, fromRead = false) => {
    generation++;
    window.clearTimeout(probeTimer);
    recoveredByRead = fromRead;
    session.lastState = state;
    for (const listener of session.stateListeners) listener(state);
    setStatus("ready");
  };
  // A silent subscription or null cache entry is not evidence of an empty session.
  const verifyWithBackend = (delay: number) => {
    const attempt = ++generation;
    window.clearTimeout(probeTimer);
    setStatus("syncing");
    probeTimer = window.setTimeout(async () => {
      const reply = await callHost(session, "getReviewState", undefined, 3500);
      if (attempt !== generation) return; // A newer push, retry or port close won.
      const state = reply.outcome === "ok" ? normalizeReviewState(reply.data) : null;
      if (state) acceptState(state, true);
      else setStatus("unavailable");
    }, delay);
  };
  function refreshState() {
    if (session.status === "closed") return;
    recoveredByRead = false;
    verifyWithBackend(750);
    port.postMessage({ ...envelope, type: "guiSubscribe", surfaceId });
  }
  const disconnect = () => {
    if (session.status === "closed") return;
    generation++;
    window.clearTimeout(probeTimer);
    setStatus("closed");
    for (const { timer, resolve } of session.pendingCalls.values()) {
      window.clearTimeout(timer);
      resolve({ outcome: "error", code: "disconnected" });
    }
    for (const { timer, resolve } of session.pendingPreviews.values()) {
      window.clearTimeout(timer);
      resolve(null);
    }
    session.pendingCalls.clear();
    session.pendingPreviews.clear();
    port.close();
  };
  port.addEventListener("close", disconnect);
  port.onmessageerror = disconnect;

  const notifyPreviewConfig = (next: PreviewConfig) => {
    session.lastPreviewConfig = next;
    for (const listener of session.previewConfigListeners) {
      listener(next);
    }
  };

  port.onmessage = (event: MessageEvent) => {
    const data = event.data;
    if (session.status === "closed" || !data || typeof data !== "object") return;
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
      const rev = data.stateRevision;
      if (!Number.isSafeInteger(rev) || rev < 0 || rev < wireRevision) return;
      const next = normalizeReviewState(data.state);
      const snapshot = Array.isArray(data.streams);
      // Cached replies lack a watermark comparable to a direct backend read. Verify
      // rather than ignoring future snapshots (e.g. the host recovering an event gap).
      if (!next || (next.status === "idle" && (!session.lastState || snapshot)) || (snapshot && recoveredByRead)) {
        if (session.status !== "syncing") verifyWithBackend(0);
        return;
      }
      wireRevision = rev;
      acceptState(next);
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
          : { outcome: "error", code: "invalid_response" }) as GuiCallResponse,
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

  activeSession = session;
  refreshState();
  return session;
}

export function connectUiDesignReviewBridge(options: {
  surfaceId?: string;
  onState: (state: UiDesignReviewState) => void;
  onAppearance?: (appearance: HostAppearance) => void;
  onPreviewConfig?: (config: PreviewConfig) => void;
  onStatusChange?: (status: ReviewConnection) => void;
}): UiDesignReviewBridge {
  const surfaceId = options.surfaceId ?? UI_DESIGN_REVIEW_SURFACE_ID;
  const session = ensureHostSession(surfaceId);
  if (!session) {
    options.onStatusChange?.("closed");
    return {
      refreshState() {},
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
  if (options.onStatusChange) {
    session.statusListeners.add(options.onStatusChange);
    options.onStatusChange(session.status);
  }

  if (session.lastAppearance && options.onAppearance) {
    options.onAppearance(session.lastAppearance);
  }
  if (session.lastPreviewConfig && options.onPreviewConfig) {
    options.onPreviewConfig(session.lastPreviewConfig);
  }
  if (session.lastState) {
    options.onState(session.lastState);
  }

  return {
    refreshState: session.refreshState,
    call: (method, params) => callHost(session, method, params),
    registerHtmlPreview(html: string): Promise<string | null> {
      if (session.status === "closed" || typeof html !== "string" || html.length === 0) {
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
      if (options.onStatusChange) session.statusListeners.delete(options.onStatusChange);
      if (options.onAppearance) {
        session.appearanceListeners.delete(options.onAppearance);
      }
      if (options.onPreviewConfig) {
        session.previewConfigListeners.delete(options.onPreviewConfig);
      }
    },
  };
}

function normalizeReviewPages(raw: unknown): UiDesignReviewPage[] {
  if (!Array.isArray(raw)) return [];
  const pages: UiDesignReviewPage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const path = typeof rec.path === "string" ? rec.path.trim() : "";
    if (!path) continue;
    pages.push({
      path,
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : path,
    });
  }
  return pages;
}

function normalizeReviewState(raw: unknown): UiDesignReviewState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const { status, revision } = rec;
  if (status !== "idle" && status !== "pending" && status !== "approved" &&
      status !== "changes_requested" && status !== "dismissed") return null;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return null;
  const pages = normalizeReviewPages(rec.pages);
  const legacyHtml = typeof rec.html === "string" ? rec.html : "";
  const filePath = typeof rec.filePath === "string" ? rec.filePath : "";
  if (pages.length === 0 && legacyHtml.trim() && filePath) {
    pages.push({
      path: filePath,
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : filePath,
    });
  }
  if (status === "idle" ? revision !== 0 || pages.length > 0 || rec.hasPrototype === true
                        : revision < 1 || pages.length === 0) return null;
  return {
    status,
    revision,
    filePath,
    title: typeof rec.title === "string" ? rec.title : "",
    summary: typeof rec.summary === "string" ? rec.summary : "",
    pages,
    pageCount: typeof rec.pageCount === "number" && Number.isSafeInteger(rec.pageCount) ? Math.max(pages.length, rec.pageCount) : pages.length,
    reviewKey: typeof rec.reviewKey === "string" ? rec.reviewKey : undefined,
    exitPending: rec.exitPending === true,
    hasPrototype: Boolean(rec.hasPrototype ?? (revision > 0 && pages.length > 0)),
    badge: typeof rec.badge === "string" ? rec.badge : "",
    modeActive: Boolean(rec.modeActive),
    updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : undefined,
    locale: typeof rec.locale === "string" ? rec.locale : undefined,
  };
}
