"use client";

import { useEffect, useState } from "react";
import type { ProjectMarket } from "../../src/features/projects/project.types";
import { apiRequest } from "../../src/lib/api";
import { countryName, countryOptions, languageName, languageOptions } from "../../src/lib/market-options";
import { countrySurveyError } from "../../worker/domain/survey-url";

const blankMarket = (): ProjectMarket => ({ countryCode: "", languageCode: "en", targetQuota: 100, expectedLoiMinutes: 10, expectedIr: 40, surveyUrl: "" });

export function ProjectMarketsEditor({ projectId, configured, token, canOperate, refreshKey, onSaved }: {
  projectId: string; configured: boolean; token?: string; canOperate: boolean; refreshKey?: number; onSaved: (markets: ProjectMarket[]) => void;
}) {
  const [markets, setMarkets] = useState<ProjectMarket[]>([]);
  const [draft, setDraft] = useState<ProjectMarket[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const rows = draft ?? markets;
  useEffect(() => {
    if (configured && !token) return;
    const controller = new AbortController();
    const headers = token ? { authorization: `Bearer ${token}` } : undefined;
    void apiRequest<{ data: ProjectMarket[] }>(`/api/projects/${encodeURIComponent(projectId)}/markets`, { headers, signal: controller.signal })
      .then((response) => { if (!controller.signal.aborted) setMarkets(response.data); })
      .catch(() => { if (!controller.signal.aborted) setMessage("Market configuration could not be loaded."); });
    return () => controller.abort();
  }, [configured, projectId, token, refreshKey]);

  function change(index: number, patch: Partial<ProjectMarket>) {
    setDraft((current) => current?.map((market, position) => position === index ? { ...market, ...patch } : market) ?? null);
  }

  async function save() {
    if (!draft) return;
    const normalized = draft.map((market) => ({ ...market, surveyUrl: market.surveyUrl?.trim() ?? "" }));
    const error = countrySurveyError(normalized, undefined, markets.some((market) => Boolean(market.surveyUrl)));
    if (error) { setMessage(error); return; }
    setBusy(true);
    setMessage("");
    try {
      const response = await apiRequest<{ data: ProjectMarket[] }>(`/api/projects/${encodeURIComponent(projectId)}/markets`, {
        method: "PUT", headers: token ? { authorization: `Bearer ${token}` } : undefined, body: JSON.stringify({ markets: normalized }),
      });
      setMarkets(response.data);
      setDraft(null);
      onSaved(response.data);
      setMessage("Country links and complete quotas saved.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Markets could not be saved.");
    } finally { setBusy(false); }
  }

  const total = rows.reduce((count, market) => count + market.targetQuota, 0);
  const completed = markets.reduce((count, market) => count + (market.completes ?? 0), 0);
  return <section className="panel" style={{ marginTop: 16 }}>
    <div className="panel-head">
      <div><h2 className="panel-title">Markets and quotas</h2><span className="panel-note">{completed.toLocaleString()} of {total.toLocaleString()} completes across configured countries</span></div>
      {canOperate ? <button className="button small ghost" disabled={busy} type="button" onClick={() => { setDraft(draft ? null : markets); setMessage(""); }}>{draft ? "Cancel" : "Edit markets"}</button> : null}
    </div>
    {message ? <div className="form-error data-error" role="status">{message}</div> : null}
    <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="table-wrap"><table className="data-table" style={{ minWidth: 1000 }}>
        <thead><tr><th>Country</th><th>Project ID</th><th>Language</th><th>Client survey link</th><th>Target completes</th><th>Valid completes</th><th>Reserved</th><th>Available</th><th>Expected LOI</th><th>Expected IR</th>{draft ? <th>Action</th> : null}</tr></thead>
        <tbody>{rows.map((market, index) => {
          const previous = markets.find((item) => item.countryCode === market.countryCode && item.languageCode === market.languageCode);
          const completes = previous?.completes ?? 0;
          const reserved = previous?.reserved ?? 0;
          return <tr key={market.id ?? index}>
            <td>{draft ? <select aria-label={"Country " + (index + 1)} className="control" required value={market.countryCode} onChange={(event) => change(index, { countryCode: event.target.value })}><option value="">Select country</option>{countryOptions.map((item) => <option key={item.code} value={item.code} disabled={rows.some((other, position) => position !== index && other.countryCode === item.code)}>{item.name}</option>)}</select> : countryName(market.countryCode)}</td>
            <td>{previous?.projectId ?? "—"}</td>
            <td>{draft ? <select aria-label={"Language " + (index + 1)} className="control" value={market.languageCode} onChange={(event) => change(index, { languageCode: event.target.value })}>{languageOptions.map((item) => <option key={item.code} value={item.code}>{item.name}</option>)}</select> : languageName(market.languageCode)}</td>
            <td>{draft ? <input aria-label={"Client survey link " + (index + 1)} className="control" type="url" value={market.surveyUrl ?? ""} onChange={(event) => change(index, { surveyUrl: event.target.value })} /> : <code className="country-survey-preview">{market.surveyUrl || "Project default"}</code>}</td>
            <td>{draft ? <input aria-label={"Target completes " + (index + 1)} className="control" type="number" min={1} step={1} required value={market.targetQuota} onChange={(event) => change(index, { targetQuota: Number(event.target.value) })} /> : market.targetQuota}</td>
            <td>{completes}</td><td>{reserved}</td><td>{Math.max(0, market.targetQuota - completes - reserved)}</td>
            <td>{draft ? <input aria-label={"Expected LOI " + (index + 1)} className="control" type="number" min={1} step={1} required value={market.expectedLoiMinutes} onChange={(event) => change(index, { expectedLoiMinutes: Number(event.target.value) })} /> : `${market.expectedLoiMinutes} min`}</td>
            <td>{draft ? <input aria-label={"Expected IR " + (index + 1)} className="control" type="number" min={0} max={100} step="any" required value={market.expectedIr} onChange={(event) => change(index, { expectedIr: Number(event.target.value) })} /> : `${market.expectedIr}%`}</td>
            {draft ? <td><button className="button small ghost" disabled={busy || rows.length === 1} type="button" onClick={() => setDraft(rows.filter((_, position) => position !== index))}>Remove</button></td> : null}
          </tr>;
        })}</tbody>
      </table></div>
      {draft ? <div className="table-footer">
        <button className="button small" disabled={busy || rows.length >= 50} type="button" onClick={() => setDraft([...rows, blankMarket()])}>＋ Add market</button>
        <button className="button primary small" disabled={busy || rows.length === 0} type="submit">{busy ? "Saving…" : "Save markets"}</button>
      </div> : null}
    </form>
  </section>;
}
