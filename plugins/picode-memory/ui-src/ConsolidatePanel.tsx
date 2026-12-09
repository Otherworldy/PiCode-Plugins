import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, X } from "lucide-react";
import { t, type Locale } from "./i18n.js";
import { BADGE, BTN_OUTLINE, BTN_PRIMARY } from "./ui.js";

interface Change {
  kind: "add" | "update" | "delete" | "archive";
  path: string;
  fileName: string;
  archivePath?: string;
  reason: "expired" | "idle" | "merge" | "reconcile";
}
export interface ConsolidationPreview {
  previewId: string | null;
  summary: { additions: number; updates: number; deletions: number; archives: number };
  changes: Change[];
  skipped: string[];
}
export interface FileOutcome { path: string; state: "original" | "target" | "conflict" | "unknown" }
export interface DetailPage { page: number; pages: number; before: string; after: string }
type LoadDetail = (id: string, index: number, page: number) => Promise<DetailPage>;

function Detail({ locale, id, index, load }: { locale: Locale; id: string; index: number; load: LoadDetail }) {
  const [page, setPage] = useState(0);
  const [data, setData] = useState<DetailPage | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    void load(id, index, page).then(d => { if (active) setData(d); }, e => { if (active) setError(String(e.message ?? e)); });
    return () => { active = false; };
  }, [id, index, page, load]);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p>{t(locale, "loading")}</p>;
  return <div className="border-t border-border p-2">
    <div className="grid gap-2 sm:grid-cols-2">
      {(["before", "after"] as const).map(k => <div key={k}>
        <small>{t(locale, k === "before" ? "beforeLabel" : "afterLabel")}</small>
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-ui-sm">{data[k]}</pre>
      </div>)}
    </div>
    {data.pages > 1 && <div className="flex items-center gap-2">
      <button className={BTN_OUTLINE} disabled={page === 0} onClick={() => setPage(page - 1)}>{t(locale, "previous")}</button>
      {page + 1} / {data.pages}
      <button className={BTN_OUTLINE} disabled={page + 1 === data.pages} onClick={() => setPage(page + 1)}>{t(locale, "next")}</button>
    </div>}
  </div>;
}

export function ConsolidatePanel({ locale, preview, busy, review, load, onConfirm, onDiscard, onCheck }: {
  locale: Locale; preview: ConsolidationPreview; busy: boolean; review: FileOutcome[] | null; load: LoadDetail;
  onConfirm: () => void; onDiscard: () => void; onCheck: () => void;
}) {
  const [open, setOpen] = useState(-1);
  const s = preview.summary;
  return <section className="mx-4 mt-3 rounded-xl border border-card-border bg-card p-4" data-testid="memory-consolidate-preview">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><strong>{t(locale, "previewTitle")}</strong> <small>{t(locale, "previewSummary", { add: s.additions, update: s.updates, del: s.deletions, archive: s.archives })}</small></div>
      <div className="flex items-center gap-1">
        <button disabled={busy} className={BTN_OUTLINE} onClick={onDiscard} data-testid="memory-consolidate-discard"><X />{t(locale, "discard")}</button>
        {review !== null && <button disabled={busy} className={BTN_OUTLINE} onClick={onCheck}>{t(locale, "refresh")}</button>}
        {preview.previewId && review === null && <button disabled={busy} className={BTN_PRIMARY} onClick={onConfirm} data-testid="memory-consolidate-confirm">
          <Check />{t(locale, busy ? "previewApplying" : "previewConfirmApply")}</button>}
      </div>
    </div>
    {review !== null && <div role="status" data-testid="memory-consolidate-conflict" className="mt-2 max-h-32 overflow-auto">
      <p>{t(locale, "review")}</p>{review.map(o => <div key={o.path}><code>{o.path}</code> — {t(locale, o.state)}</div>)}
    </div>}
    {preview.skipped.length > 0 && <p>{t(locale, "skipped")}: {preview.skipped.join(", ")}</p>}
    {!preview.changes.length && <p>{t(locale, "previewEmpty")}</p>}
    <ul className="mt-2 max-h-60 space-y-1 overflow-auto">{preview.changes.map((c, i) => <li key={c.path} className="rounded-lg border border-border" data-testid={`memory-consolidate-change-${c.fileName}`}>
      <button type="button" aria-expanded={open === i} onClick={() => setOpen(open === i ? -1 : i)} className="flex w-full items-center gap-2 px-2 py-1.5 text-left">
        {open === i ? <ChevronDown /> : <ChevronRight />}
        {t(locale, ({ add: "kindAdd", update: "kindUpdate", delete: "kindDelete", archive: "archive" } as const)[c.kind])}
        <code>{c.fileName}</code><span className={BADGE}>{t(locale, ({ expired: "reasonExpired", idle: "reasonIdle", merge: "reasonMerge", reconcile: "reasonReconcile" } as const)[c.reason])}</span>
      </button>
      {open === i && preview.previewId && <div>{c.archivePath && <code>{c.archivePath}</code>}<Detail locale={locale} id={preview.previewId} index={i} load={load} /></div>}
    </li>)}</ul>
  </section>;
}
