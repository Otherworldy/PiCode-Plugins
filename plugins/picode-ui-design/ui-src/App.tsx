import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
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
  type ReviewConnection,
  type UiDesignReviewBridge,
  type UiDesignReviewState,
} from "./bridge";
import { detectLocale, getCopy } from "./i18n";
import { EMPTY_DRAFT, useReviewDrafts, type PageDraft } from "./use-review-drafts";

type ViewportPreset = "full" | "desktop" | "tablet" | "mobile";
type SubmitAction = "approve" | "requestChanges" | "dismiss" | null;

const EMPTY_STATE: UiDesignReviewState = {
  status: "idle",
  revision: 0,
  filePath: "",
  title: "",
  summary: "",
  pages: [],
  hasPrototype: false,
};

const PRIMARY_BUTTON =
  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50";
const SECONDARY_BUTTON =
  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";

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

// Older open reviews may also have text from the separate change-note composer.
function draftComment(draft: PageDraft): string {
  return [draft.globalComment, draft.changeNote].filter(Boolean).join("\n\n");
}

function createAnnotationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `ann-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function resolvePageHref(href: string, currentPath: string): string | null {
  const raw = href.trim();
  if (!raw || raw.startsWith("#")) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) return null;
  const withoutSuffix = raw.split("#")[0].split("?")[0];
  if (!withoutSuffix) return null;
  let target = withoutSuffix;
  try {
    target = decodeURIComponent(withoutSuffix);
  } catch {
    target = withoutSuffix;
  }
  target = target.replace(/\\/g, "/");
  if (target.startsWith("/")) {
    target = `designs/${target.slice(1)}`;
  } else if (target !== "designs" && !target.startsWith("designs/")) {
    const slash = currentPath.lastIndexOf("/");
    target = `${slash >= 0 ? currentPath.slice(0, slash + 1) : ""}${target}`;
  }
  const parts: string[] = [];
  for (const segment of target.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const normalized = parts.join("/");
  return normalized.startsWith("designs/") ? normalized : null;
}

const UiDesignReviewWorkspace: React.FC = () => {
  const { resolvedMode, setMode: setThemeMode } = useTheme();
  const [design, setDesign] = useState<UiDesignReviewState>(EMPTY_STATE);
  const [connection, setConnection] = useState<ReviewConnection>("syncing");
  const [previewRegisterFailed, setPreviewRegisterFailed] = useState(false);
  const [hostAppearance, setHostAppearance] = useState<HostAppearance | null>(null);
  const [previewConfig, setPreviewConfig] = useState<PreviewConfig | null>(null);

  const [activePagePath, setActivePagePath] = useState("");
  const [pageState, setPageState] = useState<{
    revision: number;
    path: string;
    html: string;
  } | null>(null);
  const [pageLoading, setPageLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const [directory, setDirectory] = useState<{ key: string; pages: UiDesignReviewState["pages"] } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [frameStart, setFrameStart] = useState("");
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [isAnnotationsOpen, setIsAnnotationsOpen] = useState(false);
  const [viewport, setViewport] = useState<ViewportPreset>("full");
  const [mode, setMode] = useState<EditorMode>("selection");
  const [inputMethod, setInputMethod] = useState<InputMethod>("pinpoint");
  const [annotateModeActive, setAnnotateModeActive] = useState(true);

  const [showGlobalComposer, setShowGlobalComposer] = useState(false);

  const [submitting, setSubmitting] = useState<SubmitAction>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const bridgeRef = useRef<UiDesignReviewBridge | null>(null);
  const viewerRef = useRef<ViewerHandle | null>(null);
  const lastRevisionRef = useRef("");
  const pageRequestRef = useRef<number>(0);
  const activePagePathRef = useRef<string>("");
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
    activePagePathRef.current = activePagePath;
  }, [activePagePath]);

  useEffect(() => {
    const bridge = connectUiDesignReviewBridge({
      onState: (next) => {
        setDesign(next);
        setErrorMessage(null);
        setPreviewRegisterFailed(false);
        const key = next.reviewKey ?? String(next.revision);
        if (key !== lastRevisionRef.current) {
          lastRevisionRef.current = key;
          pageRequestRef.current++;
          setFrameStart("");
          setSelectedAnnotationId(null);
          setShowGlobalComposer(false);
          setPageState(null);
          setPageError(null);
          viewerRef.current?.clearAllHighlights?.();
          const firstPage = next.filePath || next.pages[0]?.path || "";
          activePagePathRef.current = firstPage;
          setActivePagePath(firstPage);
        } else if (!activePagePathRef.current) {
          const firstPage = next.filePath || next.pages[0]?.path || "";
          if (firstPage) {
            activePagePathRef.current = firstPage;
            setActivePagePath(firstPage);
          }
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
      onStatusChange: setConnection,
    });
    bridgeRef.current = bridge;
    return () => {
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, [setThemeMode]);

  const reviewId = design.reviewKey ?? String(design.revision);
  const pages = directory?.key === reviewId ? directory.pages : design.pages;
  useEffect(() => {
    const bridge = bridgeRef.current;
    const count = design.pageCount ?? design.pages.length;
    if (!bridge || count <= design.pages.length || (directory?.key === reviewId && directory.pages.length === count)) return;
    let cancelled = false;
    void (async () => {
      const all = [...design.pages];
      while (!cancelled && all.length < count) {
        const reply = await bridge.call("getPages", { revision: design.revision, reviewKey: design.reviewKey, offset: all.length });
        const data = reply.data as { ok?: boolean; pages?: UiDesignReviewState["pages"] };
        if (reply.outcome !== "ok" || !data?.ok || !data.pages?.length) throw new Error();
        all.push(...data.pages);
      }
      if (!cancelled) setDirectory({ key: reviewId, pages: all });
    })().catch(() => { if (!cancelled) setErrorMessage(copy.pageLoadFailed); });
    return () => { cancelled = true; };
  }, [reviewId, design.revision, design.reviewKey, design.pages, design.pageCount, directory, loadAttempt, copy.pageLoadFailed]);
  const hasPrototype = Boolean(design.revision > 0 && pages.length > 0);
  const activePage =
    pages.find((page) => page.path === activePagePath) ?? pages[0] ?? null;
  const currentPagePath = activePage?.path ?? activePagePath;
  const pendingReview = hasPrototype && design.status === "pending" && !!design.modeActive;
  const isPending = pendingReview && connection === "ready";
  const canRetryExit = connection === "ready" && !!(design.exitPending && design.modeActive && design.status === "approved");
  const drafts = useReviewDrafts(bridgeRef, design.revision, design.reviewKey, pendingReview);
  const currentDraft = drafts.pages[currentPagePath] ?? EMPTY_DRAFT;
  const { annotations } = currentDraft;
  const globalCommentDraft = draftComment(currentDraft);
  const setGlobalCommentDraft = (globalComment: string) =>
    drafts.update(currentPagePath, d => ({ ...d, globalComment, changeNote: "" }));
  const annotationCount = useMemo(
    () => Object.values(drafts.pages).reduce((total, draft) => total + draft.annotations.length, 0),
    [drafts.pages],
  );
  const hasAnnotations = annotationCount > 0;
  const hasUnaddedComment = !hasAnnotations && Object.values(drafts.pages).some(d => draftComment(d).trim());
  const pageHtml =
    pageState &&
    pageState.revision === design.revision &&
    pageState.path === currentPagePath
      ? pageState.html
      : "";
  const isPageLoading = hasPrototype && pageLoading && !pageHtml;
  const isPreviewReady = Boolean(
    previewConfig?.available && previewConfig.bridgeScriptUrl && pageHtml,
  );
  const isPreviewBlocked = Boolean(
    hasPrototype &&
      (previewRegisterFailed ||
        (previewConfig !== null && !previewConfig.available) ||
        (connection === "ready" && previewConfig === null)),
  );
  const canInteractActions = isPending && drafts.ready && submitting === null;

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
          code?: string;
          status?: string;
        };
        if (data.ok === false) {
          if (data.code === "mode_exit_failed") return copy.exitFailed;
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

  useEffect(() => {
    if (!hasPrototype || !design.revision || !currentPagePath) {
      setPageState(null);
      setPageLoading(false);
      setPageError(null);
      return;
    }
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const request = ++pageRequestRef.current;
    let cancelled = false;
    setPageLoading(true);
    setPageError(null);
    void bridge
      .call("getPage", { revision: design.revision, reviewKey: design.reviewKey, path: currentPagePath })
      .then((res) => {
        if (cancelled || request !== pageRequestRef.current) return;
        const failure = extractCallFailure(res);
        if (failure) {
          setPageError(failure);
          return;
        }
        const data = res.data as {
          ok?: boolean;
          html?: string;
          path?: string;
          error?: string;
        };
        if (data?.ok && typeof data.html === "string" && data.html.length > 0) {
          const resolvedPath =
            typeof data.path === "string" && data.path.trim()
              ? data.path.trim()
              : currentPagePath;
          setPageState({ revision: design.revision, path: resolvedPath, html: data.html });
          if (resolvedPath !== activePagePathRef.current) {
            activePagePathRef.current = resolvedPath;
            setActivePagePath(resolvedPath);
          }
        } else {
          setPageError(data?.error || copy.pageLoadFailed);
        }
      })
      .finally(() => {
        if (!cancelled && request === pageRequestRef.current) {
          setPageLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    copy.pageLoadFailed,
    currentPagePath,
    design.reviewKey,
    loadAttempt,
    design.revision,
    extractCallFailure,
    hasPrototype,
  ]);

  const handleToggleTheme = useCallback(() => {
    userOverrodeThemeRef.current = true;
    setThemeMode(isDark ? "light" : "dark");
  }, [isDark, setThemeMode]);

  const handleRegisterHtmlPreview = useCallback(async (documentHtml: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return null;
    const key = lastRevisionRef.current, path = activePagePathRef.current;
    const url = await bridge.registerHtmlPreview(documentHtml);
    if (!url && key === lastRevisionRef.current && path === activePagePathRef.current && documentHtml.trim()) {
      setPreviewRegisterFailed(true);
    }
    return url;
  }, []);

  const updatePageAnnotations = useCallback(
    (path: string, updater: (previous: Annotation[]) => Annotation[]) => {
      if (!path) return;
      drafts.update(path, previous => ({ ...previous, annotations: updater(previous.annotations) }), true);
    },
    [drafts.update],
  );

  const handleAddAnnotation = useCallback(
    (annotation: Annotation) => {
      if (!currentPagePath) return;
      updatePageAnnotations(currentPagePath, (previous) => [...previous, annotation]);
      setSelectedAnnotationId(annotation.id);
      setErrorMessage(null);
    },
    [currentPagePath, updatePageAnnotations],
  );

  const handleDeleteAnnotation = useCallback(
    (id: string) => {
      if (!currentPagePath) return;
      updatePageAnnotations(currentPagePath, (previous) =>
        previous.filter((item) => item.id !== id),
      );
      setSelectedAnnotationId((previous) => (previous === id ? null : previous));
      viewerRef.current?.removeHighlight?.(id);
    },
    [currentPagePath, updatePageAnnotations],
  );

  const handleEditAnnotation = useCallback(
    (id: string, updates: Partial<Annotation>) => {
      if (!currentPagePath) return;
      updatePageAnnotations(currentPagePath, (previous) =>
        previous.map((item) => (item.id === id ? { ...item, ...updates } : item)),
      );
    },
    [currentPagePath, updatePageAnnotations],
  );

  const handleClearAnnotations = useCallback(() => {
    updatePageAnnotations(currentPagePath, () => []);
    setSelectedAnnotationId(null);
    viewerRef.current?.clearAllHighlights?.();
  }, [currentPagePath, updatePageAnnotations]);

  const handleSelectAnnotation = useCallback((id: string | null) => {
    setSelectedAnnotationId(id);
  }, []);

  const handleAddGlobalComment = useCallback(() => {
    const trimmed = globalCommentDraft.trim();
    if (!trimmed) return;
    const annotation: Annotation = {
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
    drafts.update(currentPagePath, d => ({ ...d, globalComment: "", changeNote: "", annotations: [...d.annotations, annotation] }), true);
    setSelectedAnnotationId(annotation.id);
    setShowGlobalComposer(false);
  }, [globalCommentDraft, currentPagePath, drafts.update]);

  const buildStructuredFeedback = useCallback(
    () => {
      const parts: string[] = [];
      for (const [path, draft] of Object.entries(drafts.pages)) {
        if (draft.annotations.length) parts.push(exportAnnotations(
          [], draft.annotations, [], `UI Design Feedback — ${path}`, "UI prototype",
        ).trim());
        const note = draftComment(draft).trim();
        if (note) parts.push(`${copy.userNotesHeading} — ${path}\n\n${note}`);
      }
      return parts.join("\n\n").trim();
    },
    [drafts.pages, copy.userNotesHeading],
  );

  const callApprove = useCallback(async () => {
    if (!bridgeRef.current || submittingRef.current || !(isPending || canRetryExit)) return;
    submittingRef.current = true;
    setSubmitting("approve");
    setErrorMessage(null);
    try {
      const res = await bridgeRef.current.call("approve", { revision: design.revision, reviewKey: design.reviewKey });
      if (lastRevisionRef.current !== reviewId) return;
      const failure = extractCallFailure(res);
      if (failure) { setErrorMessage(copy.actionFailed(failure)); return; }
      bridgeRef.current?.close("approved");
    } finally {
      submittingRef.current = false;
      setSubmitting(null);
    }
  }, [copy, design.revision, design.reviewKey, extractCallFailure, isPending, canRetryExit, reviewId]);

  const callRequestChanges = useCallback(
    async () => {
      const feedback = buildStructuredFeedback();
      if (!bridgeRef.current || submittingRef.current || !isPending || !feedback) return;
      submittingRef.current = true;
      setSubmitting("requestChanges");
      setErrorMessage(null);
      try {
        const params = { revision: design.revision, reviewKey: design.reviewKey, feedback, annotationCount };
        const res = await bridgeRef.current.call("requestChanges", params);
        if (lastRevisionRef.current !== reviewId) return;
        if (res.code === "params_too_large") {
          setErrorMessage(copy.feedbackTooLarge);
          return;
        }
        const failure = extractCallFailure(res);
        if (failure) {
          setErrorMessage(copy.actionFailed(failure));
          return;
        }
        bridgeRef.current?.close("changes_requested");
      } finally {
        submittingRef.current = false;
        setSubmitting(null);
      }
    },
    [annotationCount, buildStructuredFeedback, copy, design.revision, design.reviewKey, extractCallFailure, isPending, reviewId],
  );

  const callDismiss = useCallback(async () => {
    if (!bridgeRef.current || submittingRef.current || !isPending) return;
    submittingRef.current = true;
    setSubmitting("dismiss");
    setErrorMessage(null);
    try {
      const res = await bridgeRef.current.call("dismiss", { revision: design.revision, reviewKey: design.reviewKey });
      if (lastRevisionRef.current !== reviewId) return;
      const failure = extractCallFailure(res);
      if (failure) {
        setErrorMessage(copy.actionFailed(failure));
        return;
      }
      bridgeRef.current?.close("dismissed");
    } finally {
      submittingRef.current = false;
      setSubmitting(null);
    }
  }, [copy, design.revision, design.reviewKey, extractCallFailure, isPending, reviewId]);

  const handleSelectPage = useCallback((path: string, start = "") => {
    if (!path) return;
    setFrameStart(start);
    if (path === activePagePathRef.current) return;
    activePagePathRef.current = path;
    setActivePagePath(path);
    setSelectedAnnotationId(null);
    setShowGlobalComposer(false);
    setPreviewRegisterFailed(false);
    viewerRef.current?.clearAllHighlights?.();
  }, []);

  const handleOpenLink = useCallback(
    (href: string, frame?: { reload(search: string, hash: string): boolean }) => {
      const current = activePagePathRef.current;
      const target = href.startsWith("?") ? current : resolvePageHref(href, current);
      if (!target || !pages.some((page) => page.path === target)) return;
      const suffix = href.match(/[?#].*$/)?.[0] ?? "";
      if (target === current && frame) {
        const hashAt = suffix.indexOf("#");
        frame.reload(hashAt < 0 ? suffix : suffix.slice(0, hashAt), hashAt < 0 ? "" : suffix.slice(hashAt));
      } else handleSelectPage(target, suffix);
    },
    [handleSelectPage, pages],
  );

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
                  onClick={() => setAnnotateModeActive((value) => !value)}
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
                  {annotationCount > 0 ? (
                    <span
                      data-testid="annotations-count"
                      className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary/15 px-1 font-mono text-[10px] font-semibold tabular-nums text-primary"
                    >
                      {annotationCount}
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
          <div className="flex min-w-0 items-center gap-2">
            <AnnotationToolstrip
              inputMethod={inputMethod}
              onInputMethodChange={setInputMethod}
              mode={mode}
              onModeChange={setMode}
              compact={true}
              showHelpLink={false}
            />
            {pages.length > 1 ? (
              <select
                data-testid="page-switcher"
                aria-label={copy.pageSwitcherLabel}
                title={activePage?.path}
                value={activePage?.path ?? ""}
                onChange={(event) => handleSelectPage(event.target.value)}
                className="h-7 max-w-[220px] cursor-pointer rounded-md border border-border/60 bg-card px-2 text-xs text-foreground focus:border-primary focus:outline-none"
              >
                {pages.map((page) => (
                  <option key={page.path} value={page.path}>
                    {page.title || page.path}
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canRetryExit ? (
              <button type="button" data-testid="action-retry-exit" disabled={submitting !== null} onClick={() => void callApprove()} className={PRIMARY_BUTTON}>{copy.retryExit}</button>
            ) : isPending ? (
              <>
                <button
                  type="button"
                  data-testid="review-decision"
                  title={hasAnnotations ? copy.sendBackTooltip : copy.finishTooltip}
                  aria-describedby={hasUnaddedComment ? "draft-choice-hint" : undefined}
                  disabled={!canInteractActions}
                  onClick={hasAnnotations ? callRequestChanges : callApprove}
                  className={PRIMARY_BUTTON}
                >
                  {hasAnnotations ? <Send className="size-3.5" /> : <Check className="size-3.5" />}
                  <span>{hasAnnotations ? copy.sendBack : copy.finish}</span>
                </button>

                <button
                  type="button"
                  data-testid="action-dismiss"
                  title={copy.dismiss}
                  aria-label={copy.dismiss}
                  disabled={submitting !== null}
                  onClick={() => void callDismiss()}
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <X className="size-3.5" />
                  <span className="hidden sm:inline">{copy.dismiss}</span>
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

      {isPending && hasUnaddedComment ? (
        <p id="draft-choice-hint" className="shrink-0 border-b border-border/50 px-4 py-1.5 text-xs text-muted-foreground">
          {copy.unaddedCommentHint}
        </p>
      ) : null}

      {/* Error banner */}
      {errorMessage || drafts.problem ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/25 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          <span>{errorMessage || (drafts.problem && copy[drafts.problem])}</span>
          <button
            type="button"
            onClick={() => { if (errorMessage) setErrorMessage(null); else drafts.retry(); }}
            className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-destructive/15"
          >
            {errorMessage ? copy.dismissError : copy.retry}
          </button>
        </div>
      ) : null}

      {/* Main Content Stage + Right Annotations Panel */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-auto bg-surface-0">
          {connection !== "ready" || !hasPrototype ? (
            <div
              role="status"
              className="flex max-w-md flex-col items-center rounded-2xl border border-border/50 bg-card px-8 py-10 text-center shadow-sm"
              data-testid={connection === "ready" ? "design-empty-state" : `review-${connection}-state`}
            >
              <div className="mb-4 flex size-10 items-center justify-center rounded-xl border border-border/60 bg-muted/50 text-muted-foreground">
                <LayoutTemplate className="size-5" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">
                {connection === "ready" ? copy.waitingTitle : connection === "syncing" ? copy.reviewSyncing
                  : connection === "closed" ? copy.errDisconnected : copy.reviewSyncFailed}
              </h2>
              {connection !== "syncing" ? (
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  {connection === "ready" ? copy.waitingSubtitle : copy.reopenReview}
                </p>
              ) : null}
              {connection === "ready" || connection === "unavailable" ? (
                <button type="button" className={SECONDARY_BUTTON + " mt-3"} onClick={() => bridgeRef.current?.refreshState()}>
                  {copy.refreshReview}
                </button>
              ) : null}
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
              {previewRegisterFailed ? <button type="button" className={SECONDARY_BUTTON} onClick={() => setPreviewRegisterFailed(false)}>{copy.retry}</button> : null}
            </div>
          ) : pageError ? (
            <div
              className="flex max-w-md flex-col items-center rounded-2xl border border-warning/30 bg-card px-8 py-10 text-center shadow-sm"
              data-testid="page-error-state"
            >
              <div className="mb-4 flex size-10 items-center justify-center rounded-xl border border-warning/40 bg-warning/10 text-warning">
                <ShieldAlert className="size-5" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">{copy.pageLoadFailed}</h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{pageError}</p>
              <button type="button" className={SECONDARY_BUTTON} onClick={() => setLoadAttempt(n => n + 1)}>{copy.retry}</button>
            </div>
          ) : isPageLoading ? (
            <div
              className="flex items-center gap-2 text-xs text-muted-foreground"
              data-testid="page-loading-state"
            >
              <span>{copy.pageLoading}</span>
            </div>
          ) : isPreviewReady ? (
            <div
              className={`h-full w-full overflow-auto ${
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
                  rawHtml={pageHtml}
                  frameStart={frameStart}
                  pageNavigation={true}
                  bridgeScriptUrl={previewConfig.bridgeScriptUrl}
                  frameUrl={handleRegisterHtmlPreview}
                  onOpenLink={handleOpenLink}
                  annotations={annotations}
                  onAddAnnotation={handleAddAnnotation}
                  onSelectAnnotation={handleSelectAnnotation}
                  selectedAnnotationId={selectedAnnotationId}
                  mode={mode}
                  inputMethod={inputMethod}
                  annotateModeActive={annotateModeActive}
                  onAnnotateModeExit={() => setAnnotateModeActive(false)}
                  onAnnotateModeToggle={() => setAnnotateModeActive((value) => !value)}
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
              <span>{copy.pageLoading}</span>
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
                  {showGlobalComposer || !!globalCommentDraft ? (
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
