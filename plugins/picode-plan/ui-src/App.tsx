import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileDiff,
  FileText,
  ListTree,
  MessageSquare,
  Moon,
  Plus,
  Send,
  Square,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { ActionMenuDivider, ActionMenuItem } from "@plannotator/ui/components/ActionMenu";
import { AnnotationPanel } from "@plannotator/ui/components/AnnotationPanel";
import { AnnotationToolstrip } from "@plannotator/ui/components/AnnotationToolstrip";
import {
  DecisionControl,
  DecisionNoteField,
  type DecisionHandler,
} from "@plannotator/ui/components/DecisionControl";
import {
  ImageResolverContext,
  type ImageResolver,
} from "@plannotator/ui/components/ImageResolverContext";
import { OverlayScrollArea } from "@plannotator/ui/components/OverlayScrollArea";
import { StickyHeaderLane } from "@plannotator/ui/components/StickyHeaderLane";
import { TableOfContents } from "@plannotator/ui/components/TableOfContents";
import { ThemeProvider, useTheme } from "@plannotator/ui/components/ThemeProvider";
import { Tooltip, TooltipProvider } from "@plannotator/ui/components/Tooltip";
import { Viewer, type ViewerHandle } from "@plannotator/ui/components/Viewer";
import { PlanDiffViewer } from "@plannotator/ui/components/plan-diff/PlanDiffViewer";
import type { PlanDiffMode } from "@plannotator/ui/components/plan-diff/PlanDiffModeSwitcher";
import { ScrollViewportProvider } from "@plannotator/ui/hooks/useScrollViewport";
import {
  AnnotationType,
  type Annotation,
  type EditorMode,
  type InputMethod,
} from "@plannotator/ui/types";
import {
  buildDecisionSpec,
  type DecisionActionId,
} from "@plannotator/ui/utils/decisionSpec";
import {
  exportAnnotations,
  extractFrontmatter,
  parseMarkdownToBlocks,
} from "@plannotator/ui/utils/parser";
import { computePlanDiff } from "@plannotator/ui/utils/planDiffEngine";
import {
  connectPlanReviewBridge,
  type HostAppearance,
  type PlanReviewBridge,
  type PlanReviewState,
} from "./bridge";
import { detectLocale, getCopy, localizeDecisionSpec } from "./i18n";

const EMPTY_STATE: PlanReviewState = {
  status: "idle",
  revision: 0,
  title: "",
  markdown: "",
  previousMarkdown: "",
  steps: [],
};

const DOC_MAX_WIDTH = 832;

// Under PiCode's strict isolated-page CSP (`img-src 'self' data:`, `connect-src 'none'`),
// render non-data images as clean inert placeholders so nothing triggers CSP violations or 404s.
const resolveOfflineImage: ImageResolver = (src) =>
  /^data:image\//i.test(src.trim())
    ? { kind: "src", src }
    : { kind: "unavailable", title: src };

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

