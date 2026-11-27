import { useState } from "react";
import { Check, ChevronDown, ChevronRight, X } from "lucide-react";
import { t, type Locale } from "./i18n.js";

export interface ConsolidationChange {
  kind: "add" | "update" | "delete";
  path: string;
  fileName: string;
  reason: "expired" | "idle" | "merge" | "reconcile";
  before: string;
  after: string;
  op: Record<string, unknown>;
}

export interface ConsolidationPreview {
  summary: { additions: number; updates: number; deletions: number };
  changes: ConsolidationChange[];
  ops: Array<Record<string, unknown>>;
  generatedAt: number;
}

export function ConsolidatePanel({
  locale,
  preview,
  applying,
  conflictMessage,
  onConfirm,
  onDiscard,
}: {
  locale: Locale;
  preview: ConsolidationPreview;
  applying: boolean;
  conflictMessage: string | null;
  onConfirm: () => void;
  onDiscard: () => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const hasChanges = preview.changes.length > 0;

  const reasonLabel = (reason: ConsolidationChange["reason"]) => {
    switch (reason) {
      case "expired":
        return t(locale, "reasonExpired");
      case "idle":
        return t(locale, "reasonIdle");
      case "reconcile":
        return t(locale, "reasonReconcile");
      default:
        return t(locale, "reasonMerge");
    }
  };

  return (
    <section
      className="mx-3 mt-2 rounded-lg border bg-[var(--surface)] p-3"
      data-testid="memory-consolidate-preview"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--fg)]">{t(locale, "previewTitle")}</span>
          <span className="text-xs text-[var(--fg-subtle)]">
            {t(locale, "previewSummary", {
              add: preview.summary.additions,
              update: preview.summary.updates,
              del: preview.summary.deletions,
            })}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={applying}
            onClick={onDiscard}
            data-testid="memory-consolidate-discard"
            className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs text-[var(--fg-subtle)] hover:bg-[var(--surface-hover)]"
          >
            <X className="h-3.5 w-3.5" />
            {t(locale, "discard")}
          </button>
          {hasChanges && !conflictMessage ? (
            <button
              type="button"
              disabled={applying}
              onClick={onConfirm}
              data-testid="memory-consolidate-confirm"
              className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)] disabled:opacity-60"
            >
              <Check className="h-3.5 w-3.5" />
              {applying ? t(locale, "previewApplying") : t(locale, "previewConfirmApply")}
            </button>
          ) : null}
        </div>
      </div>

      {conflictMessage ? (
        <div
          role="alert"
          data-testid="memory-consolidate-conflict"
          className="mt-2 rounded border border-[var(--danger)] px-2.5 py-1.5 text-xs text-[var(--danger)]"
        >
          {conflictMessage}
        </div>
      ) : null}

      {!hasChanges ? (
        <p className="mt-2 text-xs text-[var(--fg-subtle)]">{t(locale, "previewEmpty")}</p>
      ) : (
        <ul className="mt-2 max-h-60 space-y-1.5 overflow-y-auto">
          {preview.changes.map((c) => {
            const isOpen = Boolean(expanded[c.path]);
            const kindTone =
              c.kind === "add"
                ? "text-[var(--success)]"
                : c.kind === "delete"
                  ? "text-[var(--danger)]"
                  : "text-[var(--warning)]";
            return (
              <li
                key={c.path}
                className="rounded border bg-[var(--bg)] text-xs"
                data-testid={`memory-consolidate-change-${c.fileName}`}
              >
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => ({ ...prev, [c.path]: !prev[c.path] }))}
                  className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                    <span className={`font-mono text-[11px] font-semibold ${kindTone}`}>
                      {t(locale, c.kind === "add" ? "kindAdd" : c.kind === "delete" ? "kindDelete" : "kindUpdate")}
                    </span>
                    <span className="truncate font-mono text-[var(--fg)]">{c.fileName}</span>
                  </span>
                  <span className="shrink-0 rounded border px-1.5 py-0.5 text-[11px] text-[var(--fg-subtle)]">
                    {reasonLabel(c.reason)}
                  </span>
                </button>
                {isOpen ? (
                  <div className="grid gap-2 border-t p-2 sm:grid-cols-2">
                    {c.before ? (
                      <div>
                        <div className="mb-1 text-[11px] text-[var(--fg-muted)]">{t(locale, "beforeLabel")}</div>
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-[var(--surface)] p-1.5 font-mono text-[11px]">
                          {c.before}
                        </pre>
                      </div>
                    ) : null}
                    {c.after ? (
                      <div>
                        <div className="mb-1 text-[11px] text-[var(--fg-muted)]">{t(locale, "afterLabel")}</div>
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-[var(--surface)] p-1.5 font-mono text-[11px]">
                          {c.after}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
