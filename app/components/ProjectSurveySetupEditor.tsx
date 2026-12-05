"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { apiRequest } from "../../src/lib/api";
import { AUTOMATIC_SURVEY_PARAMETERS, automaticSurveyParameters, previewSurveyUrl } from "../../worker/domain/survey-url";

type Parameter = { name: string; value: string };
type Setup = { liveUrl: string; testUrl: string; parameters: Parameter[]; respondentParameter?: string; livePreview?: string; testPreview?: string };
const emptySetup: Setup = { liveUrl: "", testUrl: "", parameters: AUTOMATIC_SURVEY_PARAMETERS };

export function ProjectSurveySetupEditor({ projectId, configured, token, canOperate, countryLinksEnabled }: { projectId: string; configured: boolean; token?: string; canOperate: boolean; countryLinksEnabled?: boolean }) {
  const [setup, setSetup] = useState<Setup>(emptySetup);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const headers = useMemo(() => token ? { authorization: `Bearer ${token}` } : undefined, [token]);
  const load = useCallback(async () => {
    if (configured && !token) return;
    try {
      const response = await apiRequest<{ data: Setup }>(`/api/projects/${encodeURIComponent(projectId)}/survey-setup`, { headers });
      setSetup(response.data);
      setMessage("");
    } catch {
      setMessage("Survey routing setup could not be loaded.");
    }
  }, [configured, headers, projectId, token]);
  useEffect(() => { const initial = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(initial); }, [load]);

  async function save() {
    setBusy(true);
    setMessage("");
    try {
      const response = await apiRequest<{ data: Setup }>(`/api/projects/${encodeURIComponent(projectId)}/survey-setup`, {
        method: "PUT", headers,
        body: JSON.stringify({ liveUrl: setup.liveUrl, testUrl: setup.testUrl, respondentParameter: setup.respondentParameter }),
      });
      setSetup(response.data);
      setEditing(false);
      setMessage("Survey routing and respondent parameter saved.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Survey routing setup could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  const detectedParameters = automaticSurveyParameters(setup.liveUrl || setup.testUrl, setup.respondentParameter);
  const liveImplementation = previewSurveyUrl(setup.liveUrl, detectedParameters);
  const fallbackTestDestination = countryLinksEnabled ? "Uses each country’s live survey URL" : "Uses live survey fallback";
  const testImplementation = previewSurveyUrl(setup.testUrl || (countryLinksEnabled ? "" : setup.liveUrl), detectedParameters, true);

  return <section className="panel" style={{ marginTop: 16 }}>
    <div className="panel-head"><div><h2 className="panel-title">Survey routing setup</h2><span className="panel-note">{countryLinksEnabled ? "Edit country destinations under Markets. The respondent parameter applies to every country." : "Paste the client URLs and choose the respondent key that receives the ResearchOps session UUID."}</span></div>{canOperate ? <button className="button small ghost" type="button" onClick={() => editing ? void load().then(() => setEditing(false)) : setEditing(true)}>{editing ? "Cancel" : "Edit survey routing"}</button> : null}</div>
    {message ? <div className="form-error data-error" role="status">{message}</div> : null}
    {editing ? <>
      <div className="form-grid">
        <div className="field"><label htmlFor="routing-respondent-parameter">Respondent parameter</label><input className="control" id="routing-respondent-parameter" value={setup.respondentParameter ?? ""} pattern="[A-Za-z][A-Za-z0-9_]*" placeholder="rid" onChange={(event) => setSetup((current) => ({ ...current, respondentParameter: event.target.value }))} /><span className="panel-note">Change vid to rid only when the client survey is configured to read rid.</span></div>
        {!countryLinksEnabled ? <><div className="field"><label htmlFor="routing-live-url">Live survey URL (client link)</label><input className="control" id="routing-live-url" type="url" placeholder="https://survey.example.com/start" value={setup.liveUrl} onChange={(event) => setSetup((current) => ({ ...current, liveUrl: event.target.value }))} /></div>
        <div className="field"><span className="field-label">Live implementation URL</span><code className="control static-control implementation-url">{liveImplementation || "Enter the Live survey URL"}</code></div></> : null}
        <div className="field"><label htmlFor="routing-test-url">Test survey URL (optional)</label><input className="control" id="routing-test-url" type="url" placeholder="https://survey.example.com/test" value={setup.testUrl} onChange={(event) => setSetup((current) => ({ ...current, testUrl: event.target.value }))} /><span className="panel-note">{countryLinksEnabled ? "This Test URL applies to every country." : "Leave blank to use the Live URL."}</span></div>
        <div className="field"><span className="field-label">Test implementation URL</span><code className="control static-control implementation-url">{testImplementation || (countryLinksEnabled ? fallbackTestDestination : "Enter the Test or Live survey URL")}</code></div>
      </div>
      <div className="table-footer"><span>The selected key receives the session UUID; supplier uid and signed outcome URLs remain automatic.</span><button className="button primary small" disabled={busy} type="button" onClick={() => void save()}>{busy ? "Saving…" : "Save routing"}</button></div>
    </> : <div className="info-list">
      <Info label="Respondent parameter" value={setup.respondentParameter || "Automatic"} />
      {!countryLinksEnabled ? <><Info label="Live survey URL" value={setup.liveUrl || "Not configured"} />
      <Info label="Live implementation URL" value={setup.livePreview || liveImplementation || "Not configured"} /></> : null}
      <Info label="Test survey URL" value={setup.testUrl || (countryLinksEnabled || setup.liveUrl ? fallbackTestDestination : "Not configured")} />
      <Info label="Test implementation URL" value={testImplementation || (countryLinksEnabled ? fallbackTestDestination : "Not configured")} />
      <Info label="Backend parameters" value="Automatic: session ID, supplier uid, project ID, and signed outcome callbacks" />
    </div>}
  </section>;
}

function Info({ label, value }: { label: string; value: string }) { return <div className="info-row"><span>{label}</span><strong>{value}</strong></div>; }
