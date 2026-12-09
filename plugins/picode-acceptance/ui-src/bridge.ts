// Stable PiCode v1 isolated-page protocol. No credentials, storage, or network access.
type Bag = Record<string, unknown>;
export interface CallBridge {
  call(method: string, params: Bag): Promise<Bag>;
}
export function connect(
  onState: (s: unknown) => void,
  onAppearance: (theme: string, locale?: string) => void,
  onDisconnect: (reason: string) => void,
): CallBridge | undefined {
  const path = /^\/page\/[1-9]\d*\/([^/]+)\/([A-Za-z0-9_-]{43})\/.+/u.exec(location.pathname);
  if (window.parent === window || !path) return;
  const instanceId = decodeURIComponent(path[1]),
    channel = path[2];
  const env = { protocol: "picode-native-plugin-page", version: 1, instanceId, channel };
  const { port1: port, port2 } = new MessageChannel();
  const prefix = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  let seq = 0,
    closed = false,
    revision = -1,
    received = false;
  const pending = new Map<
    string,
    { ok: (data: Bag) => void; err: (e: Error) => void; timer: number }
  >();
  function close(reason: string) {
    if (closed) return;
    closed = true;
    clearTimeout(hello);
    port.close();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.err(new Error(reason));
    }
    pending.clear();
    onDisconnect(reason);
  }
  const hello = window.setTimeout(() => close("disconnected"), 15000);
  port.onmessage = ({ data: f }) => {
    if (
      closed ||
      !f ||
      f.protocol !== env.protocol ||
      f.version !== 1 ||
      f.instanceId !== instanceId ||
      f.channel !== channel
    )
      return;
    if (f.type === "hostAppearance") {
      if (f.theme === "light" || f.theme === "dark")
        onAppearance(f.theme, typeof f.locale === "string" ? f.locale : undefined);
    } else if (
      f.type === "guiState" &&
      f.surfaceId === "acceptance-sheet" &&
      Number.isSafeInteger(f.stateRevision) &&
      f.stateRevision >= revision
    ) {
      revision = f.stateRevision;
      received = true;
      clearTimeout(hello);
      onState(f.state);
    } else if (f.type === "guiCallResult") {
      const item = pending.get(f.requestId);
      if (!item) return;
      clearTimeout(item.timer);
      pending.delete(f.requestId);
      if (f.result?.status === "called" && f.result.outcome === "ok" && f.result.data?.ok === true)
        item.ok(f.result.data);
      else
        item.err(
          new Error(typeof f.result?.message === "string" ? f.result.message : "request_failed"),
        );
    }
  };
  port.onmessageerror = () => close("disconnected");
  port.addEventListener("close", () => close("disconnected"));
  window.addEventListener("pagehide", () => close("disconnected"), { once: true });
  port.start();
  window.parent.postMessage({ ...env, type: "ready", guiBridge: true }, "*", [port2]);
  port.postMessage({ ...env, type: "guiSubscribe", surfaceId: "acceptance-sheet" });
  return {
    call(method, params) {
      if (!received || closed) return Promise.reject(new Error("disconnected"));
      const requestId = "accept:" + prefix + ":" + ++seq;
      return new Promise<Bag>((ok, err) => {
        const timer = window.setTimeout(() => {
          pending.delete(requestId);
          err(new Error("unknown_outcome"));
        }, 15000);
        pending.set(requestId, { ok, err, timer });
        try {
          port.postMessage({ ...env, type: "guiCall", requestId, method, params });
        } catch {
          pending.delete(requestId);
          clearTimeout(timer);
          err(new Error("disconnected"));
        }
      });
    },
  };
}
