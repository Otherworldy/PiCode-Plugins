import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Edit3,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { connectMemoryBridge, type JobSnapshot } from "./bridge.js";
import { ConsolidatePanel, type ConsolidationPreview, type DetailPage, type FileOutcome } from "./ConsolidatePanel.js";
import { categoryLabel, resolveLocale, t, type Locale } from "./i18n.js";
import {
  BADGE,
  BTN_DESTRUCTIVE,
  BTN_GHOST_ICON,
  BTN_GHOST_SM,
  BTN_OUTLINE,
  BTN_PRIMARY,
  INPUT,
} from "./ui.js";

interface MemoryItem {
  fileName: string;
  path: string;
  content: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  frontmatter: {
    name?: string;
    description?: string;
    category: string;
    type: string;
    source: string;
    confirmed: boolean;
    lastConfirmed?: string;
    expires?: string;
  };
  expiry: { expired: boolean; reason?: "expires" | "idle"; daysIdle?: number };
}

interface ConfigState {
  values: { enabled?: boolean; autoExtract?: boolean; extractModel?: string; expiryDays?: number };
  sources: Record<string, "default" | "user" | "workspace">;
}

interface ModelOption {
  providerId: string;
  modelId: string;
  name?: string;
}

const CATEGORIES = ["all", "project", "todo", "extension", "ui", "protocol"] as const;
const EXPIRY_OPTIONS = [0, 7, 30, 90, 180, 365] as const;

/** The runner reports `capability_denied`; host-side action gates report `capability_not_granted`. */
function isCapabilityDenied(code: string | undefined): boolean {
  return code === "capability_denied" || code === "capability_not_granted";
}

type PendingJob = { method: string; id?: string; previewId?: string; early: Map<string, JobSnapshot> };

