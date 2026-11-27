import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  LayoutTemplate,
  Maximize2,
  MessageSquare,
  Monitor,
  Moon,
  MousePointerClick,
  PenTool,
  Plus,
  Send,
  ShieldAlert,
  Smartphone,
  Sun,
  Tablet,
  Trash2,
  X,
} from "lucide-react";
import { AnnotationPanel } from "@plannotator/ui/components/AnnotationPanel";
import { AnnotationToolstrip } from "@plannotator/ui/components/AnnotationToolstrip";
import { DecisionNoteField } from "@plannotator/ui/components/DecisionControl";
import { HtmlViewer } from "@plannotator/ui/components/html-viewer/HtmlViewer";
import { ThemeProvider, useTheme } from "@plannotator/ui/components/ThemeProvider";
import { Tooltip, TooltipProvider } from "@plannotator/ui/components/Tooltip";
import type { ViewerHandle } from "@plannotator/ui/components/Viewer";
import {
  AnnotationType,
  type Annotation,
  type EditorMode,
  type InputMethod,
} from "@plannotator/ui/types";
import { exportAnnotations } from "@plannotator/ui/utils/parser";
import {
  connectUiDesignReviewBridge,
  type HostAppearance,
  type PreviewConfig,
  type UiDesignReviewBridge,
  type UiDesignReviewState,
} from "./bridge";
import { detectLocale, getCopy } from "./i18n";

type ViewportPreset = "full" | "desktop" | "tablet" | "mobile";

const EMPTY_STATE: UiDesignReviewState = {
  status: "idle",
  revision: 0,
  filePath: "",
  title: "",
  summary: "",
  html: "",
  previousHtml: "",
  hasPrototype: false,
};

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    const update = () => setMatches(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, [query]);

  return matches;
}