const PlanReviewWorkspace: React.FC = () => {
  const { resolvedMode, setMode: setThemeMode } = useTheme();
  const [plan, setPlan] = useState<PlanReviewState>(EMPTY_STATE);
  const [hostAppearance, setHostAppearance] = useState<HostAppearance | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [isTocOpen, setIsTocOpen] = useState(false);
  const [isAnnotationsOpen, setIsAnnotationsOpen] = useState(false);
  const [gridEnabled, setGridEnabled] = useState(true);
  const [isDiffView, setIsDiffView] = useState(false);
  const [diffMode, setDiffMode] = useState<PlanDiffMode>("clean");
  const [mode, setMode] = useState<EditorMode>("selection");
  const [inputMethod, setInputMethod] = useState<InputMethod>("drag");
  const [scrollViewport, setScrollViewport] = useState<HTMLElement | null>(null);
  const [showGlobalComposer, setShowGlobalComposer] = useState(false);
  const [globalCommentDraft, setGlobalCommentDraft] = useState("");
  const [decisionDrafts, setDecisionDrafts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<"approve" | "requestChanges" | "dismiss" | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const bridgeRef = useRef<PlanReviewBridge | null>(null);
  const viewerRef = useRef<ViewerHandle | null>(null);
  const lastPlanKeyRef = useRef<string>("0");
  const userOverrodeThemeRef = useRef<boolean>(false);
  const submittingRef = useRef<boolean>(false);

  const isWideToc = useMediaQuery("(min-width: 1024px)");
  const isWideAnnotations = useMediaQuery("(min-width: 1100px)");
  const isFullActionsLabel = useMediaQuery("(min-width: 780px)");
  const isShortActionsLabel = useMediaQuery("(min-width: 580px)");
  const actionsLabelMode = isFullActionsLabel
    ? "full"
    : isShortActionsLabel
      ? "short"
      : "icon";

  const locale = useMemo(
    () => detectLocale(hostAppearance?.locale || plan.locale),
    [hostAppearance?.locale, plan.locale],
  );
  const copy = useMemo(() => getCopy(locale), [locale]);
  const isDark = resolvedMode === "dark";

  // Keep `<html class="dark">` and `lang` in sync with @plannotator/ui's ThemeProvider
  // (.theme-plannotator / .light) so both Plannotator tokens and dark-class consumers align.
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", isDark);
    root.lang = locale;
  }, [isDark, locale]);

  useEffect(() => {
    const bridge = connectPlanReviewBridge({
      onState: (next) => {
        setPlan(next);
        setErrorMessage(null);
        const planKey = next.planId || String(next.revision);
        if (planKey !== lastPlanKeyRef.current) {
          lastPlanKeyRef.current = planKey;
          setAnnotations([]);
          setSelectedAnnotationId(null);
          setActiveHeadingId(null);
          setIsDiffView(false);
          setShowGlobalComposer(false);
          setGlobalCommentDraft("");
          setDecisionDrafts({});
          viewerRef.current?.clearAllHighlights?.();
        }
      },
      onAppearance: (appearance) => {
        setHostAppearance(appearance);
        if (!userOverrodeThemeRef.current) {
          setThemeMode(appearance.theme);
        }
      },
    });
    bridgeRef.current = bridge;
    return () => {
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, [setThemeMode]);

  const parsedDoc = useMemo(() => {
    if (!plan.markdown.trim()) {
      return { blocks: [], frontmatter: null };
    }
    const { frontmatter, content } = extractFrontmatter(plan.markdown);
    return {
      blocks: parseMarkdownToBlocks(content),
      frontmatter,
    };
  }, [plan.markdown]);

  const headings = useMemo(
    () => parsedDoc.blocks.filter((b) => b.type === "heading" && (b.level ?? 1) <= 3),
    [parsedDoc.blocks],
  );
  const hasHeadings = headings.length > 0;

  const hasPlan = plan.markdown.trim().length > 0;
  const hasPreviousVersion =
    hasPlan && plan.revision >= 2 && Boolean(plan.previousMarkdown?.trim());

  const planDiff = useMemo(() => {
    if (!hasPreviousVersion || !plan.previousMarkdown) return null;
    return computePlanDiff(plan.previousMarkdown, plan.markdown);
  }, [hasPreviousVersion, plan.markdown, plan.previousMarkdown]);

  const isPending = hasPlan && plan.status === "pending" && plan.revision > 0;
  const canEditAnnotations =
    hasPlan &&
    plan.revision > 0 &&
    (plan.status === "pending" || plan.status === "dismissed") &&
    submitting === null;

  // Track active heading in scroll viewport for TOC highlight
  useEffect(() => {
    if (!scrollViewport || !hasHeadings || isDiffView) return;
    const handleScroll = () => {
      const containerTop = scrollViewport.getBoundingClientRect().top;
      let currentId: string | null = headings[0]?.id ?? null;
      for (const h of headings) {
        const el = scrollViewport.querySelector(`[data-block-id="${h.id}"]`);
        if (!el) continue;
        const offset = el.getBoundingClientRect().top - containerTop;
        if (offset <= 110) {
          currentId = h.id;
        } else {
          break;
        }
      }
      setActiveHeadingId((prev) => (prev === currentId ? prev : currentId));
    };
    handleScroll();
    scrollViewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => scrollViewport.removeEventListener("scroll", handleScroll);
  }, [headings, hasHeadings, isDiffView, scrollViewport]);

  const handleToggleTheme = useCallback(() => {
    userOverrodeThemeRef.current = true;
    setThemeMode(isDark ? "light" : "dark");
  }, [isDark, setThemeMode]);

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

  const handleSelectAnnotation = useCallback(
    (id: string | null) => {
      setSelectedAnnotationId(id);
      if (!id || !scrollViewport) return;
      const mark = scrollViewport.querySelector<HTMLElement>(
        `[data-bind-id="${CSS.escape(id)}"], [data-annotation-id="${CSS.escape(id)}"]`,
      );
      if (mark) {
        mark.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      const ann = annotations.find((item) => item.id === id);
      if (ann?.blockId) {
        const blockEl = scrollViewport.querySelector<HTMLElement>(
          `[data-block-id="${CSS.escape(ann.blockId)}"]`,
        );
        blockEl?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    },
    [annotations, scrollViewport],
  );

  const handleAddGlobalComment = useCallback(() => {
    const trimmed = globalCommentDraft.trim();
    if (!trimmed) return;
    const ann: Annotation = {
      id: createAnnotationId(),
      blockId: parsedDoc.blocks[0]?.id ?? "global",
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
  }, [globalCommentDraft, handleAddAnnotation, parsedDoc.blocks]);

  const exportCurrentAnnotations = useCallback(() => {
    if (annotations.length === 0) return "";
    return exportAnnotations(parsedDoc.blocks, annotations).trim();
  }, [annotations, parsedDoc.blocks]);

  const combineFeedbackWithNote = useCallback(
    (note?: string) => {
      const parts: string[] = [];
      const exported = exportCurrentAnnotations();
      if (exported) parts.push(exported);
      const trimmed = (note ?? "").trim();
      if (trimmed) {
        parts.push(exported ? `${copy.userNotesHeading}\n\n${trimmed}` : trimmed);
      }
      return parts.join("\n\n").trim();
    },
    [copy.userNotesHeading, exportCurrentAnnotations],
  );

  const extractCallFailure = useCallback(
    (res: { outcome?: string; message?: string; code?: string; data?: unknown }) => {
      if (res.outcome && res.outcome !== "ok") {
        return res.message || res.code || "unknown error";
      }
      if (res.data && typeof res.data === "object" && !Array.isArray(res.data)) {
        const data = res.data as { ok?: boolean; error?: string; alreadySettled?: boolean; status?: string };
        if (data.ok === false) {
          return data.error || (data.alreadySettled ? `already ${data.status ?? "settled"}` : "rejected");
        }
      }
      return null;
    },
    [],
  );

  const callApprove = useCallback(
    async (notes?: string) => {
      if (!bridgeRef.current || submittingRef.current || !isPending) return;
      submittingRef.current = true;
      setSubmitting("approve");
      setErrorMessage(null);
      try {
        const trimmed = (notes ?? "").trim();
        const res = await bridgeRef.current.call(
          "approve",
          trimmed
            ? { planId: plan.planId, revision: plan.revision, notes: trimmed }
            : { planId: plan.planId, revision: plan.revision },
        );
        const failure = extractCallFailure(res);
        if (failure) {
          setErrorMessage(copy.actionFailed(failure));
          return;
        }
        setAnnotations([]);
        setSelectedAnnotationId(null);
        setDecisionDrafts({});
        viewerRef.current?.clearAllHighlights?.();
        bridgeRef.current.close("approved");
      } finally {
        submittingRef.current = false;
        setSubmitting(null);
      }
    },
    [copy, extractCallFailure, isPending, plan.planId, plan.revision],
  );

  const callRequestChanges = useCallback(
    async (feedbackMarkdown: string, annotationCount: number) => {
      const cleaned = feedbackMarkdown.trim();
      if (!bridgeRef.current || submittingRef.current || !canEditAnnotations || !cleaned) return;
      submittingRef.current = true;
      setSubmitting("requestChanges");
      setErrorMessage(null);
      try {
        const res = await bridgeRef.current.call("requestChanges", {
          planId: plan.planId,
          revision: plan.revision,
          feedbackMarkdown: cleaned,
          annotationCount,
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
        setDecisionDrafts({});
        viewerRef.current?.clearAllHighlights?.();
        bridgeRef.current.close("changes_requested");
      } finally {
        submittingRef.current = false;
        setSubmitting(null);
      }
    },
    [canEditAnnotations, copy, extractCallFailure, plan.planId, plan.revision],
  );

  const callDismiss = useCallback(async () => {
    if (!bridgeRef.current || submittingRef.current || !isPending) return;
    submittingRef.current = true;
    setSubmitting("dismiss");
    setErrorMessage(null);
    try {
      const res = await bridgeRef.current.call("dismiss", {
        planId: plan.planId,
        revision: plan.revision,
      });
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
  }, [copy, extractCallFailure, isPending, plan.planId, plan.revision]);

  const decisionSpec = useMemo(() => {
    const raw = buildDecisionSpec({
      app: "plan",
      gate: true,
      count: annotations.length,
      hasFeedback: annotations.length > 0,
      approvalNotesSupported: true,
      plan: {
        answers: 0,
        directEdits: false,
        answersOnly: false,
        agentName: "PiCode",
      },
    });
    return localizeDecisionSpec(raw, locale, annotations.length);
  }, [annotations.length, locale]);

  const decisionHandlers = useMemo<Record<DecisionActionId, DecisionHandler>>(
    () => ({
      primary: () => {
        if (annotations.length === 0) {
          void callApprove();
        } else {
          void callRequestChanges(exportCurrentAnnotations(), annotations.length);
        }
      },
      "note-with-approval": (note) => {
        void callApprove(note);
      },
      "request-changes": (note) => {
        if (note && note.trim()) {
          void callRequestChanges(note.trim(), 0);
        }
      },
      "note-with-feedback": (note) => {
        const combined = combineFeedbackWithNote(note);
        if (combined) {
          void callRequestChanges(combined, annotations.length);
        }
      },
      "approve-with-notes": () => {
        void callApprove(exportCurrentAnnotations());
      },
      "discard-and-finish": () => {
        void callApprove();
      },
    }),
    [
      annotations.length,
      callApprove,
      callRequestChanges,
      combineFeedbackWithNote,
      exportCurrentAnnotations,
    ],
  );

  const handleNavigateAnchor = useCallback((hash: string) => {
    viewerRef.current?.scrollToAnchor?.(hash);
  }, []);

  const settledStatusBadge = useMemo(() => {
    if (!hasPlan || plan.status === "pending" || plan.status === "idle") return null;
    if (plan.status === "approved") {
      return {
        label: copy.statusApproved,
        cls: "border-success/30 bg-success/12 text-success",
        icon: <Check className="size-3" />,
      };
    }
    if (plan.status === "changes_requested") {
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
  }, [copy, hasPlan, plan.status]);

  const rootBgClass = gridEnabled || isDiffView ? "bg-background" : "bg-card";

  return (
    <div
      className={`flex h-screen w-full flex-col overflow-hidden ${rootBgClass} text-foreground`}
      data-status={plan.status}
      data-pn-browser-canvas={gridEnabled || isDiffView ? "background" : "card"}
    >
      {/* Authentic Plannotator Single-Row Sticky Header */}
      <header className="sticky top-0 z-[65] flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-card/50 px-3 backdrop-blur-xl md:px-4">
        {/* Left: TOC toggle, title, revision pill, diff toggle */}
        <div className="flex min-w-0 items-center gap-2">
          {hasPlan && hasHeadings && !isDiffView ? (
            <Tooltip content={copy.toggleToc} side="bottom">
              <button
                type="button"
                aria-label={copy.toggleToc}
                aria-pressed={isTocOpen}
                data-testid="toc-toggle"
                onClick={() => setIsTocOpen((open) => !open)}
                className={`inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors ${
                  isTocOpen
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                <ListTree className="size-4" />
              </button>
            </Tooltip>
          ) : null}

          <h1
            className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground"
            title={plan.title || copy.panelTitle}
          >
            {plan.title || copy.panelTitle}
          </h1>

          {plan.revision > 0 ? (
            <span className="shrink-0 rounded-full border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-muted-foreground">
              {copy.revisionTag(plan.revision)}
            </span>
          ) : null}

          {hasPreviousVersion && planDiff ? (
            <Tooltip content={copy.diffTooltip} side="bottom">
              <button
                type="button"
                data-testid="diff-toggle"
                aria-pressed={isDiffView}
                onClick={() => setIsDiffView((v) => !v)}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors ${
                  isDiffView
                    ? "border-primary/40 bg-primary/12 text-primary"
                    : "border-border/60 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <FileDiff className="size-3.5" />
                <span className="hidden sm:inline">
                  {isDiffView ? copy.exitDiffLabel : copy.diffLabel}
                </span>
                <span className="hidden font-mono text-[10px] tabular-nums md:inline">
                  <span className="text-success">+{planDiff.stats.additions}</span>
                  <span className="mx-0.5 text-muted-foreground/50">/</span>
                  <span className="text-destructive">-{planDiff.stats.deletions}</span>
                </span>
              </button>
            </Tooltip>
          ) : null}
        </div>

        {/* Right: DecisionControl or status pill | Annotations, Paper/Clean, Theme */}
        <div className="flex shrink-0 items-center gap-1">
          {isPending ? (
            <DecisionControl
              spec={decisionSpec}
              handlers={decisionHandlers}
              busy={submitting !== null}
              isLoading={submitting !== null}
              labelBreakpoint="md"
              drafts={decisionDrafts}
              onDraftsChange={setDecisionDrafts}
              menuFooter={({ closeMenu }) => (
                <>
                  <ActionMenuDivider />
                  <ActionMenuItem
                    role="menuitem"
                    icon={<X className="size-3.5" />}
                    label={copy.dismissLabel}
                    subtitle={copy.dismissSubtitle}
                    onClick={() => {
                      closeMenu();
                      void callDismiss();
                    }}
                  />
                </>
              )}
            />
          ) : settledStatusBadge ? (
            <div className="flex items-center gap-1.5">
              {plan.status === "dismissed" && annotations.length > 0 ? (
                <Tooltip content={copy.sendFeedbackButton} side="bottom">
                  <button
                    type="button"
                    aria-label={copy.sendFeedbackButton}
                    disabled={submitting !== null}
                    onClick={() =>
                      void callRequestChanges(exportCurrentAnnotations(), annotations.length)
                    }
                    className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <Send className="size-3.5" />
                    <span className="hidden sm:inline">{copy.sendFeedbackButton}</span>
                  </button>
                </Tooltip>
              ) : null}
              <span
                data-testid="plan-status-pill"
                className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium ${settledStatusBadge.cls}`}
              >
                {settledStatusBadge.icon}
                <span>{settledStatusBadge.label}</span>
              </span>
            </div>
          ) : null}

          {hasPlan ? <div className="mx-1 h-5 w-px bg-border/50" aria-hidden="true" /> : null}

          {hasPlan ? (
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
          ) : null}

          {hasPlan && !isDiffView ? (
            <Tooltip content={copy.paperModeTooltip(gridEnabled)} side="bottom">
              <button
                type="button"
                aria-label={copy.togglePaperMode}
                aria-pressed={gridEnabled}
                data-testid="paper-mode-toggle"
                onClick={() => setGridEnabled((v) => !v)}
                className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors ${
                  gridEnabled
                    ? "bg-muted/70 text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                {gridEnabled ? <FileText className="size-3.5" /> : <Square className="size-3.5" />}
              </button>
            </Tooltip>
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

      {/* Error banner (shown only on transient call error) */}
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

      {/* Authentic Plannotator 3-Pane Responsive Body */}
      <ScrollViewportProvider viewport={scrollViewport}>
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Left TOC Rail (docked >= 1024px, slide-over drawer < 1024px) */}
          {hasPlan && !isDiffView && hasHeadings && isTocOpen ? (
            <>
              {!isWideToc ? (
                <div
                  className="fixed inset-0 top-12 z-[61] bg-background/60 backdrop-blur-[2px]"
                  onClick={() => setIsTocOpen(false)}
                />
              ) : null}
              <aside
                aria-label={copy.tocTitle}
                data-testid="toc-sidebar"
                className={
                  isWideToc
                    ? "flex w-56 shrink-0 flex-col border-r border-border/50 bg-card"
                    : "fixed top-12 bottom-0 left-0 z-[62] flex w-64 max-w-[82vw] flex-col border-r border-border/50 bg-card shadow-2xl"
                }
              >
                <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/50 px-3">
                  <h2 className="text-xs font-medium text-foreground">{copy.tocTitle}</h2>
                  <button
                    type="button"
                    aria-label={copy.closePanel}
                    onClick={() => setIsTocOpen(false)}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                <OverlayScrollArea className="min-h-0 flex-1">
                  <TableOfContents
                    blocks={parsedDoc.blocks}
                    annotations={annotations}
                    activeId={activeHeadingId}
                    onNavigate={(id) => {
                      setActiveHeadingId(id);
                      if (!isWideToc) setIsTocOpen(false);
                    }}
                    className=""
                  />
                </OverlayScrollArea>
              </aside>
            </>
          ) : null}

          {/* Center Document Viewport */}
          <OverlayScrollArea
            element="main"
            className="relative min-w-0 flex-1"
            onViewportReady={setScrollViewport}
          >
            {!hasPlan ? (
              <div
                className="flex min-h-full flex-col items-center justify-center px-6 py-16 text-center"
                data-testid="plan-empty-state"
              >
                <div className="flex max-w-md flex-col items-center rounded-2xl border border-border/50 bg-card px-8 py-10 shadow-sm">
                  <div className="mb-4 flex size-10 items-center justify-center rounded-xl border border-border/60 bg-muted/50 text-muted-foreground">
                    <FileText className="size-5" />
                  </div>
                  <h2 className="text-sm font-semibold text-foreground">{copy.waitingTitle}</h2>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    {copy.waitingSubtitle}
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex min-h-full flex-col items-center px-3 py-4 md:px-8 md:py-7">
                {isDiffView && planDiff ? (
                  <PlanDiffViewer
                    diffBlocks={planDiff.blocks}
                    diffStats={planDiff.stats}
                    diffMode={diffMode}
                    onDiffModeChange={setDiffMode}
                    onPlanDiffToggle={() => setIsDiffView(false)}
                    baseVersionLabel={`v${Math.max(1, plan.revision - 1)}`}
                    maxWidth={DOC_MAX_WIDTH}
                    annotations={annotations}
                    onAddAnnotation={canEditAnnotations ? handleAddAnnotation : undefined}
                    onSelectAnnotation={handleSelectAnnotation}
                    selectedAnnotationId={selectedAnnotationId}
                    mode={mode}
                  />
                ) : (
                  <>
                    <StickyHeaderLane
                      inputMethod={inputMethod}
                      onInputMethodChange={setInputMethod}
                      mode={mode}
                      onModeChange={setMode}
                      maxWidth={DOC_MAX_WIDTH}
                      hasPreviousVersion={hasPreviousVersion}
                      planDiffStats={planDiff?.stats ?? null}
                      isPlanDiffActive={false}
                      onPlanDiffToggle={() => setIsDiffView(true)}
                      remountToken={`plan-${plan.planId || plan.revision}-${gridEnabled ? "grid" : "clean"}`}
                    />

                    <div className="mb-3 flex w-full max-w-[832px] items-center justify-start">
                      <AnnotationToolstrip
                        inputMethod={inputMethod}
                        onInputMethodChange={setInputMethod}
                        mode={mode}
                        onModeChange={setMode}
                        showHelpLink={false}
                      />
                    </div>

                    <Viewer
                      ref={viewerRef}
                      blocks={parsedDoc.blocks}
                      markdown={plan.markdown}
                      frontmatter={parsedDoc.frontmatter}
                      annotations={annotations}
                      onAddAnnotation={handleAddAnnotation}
                      onDeleteAnnotation={handleDeleteAnnotation}
                      onEditAnnotation={handleEditAnnotation}
                      onSelectAnnotation={handleSelectAnnotation}
                      selectedAnnotationId={selectedAnnotationId}
                      mode={mode}
                      inputMethod={inputMethod}
                      maxWidth={DOC_MAX_WIDTH}
                      gridEnabled={gridEnabled}
                      stickyActions={true}
                      taterMode={false}
                      disableCodePathValidation={true}
                      readOnly={!canEditAnnotations}
                      actionsLabelMode={actionsLabelMode}
                      hasPreviousVersion={hasPreviousVersion}
                      planDiffStats={planDiff?.stats ?? null}
                      isPlanDiffActive={false}
                      onPlanDiffToggle={() => setIsDiffView(true)}
                    />
                  </>
                )}
              </div>
            )}
          </OverlayScrollArea>

          {/* Right Annotations Sidebar (docked >= 1100px, overlay drawer < 1100px) */}
          {hasPlan && isAnnotationsOpen ? (
            <>
              {!isWideAnnotations ? (
                <div
                  className="fixed inset-0 top-12 z-[61] bg-background/60 backdrop-blur-[2px]"
                  onClick={() => setIsAnnotationsOpen(false)}
                />
              ) : null}
              <aside
                aria-label={copy.annotationsTitle}
                data-testid="annotations-sidebar"
                className={
                  isWideAnnotations
                    ? "flex w-72 shrink-0 flex-col border-l border-border/50 bg-card"
                    : "fixed top-12 bottom-0 right-0 z-[62] flex w-full max-w-xs flex-col border-l border-border/50 bg-card shadow-2xl"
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
                    {canEditAnnotations && annotations.length > 0 ? (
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

                {canEditAnnotations ? (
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
                  blocks={parsedDoc.blocks}
                  onSelect={(id) => handleSelectAnnotation(id)}
                  onDelete={handleDeleteAnnotation}
                  onEdit={canEditAnnotations ? handleEditAnnotation : undefined}
                  selectedId={selectedAnnotationId}
                  sharingEnabled={false}
                  readOnly={!canEditAnnotations}
                  emptyHint={copy.emptyAnnotationsHint}
                  onNavigateAnchor={handleNavigateAnchor}
                />
              </aside>
            </>
          ) : null}
        </div>
      </ScrollViewportProvider>
    </div>
  );
};

export const App: React.FC = () => {
  const [initialTheme] = useState<"light" | "dark">(getInitialThemeMode);
  return (
    <ThemeProvider defaultTheme={initialTheme} defaultColorTheme="plannotator">
      <TooltipProvider>
        <ImageResolverContext.Provider value={resolveOfflineImage}>
          <PlanReviewWorkspace />
        </ImageResolverContext.Provider>
      </TooltipProvider>
    </ThemeProvider>
  );
};