export function App() {
  const bridge = useMemo(() => connectMemoryBridge(), []);
  const [locale, setLocale] = useState<Locale>(() => resolveLocale(navigator.language));
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [config, setConfig] = useState<ConfigState>({
    values: { enabled: false, autoExtract: true, extractModel: "", expiryDays: 90 },
    sources: {},
  });
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [partial, setPartial] = useState(false);
  const [remoteUnsupported, setRemoteUnsupported] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ mode: "create" | "edit"; fileName: string; content: string; expectedSha256?: string } | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState<string | null>(null);

  const [job, setJob] = useState<JobSnapshot | null>(null);
  const [preview, setPreview] = useState<ConsolidationPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<FileOutcome[] | null>(null);
  const epoch = useRef(0);
  const activeJob = useRef<PendingJob | null>(null);
  const legacyCheckedRef = useRef(false);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const configRef = useRef(config);
  configRef.current = config;

  const refreshOnce = useCallback(async () => {
    const activeLocale = localeRef.current;
    setLoading(true);
    const [cfgRes, modelsRes] = await Promise.all([
      bridge.call("loadConfig"),
      bridge.call("listModels"),
    ]);

    let nextCfg = configRef.current;
    if (cfgRes.outcome === "ok" && cfgRes.data) {
      nextCfg = cfgRes.data as ConfigState;
      configRef.current = nextCfg;
      setConfig(nextCfg);
    } else if (isCapabilityDenied(cfgRes.code)) {
      setBannerError(t(activeLocale, "permissionMissing", { cap: "plugin.config.read" }));
    }

    if (modelsRes.outcome === "ok" && modelsRes.data && typeof modelsRes.data === "object") {
      const mList = (modelsRes.data as { models?: ModelOption[] }).models;
      if (Array.isArray(mList)) setModels(mList);
    }

    if (!legacyCheckedRef.current) {
      legacyCheckedRef.current = true;
      const imp = await bridge.call("importLegacyConfig");
      if (imp.outcome === "ok" && (imp.data as { imported?: boolean } | undefined)?.imported) {
        const reloadedCfg = await bridge.call("loadConfig");
        if (reloadedCfg.outcome === "ok" && reloadedCfg.data) {
          nextCfg = reloadedCfg.data as ConfigState;
          configRef.current = nextCfg;
          setConfig(nextCfg);
        }
      }
    }

    const memRes = await bridge.call("listMemories", {
      expiryDays: nextCfg.values.expiryDays ?? 90,
    });
    if (memRes.outcome !== "ok") setPartial(true);
    if (memRes.outcome === "ok" && memRes.data) {
      setRemoteUnsupported(false);
      const page = memRes.data as { items?: MemoryItem[]; complete: boolean };
      setItems(page.items ?? []);
      setPartial(!page.complete);
    } else if (isCapabilityDenied(memRes.code)) {
      setBannerError(t(activeLocale, "permissionMissing", { cap: "workspace.files.read" }));
    } else if (memRes.message?.toLowerCase().includes("local workspace") || memRes.code === "remote_unsupported") {
      setRemoteUnsupported(true);
    } else if (memRes.message) {
      setBannerError(memRes.message);
    }
    setLoading(false);
  }, [bridge]);

  const inFlight = useRef<Promise<void> | null>(null);
  const queued = useRef(false);
  const refreshData = useCallback(() => {
    if (inFlight.current) { queued.current = true; return inFlight.current; }
    const run = async () => { do { queued.current = false; await refreshOnce(); } while (queued.current); };
    inFlight.current = run().finally(() => { inFlight.current = null; });
    return inFlight.current;
  }, [refreshOnce]);
  const refreshDataRef = useRef(refreshData);
  refreshDataRef.current = refreshData;

  const checkStatus = useCallback(async (id?: string) => {
    const generation = epoch.current;
    const res = await bridge.call("consolidateStatus", id ? { previewId: id } : undefined);
    if (generation !== epoch.current) return;
    if (res.outcome !== "ok") {
      if (id) { setReview([]); setBannerError(res.message ?? t(localeRef.current, "errorApplyConsolidate")); }
      return;
    }
    const data = res.data as { status: string; preview?: ConsolidationPreview; outcomes?: FileOutcome[] };
    if (data?.preview) {
      setPreview(data.preview);
      setReview(data.status === "ready" ? null : data.outcomes ?? []);
    }
  }, [bridge]);

  const receiveJob = useCallback((snap: JobSnapshot) => {
    const active = activeJob.current;
    if (!active || snap.method !== active.method) return;
    if (!active.id) { active.early.set(snap.jobId, snap); return; }
    if (snap.jobId !== active.id) return;
    setJob(snap);
    if (snap.status === "running") return;
    activeJob.current = null;
    setBusy(false);
    const payload = snap.data as { status?: string; outcomes?: FileOutcome[] } | undefined;
    if (snap.status === "completed" && payload?.status === "preview") {
      setPreview(snap.data as ConsolidationPreview);
      setReview(null);
    } else if (snap.status === "completed" && payload?.status === "ok") {
      setPreview(null);
      setReview(null);
      void refreshDataRef.current();
    } else if (payload?.status === "review") {
      setReview(payload.outcomes ?? []);
      void refreshDataRef.current();
    } else {
      if (active.previewId) { setReview([]); void checkStatus(active.previewId); }
      if (snap.status !== "cancelled") setBannerError(snap.message ?? t(localeRef.current, "errorConsolidateFailed"));
    }
  }, [checkStatus]);

  const startJob = async (method: string, params: Record<string, unknown>, previewId?: string) => {
    if (activeJob.current) return;
    epoch.current++;
    const active: PendingJob = { method, previewId, early: new Map() };
    activeJob.current = active;
    setBusy(true);
    setBannerError(null);
    const res = await bridge.startJob(method, params);
    if (activeJob.current !== active) return;
    if (res.status === "jobState" && res.job) {
      active.id = res.job.jobId;
      receiveJob(active.early.get(active.id) ?? res.job);
      active.early.clear();
    } else {
      activeJob.current = null;
      setBusy(false);
      setBannerError(res.message ?? t(localeRef.current, "errorStartConsolidate"));
      if (previewId) { setReview([]); void checkStatus(previewId); }
    }
  };

  const loadDetail = useCallback(async (id: string, index: number, page: number) => {
    const res = await bridge.call("consolidateDetail", { previewId: id, index, page });
    if (res.outcome !== "ok") throw new Error(res.message ?? res.code);
    return res.data as DetailPage;
  }, [bridge]);

  useEffect(() => {
    const offApp = bridge.onAppearance((app) => {
      const root = document.documentElement;
      root.classList.toggle("dark", app.theme === "dark");
      root.classList.toggle("light", app.theme === "light");
      const nextLoc = resolveLocale(app.locale);
      root.lang = nextLoc;
      localeRef.current = nextLoc;
      setLocale(nextLoc);
    });
    const offInv = bridge.onInvalidated(() => {
      void refreshDataRef.current();
    });
    const offJob = bridge.onJobUpdated(receiveJob);
    const initial = epoch.current;
    void refreshDataRef.current().then(() => { if (epoch.current === initial) void checkStatus(); });
    return () => {
      offApp();
      offInv();
      offJob();
    };
  }, [bridge, checkStatus, receiveJob]);

  const updateConfigField = async (patch: { set?: Record<string, unknown>; clear?: string[] }) => {
    const res = await bridge.call("saveConfig", patch);
    if (res.outcome === "ok") {
      await refreshData();
    } else {
      setBannerError(
        isCapabilityDenied(res.code)
          ? t(locale, "permissionMissing", { cap: "plugin.config.write" })
          : (res.message ?? t(locale, "errorSaveConfig")),
      );
    }
  };

  const handleSaveMemory = async () => {
    if (!editing) return;
    setSaving(true);
    setEditorError(null);
    const params = {
      fileName: editing.fileName,
      content: editing.content,
      ...(editing.mode === "create"
        ? { expectedMissing: true }
        : editing.expectedSha256
          ? { expectedSha256: editing.expectedSha256 }
          : {}),
    };
    if (new TextEncoder().encode(JSON.stringify(params)).length > 60 * 1024) {
      setSaving(false); setEditorError(t(locale, "tooLarge")); return;
    }
    const res = await bridge.call("saveMemory", params);
    setSaving(false);
    if (res.outcome !== "ok") {
      setEditorError(
        isCapabilityDenied(res.code)
          ? t(locale, "permissionMissing", { cap: "workspace.files.write" })
          : (res.message ?? t(locale, "errorSaveMemory")),
      );
      return;
    }
    const data = res.data as { status?: string; fileName?: string } | undefined;
    if (data?.status === "conflict") {
      setEditorError(t(locale, "saveConflict"));
      return;
    }
    setSelectedFile(data?.fileName ?? editing.fileName);
    setEditing(null);
    await refreshData();
  };

  const handleDeleteMemory = async (item: MemoryItem) => {
    const res = await bridge.call("deleteMemory", {
      fileName: item.fileName,
      expectedSha256: item.sha256,
    });
    setConfirmDeleteFile(null);
    if (res.outcome !== "ok") {
      setBannerError(
        isCapabilityDenied(res.code)
          ? t(locale, "permissionMissing", { cap: "workspace.files.write" })
          : (res.message ?? t(locale, "errorDeleteMemory")),
      );
      return;
    }
    if ((res.data as { status?: string } | undefined)?.status === "conflict") {
      setBannerError(t(locale, "saveConflict"));
    } else if (selectedFile === item.fileName) {
      setSelectedFile(null);
    }
    await refreshData();
  };

  const handleStartConsolidate = async () => {
    const configured = config.values.extractModel?.trim();
    const fallback = models[0] ? `${models[0].providerId}/${models[0].modelId}` : "";
    const chosenModel = configured || fallback;
    if (!chosenModel) {
      setBannerError(t(locale, "noModelWarning"));
      return;
    }
    setPreview(null);
    setReview(null);
    await startJob("consolidatePreview", { model: chosenModel, expiryDays: config.values.expiryDays ?? 90 });
  };

  const discard = async () => {
    const id = preview?.previewId;
    epoch.current++;
    if (id) {
      setBusy(true);
      const res = await bridge.call("consolidateDiscard", { previewId: id });
      setBusy(false);
      if (res.outcome !== "ok" && res.code !== "preview_expired" && res.code !== "invalid_preview") {
        setBannerError(res.message ?? t(locale, "errorApplyConsolidate"));
        return;
      }
    }
    setPreview(null); setReview(null);
  };

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (category !== "all" && item.frontmatter.category !== category) return false;
      if (!q) return true;
      return (
        item.fileName.toLowerCase().includes(q) ||
        (item.frontmatter.name ?? "").toLowerCase().includes(q) ||
        (item.frontmatter.description ?? "").toLowerCase().includes(q) ||
        item.content.toLowerCase().includes(q)
      );
    });
  }, [category, items, search]);

  const activeItem = items.find((i) => i.fileName === selectedFile) ?? null;
  const sourceBadgeLabel = (key: string) => {
    const s = config.sources[key];
    if (s === "workspace") return t(locale, "sourceWorkspace");
    if (s === "user") return t(locale, "sourceUser");
    return t(locale, "sourceDefault");
  };

  const isRunningJob = job?.status === "running";

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Top toolbar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <h1 className="truncate text-ui-base font-semibold">{t(locale, "title")}</h1>
          <span className="text-ui-sm text-foreground-subtlest">{items.length}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isRunningJob ? (
            <button
              type="button"
              onClick={() => job && void bridge.cancelJob(job.jobId)}
              data-testid="memory-consolidate-cancel"
              className={BTN_OUTLINE}
            >
              <Loader2 className="animate-spin" />
              {t(locale, "cancel")}
            </button>
          ) : (
            <button
              type="button"
              disabled={remoteUnsupported || partial || busy || loading}
              onClick={() => void handleStartConsolidate()}
              data-testid="memory-consolidate-btn"
              className={BTN_OUTLINE}
            >
              <Sparkles />
              {t(locale, "consolidate")}
            </button>
          )}
          <button
            type="button"
            disabled={remoteUnsupported}
            onClick={() => {
              setEditorError(null);
              setEditing({
                mode: "create",
                fileName: "",
                content: "---\nname: \ndescription: \ncategory: project\ntype: fact\nsource: user\nconfirmed: true\n---\n\n",
              });
            }}
            data-testid="memory-new-btn"
            className={BTN_PRIMARY}
          >
            <Plus />
            {t(locale, "newMemory")}
          </button>
          <button
            type="button"
            aria-label={t(locale, "settings")}
            onClick={() => setSettingsOpen((v) => !v)}
            data-testid="memory-settings-toggle"
            className={`${BTN_GHOST_ICON} ${settingsOpen ? "bg-hover" : ""}`}
          >
            <Settings2 />
          </button>
          <button
            type="button"
            aria-label={t(locale, "refresh")}
            onClick={() => void refreshData()}
            data-testid="memory-refresh-btn"
            className={BTN_GHOST_ICON}
          >
            <RefreshCw className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </header>

      {/* Banners */}
      {remoteUnsupported ? (
        <div
          role="status"
          data-testid="memory-remote-unsupported"
          className="mx-4 mt-3 rounded-lg border border-card-border bg-card px-3 py-2 text-ui-base text-foreground-subtle"
        >
          {t(locale, "remoteUnsupported")}
        </div>
      ) : null}
      {partial && <div role="status" className="mx-4 mt-3" data-testid="memory-partial">{t(locale, "partial")}</div>}
      {bannerError ? (
        <div
          role="alert"
          data-testid="memory-banner-error"
          className="mx-4 mt-3 flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
        >
          <span className="min-w-0 break-words">{bannerError}</span>
          <button
            type="button"
            aria-label={t(locale, "cancel")}
            onClick={() => setBannerError(null)}
            className="-mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-destructive transition-colors hover:bg-destructive/10"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* Layered config */}
      {settingsOpen ? (
        <section
          className="mx-4 mt-3 space-y-3 rounded-xl border border-card-border bg-card p-4"
          data-testid="memory-settings-panel"
        >
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-ui-base text-foreground">
              <input
                type="checkbox"
                className="size-3.5 accent-primary"
                checked={config.values.enabled === true}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { enabled: e.target.checked } })}
                data-testid="memory-config-enabled"
              />
              {t(locale, "settingEnabled")}
            </label>
            <div className="flex items-center gap-2">
              <span className={BADGE}>{sourceBadgeLabel("enabled")}</span>
              {config.sources.enabled === "workspace" ? (
                <button
                  type="button"
                  onClick={() => void updateConfigField({ clear: ["enabled"] })}
                  className="text-ui-base text-primary underline-offset-4 hover:underline"
                >
                  {t(locale, "resetWorkspaceOverride")}
                </button>
              ) : null}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-ui-base text-foreground">
              <input
                type="checkbox"
                className="size-3.5 accent-primary"
                checked={config.values.autoExtract !== false}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { autoExtract: e.target.checked } })}
                data-testid="memory-config-auto-extract"
              />
              {t(locale, "settingAutoExtract")}
            </label>
            <span className={BADGE}>{sourceBadgeLabel("autoExtract")}</span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="flex items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
                <span>{t(locale, "settingModel")}</span>
                <span className="text-foreground-subtlest">{sourceBadgeLabel("extractModel")}</span>
              </span>
              <select
                value={config.values.extractModel ?? ""}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { extractModel: e.target.value } })}
                data-testid="memory-config-model"
                className={`${INPUT} h-7 px-2 text-ui-base`}
              >
                <option value="">{t(locale, "followSessionModel")}</option>
                {config.values.extractModel &&
                !models.some((m) => `${m.providerId}/${m.modelId}` === config.values.extractModel) ? (
                  <option value={config.values.extractModel}>{config.values.extractModel}</option>
                ) : null}
                {models.map((m) => {
                  const id = `${m.providerId}/${m.modelId}`;
                  return (
                    <option key={id} value={id}>
                      {m.name ? `${m.name} (${id})` : id}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="flex items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
                <span>{t(locale, "settingExpiry")}</span>
                <span className="text-foreground-subtlest">{sourceBadgeLabel("expiryDays")}</span>
              </span>
              <select
                value={String(config.values.expiryDays ?? 90)}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { expiryDays: Number(e.target.value) } })}
                data-testid="memory-config-expiry"
                className={`${INPUT} h-7 px-2 text-ui-base`}
              >
                {EXPIRY_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    {days === 0 ? t(locale, "expiryNever") : t(locale, "expiryDaysOption", { days })}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-ui-sm text-foreground-subtlest">{t(locale, "sessionTip")}</p>
        </section>
      ) : null}

      {/* Consolidation preview */}
      {preview ? (
        <ConsolidatePanel
          locale={locale}
          preview={preview}
          key={preview.previewId ?? "empty"}
          busy={busy}
          review={review}
          load={loadDetail}
          onConfirm={() => preview.previewId && void startJob("consolidateApply", { previewId: preview.previewId }, preview.previewId)}
          onDiscard={() => void discard()}
          onCheck={() => void checkStatus(preview.previewId ?? undefined)}
        />
      ) : null}

      {/* Editor / detail / list */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {editing ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 p-4" data-testid="memory-editor">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className={BTN_GHOST_SM}
              >
                <ArrowLeft className="size-3.5" />
                {t(locale, "back")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveMemory()}
                data-testid="memory-editor-save"
                className={BTN_PRIMARY}
              >
                {saving ? t(locale, "saving") : t(locale, "save")}
              </button>
            </div>
            {editorError ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
              >
                {editorError}
              </div>
            ) : null}
            <label className="block space-y-1.5">
              <span className="text-ui-sm text-foreground-subtle">{t(locale, "fileNameLabel")}</span>
              <input
                type="text"
                value={editing.fileName}
                disabled={editing.mode === "edit"}
                placeholder={t(locale, "fileNamePlaceholder")}
                onChange={(e) => setEditing({ ...editing, fileName: e.target.value })}
                data-testid="memory-editor-filename"
                className={`${INPUT} h-7 px-2 font-mono text-ui-base`}
              />
            </label>
            <label className="flex min-h-0 flex-1 flex-col gap-1.5">
              <span className="text-ui-sm text-foreground-subtle">{t(locale, "contentLabel")}</span>
              <textarea
                value={editing.content}
                onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                data-testid="memory-editor-content"
                className="min-h-0 flex-1 resize-none rounded-lg border border-input-border bg-input p-3 font-mono text-ui-base leading-relaxed text-foreground outline-none transition-colors hover:border-input-border-hover focus-visible:border-input-border-focused"
              />
            </label>
          </div>
        ) : activeItem ? (
          <div
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
            data-testid="memory-detail"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setSelectedFile(null);
                  setConfirmDeleteFile(null);
                }}
                className={BTN_GHOST_SM}
              >
                <ArrowLeft className="size-3.5" />
                {t(locale, "back")}
              </button>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={remoteUnsupported}
                  onClick={() => {
                    setEditorError(null);
                    setEditing({
                      mode: "edit",
                      fileName: activeItem.fileName,
                      content: activeItem.content,
                      expectedSha256: activeItem.sha256,
                    });
                  }}
                  data-testid="memory-detail-edit"
                  className={BTN_OUTLINE}
                >
                  <Edit3 />
                  {t(locale, "edit")}
                </button>
                {confirmDeleteFile === activeItem.fileName ? (
                  <button
                    type="button"
                    onClick={() => void handleDeleteMemory(activeItem)}
                    data-testid="memory-detail-delete-confirm"
                    className={BTN_DESTRUCTIVE}
                  >
                    {t(locale, "confirmDelete")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={remoteUnsupported}
                    onClick={() => setConfirmDeleteFile(activeItem.fileName)}
                    data-testid="memory-detail-delete"
                    className={`${BTN_OUTLINE} border-destructive/40 text-destructive hover:bg-destructive/10`}
                  >
                    <Trash2 />
                    {t(locale, "delete")}
                  </button>
                )}
              </div>
            </div>
            <div className="space-y-2 rounded-xl border border-border bg-surface p-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-ui-base font-semibold">
                  {activeItem.frontmatter.name || activeItem.fileName}
                </span>
                <span className={BADGE}>{categoryLabel(locale, activeItem.frontmatter.category)}</span>
                <span className={`${BADGE} font-mono`}>{activeItem.frontmatter.type}</span>
                {activeItem.frontmatter.confirmed ? (
                  <span className={`${BADGE} border-success/40 bg-success/10 text-success`}>
                    {t(locale, "badgeConfirmed")}
                  </span>
                ) : null}
              </div>
              <div className="font-mono text-ui-sm text-foreground-subtlest">{activeItem.fileName}</div>
            </div>
            <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded-xl border border-border bg-card p-3 font-mono text-ui-base leading-relaxed">
              {activeItem.content}
            </pre>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Search & category filters */}
            <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t(locale, "searchPlaceholder")}
                  data-testid="memory-search-input"
                  className={`${INPUT} h-7 pl-7 pr-2 text-ui-base`}
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    data-testid={`memory-cat-${cat}`}
                    className={`inline-flex h-6 items-center rounded-full border px-2 text-ui-sm transition-colors ${
                      category === cat
                        ? "border-border bg-selected text-foreground"
                        : "border-transparent text-foreground-subtle hover:bg-hover hover:text-foreground"
                    }`}
                  >
                    {cat === "all" ? t(locale, "allCategories") : categoryLabel(locale, cat)}
                  </button>
                ))}
              </div>
            </div>

            {/* Memory list */}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
              {filteredItems.length === 0 ? (
                <div className="px-3 py-6 text-center" data-testid="memory-empty">
                  <div className="text-ui-base font-medium">{t(locale, "emptyTitle")}</div>
                  <p className="mt-1 text-ui-sm text-foreground-subtle">{t(locale, "emptyHint")}</p>
                </div>
              ) : (
                <ul className="space-y-0.5" data-testid="memory-list">
                  {filteredItems.map((item) => (
                    <li key={item.fileName}>
                      <button
                        type="button"
                        onClick={() => setSelectedFile(item.fileName)}
                        data-testid={`memory-item-${item.fileName}`}
                        className="flex w-full min-w-0 flex-col gap-1 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-hover"
                      >
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <span className="truncate text-ui-base font-medium">
                            {item.frontmatter.name || item.fileName}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {item.expiry.expired ? (
                              <span className={`${BADGE} border-destructive/40 bg-destructive/10 text-destructive`}>
                                {t(locale, "badgeExpired")}
                              </span>
                            ) : item.expiry.daysIdle ? (
                              <span className={BADGE}>
                                {t(locale, "badgeIdle", { days: item.expiry.daysIdle })}
                              </span>
                            ) : null}
                            <span className={BADGE}>{categoryLabel(locale, item.frontmatter.category)}</span>
                          </div>
                        </div>
                        {item.frontmatter.description ? (
                          <p className="line-clamp-2 text-ui-sm text-foreground-subtle">
                            {item.frontmatter.description}
                          </p>
                        ) : null}
                        <div className="flex items-center justify-between gap-2 text-ui-sm text-foreground-subtlest">
                          <span className="truncate font-mono">{item.fileName}</span>
                          <span className="shrink-0">
                            {t(locale, "updatedAt", {
                              date: item.frontmatter.lastConfirmed ?? new Date(item.mtimeMs).toISOString().slice(0, 10),
                            })}
                          </span>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
