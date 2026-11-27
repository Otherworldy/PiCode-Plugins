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
import { ConsolidatePanel, type ConsolidationPreview } from "./ConsolidatePanel.js";
import { categoryLabel, resolveLocale, t, type Locale } from "./i18n.js";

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
  const [applyingPreview, setApplyingPreview] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const legacyCheckedRef = useRef(false);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const configRef = useRef(config);
  configRef.current = config;

  const refreshData = useCallback(async () => {
    const activeLocale = localeRef.current;
    setLoading(true);
    setBannerError(null);
    const [cfgRes, modelsRes] = await Promise.all([
      bridge.call("loadConfig"),
      bridge.call("listModels"),
    ]);

    let nextCfg = configRef.current;
    if (cfgRes.outcome === "ok" && cfgRes.data) {
      nextCfg = cfgRes.data as ConfigState;
      configRef.current = nextCfg;
      setConfig(nextCfg);
    } else if (cfgRes.code === "capability_not_granted") {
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
    if (memRes.outcome === "ok" && memRes.data) {
      setRemoteUnsupported(false);
      setItems((memRes.data as { items?: MemoryItem[] }).items ?? []);
    } else if (memRes.code === "capability_not_granted") {
      setBannerError(t(activeLocale, "permissionMissing", { cap: "workspace.files.read" }));
    } else if (memRes.message?.toLowerCase().includes("local workspace") || memRes.code === "remote_unsupported") {
      setRemoteUnsupported(true);
    } else if (memRes.message) {
      setBannerError(memRes.message);
    }
    setLoading(false);
  }, [bridge]);

  const refreshDataRef = useRef(refreshData);
  refreshDataRef.current = refreshData;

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
    const offJob = bridge.onJobUpdated((snap) => {
      setJob(snap);
      if (snap.status === "completed" && snap.data && typeof snap.data === "object") {
        const payload = snap.data as { status?: string } & ConsolidationPreview;
        if (payload.status === "preview") {
          setPreview(payload);
          setConflictMsg(null);
        }
      } else if (snap.status === "failed") {
        setBannerError(snap.message || t(localeRef.current, "errorConsolidateFailed"));
      }
    });
    void refreshDataRef.current();
    return () => {
      offApp();
      offInv();
      offJob();
    };
  }, [bridge]);

  const updateConfigField = async (patch: { set?: Record<string, unknown>; clear?: string[] }) => {
    const res = await bridge.call("saveConfig", patch);
    if (res.outcome === "ok") {
      await refreshData();
    } else {
      setBannerError(
        res.code === "capability_not_granted"
          ? t(locale, "permissionMissing", { cap: "plugin.config.write" })
          : (res.message ?? t(locale, "errorSaveConfig")),
      );
    }
  };

  const handleSaveMemory = async () => {
    if (!editing) return;
    setSaving(true);
    setEditorError(null);
    const res = await bridge.call("saveMemory", {
      fileName: editing.fileName,
      content: editing.content,
      ...(editing.mode === "create"
        ? { expectedMissing: true }
        : editing.expectedSha256
          ? { expectedSha256: editing.expectedSha256 }
          : {}),
    });
    setSaving(false);
    if (res.outcome !== "ok") {
      setEditorError(
        res.code === "capability_not_granted"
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
        res.code === "capability_not_granted"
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
    setBannerError(null);
    setConflictMsg(null);
    setPreview(null);
    const res = await bridge.startJob("consolidatePreview", {
      model: chosenModel,
      expiryDays: config.values.expiryDays ?? 90,
    });
    if (res.status === "jobState" && res.job) {
      setJob(res.job);
    } else {
      setBannerError(
        res.code === "capability_not_granted"
          ? t(locale, "permissionMissing", { cap: "app.models.complete" })
          : (res.message ?? t(locale, "errorStartConsolidate")),
      );
    }
  };

  const handleApplyConsolidate = async () => {
    if (!preview) return;
    setApplyingPreview(true);
    setConflictMsg(null);
    const res = await bridge.call("consolidateApply", { ops: preview.ops });
    setApplyingPreview(false);
    if (res.outcome !== "ok") {
      setBannerError(
        res.code === "capability_not_granted"
          ? t(locale, "permissionMissing", { cap: "workspace.files.write" })
          : (res.message ?? t(locale, "errorApplyConsolidate")),
      );
      return;
    }
    if ((res.data as { status?: string } | undefined)?.status === "conflict") {
      setConflictMsg(t(locale, "previewConflict"));
      return;
    }
    setPreview(null);
    await refreshData();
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
    <div className="flex h-full flex-col bg-[var(--bg)] text-[var(--fg)]">
      {/* Top Toolbar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold">{t(locale, "title")}</h1>
          <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-xs text-[var(--fg-subtle)]">
            {items.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isRunningJob ? (
            <button
              type="button"
              onClick={() => job && void bridge.cancelJob(job.jobId)}
              data-testid="memory-consolidate-cancel"
              className="inline-flex items-center gap-1 rounded border border-[var(--warning)] px-2 py-1 text-xs text-[var(--warning)]"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t(locale, "cancel")}
            </button>
          ) : (
            <button
              type="button"
              disabled={remoteUnsupported}
              onClick={() => void handleStartConsolidate()}
              data-testid="memory-consolidate-btn"
              className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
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
            className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2 py-1 text-xs font-medium text-[var(--accent-fg)] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {t(locale, "newMemory")}
          </button>
          <button
            type="button"
            aria-label={t(locale, "settings")}
            onClick={() => setSettingsOpen((v) => !v)}
            data-testid="memory-settings-toggle"
            className={`rounded border p-1 ${settingsOpen ? "bg-[var(--surface-hover)]" : ""}`}
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label={t(locale, "refresh")}
            onClick={() => void refreshData()}
            data-testid="memory-refresh-btn"
            className="rounded border p-1 hover:bg-[var(--surface-hover)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {/* Banners */}
      {remoteUnsupported ? (
        <div
          role="status"
          data-testid="memory-remote-unsupported"
          className="mx-3 mt-2 rounded border bg-[var(--surface)] px-3 py-2 text-xs text-[var(--fg-subtle)]"
        >
          {t(locale, "remoteUnsupported")}
        </div>
      ) : null}
      {bannerError ? (
        <div
          role="alert"
          data-testid="memory-banner-error"
          className="mx-3 mt-2 flex items-center justify-between gap-2 rounded border border-[var(--danger)] px-3 py-1.5 text-xs text-[var(--danger)]"
        >
          <span className="min-w-0 break-words">{bannerError}</span>
          <button type="button" onClick={() => setBannerError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* Layered Config Drawer */}
      {settingsOpen ? (
        <section
          className="mx-3 mt-2 space-y-2 rounded-lg border bg-[var(--surface)] p-3 text-xs"
          data-testid="memory-settings-panel"
        >
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                checked={config.values.enabled === true}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { enabled: e.target.checked } })}
                data-testid="memory-config-enabled"
              />
              {t(locale, "settingEnabled")}
            </label>
            <div className="flex items-center gap-1.5">
              <span className="rounded border px-1.5 py-0.5 text-[11px] text-[var(--fg-subtle)]">
                {sourceBadgeLabel("enabled")}
              </span>
              {config.sources.enabled === "workspace" ? (
                <button
                  type="button"
                  onClick={() => void updateConfigField({ clear: ["enabled"] })}
                  className="text-[11px] text-[var(--accent)] hover:underline"
                >
                  {t(locale, "resetWorkspaceOverride")}
                </button>
              ) : null}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={config.values.autoExtract !== false}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { autoExtract: e.target.checked } })}
                data-testid="memory-config-auto-extract"
              />
              {t(locale, "settingAutoExtract")}
            </label>
            <span className="rounded border px-1.5 py-0.5 text-[11px] text-[var(--fg-subtle)]">
              {sourceBadgeLabel("autoExtract")}
            </span>
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="flex items-center justify-between text-[11px] text-[var(--fg-subtle)]">
                <span>{t(locale, "settingModel")}</span>
                <span>{sourceBadgeLabel("extractModel")}</span>
              </span>
              <select
                value={config.values.extractModel ?? ""}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { extractModel: e.target.value } })}
                data-testid="memory-config-model"
                className="w-full rounded border bg-[var(--bg)] px-2 py-1 text-xs"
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

            <label className="block space-y-1">
              <span className="flex items-center justify-between text-[11px] text-[var(--fg-subtle)]">
                <span>{t(locale, "settingExpiry")}</span>
                <span>{sourceBadgeLabel("expiryDays")}</span>
              </span>
              <select
                value={String(config.values.expiryDays ?? 90)}
                disabled={remoteUnsupported}
                onChange={(e) => void updateConfigField({ set: { expiryDays: Number(e.target.value) } })}
                data-testid="memory-config-expiry"
                className="w-full rounded border bg-[var(--bg)] px-2 py-1 text-xs"
              >
                {EXPIRY_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    {days === 0 ? t(locale, "expiryNever") : t(locale, "expiryDaysOption", { days })}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-[11px] text-[var(--fg-muted)]">{t(locale, "sessionTip")}</p>
        </section>
      ) : null}

      {/* Consolidation Preview */}
      {preview ? (
        <ConsolidatePanel
          locale={locale}
          preview={preview}
          applying={applyingPreview}
          conflictMessage={conflictMsg}
          onConfirm={() => void handleApplyConsolidate()}
          onDiscard={() => {
            setPreview(null);
            setConflictMsg(null);
          }}
        />
      ) : null}

      {/* Main Content Area: Editor / Detail / List */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {editing ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="memory-editor">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="inline-flex items-center gap-1 text-xs text-[var(--fg-subtle)] hover:text-[var(--fg)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {t(locale, "back")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveMemory()}
                data-testid="memory-editor-save"
                className="rounded bg-[var(--accent)] px-3 py-1 text-xs font-medium text-[var(--accent-fg)] disabled:opacity-60"
              >
                {saving ? t(locale, "saving") : t(locale, "save")}
              </button>
            </div>
            {editorError ? (
              <div role="alert" className="rounded border border-[var(--danger)] px-2.5 py-1 text-xs text-[var(--danger)]">
                {editorError}
              </div>
            ) : null}
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--fg-subtle)]">{t(locale, "fileNameLabel")}</span>
              <input
                type="text"
                value={editing.fileName}
                disabled={editing.mode === "edit"}
                placeholder={t(locale, "fileNamePlaceholder")}
                onChange={(e) => setEditing({ ...editing, fileName: e.target.value })}
                data-testid="memory-editor-filename"
                className="w-full rounded border bg-[var(--surface)] px-2.5 py-1.5 font-mono text-xs disabled:opacity-60"
              />
            </label>
            <label className="flex min-h-0 flex-1 flex-col gap-1">
              <span className="text-[11px] text-[var(--fg-subtle)]">{t(locale, "contentLabel")}</span>
              <textarea
                value={editing.content}
                onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                data-testid="memory-editor-content"
                className="min-h-0 flex-1 resize-none rounded border bg-[var(--surface)] p-2.5 font-mono text-xs"
              />
            </label>
          </div>
        ) : activeItem ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3" data-testid="memory-detail">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setSelectedFile(null);
                  setConfirmDeleteFile(null);
                }}
                className="inline-flex items-center gap-1 text-xs text-[var(--fg-subtle)] hover:text-[var(--fg)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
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
                  className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs hover:bg-[var(--surface-hover)]"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  {t(locale, "edit")}
                </button>
                {confirmDeleteFile === activeItem.fileName ? (
                  <button
                    type="button"
                    onClick={() => void handleDeleteMemory(activeItem)}
                    data-testid="memory-detail-delete-confirm"
                    className="rounded bg-[var(--danger)] px-2 py-1 text-xs font-medium text-white"
                  >
                    {t(locale, "confirmDelete")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={remoteUnsupported}
                    onClick={() => setConfirmDeleteFile(activeItem.fileName)}
                    data-testid="memory-detail-delete"
                    className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs text-[var(--danger)] hover:bg-[var(--surface-hover)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t(locale, "delete")}
                  </button>
                )}
              </div>
            </div>
            <div className="space-y-1 rounded border bg-[var(--surface)] p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold">{activeItem.frontmatter.name || activeItem.fileName}</span>
                <span className="rounded border px-1.5 py-0.5 text-[11px]">{categoryLabel(locale, activeItem.frontmatter.category)}</span>
                <span className="rounded border px-1.5 py-0.5 font-mono text-[11px]">{activeItem.frontmatter.type}</span>
                {activeItem.frontmatter.confirmed ? (
                  <span className="rounded border border-[var(--success)] px-1.5 py-0.5 text-[11px] text-[var(--success)]">
                    {t(locale, "badgeConfirmed")}
                  </span>
                ) : null}
              </div>
              <div className="font-mono text-[11px] text-[var(--fg-muted)]">{activeItem.fileName}</div>
            </div>
            <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded border bg-[var(--surface)] p-3 font-mono text-xs">
              {activeItem.content}
            </pre>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Search & Category Pills */}
            <div className="shrink-0 space-y-2 border-b px-3 py-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--fg-muted)]" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t(locale, "searchPlaceholder")}
                  data-testid="memory-search-input"
                  className="w-full rounded border bg-[var(--surface)] py-1.5 pl-8 pr-2.5 text-xs"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    data-testid={`memory-cat-${cat}`}
                    className={`rounded-full border px-2 py-0.5 text-[11px] ${
                      category === cat
                        ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]"
                        : "bg-[var(--surface)] text-[var(--fg-subtle)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    {cat === "all" ? t(locale, "allCategories") : categoryLabel(locale, cat)}
                  </button>
                ))}
              </div>
            </div>

            {/* Items List */}
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {filteredItems.length === 0 ? (
                <div className="rounded-lg border border-dashed p-6 text-center" data-testid="memory-empty">
                  <div className="font-medium">{t(locale, "emptyTitle")}</div>
                  <p className="mt-1 text-xs text-[var(--fg-subtle)]">{t(locale, "emptyHint")}</p>
                </div>
              ) : (
                <ul className="space-y-2" data-testid="memory-list">
                  {filteredItems.map((item) => (
                    <li key={item.fileName}>
                      <button
                        type="button"
                        onClick={() => setSelectedFile(item.fileName)}
                        data-testid={`memory-item-${item.fileName}`}
                        className="w-full rounded-lg border bg-[var(--surface)] p-2.5 text-left hover:bg-[var(--surface-hover)]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium">
                            {item.frontmatter.name || item.fileName}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {item.expiry.expired ? (
                              <span className="rounded border border-[var(--danger)] px-1.5 py-0.5 text-[11px] text-[var(--danger)]">
                                {t(locale, "badgeExpired")}
                              </span>
                            ) : item.expiry.daysIdle ? (
                              <span className="rounded border px-1.5 py-0.5 text-[11px] text-[var(--fg-muted)]">
                                {t(locale, "badgeIdle", { days: item.expiry.daysIdle })}
                              </span>
                            ) : null}
                            <span className="rounded border px-1.5 py-0.5 text-[11px] text-[var(--fg-subtle)]">
                              {categoryLabel(locale, item.frontmatter.category)}
                            </span>
                          </div>
                        </div>
                        {item.frontmatter.description ? (
                          <p className="mt-1 line-clamp-2 text-xs text-[var(--fg-subtle)]">
                            {item.frontmatter.description}
                          </p>
                        ) : null}
                        <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--fg-muted)]">
                          <span className="font-mono">{item.fileName}</span>
                          <span>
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
