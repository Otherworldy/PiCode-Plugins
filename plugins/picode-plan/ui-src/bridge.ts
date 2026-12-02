export const NATIVE_PLUGIN_PAGE_PROTOCOL = "picode-native-plugin-page" as const;
export const NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION = 1 as const;
export const PLAN_REVIEW_SURFACE_ID = "plan-review";

export interface PlanStep {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed";
}

export interface PlanReviewState {
  status: "idle" | "pending" | "approved" | "changes_requested" | "dismissed";
  revision: number;
  planId?: string;
  title: string;
  markdown: string;
  previousMarkdown?: string;
  steps: PlanStep[];
  badge?: string;
  modeActive?: boolean;
  updatedAt?: number;
  locale?: string;
}

export interface HostAppearance {
  theme: "light" | "dark";
  locale?: string;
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

export interface PlanReviewBridge {
  readonly connected: boolean;
  call(method: string, params?: Record<string, unknown>): Promise<GuiCallResponse>;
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
  readonly stateListeners: Set<(state: PlanReviewState, revision: number) => void>;
  readonly appearanceListeners: Set<(appearance: HostAppearance) => void>;
  readonly pending: Map<string, { resolve: (value: GuiCallResponse) => void; timer: number }>;
  lastState: { state: PlanReviewState; revision: number } | null;
  lastAppearance: HostAppearance | null;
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
    pending: new Map(),
    lastState: null,
    lastAppearance: null,
    seq: 0,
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
      const waiter = session.pending.get(data.requestId);
      if (!waiter) return;
      session.pending.delete(data.requestId);
      window.clearTimeout(waiter.timer);
      waiter.resolve(
        (data.result && typeof data.result === "object"
          ? data.result
          : { outcome: "ok" }) as GuiCallResponse,
      );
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

export function connectPlanReviewBridge(options: {
  surfaceId?: string;
  onState: (state: PlanReviewState, revision: number) => void;
  onAppearance?: (appearance: HostAppearance) => void;
  onStatusChange?: (connected: boolean) => void;
}): PlanReviewBridge {
  const surfaceId = options.surfaceId ?? PLAN_REVIEW_SURFACE_ID;
  const session = ensureHostSession(surfaceId);
  if (!session) {
    options.onStatusChange?.(false);
    return {
      connected: false,
      async call() {
        return { outcome: "error", code: "disconnected", message: "Not connected to PiCode host" };
      },
      close() {},
      dispose() {},
    };
  }

  session.stateListeners.add(options.onState);
  if (options.onAppearance) {
    session.appearanceListeners.add(options.onAppearance);
  }
  options.onStatusChange?.(true);

  if (session.lastAppearance && options.onAppearance) {
    options.onAppearance(session.lastAppearance);
  }
  if (session.lastState) {
    options.onState(session.lastState.state, session.lastState.revision);
  }

  return {
    connected: true,
    call(method: string, params?: Record<string, unknown>): Promise<GuiCallResponse> {
      session.seq += 1;
      const requestId = `plan-call-${Date.now()}-${session.seq}`;
      return new Promise<GuiCallResponse>((resolve) => {
        const timer = window.setTimeout(() => {
          session.pending.delete(requestId);
          resolve({ outcome: "error", code: "timeout", message: "Host call timed out" });
        }, 30_000);
        session.pending.set(requestId, { resolve, timer });
        session.port.postMessage({
          ...session.envelope,
          type: "guiCall",
          requestId,
          method,
          ...(params ? { params } : {}),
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
    },
  };
}

function normalizeReviewState(raw: unknown): PlanReviewState {
  if (!raw || typeof raw !== "object") {
    return { status: "idle", revision: 0, title: "", markdown: "", steps: [] };
  }
  const rec = raw as Record<string, unknown>;
  const status =
    rec.status === "pending" ||
    rec.status === "approved" ||
    rec.status === "changes_requested" ||
    rec.status === "dismissed"
      ? rec.status
      : "idle";
  const steps: PlanStep[] = Array.isArray(rec.steps)
    ? rec.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
        .map((s, idx) => ({
          id: typeof s.id === "string" && s.id ? s.id : `step-${idx + 1}`,
          title: typeof s.title === "string" ? s.title : "",
          status:
            s.status === "completed" || s.status === "in_progress" || s.status === "pending"
              ? s.status
              : "pending",
        }))
        .filter((s) => s.title.length > 0)
    : [];
  return {
    status,
    revision: typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : 0,
    planId: typeof rec.planId === "string" ? rec.planId : undefined,
    title: typeof rec.title === "string" ? rec.title : "",
    markdown: typeof rec.markdown === "string" ? rec.markdown : "",
    previousMarkdown: typeof rec.previousMarkdown === "string" ? rec.previousMarkdown : "",
    steps,
    badge: typeof rec.badge === "string" ? rec.badge : "",
    modeActive: Boolean(rec.modeActive),
    updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : undefined,
    locale: typeof rec.locale === "string" ? rec.locale : undefined,
  };
}
