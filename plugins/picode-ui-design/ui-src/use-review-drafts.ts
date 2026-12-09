import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Annotation } from "@plannotator/ui/types";
import type { UiDesignReviewBridge } from "./bridge";

export interface PageDraft {
  annotations: Annotation[];
  globalComment: string;
  changeNote: string;
}
export const EMPTY_DRAFT: PageDraft = { annotations: [], globalComment: "", changeNote: "" };
type Drafts = Record<string, PageDraft>;
type SaveProblem = "draftSaveFailed" | "draftTooLarge" | "draftStorageFull";
const NO_PAGES: Drafts = {};

// Opaque-origin frames cannot use localStorage. Keep the session copy out of conversation history.
export function useReviewDrafts(
  bridgeRef: RefObject<UiDesignReviewBridge | null>, revision: number,
  reviewKey: string | undefined, pending: boolean,
) {
  const [pages, setPages] = useState<Drafts>({});
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const key = reviewKey ?? String(revision);
  const ready = pending && loadedKey === key;
  const [problem, setProblem] = useState<SaveProblem | "draftRestoreFailed" | null>(null);
  const current = useRef<Drafts>({});
  const saveRef = useRef<((path: string, immediate: boolean) => void) | null>(null);
  const retryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const bridge = bridgeRef.current;
    let live = true;
    current.current = {};
    setPages({});
    setLoadedKey(null);
    setProblem(null);
    if (!pending || !bridge) return;

    const identity = { revision, ...(reviewKey ? { reviewKey } : {}) };
    const dirty = new Set<string>();
    const failedPaths = new Map<string, SaveProblem>();
    const versions = new Map<string, number>();
    let loaded = false;
    let restoring = false;
    let timer: number | undefined;

    const flush = () => {
      window.clearTimeout(timer);
      for (const path of dirty) {
        const draft = current.current[path];
        const empty = !draft || (!draft.annotations.length && !draft.globalComment && !draft.changeNote);
        const params = { ...identity, path, draft: empty ? null : draft };
        const version = (versions.get(path) ?? 0) + 1;
        versions.set(path, version);
        const result = (issue: SaveProblem | null) => {
          if (!live || versions.get(path) !== version) return;
          if (issue) failedPaths.set(path, issue); else failedPaths.delete(path);
          setProblem(failedPaths.values().next().value ?? null);
        };
        void bridge.call("saveDraft", params).then(reply => {
          const data = reply.data as { ok?: boolean; code?: string } | undefined;
          if (reply.outcome === "ok" && data?.ok) result(null);
          else if (reply.code === "params_too_large") result("draftTooLarge");
          else if (data?.code === "draft_storage_full") result("draftStorageFull");
          else result("draftSaveFailed");
        }, () => result("draftSaveFailed"));
      }
      dirty.clear();
    };
    saveRef.current = (path, immediate) => {
      if (!loaded) return;
      dirty.add(path);
      window.clearTimeout(timer);
      if (immediate) flush(); else timer = window.setTimeout(flush, 180);
    };

    const restore = async () => {
      if (loaded || restoring) return;
      restoring = true;
      try {
        const reply = await bridge.call("getDrafts", identity);
        if (!live) return;
        const data = reply.data as { ok?: boolean; pages?: Drafts };
        if (reply.outcome !== "ok" || !data?.ok || !data.pages) throw new Error();
        loaded = true;
        current.current = data.pages;
        setPages(data.pages);
        setLoadedKey(key);
        setProblem(null);
      } catch {
        if (live) setProblem("draftRestoreFailed"); // Don't overwrite an unread draft with an empty one.
      } finally {
        restoring = false;
      }
    };
    retryRef.current = () => {
      if (!loaded) { void restore(); return; }
      for (const path of failedPaths.keys()) dirty.add(path);
      flush();
    };
    void restore();
    window.addEventListener("pagehide", flush);
    return () => {
      live = false;
      flush();
      saveRef.current = retryRef.current = null;
      window.removeEventListener("pagehide", flush);
    };
  }, [bridgeRef, revision, reviewKey, pending, key]);

  const update = useCallback((path: string, mutate: (draft: PageDraft) => PageDraft, immediate = false) => {
    if (!path || !saveRef.current) return;
    const next = { ...current.current, [path]: mutate(current.current[path] ?? EMPTY_DRAFT) };
    current.current = next;
    setPages(next);
    saveRef.current(path, immediate);
  }, []);
  return { pages: ready ? pages : NO_PAGES, ready, problem, update, retry: () => retryRef.current?.() };
}
