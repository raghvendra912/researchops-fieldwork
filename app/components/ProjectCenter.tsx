"use client";

import Link from "./NavigationLink";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../../src/features/auth/AuthProvider";
import { projects as demoProjects } from "../../src/features/projects/mockProjects";
import type { Project, ProjectStatus } from "../../src/features/projects/project.types";
import { visibleProjectIds } from "../../src/features/projects/project-id";
import { projectsToCsv } from "../../src/features/projects/project-export";
import { buildFieldworkWorkbook, type FieldworkSession, type FieldworkSpecification } from "../../src/features/projects/fieldwork-workbook";
import { apiRequest } from "../../src/lib/api";
import { createSupplierTestUrl } from "../../worker/domain/routing-links";

type ManagerFacet = { value: string; label: string };
type ProjectFacets = { clients: string[]; managers: ManagerFacet[]; salesPeople: ManagerFacet[]; types: string[]; statuses: ProjectStatus[] };
type ProjectSummary = { statuses: Record<ProjectStatus, number>; totalCompletes: number };
type ProjectMeta = {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  source: "mock" | "supabase";
  canOperate: boolean;
  workspaceRole: "OWNER" | "ADMIN" | "PM" | "ANALYST" | "MEMBER";
  fullPortfolio: boolean;
  facets: ProjectFacets;
  summary: ProjectSummary;
};
type ProjectsResponse = { data: Project[]; meta: ProjectMeta };
type SupplierLink = NonNullable<Project["supplierAssignments"]>[number] & {
  starts?: number; reached?: number; completes?: number; terminates?: number; overQuota?: number; qualityTerm?: number;
  incidenceRate?: number; conversionRate?: number; cost?: number;
  testStarts?: number; testCompletes?: number; testTerminates?: number; testOverQuota?: number; testQualityTerm?: number;
};

const initialStatuses: ProjectStatus[] = ["PENDING", "LIVE", "PAUSED", "ID_SUBMITTED", "INVOICED", "CLOSED"];
const initialSummary = demoProjects.reduce<ProjectSummary>((summary, project) => {
  summary.statuses[project.status] += 1;
  summary.totalCompletes += project.completes;
  return summary;
}, { statuses: { PENDING: 0, LIVE: 0, PAUSED: 0, ID_SUBMITTED: 0, INVOICED: 0, CLOSED: 0 }, totalCompletes: 0 });
const initialFacets: ProjectFacets = {
  clients: Array.from(new Set(demoProjects.map((project) => project.client))).sort(),
  managers: Array.from(new Set(demoProjects.map((project) => project.manager))).sort().map((manager) => ({ value: manager, label: manager })),
  salesPeople: [{ value: "UNASSIGNED", label: "Unassigned" }, ...Array.from(new Set(demoProjects.map((project) => project.salesPerson).filter(Boolean))).sort().map((name) => ({ value: name!, label: name! }))],
  types: Array.from(new Set(demoProjects.map((project) => project.type))).sort(),
  statuses: initialStatuses,
};

function pagesAround(current: number, total: number) {
  const start = Math.max(1, Math.min(current - 2, total - 4));
  const end = Math.min(total, start + 4);
  return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
}