function getInitialThemeMode(): "light" | "dark" {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

function createAnnotationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `ann-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const UiDesignReviewWorkspace: React.FC = () => {
  const { resolvedMode, setMode: setThemeMode } = useTheme();
  const [design, setDesign] = useState<UiDesignReviewState>(EMPTY_STATE);
  const [hasHostState, setHasHostState] = useState(false);
  const [previewRegisterFailed, setPreviewRegisterFailed] = useState(false);
  const [hostAppearance, setHostAppearance] = useState<HostAppearance | null>(null);
  const [previewConfig, setPreviewConfig] = useState<PreviewConfig | null>(null);
  const [connected, setConnected] = useState(false);

  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [isAnnotationsOpen, setIsAnnotationsOpen] = useState(false);
  const [viewport, setViewport] = useState<ViewportPreset>("full");
  const [mode, setMode] = useState<EditorMode>("selection");
  const [inputMethod, setInputMethod] = useState<InputMethod>("pinpoint");
  const [annotateModeActive, setAnnotateModeActive] = useState(true);

  const [showGlobalComposer, setShowGlobalComposer] = useState(false);
  const [globalCommentDraft, setGlobalCommentDraft] = useState("");
  const [showChangeNoteBar, setShowChangeNoteBar] = useState(false);
  const [changeNoteDraft, setChangeNoteDraft] = useState("");

  const [submitting, setSubmitting] = useState<
    "approve-implement" | "approve-finish" | "requestChanges" | "dismiss" | null
  >(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const bridgeRef = useRef<UiDesignReviewBridge | null>(null);
  const viewerRef = useRef<ViewerHandle | null>(null);
  const lastRevisionRef = useRef<number>(0);
  const userOverrodeThemeRef = useRef<boolean>(false);
  const submittingRef = useRef<boolean>(false);

  const isWideAnnotations = useMediaQuery("(min-width: 1080px)");

  const locale = useMemo(
    () => detectLocale(hostAppearance?.locale || design.locale),
    [hostAppearance?.locale, design.locale],
  );
  const copy = useMemo(() => getCopy(locale), [locale]);
  const isDark = resolvedMode === "dark";

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", isDark);
    root.lang = locale;
  }, [isDark, locale]);

  useEffect(() => {
    const bridge = connectUiDesignReviewBridge({
      onState: (next) => {
        setHasHostState(true);
        setDesign(next);
        setErrorMessage(null);
        setPreviewRegisterFailed(false);
        if (next.revision !== lastRevisionRef.current) {
          lastRevisionRef.current = next.revision;
          setAnnotations([]);
          setSelectedAnnotationId(null);
          setShowGlobalComposer(false);
          setGlobalCommentDraft("");
          setShowChangeNoteBar(false);
          setChangeNoteDraft("");
          viewerRef.current?.clearAllHighlights?.();
        }
      },
      onAppearance: (appearance) => {
        setHostAppearance(appearance);
        if (!userOverrodeThemeRef.current) {
          setThemeMode(appearance.theme);
        }
      },
      onPreviewConfig: (config) => {
        setPreviewConfig(config);
        if (config.available) setPreviewRegisterFailed(false);
      },
      onStatusChange: (isConnected) => {
        setConnected(isConnected);
      },
    });
    bridgeRef.current = bridge;
    return () => {
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, [setThemeMode]);

  const hasPrototype = Boolean(design.revision > 0 && design.html.trim().length > 0);
  const isPreviewReady = Boolean(previewConfig?.available && previewConfig.bridgeScriptUrl);
  const isPreviewBlocked = Boolean(
    hasPrototype &&
      (previewRegisterFailed ||
        (previewConfig !== null && !isPreviewReady) ||
        (hasHostState && previewConfig === null)),
  );
  const isPending = hasPrototype && design.status === "pending";
  const canInteractActions = isPending && submitting === null;

  const handleToggleTheme = useCallback(() => {
    userOverrodeThemeRef.current = true;
    setThemeMode(isDark ? "light" : "dark");
  }, [isDark, setThemeMode]);

  const handleRegisterHtmlPreview = useCallback(async (documentHtml: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return null;
    const url = await bridge.registerHtmlPreview(documentHtml);
    if (!url && documentHtml.trim().length > 0) {
      setPreviewRegisterFailed(true);
    }
    return url;
  }, []);

  const handleAddAnnotation = useCallback((ann: Annotation) => {
    setAnnotations((prev) => [...prev, ann]);
    setSelectedAnnotationId(ann.id);
    setErrorMessage(null);
  }, []);

  const handleDeleteAnnotation = useCallback((id: string) => {
    setAnnotations((prev) => prev.filter((item) => item.id !== id));
    setSelectedAnnotationId((prev) => (prev === id ? null : prev));
    viewerRef.current?.removeHighlight?.(id);
  }, []);

  const handleEditAnnotation = useCallback((id: string, updates: Partial<Annotation>) => {
    setAnnotations((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...updates } : item)),
    );
  }, []);

  const handleClearAnnotations = useCallback(() => {
    setAnnotations([]);
    setSelectedAnnotationId(null);
    viewerRef.current?.clearAllHighlights?.();
  }, []);

  const handleSelectAnnotation = useCallback((id: string | null) => {
    setSelectedAnnotationId(id);
  }, []);

  const handleAddGlobalComment = useCallback(() => {
    const trimmed = globalCommentDraft.trim();
    if (!trimmed) return;
    const ann: Annotation = {
      id: createAnnotationId(),
      blockId: "global",
      startOffset: 0,
      endOffset: 0,
      type: AnnotationType.GLOBAL_COMMENT,
      text: trimmed,
      originalText: "",
      createdA: Date.now(),
      author: "Reviewer",
      isGlobal: true,
    };
    handleAddAnnotation(ann);
    setGlobalCommentDraft("");
    setShowGlobalComposer(false);
  }, [globalCommentDraft, handleAddAnnotation]);

  const buildStructuredFeedback = useCallback(
    (freeformNote?: string) => {
      const parts: string[] = [];
      if (annotations.length > 0) {
        const exported = exportAnnotations(
          [],
          annotations,
          [],
          "UI Design Feedback",
          "UI prototype",
        ).trim();
        if (exported && exported !== "No changes detected.") {
          parts.push(exported);
        }
      }
      const trimmedNote = (freeformNote ?? "").trim();
      if (trimmedNote) {
        parts.push(parts.length > 0 ? `${copy.userNotesHeading}\n\n${trimmedNote}` : trimmedNote);
      }
      return parts.join("\n\n").trim();
    },
    [annotations, copy.userNotesHeading],
  );

  const extractCallFailure = useCallback(
    (res: { outcome?: string; message?: string; code?: string; data?: unknown }) => {
      if (res.outcome && res.outcome !== "ok") {
        if (res.code === "disconnected") return copy.errDisconnected;
        if (res.code === "timeout") return copy.errTimeout;
        if (res.code === "call_failed") return copy.errCallFailed;
        return res.message || res.code || copy.errUnknown;
      }
      if (res.data && typeof res.data === "object" && !Array.isArray(res.data)) {
        const data = res.data as {
          ok?: boolean;
          error?: string;
          alreadySettled?: boolean;
          status?: string;
        };
        if (data.ok === false) {
          return (
            data.error ||
            (data.alreadySettled ? copy.errAlreadySettled(data.status) : copy.errRejected)
          );
        }
      }
      return null;
    },
    [copy],
  );

  const callApprove = useCallback(
    async (implement: boolean) => {
      if (!bridgeRef.current || submittingRef.current || !isPending) return;
      submittingRef.current = true;
      setSubmitting(implement ? "approve-implement" : "approve-finish");
      setErrorMessage(null);
      try {
        const res = await bridgeRef.current.call("approve", {
          revision: design.revision,
          implement,
        });
        const failure = extractCallFailure(res);
        if (failure) {
          setErrorMessage(copy.actionFailed(failure));
          return;
        }
        setAnnotations([]);
        setSelectedAnnotationId(null);
        setShowChangeNoteBar(false);
        setChangeNoteDraft("");
        viewerRef.current?.clearAllHighlights?.();
        bridgeRef.current.close("approved");
      } finally {
        submittingRef.current = false;
        setSubmitting(null);
      }
    },
    [copy, design.revision, extractCallFailure, isPending],
  );

  const callRequestChanges = useCallback(
    async (freeformNote?: string) => {
      const feedback = buildStructuredFeedback(freeformNote);
      if (!bridgeRef.current || submittingRef.current || !isPending || !feedback) return;
      submittingRef.current = true;
      setSubmitting("requestChanges");
      setErrorMessage(null);
      try {
        const res = await bridgeRef.current.call("requestChanges", {
          revision: design.revision,
          feedback,
          annotationCount: annotations.length,
        });
        const failure = extractCallFailure(res);
        if (failure) {
          setErrorMessage(copy.actionFailed(failure));
          return;
        }
        setAnnotations([]);
        setSelectedAnnotationId(null);
        setShowGlobalComposer(false);
        setGlobalCommentDraft("");
        setShowChangeNoteBar(false);
        setChangeNoteDraft("");
        viewerRef.current?.clearAllHighlights?.();
        bridgeRef.current.close("changes_requested");
      } finally {
        submittingRef.current = false;
        setSubmitting(null);
      }
    },
    [annotations.length, buildStructuredFeedback, copy, design.revision, extractCallFailure, isPending],
  );

  const callDismiss = useCallback(async () => {
    if (!bridgeRef.current || submittingRef.current || !isPending) return;
    submittingRef.current = true;
    setSubmitting("dismiss");
    setErrorMessage(null);
    try {
      const res = await bridgeRef.current.call("dismiss", { revision: design.revision });
      const failure = extractCallFailure(res);
      if (failure) {
        setErrorMessage(copy.actionFailed(failure));
        return;
      }
      bridgeRef.current.close("dismissed");
    } finally {
      submittingRef.current = false;
      setSubmitting(null);
    }
  }, [copy, design.revision, extractCallFailure, isPending]);

  const handleSendChangesClick = useCallback(() => {
    if (!canInteractActions) return;
    if (annotations.length > 0 && !showChangeNoteBar) {
      void callRequestChanges();
      return;
    }
    if (showChangeNoteBar) {
      const combined = buildStructuredFeedback(changeNoteDraft);
      if (combined) {
        void callRequestChanges(changeNoteDraft);
      }
      return;
    }
    setShowChangeNoteBar(true);
  }, [
    annotations.length,
    buildStructuredFeedback,
    callRequestChanges,
    canInteractActions,
    changeNoteDraft,
    showChangeNoteBar,
  ]);

  const settledStatusBadge = useMemo(() => {
    if (!hasPrototype || design.status === "pending" || design.status === "idle") return null;
    if (design.status === "approved") {
      return {
        label: copy.statusApproved,
        cls: "border-success/30 bg-success/12 text-success",
        icon: <Check className="size-3" />,
      };
    }
    if (design.status === "changes_requested") {
      return {
        label: copy.statusChangesRequested,
        cls: "border-warning/30 bg-warning/12 text-warning",
        icon: <Send className="size-3" />,
      };
    }
    return {
      label: copy.statusDismissed,
      cls: "border-border bg-muted text-muted-foreground",
      icon: null,
    };
  }, [copy, design.status, hasPrototype]);

  const viewportOptions: Array<{ id: ViewportPreset; label: string; icon: React.ReactNode }> = [
    { id: "full", label: copy.viewportFull, icon: <Maximize2 className="size-3.5" /> },
    { id: "desktop", label: copy.viewportDesktop, icon: <Monitor className="size-3.5" /> },
    { id: "tablet", label: copy.viewportTablet, icon: <Tablet className="size-3.5" /> },
    { id: "mobile", label: copy.viewportMobile, icon: <Smartphone className="size-3.5" /> },
  ];

  return (
    <div
      className="flex h-screen w-full flex-col overflow-hidden bg-background text-foreground"
      data-status={design.status}
      data-testid="ui-design-review-root"
    >
      {/* Top Header: Title, File Path, Viewport Switcher, Annotate Toggle, Annotations & Theme */}
      <header className="z-30 flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/70 px-3 backdrop-blur-xl">
        <div className="flex min-w-0 items-center gap-2">
          <LayoutTemplate className="size-4 shrink-0 text-primary" />
          <h1
            className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground"
            title={design.title || copy.panelTitle}
          >
            {design.title || copy.panelTitle}
          </h1>
          {design.revision > 0 ? (
            <span
              data-testid="revision-badge"
              className="shrink-0 rounded-full border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-muted-foreground"
            >
              {copy.revisionTag(design.revision)}
            </span>
          ) : null}
          {design.filePath ? (
            <span
              className="hidden max-w-[220px] truncate rounded bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground md:inline"
              title={design.filePath}
            >
              {design.filePath}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {hasPrototype ? (
            <>
              {/* Viewport width presets */}
              <div
                role="group"
                aria-label={copy.viewportGroupLabel}
                className="inline-flex items-center gap-0.5 rounded-lg border border-border/50 bg-muted/40 p-0.5"
              >
                {viewportOptions.map((item) => (
                  <Tooltip key={item.id} content={item.label} side="bottom">
                    <button
                      type="button"
                      aria-label={item.label}
                      aria-pressed={viewport === item.id}
                      data-testid={`viewport-${item.id}`}
                      onClick={() => setViewport(item.id)}
                      className={`inline-flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors ${
                        viewport === item.id
                          ? "bg-card text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {item.icon}
                    </button>
                  </Tooltip>
                ))}
              </div>

              {/* Annotate vs Interact mode */}
              <Tooltip content={copy.annotateModeTooltip(annotateModeActive)} side="bottom">
                <button
                  type="button"
                  data-testid="annotate-mode-toggle"
                  aria-pressed={annotateModeActive}
                  onClick={() => setAnnotateModeActive((v) => !v)}
                  className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors ${
                    annotateModeActive
                      ? "border-primary/40 bg-primary/12 text-primary"
                      : "border-border/60 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  {annotateModeActive ? (
                    <PenTool className="size-3.5" />
                  ) : (
                    <MousePointerClick className="size-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {annotateModeActive ? copy.annotateModeLabel : copy.interactModeLabel}
                  </span>
                </button>
              </Tooltip>

              <div className="mx-0.5 h-4 w-px bg-border/60" aria-hidden="true" />

              {/* Annotations sidebar toggle */}
              <Tooltip content={copy.toggleAnnotations} side="bottom">
                <button
                  type="button"
                  aria-label={copy.toggleAnnotations}
                  aria-pressed={isAnnotationsOpen}
                  data-testid="annotations-toggle"
                  onClick={() => setIsAnnotationsOpen((open) => !open)}
                  className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors ${
                    isAnnotationsOpen
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <MessageSquare className="size-3.5" />
                  {annotations.length > 0 ? (
                    <span
                      data-testid="annotations-count"
                      className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary/15 px-1 font-mono text-[10px] font-semibold tabular-nums text-primary"
                    >
                      {annotations.length}
                    </span>
                  ) : null}
                </button>
              </Tooltip>
            </>
          ) : null}

          <Tooltip content={copy.themeTooltip(isDark)} side="bottom">
            <button
              type="button"
              aria-label={copy.toggleTheme}
              data-testid="theme-toggle"
              onClick={handleToggleTheme}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {isDark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            </button>
          </Tooltip>
        </div>
      </header>

      {/* Secondary Action & Toolstrip Bar */}
      {hasPrototype ? (
        <div className="z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/50 bg-card/40 px-3 py-1.5">
          <div className="flex items-center gap-2">
            <AnnotationToolstrip
              inputMethod={inputMethod}
              onInputMethodChange={setInputMethod}
              mode={mode}
              onModeChange={setMode}
              compact={true}
              showHelpLink={false}
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {isPending ? (
              <>
                <button
                  type="button"
                  data-testid="action-request-changes"
                  disabled={!canInteractActions}
                  onClick={handleSendChangesClick}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Send className="size-3.5" />
                  <span>
                    {annotations.length > 0
                      ? copy.sendChangesWithCount(annotations.length)
                      : copy.sendChanges}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="action-approve-implement"
                  disabled={!canInteractActions}
                  onClick={() => void callApprove(true)}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <CheckCircle2 className="size-3.5" />
                  <span>{copy.approveAndImplement}</span>
                </button>

                <button
                  type="button"
                  data-testid="action-approve-finish"
                  disabled={!canInteractActions}
                  onClick={() => void callApprove(false)}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-muted/50 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Check className="size-3.5" />
                  <span>{copy.finishDesign}</span>
                </button>

                <button
                  type="button"
                  data-testid="action-dismiss"
                  disabled={!canInteractActions}
                  onClick={() => void callDismiss()}
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <X className="size-3.5" />
                  <span>{copy.dismiss}</span>
                </button>
              </>
            ) : settledStatusBadge ? (
              <span
                data-testid="design-status-pill"
                className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium ${settledStatusBadge.cls}`}
              >
                {settledStatusBadge.icon}
                <span>{settledStatusBadge.label}</span>
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Freeform Change Note Bar (shown when clicking Send Changes with 0 annotations) */}
      {isPending && showChangeNoteBar ? (
        <div
          data-testid="change-note-bar"
          className="z-20 flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-3 py-2"
        >
          <input
            type="text"
            data-testid="change-note-input"
            value={changeNoteDraft}
            onChange={(e) => setChangeNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && buildStructuredFeedback(changeNoteDraft)) {
                e.preventDefault();
                void callRequestChanges(changeNoteDraft);
              } else if (e.key === "Escape") {
                setShowChangeNoteBar(false);
              }
            }}
            placeholder={copy.changeNotePlaceholder}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <button
            type="button"
            data-testid="change-note-submit"
            disabled={submitting !== null || !buildStructuredFeedback(changeNoteDraft)}
            onClick={() => void callRequestChanges(changeNoteDraft)}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Send className="size-3" />
            <span>{copy.sendFeedbackNow}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowChangeNoteBar(false);
              setChangeNoteDraft("");
            }}
            className="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {copy.cancel}
          </button>
        </div>
      ) : null}

      {/* Error banner */}
      {errorMessage ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/25 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          <span className="truncate">{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-destructive/15"
          >
            {copy.dismissError}
          </button>
        </div>
      ) : null}

      {/* Main Content Stage + Right Annotations Panel */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-auto bg-surface-0">
          {!hasPrototype ? (
            <div
              className="flex max-w-md flex-col items-center rounded-2xl border border-border/50 bg-card px-8 py-10 text-center shadow-sm"
              data-testid="design-empty-state"
            >
              <div className="mb-4 flex size-10 items-center justify-center rounded-xl border border-border/60 bg-muted/50 text-muted-foreground">
                <LayoutTemplate className="size-5" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">{copy.waitingTitle}</h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {copy.waitingSubtitle}
              </p>
            </div>
          ) : isPreviewBlocked ? (
            <div
              className="flex max-w-md flex-col items-center rounded-2xl border border-warning/30 bg-card px-8 py-10 text-center shadow-sm"
              data-testid="preview-unavailable-state"
            >
              <div className="mb-4 flex size-10 items-center justify-center rounded-xl border border-warning/40 bg-warning/10 text-warning">
                <ShieldAlert className="size-5" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">
                {copy.previewUnavailableTitle}
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {previewRegisterFailed
                  ? copy.previewRegisterFailed
                  : copy.previewUnavailableSubtitle}
              </p>
            </div>
          ) : isPreviewReady ? (
            <div
              className={`flex h-full w-full justify-center ${
                viewport === "full" ? "" : "p-4"
              }`}
            >
              <div
                data-viewport={viewport}
                data-testid="prototype-viewport-frame"
                className={`ui-design-stage-frame overflow-hidden bg-card ${
                  viewport === "full"
                    ? ""
                    : "rounded-xl border border-border/80 shadow-lg"
                }`}
              >
                <HtmlViewer
                  ref={viewerRef}
                  rawHtml={design.html}
                  bridgeScriptUrl={previewConfig.bridgeScriptUrl}
                  frameUrl={handleRegisterHtmlPreview}
                  annotations={annotations}
                  onAddAnnotation={handleAddAnnotation}
                  onSelectAnnotation={handleSelectAnnotation}
                  selectedAnnotationId={selectedAnnotationId}
                  mode={mode}
                  inputMethod={inputMethod}
                  annotateModeActive={annotateModeActive}
                  onAnnotateModeExit={() => setAnnotateModeActive(false)}
                  onAnnotateModeToggle={() => setAnnotateModeActive((v) => !v)}
                  fullViewport={true}
                  hideControls={true}
                  allowCommentImages={false}
                  readOnly={!canInteractActions}
                  title={design.title || copy.panelTitle}
                />
              </div>
            </div>
          ) : (
            <div
              className="flex items-center gap-2 text-xs text-muted-foreground"
              data-testid="preview-connecting-state"
            >
              <span>{connected ? copy.panelTitle : copy.waitingTitle}</span>
            </div>
          )}
        </main>

        {/* Right Annotations Sidebar */}
        {hasPrototype && isAnnotationsOpen ? (
          <>
            {!isWideAnnotations ? (
              <div
                className="fixed inset-0 top-11 z-30 bg-background/60 backdrop-blur-[2px]"
                onClick={() => setIsAnnotationsOpen(false)}
              />
            ) : null}
            <aside
              aria-label={copy.annotationsTitle}
              data-testid="annotations-sidebar"
              className={
                isWideAnnotations
                  ? "flex w-72 shrink-0 flex-col border-l border-border/50 bg-card"
                  : "fixed top-11 right-0 bottom-0 z-40 flex w-full max-w-xs flex-col border-l border-border/50 bg-card shadow-2xl"
              }
            >
              <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/50 px-3">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-medium text-foreground">{copy.annotationsTitle}</h2>
                  {annotations.length > 0 ? (
                    <span className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary/10 px-1 font-mono text-[10px] font-medium tabular-nums text-primary">
                      {annotations.length}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  {canInteractActions && annotations.length > 0 ? (
                    <Tooltip content={copy.clearAnnotations} side="bottom">
                      <button
                        type="button"
                        aria-label={copy.clearAnnotations}
                        onClick={handleClearAnnotations}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </Tooltip>
                  ) : null}
                  <button
                    type="button"
                    aria-label={copy.closePanel}
                    onClick={() => setIsAnnotationsOpen(false)}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>

              {canInteractActions ? (
                <div className="shrink-0 border-b border-border/50 p-2">
                  {showGlobalComposer ? (
                    <div className="flex flex-col gap-2">
                      <DecisionNoteField
                        text={globalCommentDraft}
                        onTextChange={setGlobalCommentDraft}
                        onSubmit={handleAddGlobalComment}
                        onCancel={() => {
                          setShowGlobalComposer(false);
                          setGlobalCommentDraft("");
                        }}
                        placeholder={copy.globalCommentPlaceholder}
                        enterSubmits={true}
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setShowGlobalComposer(false);
                            setGlobalCommentDraft("");
                          }}
                          className="cursor-pointer rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {copy.cancel}
                        </button>
                        <button
                          type="button"
                          data-testid="global-comment-submit"
                          disabled={!globalCommentDraft.trim()}
                          onClick={handleAddGlobalComment}
                          className="cursor-pointer rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                          {copy.saveComment}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid="add-global-comment"
                      onClick={() => setShowGlobalComposer(true)}
                      className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-border/80 px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted/50 hover:text-foreground"
                    >
                      <Plus className="size-3.5" />
                      <span>{copy.addGlobalComment}</span>
                    </button>
                  )}
                </div>
              ) : null}

              <AnnotationPanel
                isOpen={true}
                presentation="embedded"
                annotations={annotations}
                blocks={[]}
                onSelect={(id) => handleSelectAnnotation(id)}
                onDelete={handleDeleteAnnotation}
                onEdit={canInteractActions ? handleEditAnnotation : undefined}
                selectedId={selectedAnnotationId}
                sharingEnabled={false}
                readOnly={!canInteractActions}
                emptyHint={copy.emptyAnnotationsHint}
              />
            </aside>
          </>
        ) : null}
      </div>
    </div>
  );
};

export const App: React.FC = () => {
  const [initialTheme] = useState<"light" | "dark">(getInitialThemeMode);
  return (
    <ThemeProvider defaultTheme={initialTheme} defaultColorTheme="plannotator">
      <TooltipProvider>
        <UiDesignReviewWorkspace />
      </TooltipProvider>
    </ThemeProvider>
  );
};
