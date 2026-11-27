export const NATIVE_PLUGIN_PAGE_PROTOCOL = "picode-native-plugin-page" as const;
export const NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION = 1 as const;
export const MEMORY_PANE_SURFACE_ID = "memory-pane";

export interface HostAppearance {
  theme: "light" | "dark";
  locale?: string;
}

export interface JobSnapshot {
  jobId: string;
  pluginId: string;
  method: string;
  status: "running" | "completed" | "failed" | "cancelled";
  data?: unknown;
  code?: string;
  message?: string;
  updatedAt: number;
}

export interface GuiCallResponse {
  status?: string;
  commandId?: string;
  outcome?: "ok" | "error" | "rejected";
  code?: string;
  message?: string;
  data?: unknown;
  job?: JobSnapshot;
}

export interface PageIdentity {
  instanceId: string;
  channel: string;
}

export function resolvePageIdentity(
  loc: Pick<Location, "pathname" | "search" | "hash"> = window.location,
): PageIdentity | null {
  const segments = loc.pathname.split("/").filter(Boolean);
  if (segments.length >= 4 && segments[0] === "page") {
    try {
      const instanceId = decodeURIComponent(segments[2] ?? "");
      const channel = decodeURIComponent(segments[3] ?? "");
      if (instanceId && channel) return { instanceId, channel };
    } catch {
      // fall through
    }
  }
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
  return instanceId && channel ? { instanceId, channel } : null;
}

interface HostSession {
  port: MessagePort;
  envelope: {
    protocol: typeof NATIVE_PLUGIN_PAGE_PROTOCOL;
    version: typeof NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION;
    channel: string;
    instanceId: string;
  };
  pendingCalls: Map<string, { resolve: (v: GuiCallResponse) => void; timer: number }>;
  pendingJobs: Map<string, { resolve: (v: GuiCallResponse) => void; timer: number }>;
  appearanceListeners: Set<(a: HostAppearance) => void>;
  invalidationListeners: Set<(revision: number) => void>;
  jobListeners: Set<(job: JobSnapshot) => void>;
  lastAppearance: HostAppearance | null;
  seq: number;
}

let activeSession: HostSession | null = null;

function ensureSession(): HostSession | null {
  if (activeSession) return activeSession;
  const identity = resolvePageIdentity();
  if (!identity || typeof window === "undefined" || window.parent === window) return null;

  const envelope = {
    protocol: NATIVE_PLUGIN_PAGE_PROTOCOL,
    version: NATIVE_PLUGIN_PAGE_PROTOCOL_VERSION,
    channel: identity.channel,
    instanceId: identity.instanceId,
  };
  const ch = new MessageChannel();
  const port = ch.port1;
  const session: HostSession = {
    port,
    envelope,
    pendingCalls: new Map(),
    pendingJobs: new Map(),
    appearanceListeners: new Set(),
    invalidationListeners: new Set(),
    jobListeners: new Set(),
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
      const locale = typeof data.locale === "string" ? data.locale.trim() : undefined;
      if (theme) {
        const app: HostAppearance = locale ? { theme, locale } : { theme };
        session.lastAppearance = app;
        for (const fn of session.appearanceListeners) fn(app);
      }
      return;
    }
    if (data.type === "guiCallResult" && typeof data.requestId === "string") {
      const waiter = session.pendingCalls.get(data.requestId);
      if (!waiter) return;
      session.pendingCalls.delete(data.requestId);
      window.clearTimeout(waiter.timer);
      waiter.resolve((data.result && typeof data.result === "object" ? data.result : { outcome: "ok" }) as GuiCallResponse);
      return;
    }
    if (data.type === "guiJobResult" && typeof data.requestId === "string") {
      const waiter = session.pendingJobs.get(data.requestId);
      if (!waiter) return;
      session.pendingJobs.delete(data.requestId);
      window.clearTimeout(waiter.timer);
      waiter.resolve((data.result && typeof data.result === "object" ? data.result : { status: "error" }) as GuiCallResponse);
      return;
    }
    if (data.type === "guiJobUpdated" && data.job && typeof data.job === "object") {
      for (const fn of session.jobListeners) fn(data.job as JobSnapshot);
      return;
    }
    if (data.type === "guiWorkspaceInvalidated" && typeof data.revision === "number") {
      for (const fn of session.invalidationListeners) fn(data.revision);
    }
  };
  port.start();

  window.parent.postMessage({ ...envelope, type: "ready", guiBridge: true }, "*", [ch.port2]);
  port.postMessage({ ...envelope, type: "guiSubscribe", surfaceId: MEMORY_PANE_SURFACE_ID });

  activeSession = session;
  return session;
}

export function connectMemoryBridge() {
  const session = ensureSession();
  return {
    connected: Boolean(session),
    call(method: string, params?: Record<string, unknown>): Promise<GuiCallResponse> {
      if (!session) {
        return Promise.resolve({ outcome: "error", code: "disconnected", message: "Not connected" });
      }
      session.seq += 1;
      const requestId = `mem-call-${Date.now()}-${session.seq}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          session.pendingCalls.delete(requestId);
          resolve({ outcome: "error", code: "timeout", message: "Request timed out" });
        }, 15_000);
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
    startJob(method: string, params?: Record<string, unknown>): Promise<GuiCallResponse> {
      if (!session) return Promise.resolve({ status: "error", code: "disconnected", message: "Not connected" });
      session.seq += 1;
      const requestId = `mem-job-${Date.now()}-${session.seq}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          session.pendingJobs.delete(requestId);
          resolve({ status: "error", code: "timeout", message: "Start job timed out" });
        }, 15_000);
        session.pendingJobs.set(requestId, { resolve, timer });
        session.port.postMessage({
          ...session.envelope,
          type: "guiStartJob",
          requestId,
          method,
          ...(params ? { params } : {}),
        });
      });
    },
    cancelJob(jobId: string): Promise<GuiCallResponse> {
      if (!session) return Promise.resolve({ status: "error", code: "disconnected", message: "Not connected" });
      session.seq += 1;
      const requestId = `mem-cancel-${Date.now()}-${session.seq}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          session.pendingJobs.delete(requestId);
          resolve({ status: "error", code: "timeout", message: "Cancel job timed out" });
        }, 15_000);
        session.pendingJobs.set(requestId, { resolve, timer });
        session.port.postMessage({
          ...session.envelope,
          type: "guiCancelJob",
          requestId,
          jobId,
        });
      });
    },
    onAppearance(fn: (app: HostAppearance) => void): () => void {
      if (!session) return () => {};
      session.appearanceListeners.add(fn);
      if (session.lastAppearance) fn(session.lastAppearance);
      return () => session.appearanceListeners.delete(fn);
    },
    onInvalidated(fn: (revision: number) => void): () => void {
      if (!session) return () => {};
      session.invalidationListeners.add(fn);
      return () => session.invalidationListeners.delete(fn);
    },
    onJobUpdated(fn: (job: JobSnapshot) => void): () => void {
      if (!session) return () => {};
      session.jobListeners.add(fn);
      return () => session.jobListeners.delete(fn);
    },
  };
}