export function ProjectCenter() {
  const { configured, session } = useAuth();
  const [projects, setProjects] = useState<Project[]>(() => configured ? [] : demoProjects.slice(0, 25));
  const [meta, setMeta] = useState<ProjectMeta>({
    total: configured ? 0 : demoProjects.length,
    page: 1,
    pageSize: 25,
    totalPages: configured ? 1 : Math.ceil(demoProjects.length / 25),
    source: "mock",
    canOperate: !configured,
    workspaceRole: "PM",
    fullPortfolio: true,
    facets: configured ? { clients: [], managers: [], salesPeople: [], types: [], statuses: initialStatuses } : initialFacets,
    summary: configured ? { statuses: { PENDING: 0, LIVE: 0, PAUSED: 0, ID_SUBMITTED: 0, INVOICED: 0, CLOSED: 0 }, totalCompletes: 0 } : initialSummary,
  });
  const [loadError, setLoadError] = useState("");
  const [client, setClient] = useState("ALL");
  const [manager, setManager] = useState("ALL");
  const [salesPerson, setSalesPerson] = useState("ALL");
  const [selectedStatuses, setSelectedStatuses] = useState<ProjectStatus[]>([]);
  const [type, setType] = useState("ALL");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [query, setQuery] = useState("");
  const [projectIdQuery, setProjectIdQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [appliedProjectId, setAppliedProjectId] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [refreshKey, setRefreshKey] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportingWorkbook, setExportingWorkbook] = useState(false);
  const [trafficView, setTrafficView] = useState<"live" | "test">("live");
  const [hydrated, setHydrated] = useState(false);
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [linkProject, setLinkProject] = useState<Project | null>(null);
  const [supplierPopupView, setSupplierPopupView] = useState<"stats" | "links">("stats");
  const [supplierLinks, setSupplierLinks] = useState<SupplierLink[]>([]);
  const [linksLoading, setLinksLoading] = useState(false);
  const [linksError, setLinksError] = useState("");
  const [copiedLink, setCopiedLink] = useState("");
  const [actionProject, setActionProject] = useState<Project | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setHydrated(true), 0);
    return () => clearTimeout(timer);
  }, []);

  const projectParams = useCallback((requestedPage: number, requestedPageSize: number) => {
    const params = new URLSearchParams({ page: String(requestedPage), pageSize: String(requestedPageSize), sortBy: "createdAt", sortDirection, scope: "all" });
    if (appliedQuery) params.set("q", appliedQuery);
    if (appliedProjectId) params.set("projectId", appliedProjectId);
    if (client !== "ALL") params.set("client", client);
    if (manager !== "ALL") params.set("manager", manager);
    if (salesPerson !== "ALL") params.set("salesPerson", salesPerson);
    if (selectedStatuses.length) params.set("status", selectedStatuses.join(","));
    if (type !== "ALL") params.set("type", type);
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return params;
  }, [appliedProjectId, appliedQuery, client, from, manager, salesPerson, selectedStatuses, sortDirection, to, type]);

  useEffect(() => {
    if (configured && !session?.access_token) return;
    const controller = new AbortController();
    const params = projectParams(page, pageSize);
    void apiRequest<ProjectsResponse>(`/api/projects?${params}`, {
      signal: controller.signal,
      headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined,
    }).then((response) => {
      setProjects(response.data);
      setMeta(response.meta);
      setLoadError("");
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setProjects([]);
      const reason = error instanceof Error ? error.message.trim().slice(0, 240) : "";
      setLoadError(reason ? `Project data could not be loaded: ${reason}` : "Project data could not be loaded. Please refresh and try again.");
    });
    return () => controller.abort();
  }, [configured, page, pageSize, projectParams, refreshKey, session?.access_token]);

  function resetPageAnd(action: () => void) {
    setPage(1);
    action();
  }

  function resetFilters() {
    setClient("ALL");
    setManager("ALL");
    setSalesPerson("ALL");
    setSelectedStatuses([]);
    setType("ALL");
    setFrom("");
    setTo("");
    setQuery("");
    setProjectIdQuery("");
    setAppliedQuery("");
    setAppliedProjectId("");
    setSortDirection("desc");
    setPage(1);
    setRefreshKey((current) => current + 1);
  }

  function searchNow() {
    setPage(1);
    setAppliedQuery(query.trim());
    setAppliedProjectId(projectIdQuery.trim());
  }

  async function openSupplierLinks(project: Project, view: "stats" | "links" = "stats") {
    setLinkProject(project);
    setSupplierPopupView(view);
    setSupplierLinks([]);
    setLinksError("");
    setCopiedLink("");
    setLinksLoading(true);
    try {
      const response = await apiRequest<{ data: SupplierLink[] }>(`/api/projects/${encodeURIComponent(project.id)}/suppliers`, {
        headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined,
      });
      setSupplierLinks(response.data);
    } catch (error) {
      setLinksError(error instanceof Error ? error.message : "Supplier links could not be loaded.");
    } finally {
      setLinksLoading(false);
    }
  }

  async function copySupplierLink(key: string, link?: string, test = false) {
    if (!link) return;
    await navigator.clipboard.writeText(test ? createSupplierTestUrl(link).url : link);
    setCopiedLink(key);
    window.setTimeout(() => setCopiedLink((current) => current === key ? "" : current), 1800);
  }

  function downloadSupplierCsv() {
    if (!linkProject || supplierLinks.length === 0) return;
    const headers = ["Project ID", "Project Name", "Supplier", "Status", "Supplier Project ID", "Target Quota", "CPI", "Live Starts", "Reached Client", "Completes", "Terminates", "Quota Full", "Quality Terminates", "Incidence Rate", "Conversion Rate", "Cost", "Test Starts", "Test Completes", "Test Terminates", "Test Quota Full", "Test Quality Terminates", "Test Link", "Live Link"];
    const rows = supplierLinks.map((item) => [visibleProjectIds(linkProject).join(" | "), linkProject.name, item.supplierName, item.status, item.supplierProjectId, item.targetQuota, item.supplierCpi, item.starts ?? 0, item.reached ?? 0, item.completes ?? 0, item.terminates ?? 0, item.overQuota ?? 0, item.qualityTerm ?? 0, item.incidenceRate ?? 0, item.conversionRate ?? 0, item.cost ?? 0, item.testStarts ?? 0, item.testCompletes ?? 0, item.testTerminates ?? 0, item.testOverQuota ?? 0, item.testQualityTerm ?? 0, item.countryLinks?.length ? item.countryLinks.map((links) => `${links.projectId} ${links.testLink}`).join("\n") : item.testLink ?? "", item.countryLinks?.length ? item.countryLinks.map((links) => `${links.projectId} ${links.liveLink}`).join("\n") : item.liveLink ?? ""]);
    const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = `${linkProject.id}-supplier-stats-links.csv`; document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
  }

  function downloadProjectCsv(project: Project) {
    const url = URL.createObjectURL(new Blob(["\uFEFF", projectsToCsv([project])], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${project.id}-project.csv`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function exportView() {
    if (meta.total === 0 || exporting) return;
    setExporting(true);
    try {
      const exported: Project[] = [];
      const exportPageSize = 100;
      const totalPages = Math.max(1, Math.ceil(meta.total / exportPageSize));
      for (let exportPage = 1; exportPage <= totalPages; exportPage += 1) {
        const response = await apiRequest<ProjectsResponse>(`/api/projects?${projectParams(exportPage, exportPageSize)}`, {
          headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined,
        });
        const specifications = await apiRequest<{ data: Array<{ projectCode: string; liveSurveyUrl: string; testSurveyUrl: string; surveyParameters: Project["surveyParameters"]; markets: Project["markets"]; suppliers: Project["supplierAssignments"]; eligibilityRules: Project["eligibilityRules"]; quotaCells: Project["quotaCells"] }> }>(`/api/projects/specifications?codes=${response.data.map((project) => encodeURIComponent(project.id)).join(",")}`, { headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined });
        const specs = new Map(specifications.data.map((item) => [item.projectCode, item]));
        exported.push(...response.data.map((project) => { const spec = specs.get(project.id); return { ...project, surveyUrl: spec?.liveSurveyUrl, testSurveyUrl: spec?.testSurveyUrl, surveyParameters: spec?.surveyParameters, markets: spec?.markets, supplierAssignments: spec?.suppliers, eligibilityRules: spec?.eligibilityRules, quotaCells: spec?.quotaCells }; }));
      }
      const blob = new Blob(["\uFEFF", projectsToCsv(exported)], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "researchops-projects.csv";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setLoadError("Project CSV could not be generated.");
    } finally {
      setExporting(false);
    }
  }

  async function exportWorkbook() {
    if (meta.total === 0 || exportingWorkbook) return;
    setExportingWorkbook(true);
    try {
      const exported: Project[] = [];
      const specifications: FieldworkSpecification[] = [];
      const exportPageSize = 100;
      const totalPages = Math.max(1, Math.ceil(meta.total / exportPageSize));
      for (let exportPage = 1; exportPage <= totalPages; exportPage += 1) {
        const response = await apiRequest<ProjectsResponse>(`/api/projects?${projectParams(exportPage, exportPageSize)}`, { headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined });
        const specResponse = await apiRequest<{ data: FieldworkSpecification[] }>(`/api/projects/specifications?codes=${response.data.map((project) => encodeURIComponent(project.id)).join(",")}`, { headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined });
        const specs = new Map(specResponse.data.map((item) => [item.projectCode, item]));
        specifications.push(...specResponse.data);
        exported.push(...response.data.map((project) => { const spec = specs.get(project.id); return { ...project, surveyUrl: spec?.liveSurveyUrl, testSurveyUrl: spec?.testSurveyUrl, surveyParameters: spec?.surveyParameters, markets: spec?.markets, supplierAssignments: spec?.suppliers, eligibilityRules: spec?.eligibilityRules, quotaCells: spec?.quotaCells }; }));
      }
      const respondents = await apiRequest<{ data: FieldworkSession[]; meta?: { truncated?: boolean } }>(`/api/respondents?export=1&projects=${exported.map((project) => encodeURIComponent(project.id)).join(",")}`, { headers: session?.access_token ? { authorization: `Bearer ${session.access_token}` } : undefined });
      if (respondents.meta?.truncated) throw new Error("The workbook exceeds the current 5,000-respondent limit. Narrow the Project Center filters and try again.");
      const bytes = buildFieldworkWorkbook(exported, specifications, respondents.data);
      const blob = new Blob([bytes as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const url = URL.createObjectURL(blob); const anchor = document.createElement("a"); anchor.href = url; anchor.download = `researchops-fieldwork-${new Date().toISOString().slice(0, 10)}.xlsx`; document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
    } catch (error) { setLoadError(error instanceof Error ? error.message : "Fieldwork workbook could not be generated."); }
    finally { setExportingWorkbook(false); }
  }

  const firstResult = meta.total === 0 ? 0 : (meta.page - 1) * meta.pageSize + 1;
  const lastResult = Math.min(meta.page * meta.pageSize, meta.total);

  return (
    <div className="project-center-page">
      <section className="reference-filter" aria-label="Project filters">
        <div className="reference-filter-grid">
          <div className="field"><label htmlFor="from-date">Created from</label><input id="from-date" className="control" type="date" value={from} onChange={(event) => resetPageAnd(() => setFrom(event.target.value))} /></div>
          <div className="field"><label htmlFor="to-date">Created to</label><input id="to-date" className="control" type="date" value={to} onChange={(event) => resetPageAnd(() => setTo(event.target.value))} /></div>
          <div className="field"><label htmlFor="create-sort">Search by Create Date</label><select id="create-sort" className="control" value={sortDirection} onChange={(event) => resetPageAnd(() => setSortDirection(event.target.value as "asc" | "desc"))}><option value="desc">Newest first</option><option value="asc">Oldest first</option></select></div>
          {meta.fullPortfolio ? <div className="field"><label htmlFor="manager">Project Manager</label><select id="manager" className="control" value={manager} onChange={(event) => resetPageAnd(() => setManager(event.target.value))}><option value="ALL">All project managers</option>{meta.facets.managers.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div> : <div className="field"><span className="field-label">Portfolio</span><span className="control static-control">Assigned projects</span></div>}
          {meta.fullPortfolio ? <div className="field"><label htmlFor="sales-person-filter">Sales Person</label><select id="sales-person-filter" className="control" value={salesPerson} onChange={(event) => resetPageAnd(() => setSalesPerson(event.target.value))}><option value="ALL">All sales people</option>{meta.facets.salesPeople.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div> : <div className="field"><span className="field-label">Access</span><span className="control static-control">Read only</span></div>}
          <div className="field"><label htmlFor="client">Client</label><select id="client" className="control" value={client} onChange={(event) => resetPageAnd(() => setClient(event.target.value))}><option value="ALL">All clients</option>{meta.facets.clients.map((item) => <option key={item}>{item}</option>)}</select></div>
          <div className="field"><label htmlFor="status-filter">Project Status</label><select id="status-filter" className="control" value={selectedStatuses[0] ?? ""} onChange={(event) => resetPageAnd(() => setSelectedStatuses(event.target.value ? [event.target.value as ProjectStatus] : []))}><option value="">All statuses</option>{initialStatuses.map((item) => <option value={item} key={item}>{statusLabel(item)}</option>)}</select></div>
          <div className="field"><label htmlFor="project-id-search">Project ID</label><input id="project-id-search" className="control" placeholder="Project ID" value={projectIdQuery} onChange={(event) => setProjectIdQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") searchNow(); }} /></div>
          <div className="field"><label htmlFor="search">Search</label><input id="search" className="control" placeholder="Project name or client PO" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") searchNow(); }} /></div>
          <div className="reference-actions"><button className="reference-icon-button" type="button" aria-label="Search projects" title="Search projects" onClick={searchNow}>⌕</button><details className="reference-download"><summary className="reference-icon-button" aria-label="Download projects" title="Download projects">⇩</summary><div className="reference-download-menu"><button type="button" disabled={meta.total === 0 || exporting} onClick={() => void exportView()}>{exporting ? "Preparing CSV…" : "Download CSV"}</button><button type="button" disabled={meta.total === 0 || exportingWorkbook} onClick={() => void exportWorkbook()}>{exportingWorkbook ? "Preparing workbook…" : "Download Fieldwork Workbook"}</button></div></details><Link className="reference-icon-button" href="/analytics#supplier-efficiency" aria-label="Open Analytics cost view" title="Open Analytics cost view">$</Link><button className="reference-icon-button" type="button" aria-label="Refresh projects" title="Refresh projects" onClick={() => setRefreshKey((current) => current + 1)}>⟳</button></div>
        </div>
        <div className="reference-filter-extra"><details><summary>More filters</summary><div className="field"><label htmlFor="type">Project type</label><select id="type" className="control" value={type} onChange={(event) => resetPageAnd(() => setType(event.target.value))}><option value="ALL">All types</option>{meta.facets.types.map((item) => <option key={item}>{item}</option>)}</select></div></details><button className="button small ghost" type="button" onClick={resetFilters}>Clear filters</button>{meta.canOperate ? <Link className="button small" href="/projects/new">New project</Link> : <span className="panel-note">Read only</span>}</div>
      </section>

      {loadError ? <div className="form-error data-error" role="alert">{loadError}</div> : null}

      <section className="panel" aria-label="Project results">
        <div className="panel-head"><div><h2 className="panel-title">Projects</h2><span className="panel-note">{meta.fullPortfolio ? `${meta.workspaceRole} portfolio view · all workspace projects` : `${meta.workspaceRole} scoped view · only assigned projects`} · {trafficView === "live" ? "IR = CO / (CO + TE) · CO (%) = CO / ST" : "Test outcomes are excluded from live delivery, quota and cost"}</span></div><div className="traffic-switch" aria-label="Metric traffic view"><button type="button" disabled={!hydrated} className={trafficView === "live" ? "active" : ""} aria-pressed={trafficView === "live"} onClick={() => setTrafficView("live")}>Live metrics</button><button type="button" disabled={!hydrated} className={trafficView === "test" ? "active" : ""} aria-pressed={trafficView === "test"} onClick={() => setTrafficView("test")}>Test metrics</button></div></div>
        <div className="table-wrap">
          <table className="data-table project-center-table">
            <thead>{trafficView === "live" ? <tr><th>Project ID</th><th>Project Name</th>{meta.fullPortfolio ? <><th title="Client code">CC</th><th title="Client purchase order">CC PO#</th></> : null}<th title="Starts">ST</th><th title="Reached client">RC</th><th title="Live survey hits in the last 24 hours">L24</th><th title="Completes / target">CO</th><th title="Terminates">TE</th><th title="Over quota">OQ</th><th title="Quality terminates">QT</th><th title="Abandon rate">AB (%)</th><th title="Incidence rate">IR (%)</th><th title="Completion rate: completes divided by starts">CO (%)</th>{meta.fullPortfolio ? <th title="Client cost per interview">($) CPI</th> : null}<th>Status</th>{meta.fullPortfolio ? <><th title="Primary / secondary project manager">PM/SPM</th><th title="Project last update date">LU Date</th><th>Last Complete</th></> : null}<th>Action</th></tr> : <tr><th>Project ID</th><th>Project Name</th><th>Test ST</th><th>Test CO</th><th>Test TE</th><th>Test OQ</th><th>Test QT</th><th>Test IR%</th><th>Status</th><th>Action</th></tr>}</thead>
            <tbody>
              {projects.map((project) => (
                <tr key={project.id}>
                  <td><button className="project-code project-supplier-trigger" type="button" onClick={() => void openSupplierLinks(project, "stats")}><span className="project-id-list">{visibleProjectIds(project).map((id) => <span key={id}>{id}</span>)}</span></button></td>
                  <td className="project-name-cell"><Link className="project-name-link" href={`/projects/${project.id}`}>{project.name}</Link><span>{project.client} · {project.market} · {project.type}</span></td>
                  {trafficView === "live" ? <>{meta.fullPortfolio ? <><td>{project.clientCode || "—"}</td><td>{project.clientPo || "—"}</td></> : null}<td>{project.starts.toLocaleString()}</td><td>{project.reached.toLocaleString()}</td><td className="number-muted">{project.l24}</td><td><strong>{project.completes.toLocaleString()}</strong>/{project.quota?.toLocaleString() ?? "—"}</td><td>{project.terminates}</td><td className="number-muted">{project.overQuota}</td><td className="number-muted">{project.qualityTerm}</td><td>{Math.round(project.abandonRate)}%</td><td className="rate">{Math.round(project.incidenceRate)}%</td><td>{project.starts ? Math.round(100 * project.completes / project.starts) : 0}%</td>{meta.fullPortfolio ? <td>{new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(project.cpi)}</td> : null}</> : <><td>{project.testStarts ?? 0}</td><td>{project.testCompletes ?? 0}</td><td>{project.testTerminates ?? 0}</td><td>{project.testOverQuota ?? 0}</td><td>{project.testQualityTerm ?? 0}</td><td className="rate">{Math.round(testIncidence(project))}%</td></>}
                  <td><span className={`status-pill status-${project.status}`}>{statusLabel(project.status)}</span></td>
                  {trafficView === "live" && meta.fullPortfolio ? <><td>{project.secondaryManager ? `${project.manager} / ${project.secondaryManager}` : project.manager}</td><td>{shortDate(project.updatedAt ?? project.createdAt)}</td><td>{relativeTime(project.lastComplete)}</td></> : null}
                  <td><button className="button small ghost" type="button" onClick={() => setActionProject(project)}>Open →</button></td>
                </tr>
              ))}
              {projects.length === 0 && <tr><td colSpan={trafficView === "live" ? (meta.fullPortfolio ? 20 : 14) : 10} style={{ textAlign: "center", padding: 36, color: "var(--muted)" }}>{loadError ? "No project data is available." : "No projects match these filters."}</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="table-footer">
          <span>Showing {firstResult}–{lastResult} of {meta.total} projects</span>
          <div className="table-pagination-controls">
            <label htmlFor="page-size">Rows</label>
            <select id="page-size" className="page-size" value={pageSize} onChange={(event) => resetPageAnd(() => setPageSize(Number(event.target.value)))}><option value={5}>5</option><option value={10}>10</option><option value={25}>25</option></select>
            <div className="pagination">
              <button className="page-button" type="button" aria-label="Previous page" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>‹</button>
              {pagesAround(page, meta.totalPages).map((pageNumber) => <button className={`page-button ${pageNumber === page ? "active" : ""}`} type="button" key={pageNumber} aria-current={pageNumber === page ? "page" : undefined} onClick={() => setPage(pageNumber)}>{pageNumber}</button>)}
              <button className="page-button" type="button" aria-label="Next page" disabled={page >= meta.totalPages} onClick={() => setPage((current) => Math.min(meta.totalPages, current + 1))}>›</button>
            </div>
          </div>
        </div>
      </section>

      {actionProject ? <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setActionProject(null); }}>
        <section aria-modal="true" className="panel links-modal project-action-modal" role="dialog" aria-labelledby="project-action-title">
          <div className="section-head"><div><div className="eyebrow">Project actions</div><h2 id="project-action-title">{actionProject.name}</h2><p>{visibleProjectIds(actionProject).join(", ")} · choose what you want to open or download</p></div><button className="button small ghost" type="button" onClick={() => setActionProject(null)}>Close</button></div>
          <div className="project-action-grid">
            <Link className="project-action-card" href={`/projects/${actionProject.id}`} onClick={() => setActionProject(null)}><strong>Open Project</strong><span>Open complete project details and configuration.</span><b aria-hidden="true">→</b></Link>
            <button className="project-action-card" type="button" onClick={() => { const project = actionProject; setActionProject(null); void openSupplierLinks(project, "stats"); }}><strong>Supplier View</strong><span>Compare assigned supplier delivery statistics.</span><b aria-hidden="true">→</b></button>
            <button className="project-action-card" type="button" onClick={() => downloadProjectCsv(actionProject)}><strong>Download CSV</strong><span>Download the current operational row for this project.</span><b aria-hidden="true">↓</b></button>
          </div>
          <div className="project-action-reserved"><strong>More actions</strong><span>Reserved for future approved project actions.</span></div>
        </section>
      </div> : null}

      {linkProject ? <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setLinkProject(null); }}>
        <section aria-modal="true" className="panel links-modal project-supplier-links-modal" role="dialog" aria-labelledby="project-supplier-links-title">
          <div className="section-head"><div><div className="eyebrow">{supplierPopupView === "stats" ? "Suppliers view" : "Project supplier URLs"}</div><h2 id="project-supplier-links-title">{linkProject.name}</h2><p>{linkProject.id} · {supplierPopupView === "stats" ? `${supplierLinks.length} assigned supplier${supplierLinks.length === 1 ? "" : "s"} compared across delivery metrics` : "complete masked Test and Live routing links"}</p></div><div className="row-actions">{supplierPopupView === "stats" ? <><button className="button small ghost" type="button" disabled={linksLoading || supplierLinks.length === 0} onClick={downloadSupplierCsv}>Download CSV</button><button className="button small ghost" type="button" disabled={linksLoading || supplierLinks.length === 0} onClick={() => setSupplierPopupView("links")}>URLs</button></> : <button className="button small ghost" type="button" onClick={() => setSupplierPopupView("stats")}>Stats</button>}<button className="button small ghost" type="button" onClick={() => setLinkProject(null)}>Close</button></div></div>
          {linksLoading ? <div className="auth-loading">Loading suppliers…</div> : null}
          {linksError ? <div className="form-error data-error" role="alert">{linksError}</div> : null}
          {!linksLoading && !linksError && supplierPopupView === "stats" ? <SupplierStatsMatrix assignments={supplierLinks} /> : null}
          {!linksLoading && !linksError && supplierPopupView === "links" ? <div className="project-supplier-link-list">{supplierLinks.flatMap((assignment) => assignment.countryLinks?.length ? assignment.countryLinks.map((links) => ({ ...assignment, ...links })) : [{ ...assignment, projectId: "" }]).map((assignment, index) => <article className="project-supplier-link-row" key={`${assignment.supplierName}-${index}`}><div className="project-supplier-link-name"><strong>{assignment.supplierName}{assignment.projectId ? ` · ${assignment.projectId}` : ""}</strong><span className={`status-pill status-${assignment.status}`}>{assignment.status}</span></div><div className="project-supplier-link-value"><span>Test link</span><code>{assignment.testLink ?? "Unavailable"}</code><button className="button small ghost" disabled={!assignment.testLink} type="button" onClick={() => void copySupplierLink(`${index}-test`, assignment.testLink, true)}>{copiedLink === `${index}-test` ? "Copied" : "Copy test"}</button></div><div className="project-supplier-link-value"><span>Live link</span><code>{assignment.liveLink ?? "Unavailable"}</code><button className="button small ghost" disabled={!assignment.liveLink} type="button" onClick={() => void copySupplierLink(`${index}-live`, assignment.liveLink)}>{copiedLink === `${index}-live` ? "Copied" : "Copy live"}</button></div></article>)}{supplierLinks.length === 0 ? <div className="empty-state">No suppliers are assigned to this project.</div> : null}</div> : null}
        </section>
      </div> : null}
    </div>
  );
}

function testIncidence(project: Project) {
  const completes = project.testCompletes ?? 0;
  const terminates = project.testTerminates ?? 0;
  return completes + terminates > 0 ? (completes / (completes + terminates)) * 100 : 0;
}

const supplierMatrixRows: Array<{ label: string; value: (assignment: SupplierLink) => string | number }> = [
  { label: "Supplier code", value: (assignment) => assignment.supplierProjectId || "—" },
  { label: "Status", value: (assignment) => assignment.status },
  { label: "Target quota", value: (assignment) => assignment.targetQuota ?? 0 },
  { label: "Supplier CPI", value: (assignment) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(assignment.supplierCpi ?? 0) },
  { label: "Live starts", value: (assignment) => assignment.starts ?? 0 },
  { label: "Reached client", value: (assignment) => assignment.reached ?? 0 },
  { label: "Completes", value: (assignment) => assignment.completes ?? 0 },
  { label: "Terminates", value: (assignment) => assignment.terminates ?? 0 },
  { label: "Quota full", value: (assignment) => assignment.overQuota ?? 0 },
  { label: "Quality terminates", value: (assignment) => assignment.qualityTerm ?? 0 },
  { label: "Incidence rate", value: (assignment) => `${Number(assignment.incidenceRate ?? 0).toFixed(1)}%` },
  { label: "Conversion rate", value: (assignment) => `${Number(assignment.conversionRate ?? 0).toFixed(1)}%` },
  { label: "Test starts", value: (assignment) => assignment.testStarts ?? 0 },
  { label: "Cost", value: (assignment) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(assignment.cost ?? 0) },
];

function SupplierStatsMatrix({ assignments }: { assignments: SupplierLink[] }) {
  if (assignments.length === 0) return <div className="empty-state">No suppliers are assigned to this project.</div>;
  return <div className="supplier-matrix-wrap"><table className="supplier-matrix"><thead><tr><th scope="col">Metric</th>{assignments.map((assignment, index) => <th scope="col" key={`${assignment.supplierName}-${index}`}><span>{index + 1}</span>{assignment.supplierName}</th>)}</tr></thead><tbody>{supplierMatrixRows.map((row) => <tr key={row.label}><th scope="row">{row.label}</th>{assignments.map((assignment, index) => <td key={`${row.label}-${assignment.supplierName}-${index}`}>{row.value(assignment)}</td>)}</tr>)}</tbody></table></div>;
}

function csvCell(value: unknown) { const text = String(value ?? ""); return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; }

function statusLabel(status: ProjectStatus) {
  return status.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}


function shortDate(value?: string) {
  if (!value || Number.isNaN(new Date(value).getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB").format(new Date(value));
}

function relativeTime(value: string) {
  if (/^[A-Za-z]{3}\s+\d{1,2}$/.test(value)) return value;
  const timestamp = new Date(value).getTime();
  if (!value || value === "Not started") return "Never";
  if (Number.isNaN(timestamp)) return value;
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
