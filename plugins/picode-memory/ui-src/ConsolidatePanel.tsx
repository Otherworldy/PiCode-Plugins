import { useState } from "react";
import { Check, ChevronDown, ChevronRight, X } from "lucide-react";
import { t, type Locale } from "./i18n.js";
import { BADGE, BTN_OUTLINE, BTN_PRIMARY } from "./ui.js";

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
      className="mx-4 mt-3 rounded-xl border border-card-border bg-card p-4"
      data-testid="memory-consolidate-preview"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="text-ui-base font-semibold text-foreground">
            {t(locale, "previewTitle")}
          </span>
          <span className="text-ui-sm text-foreground-subtle">
            {t(locale, "previewSummary", {
              add: preview.summary.additions,
              update: preview.summary.updates,
              del: preview.summary.deletions,
            })}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={applying}
            onClick={onDiscard}
            data-testid="memory-consolidate-discard"
            className={BTN_OUTLINE}
          >
            <X />
            {t(locale, "discard")}
          </button>
          {hasChanges && !conflictMessage ? (
            <button
              type="button"
              disabled={applying}
              onClick={onConfirm}
              data-testid="memory-consolidate-confirm"
              className={BTN_PRIMARY}
            >
              <Check />
              {applying ? t(locale, "previewApplying") : t(locale, "previewConfirmApply")}
            </button>
          ) : null}
        </div>
      </div>

      {conflictMessage ? (
        <div
          role="alert"
          data-testid="memory-consolidate-conflict"
          className="mt-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
        >
          {conflictMessage}
        </div>
      ) : null}

      {!hasChanges ? (
        <p className="mt-2 text-ui-sm text-foreground-subtle">{t(locale, "previewEmpty")}</p>
      ) : (
        <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto">
          {preview.changes.map((c) => {
            const isOpen = Boolean(expanded[c.path]);
            const kindTone =
              c.kind === "add"
                ? "text-success"
                : c.kind === "delete"
                  ? "text-destructive"
                  : "text-warning";
            return (
              <li
                key={c.path}
                className="rounded-lg border border-border bg-background text-ui-base"
                data-testid={`memory-consolidate-change-${c.fileName}`}
              >
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => ({ ...prev, [c.path]: !prev[c.path] }))}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {isOpen ? (
                      <ChevronDown className="size-3.5 shrink-0 text-foreground-subtle" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-foreground-subtle" />
                    )}
                    <span className={`font-mono text-ui-xs font-semibold ${kindTone}`}>
                      {t(locale, c.kind === "add" ? "kindAdd" : c.kind === "delete" ? "kindDelete" : "kindUpdate")}
                    </span>
                    <span className="truncate font-mono text-ui-sm text-foreground">{c.fileName}</span>
                  </span>
                  <span className={`${BADGE} shrink-0`}>{reasonLabel(c.reason)}</span>
                </button>
                {isOpen ? (
                  <div className="grid gap-2 border-t border-border p-2 sm:grid-cols-2">
                    {c.before ? (
                      <div>
                        <div className="mb-1 text-ui-xs text-foreground-subtlest">
                          {t(locale, "beforeLabel")}
                        </div>
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono text-ui-sm leading-relaxed">
                          {c.before}
                        </pre>
                      </div>
                    ) : null}
                    {c.after ? (
                      <div>
                        <div className="mb-1 text-ui-xs text-foreground-subtlest">
                          {t(locale, "afterLabel")}
                        </div>
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono text-ui-sm leading-relaxed">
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
