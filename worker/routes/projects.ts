import { projects as mockProjects } from "../../src/features/projects/mockProjects";
import type { Project, ProjectMarket, ProjectStatus } from "../../src/features/projects/project.types";
import { marketProjectId, visibleProjectIds } from "../../src/features/projects/project-id";
import { isSupabaseConfigured, SupabaseRequestError, supabaseJson, supabaseRequest, type SupabaseEnv } from "../lib/supabase";
import { authorizationError, authorizeWorkspace, workspacePermissions } from "../lib/authorization";
import { canTransition } from "../domain/project-lifecycle";
import { assignmentLaunchTemplate } from "../domain/routing-links";
import { validCountryCodes, validLanguageCodes } from "../../src/lib/market-options";
import { reconcileAbandoned } from "./analytics";
import { getProjectCapabilities } from "../lib/project-authorization";
import { automaticSurveyParameters, countrySurveyError, safeSurveyParameterName } from "../domain/survey-url";

export type ProjectApiEnv = SupabaseEnv & { SUPABASE_SERVICE_ROLE_KEY?: string };

type DatabaseProject = {
  id: string;
  project_code: string;
  project_name: string;
  client_po: string | null;
  project_type: string | null;
  project_manager_id: string | null;
  project_manager_name: string | null;
  project_managers?: { display_name: string } | { display_name: string }[] | null;
  secondary_project_manager_id?: string | null;
  sales_person_id?: string | null;
  secondary_manager?: { display_name: string } | { display_name: string }[] | null;
  sales_owner?: { display_name: string } | { display_name: string }[] | null;
  status: ProjectStatus;
  client_cpi: number | string | null;
  quota: number | null;
  category: string | null;
  start_date: string | null;
  end_date: string | null;
  survey_url: string | null;
  test_survey_url: string | null;
  survey_parameters: unknown;
  security_terminate_url: string | null;
  geo_security_enabled?: boolean;
  segment?: string | null;
  survey_multi_link?: boolean;
  campaign_banner?: "HIDE" | "SHOW";
  security_controls?: unknown;
  prescreening_questions?: unknown;
  created_at: string;
  updated_at?: string;
  clients: { name: string; code?: string | null } | { name: string; code?: string | null }[] | null;
  project_markets: Array<MarketIdentityRow & { survey_url?: string | null }> | null;
};

type ProjectSortKey = "createdAt" | "code" | "name" | "status" | "cpi";
type SortDirection = "asc" | "desc";
type MarketIdentityRow = { country_code: string; market_number: number };
type MarketLinkRow = MarketIdentityRow & { id: string };
type DatabaseMarket = MarketLinkRow & { survey_url: string | null; language_code: string; target_quota: number; expected_loi_minutes: number; expected_ir: number | string; completes?: number; reserved?: number; remaining?: number };
type SupplierAssignment = { id?: string; supplierId: string; supplierName?: string; supplierProjectId: string; supplierCpi: number; targetQuota: number; status: "PENDING" | "ACTIVE" | "PAUSED" | "CLOSED" };
type ProjectMetrics = { project_code: string; starts: number; reached: number; completes: number; terminates: number; over_quota: number; quality_term: number; abandons: number; in_progress: number; live_hits_l24?: number; incidence_rate: number | string | null; conversion_rate: number | string | null; abandon_rate: number | string | null; average_duration_seconds: number | null; last_event_at: string | null; last_complete_at: string | null; test_starts?: number; test_completes?: number; test_terminates?: number; test_over_quota?: number; test_quality_term?: number };

type ProjectListQuery = {
  q: string;
  projectId: string;
  client: string;
  manager: string;
  salesPerson: string;
  statuses: ProjectStatus[];
  type: string;
  from: string;
  to: string;
  page: number;
  pageSize: number;
  sortBy: ProjectSortKey;
  sortDirection: SortDirection;
  scope: "all" | "mine";
};

const statuses: ProjectStatus[] = ["PENDING", "LIVE", "PAUSED", "ID_SUBMITTED", "INVOICED", "CLOSED"];
const projectTypes = ["B2C", "B2B", "Healthcare", "Recontact", "Tracker", "Qualitative", "Quantitative", "Mixed method", "IHUT", "CLT"];
const sortKeys: ProjectSortKey[] = ["createdAt", "code", "name", "status", "cpi"];
const countryNames: Record<string, string> = { AU: "Australia", CA: "Canada", DE: "Germany", GB: "United Kingdom", IN: "India", SG: "Singapore", US: "United States" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function boundedInteger(value: string | null, fallback: number, minimum: number, maximum: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

function simpleText(value: string | null, maximum = 100) {
  return (value ?? "").trim().slice(0, maximum);
}

function postgrestText(value: string) {
  return value.replace(/[,%()*]/g, " ").replace(/\s+/g, " ").trim();
}

function parseProjectIdSearch(value: string) {
  const match = value.match(/^([A-Z]{2,10}-[A-Z0-9-]+?)-([A-Z]{2})(?:-([1-9]\d{0,9}))?$/);
  return match && validCountryCodes.has(match[2]) && Number(match[3] ?? 0) <= 2147483647
    ? { code: match[1], country: match[2], marketNumber: match[3] }
    : { code: value };
}

function dateValue(value: string | null) {
  const candidate = value ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return "";
  const [year, month, day] = candidate.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day ? candidate : "";
}

function readListQuery(request: Request): ProjectListQuery {
  const params = new URL(request.url).searchParams;
  const requestedStatuses = simpleText(params.get("status"), 120).toUpperCase().split(",").filter((status): status is ProjectStatus => statuses.includes(status as ProjectStatus));
  const requestedSort = simpleText(params.get("sortBy"), 20) as ProjectSortKey;
  return {
    q: simpleText(params.get("q")),
    projectId: simpleText(params.get("projectId"), 40).toUpperCase(),
    client: simpleText(params.get("client")),
    manager: simpleText(params.get("manager")),
    salesPerson: simpleText(params.get("salesPerson")),
    statuses: Array.from(new Set(requestedStatuses)),
    type: simpleText(params.get("type")),
    from: dateValue(params.get("from")),
    to: dateValue(params.get("to")),
    page: boundedInteger(params.get("page"), 1, 1, 100000),
    pageSize: boundedInteger(params.get("pageSize"), 10, 1, 100),
    sortBy: sortKeys.includes(requestedSort) ? requestedSort : "createdAt",
    sortDirection: params.get("sortDirection") === "asc" ? "asc" : "desc",
    scope: params.get("scope") === "mine" ? "mine" : "all",
  };
}

function relationName(relation: DatabaseProject["clients"]) {
  if (Array.isArray(relation)) return relation[0]?.name ?? "Unassigned client";
  return relation?.name ?? "Unassigned client";
}

function relationCode(relation: DatabaseProject["clients"]) {
  const client = Array.isArray(relation) ? relation[0] : relation;
  return client?.code ?? "";
}

function managerName(relation: DatabaseProject["project_managers"]) {
  if (Array.isArray(relation)) return relation[0]?.display_name ?? "Unassigned";
  return relation?.display_name ?? "Unassigned";
}

function projectIdForMarket(code: string, market: MarketIdentityRow, marketCount: number) {
  return marketProjectId(code, market.country_code, marketCount > 1 ? market.market_number : undefined);
}

function toProject(row: DatabaseProject, metrics?: ProjectMetrics): Project {
  const countryCode = row.project_markets?.[0]?.country_code ?? "";
  return {
    id: row.project_code,
    name: row.project_name,
    client: relationName(row.clients),
    clientCode: relationCode(row.clients),
    clientPo: row.client_po ?? "",
    market: (countryNames[countryCode] ?? countryCode) || "Not set",
    marketCountryCode: countryCode,
    marketProjectIds: row.project_markets?.map((market, _, markets) => projectIdForMarket(row.project_code, market, markets.length)).sort(),
    marketCount: row.project_markets?.length ?? 0,
    hasCountrySurveyLinks: row.project_markets?.some((market) => Boolean(market.survey_url)) ?? false,
    type: row.project_type ?? "Not set",
    manager: row.project_manager_name || managerName(row.project_managers),
    secondaryManager: row.secondary_manager ? managerName(row.secondary_manager) : "",
    salesPerson: row.sales_owner ? managerName(row.sales_owner) : "",
    secondaryManagerId: row.secondary_project_manager_id ?? undefined,
    salesPersonId: row.sales_person_id ?? undefined,
    status: row.status,
    starts: metrics?.starts ?? 0,
    reached: metrics?.reached ?? 0,
    l24: metrics?.live_hits_l24 ?? 0,
    completes: metrics?.completes ?? 0,
    terminates: metrics?.terminates ?? 0,
    overQuota: metrics?.over_quota ?? 0,
    qualityTerm: metrics?.quality_term ?? 0,
    abandons: metrics?.abandons ?? 0,
    inProgress: metrics?.in_progress ?? 0,
    abandonRate: Number(metrics?.abandon_rate ?? 0),
    incidenceRate: Number(metrics?.incidence_rate ?? 0),
    conversionRate: Number(metrics?.conversion_rate ?? 0),
    testStarts: metrics?.test_starts ?? 0,
    testCompletes: metrics?.test_completes ?? 0,
    testTerminates: metrics?.test_terminates ?? 0,
    testOverQuota: metrics?.test_over_quota ?? 0,
    testQualityTerm: metrics?.test_quality_term ?? 0,
    cpi: Number(row.client_cpi ?? 0),
    quota: row.quota ?? undefined,
    category: row.category ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startDate: row.start_date ?? undefined,
    endDate: row.end_date ?? undefined,
    surveyUrl: row.survey_url ?? undefined,
    testSurveyUrl: row.test_survey_url ?? undefined,
    surveyParameters: Array.isArray(row.survey_parameters) ? row.survey_parameters as Array<{ name: string; value: string }> : [],
    securityTerminateUrl: row.security_terminate_url ?? undefined,
    geoSecurityEnabled: row.geo_security_enabled === true,
    segment: row.segment ?? "",
    surveyMultiLink: row.survey_multi_link === true,
    campaignBanner: row.campaign_banner ?? "HIDE",
    securityControls: row.security_controls && typeof row.security_controls === "object" ? row.security_controls as Record<string, boolean> : {},
    prescreeningQuestions: Array.isArray(row.prescreening_questions) ? row.prescreening_questions as Array<{ question: string; answerType: string }> : [],
    averageDurationSeconds: metrics?.average_duration_seconds ?? 0,
    lastComplete: metrics?.last_complete_at ? new Date(metrics.last_complete_at).toISOString() : "Not started",
    lastEventAt: metrics?.last_event_at ? new Date(metrics.last_event_at).toISOString() : undefined,
  };
}

function statusSummary(projects: Array<Pick<Project, "status" | "completes">>) {
  const result: Record<ProjectStatus, number> = { PENDING: 0, LIVE: 0, PAUSED: 0, ID_SUBMITTED: 0, INVOICED: 0, CLOSED: 0 };
  for (const project of projects) result[project.status] += 1;
  return { statuses: result, totalCompletes: projects.reduce((total, project) => total + project.completes, 0) };
}

function facetsFor(projects: Project[]) {
  return {
    clients: Array.from(new Set(projects.map((project) => project.client))).sort(),
    managers: Array.from(new Set(projects.map((project) => project.manager))).sort().map((manager) => ({ value: manager, label: manager })),
    salesPeople: [{ value: "UNASSIGNED", label: "Unassigned" }, ...Array.from(new Set(projects.map((project) => project.salesPerson).filter(Boolean))).sort().map((name) => ({ value: name, label: name }))],
    types: Array.from(new Set([...projectTypes, ...projects.map((project) => project.type)])).sort(),
    statuses,
  };
}

function mockList(query: ProjectListQuery) {
  const term = query.q.toLowerCase();
  const projectId = parseProjectIdSearch(query.projectId);
  const filtered = mockProjects.filter((project) => {
    const matchesTerm = !term || [project.name, project.client, project.clientPo, project.market].some((value) => value.toLowerCase().includes(term));
    const matchesProjectId = projectId.country
      ? visibleProjectIds(project).some((id) => id === query.projectId || (!projectId.marketNumber && id.startsWith(`${query.projectId}-`)))
      : project.id.toUpperCase().includes(projectId.code);
    return matchesTerm
      && matchesProjectId
      && (!query.client || project.client === query.client)
      && (!query.manager || project.manager === query.manager)
      && (!query.salesPerson || (query.salesPerson === "UNASSIGNED" ? !project.salesPerson : project.salesPerson === query.salesPerson))
      && (!query.statuses.length || query.statuses.includes(project.status))
      && (!query.type || project.type === query.type)
      && (!query.from || Boolean(project.createdAt && project.createdAt.slice(0, 10) >= query.from))
      && (!query.to || Boolean(project.createdAt && project.createdAt.slice(0, 10) <= query.to));
  });
  const sortValue = (project: Project) => {
    if (query.sortBy === "code") return project.id;
    if (query.sortBy === "name") return project.name;
    if (query.sortBy === "status") return project.status;
    if (query.sortBy === "cpi") return project.cpi;
    return project.createdAt ?? project.id;
  };
  filtered.sort((left, right) => {
    const a = sortValue(left);
    const b = sortValue(right);
    const comparison = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
    return query.sortDirection === "asc" ? comparison : -comparison;
  });
  const start = (query.page - 1) * query.pageSize;
  const total = filtered.length;
  return {
    data: filtered.slice(start, start + query.pageSize),
    meta: {
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      source: "mock" as const,
      canOperate: true,
      workspaceRole: "PM" as const,
      fullPortfolio: true,
      facets: facetsFor(mockProjects),
      summary: statusSummary(filtered),
    },
  };
}

function parseCreatePayload(payload: Record<string, unknown> | null) {
  if (!payload || typeof payload.projectName !== "string" || !payload.projectName.trim()) return null;
  const suppliedMarkets = Array.isArray(payload.markets) ? parseMarkets({ markets: payload.markets }) : null;
  if (Array.isArray(payload.markets) && !suppliedMarkets) return null;
  const legacyQuota = Number(payload.quota);
  const clientCpi = Number(payload.clientCpi);
  const legacyLoi = payload.loi === null || payload.loi === undefined || payload.loi === "" ? null : Number(payload.loi);
  const legacyIncidence = payload.incidence === null || payload.incidence === undefined || payload.incidence === "" ? null : Number(payload.incidence);
  const markets = suppliedMarkets ?? [{ countryCode: String(payload.countryCode ?? "IN").trim().toUpperCase(), languageCode: String(payload.languageCode ?? "en").trim().toLowerCase(), targetQuota: legacyQuota, expectedLoiMinutes: legacyLoi, expectedIr: legacyIncidence }];
  const firstMarket = markets[0];
  const quota = markets.reduce((total, market) => total + Number(market.targetQuota), 0);
  if (!Number.isInteger(quota) || quota < 1 || quota > 2147483647 || !Number.isFinite(clientCpi) || clientCpi < 0
    || !firstMarket || !validCountryCodes.has(firstMarket.countryCode) || !validLanguageCodes.has(firstMarket.languageCode)
    || (!suppliedMarkets && ((legacyLoi !== null && (!Number.isInteger(legacyLoi) || legacyLoi < 1)) || (legacyIncidence !== null && (!Number.isFinite(legacyIncidence) || legacyIncidence < 0 || legacyIncidence > 100))))) return null;
  const urls = [payload.surveyUrl, payload.testSurveyUrl].map((value) => String(value ?? "").trim());
  if (urls.some((value) => value && (!/^https?:\/\//i.test(value) || value.length > 2048))) return null;
  const respondentVariable = safeSurveyParameterName(payload.respondentVariable);
  if (payload.addAutomaticParameters !== false && payload.respondentVariable && !respondentVariable) return null;
  if (suppliedMarkets && countrySurveyError(suppliedMarkets, respondentVariable, markets.length > 1)) return null;
  const countryLinks = suppliedMarkets?.some((market) => market.surveyUrl);
  const surveyParameters = payload.addAutomaticParameters === false ? [] : countryLinks ? automaticSurveyParameters("", respondentVariable || "rid") : automaticSurveyParameters(urls[0], respondentVariable || undefined);
  const supplierAssignments = Array.isArray(payload.supplierAssignments) ? payload.supplierAssignments.map((value) => { const item = value as Record<string, unknown>; return { name: String(item.name ?? "").trim(), supplier_cpi: Number(item.supplierCpi ?? 0) }; }) : [];
  if (supplierAssignments.length > 100 || supplierAssignments.some((item) => !item.name || !Number.isFinite(item.supplier_cpi) || item.supplier_cpi < 0) || new Set(supplierAssignments.map((item) => item.name.toLowerCase())).size !== supplierAssignments.length) return null;
  const questions = Array.isArray(payload.prescreeningQuestions) ? payload.prescreeningQuestions.slice(0, 5).map((value) => { const item = value as Record<string, unknown>; return { question: String(item.question ?? "").trim().slice(0, 500), answerType: String(item.answerType ?? "SINGLE_SELECT").trim().slice(0, 40) }; }).filter((item) => item.question) : [];
  const securityControls = payload.securityControls && typeof payload.securityControls === "object" ? payload.securityControls as Record<string, boolean> : {};
  return {
    p_project_name: payload.projectName.trim(),
    p_client_name: String(payload.client ?? "").trim(),
    p_client_po: String(payload.clientPo ?? "").trim() || null,
    p_project_type: String(payload.type ?? "Consumer").trim(),
    p_category: String(payload.category ?? "").trim() || null,
    p_client_cpi: clientCpi,
    p_quota: quota,
    p_country_code: firstMarket.countryCode,
    p_language_code: firstMarket.languageCode,
    p_expected_loi_minutes: firstMarket.expectedLoiMinutes,
    p_expected_ir: firstMarket.expectedIr,
    p_supplier_assignments: supplierAssignments,
    p_survey_url: urls[0] || null, p_test_survey_url: urls[1] || null, p_survey_parameters: surveyParameters,
    geoSecurityEnabled: payload.geoSecurityEnabled === true,
    referenceSetup: { segment: String(payload.segment ?? "").trim().slice(0, 120) || null, survey_multi_link: payload.surveyMultiLink === true, campaign_banner: payload.campaignBanner === "SHOW" ? "SHOW" : "HIDE", security_controls: securityControls, prescreening_questions: questions },
    endDate: dateValue(String(payload.endDate ?? "")) || null,
    markets,
  };
}

function parseUpdatePayload(payload: Record<string, unknown> | null) {
  if (!payload || typeof payload.projectName !== "string" || !payload.projectName.trim()) return null;
  const quota = Number(payload.quota);
  const clientCpi = Number(payload.clientCpi);
  const endDate = dateValue(String(payload.endDate ?? "")) || null;
  if (!Number.isInteger(quota) || quota < 1 || quota > 2147483647 || !Number.isFinite(clientCpi) || clientCpi < 0) return null;
  return {
    p_project_name: payload.projectName.trim(), p_client_po: String(payload.clientPo ?? "").trim(),
    p_project_type: String(payload.type ?? "").trim(), p_category: String(payload.category ?? "").trim(),
    p_client_cpi: clientCpi, p_quota: quota, p_end_date: endDate,
  };
}

function requestedTransition(payload: Record<string, unknown> | null) {
  const status = String(payload?.status ?? "").toUpperCase() as ProjectStatus;
  return statuses.includes(status) ? status : null;
}

function parseMarkets(payload: Record<string, unknown> | null): ProjectMarket[] | null {
  if (!payload || !Array.isArray(payload.markets) || payload.markets.length < 1 || payload.markets.length > 50) return null;
  const markets = payload.markets.map((value) => {
    const market = (value ?? {}) as Record<string, unknown>;
    return { countryCode: String(market.countryCode ?? "").trim().toUpperCase(), languageCode: String(market.languageCode ?? "").trim().toLowerCase(), targetQuota: Number(market.targetQuota), expectedLoiMinutes: Number(market.expectedLoiMinutes), expectedIr: market.expectedIr === "" || market.expectedIr == null ? NaN : Number(market.expectedIr), surveyUrl: String(market.surveyUrl ?? "").trim().replace(/^https?:/i, (protocol) => protocol.toLowerCase()) };
  });
  const valid = markets.every((market) => validCountryCodes.has(market.countryCode) && validLanguageCodes.has(market.languageCode) && Number.isInteger(market.targetQuota) && market.targetQuota > 0 && Number.isInteger(market.expectedLoiMinutes) && market.expectedLoiMinutes > 0 && Number.isFinite(market.expectedIr) && market.expectedIr >= 0 && market.expectedIr <= 100);
  return valid && markets.reduce((sum, market) => sum + market.targetQuota, 0) <= 2147483647 && !countrySurveyError(markets) ? markets : null;
}

function marketRow(row: DatabaseMarket, projectId: string): ProjectMarket {
  return { id: row.id, projectId, countryCode: row.country_code, languageCode: row.language_code, targetQuota: row.target_quota, expectedLoiMinutes: row.expected_loi_minutes, expectedIr: Number(row.expected_ir), surveyUrl: row.survey_url ?? "", completes: row.completes, reserved: row.reserved, remaining: row.remaining };
}

function supplierSurveyLinks(origin: string | undefined, assignmentId: string | undefined, projectCode: string, markets: MarketLinkRow[] = []) {
  const countryLinks = origin && assignmentId ? markets.map((market) => {
    const liveLink = assignmentLaunchTemplate(origin, assignmentId, market.id);
    return { countryCode: market.country_code, projectId: projectIdForMarket(projectCode, market, markets.length), liveLink, testLink: `${liveLink}&mode=test` };
  }).sort((a, b) => a.projectId.localeCompare(b.projectId)) : [];
  const liveLink = markets.length > 1 ? "" : countryLinks[0]?.liveLink ?? (origin && assignmentId ? assignmentLaunchTemplate(origin, assignmentId) : "");
  return { countryLinks, liveLink, testLink: liveLink ? `${liveLink}&mode=test` : "", shortLink: liveLink };
}

async function projectCountryMarkets(env: SupabaseEnv, authorization: string, organizationId: string, code: string) {
  const rows = await supabaseJson<DatabaseMarket[]>(env, "/rest/v1/rpc/read_project_country_markets_v2", authorization, {
    method: "POST", body: JSON.stringify({ p_organization_id: organizationId, p_project_code: code }),
  });
  return rows.map((row) => marketRow(row, projectIdForMarket(code.toUpperCase(), row, rows.length)));
}

function parseAssignments(payload: Record<string, unknown> | null): SupplierAssignment[] | null {
  if (!payload || !Array.isArray(payload.assignments) || payload.assignments.length > 100) return null;
  const assignments = payload.assignments.map((value) => {
    const item = value as Record<string, unknown>;
    return { supplierId: String(item.supplierId ?? ""), supplierProjectId: String(item.supplierProjectId ?? "").trim(), supplierCpi: Number(item.supplierCpi), targetQuota: Number(item.targetQuota), status: String(item.status ?? "PENDING").toUpperCase() as SupplierAssignment["status"] };
  });
  const validStatuses = ["PENDING", "ACTIVE", "PAUSED", "CLOSED"];
  const valid = assignments.every((item) => item.supplierId.length > 0 && Number.isFinite(item.supplierCpi) && item.supplierCpi >= 0 && Number.isInteger(item.targetQuota) && item.targetQuota > 0 && validStatuses.includes(item.status));
  return valid && new Set(assignments.map((item) => item.supplierId)).size === assignments.length ? assignments : null;
}

function assignmentRow(row: { id?: string; supplier_id: string; supplier_project_id: string | null; supplier_cpi: number | string; target_quota: number; status: SupplierAssignment["status"]; suppliers?: { name: string; redirect_token?: string; redirect_mode?: string } | { name: string; redirect_token?: string; redirect_mode?: string }[] | null; supplier_name?: string; test_starts?: number; test_completes?: number; test_terminates?: number; test_over_quota?: number; test_quality_term?: number; starts?: number; reached?: number; completes?: number; terminates?: number; over_quota?: number; quality_term?: number; incidence_rate?: number | string | null; conversion_rate?: number | string | null; cost?: number | string }, projectCode: string, origin?: string, markets?: MarketLinkRow[]) {
  const relation = Array.isArray(row.suppliers) ? row.suppliers[0] : row.suppliers;
  return { id: row.id, supplierId: row.supplier_id, supplierName: row.supplier_name ?? relation?.name ?? "Supplier", supplierProjectId: row.supplier_project_id ?? "", supplierCpi: Number(row.supplier_cpi), targetQuota: row.target_quota, status: row.status, redirectMode: relation?.redirect_mode ?? "STATIC", ...supplierSurveyLinks(origin, row.id, projectCode, markets), testStarts: row.test_starts ?? 0, testCompletes: row.test_completes ?? 0, testTerminates: row.test_terminates ?? 0, testOverQuota: row.test_over_quota ?? 0, testQualityTerm: row.test_quality_term ?? 0, starts: row.starts ?? 0, reached: row.reached ?? 0, completes: row.completes ?? 0, terminates: row.terminates ?? 0, overQuota: row.over_quota ?? 0, qualityTerm: row.quality_term ?? 0, incidenceRate: Number(row.incidence_rate ?? 0), conversionRate: Number(row.conversion_rate ?? 0), cost: Number(row.cost ?? 0) };
}

const databaseSortColumns: Record<ProjectSortKey, string> = { createdAt: "created_at", code: "project_code", name: "project_name", status: "status", cpi: "client_cpi" };

function ownershipSchemaUnavailable(error: unknown) {
  return error instanceof SupabaseRequestError && error.status === 400
    && ["42703", "PGRST200", "PGRST204"].includes(error.code ?? "");
}

function projectSelect(clientRelation: string, ownership: boolean, filterMarket = false) {
  const base = `id,project_code,project_name,client_po,project_type,category,project_manager_id,project_manager_name,status,client_cpi,quota,start_date,end_date,survey_url,test_survey_url,survey_parameters,security_terminate_url,geo_security_enabled,segment,survey_multi_link,campaign_banner,security_controls,prescreening_questions,created_at,updated_at,${clientRelation},project_managers:user_profiles!projects_manager_profile_fkey(display_name),project_markets(country_code,market_number,survey_url)${filterMarket ? ",market_match:project_markets!inner(country_code)" : ""}`;
  return ownership ? `${base},secondary_project_manager_id,sales_person_id,secondary_manager:user_profiles!projects_secondary_project_manager_id_fkey(display_name),sales_owner:user_profiles!projects_sales_person_id_fkey(display_name)` : base;
}

async function supabaseList(env: ProjectApiEnv, authorization: string, query: ProjectListQuery, canOperate: boolean, userId: string, workspaceRole: "OWNER" | "ADMIN" | "PM" | "ANALYST" | "MEMBER") {
  const clientFilter = postgrestText(query.client);
  const clientRelation = clientFilter ? "clients!inner(name,code)" : "clients(name,code)";
  const projectId = parseProjectIdSearch(postgrestText(query.projectId));
  const select = projectSelect(clientRelation, true, Boolean(projectId.country));
  const params = new URLSearchParams({ select, order: `${databaseSortColumns[query.sortBy]}.${query.sortDirection}` });
  const search = postgrestText(query.q);
  if (search) params.set("or", `(project_name.ilike.*${search}*,client_po.ilike.*${search}*)`);
  if (projectId.country) {
    params.set("project_code", `eq.${projectId.code}`);
    params.set("market_match.country_code", `eq.${projectId.country}`);
    if (projectId.marketNumber) params.set("market_match.market_number", `eq.${projectId.marketNumber}`);
  } else if (projectId.code) {
    params.set("project_code", `ilike.*${projectId.code}*`);
  }
  if (clientFilter) params.set("clients.name", `eq.${clientFilter}`);
  if (query.statuses.length === 1) params.set("status", `eq.${query.statuses[0]}`);
  else if (query.statuses.length > 1) params.set("status", `in.(${query.statuses.join(",")})`);
  if (query.type) params.set("project_type", `eq.${postgrestText(query.type)}`);
  if (query.from) params.set("created_at", `gte.${query.from}T00:00:00Z`);
  if (query.to) params.set("created_at", `lte.${query.to}T23:59:59.999Z`);
  if (query.manager === "UNASSIGNED") params.set("project_manager_id", "is.null");
  else if (query.manager.startsWith("NAME:")) params.set("project_manager_name", `eq.${postgrestText(query.manager.slice(5))}`);
  else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(query.manager)) params.set("project_manager_id", `eq.${query.manager}`);
  if (query.salesPerson === "UNASSIGNED") params.set("sales_person_id", "is.null");
  else if (uuid.test(query.salesPerson)) params.set("sales_person_id", `eq.${query.salesPerson}`);
  if (query.scope === "mine" && userId) params.set("project_manager_id", `eq.${userId}`);

  const rangeStart = (query.page - 1) * query.pageSize;
  const requestOptions = { headers: { Prefer: "count=exact", Range: `${rangeStart}-${rangeStart + query.pageSize - 1}` } };
  let ownershipAvailable = true;
  let response: Response;
  try { response = await supabaseRequest(env, `/rest/v1/projects?${params}`, authorization, requestOptions); }
  catch (error) {
    if (!ownershipSchemaUnavailable(error)) throw error;
    ownershipAvailable = false;
    params.set("select", projectSelect(clientRelation, false, Boolean(projectId.country)));
    params.delete("sales_person_id");
    response = await supabaseRequest(env, `/rest/v1/projects?${params}`, authorization, requestOptions);
  }
  const rows = await response.json() as DatabaseProject[];
  const countHeader = response.headers.get("content-range") ?? "";
  const total = Number.parseInt(countHeader.split("/")[1] ?? "", 10);

  const codes = rows.map((row) => row.project_code);
  const metricRows = codes.length ? await supabaseJson<ProjectMetrics[]>(env, `/rest/v1/project_event_metrics?select=*&project_code=in.(${codes.join(",")})`, authorization) : [];
  const metrics = new Map(metricRows.map((row) => [row.project_code, row]));
  const facetScope = query.scope === "mine" && userId ? `&project_manager_id=eq.${encodeURIComponent(userId)}` : "";
  const facetRows = await supabaseJson<Array<Pick<DatabaseProject, "project_type" | "project_manager_id" | "project_manager_name" | "project_managers" | "sales_person_id" | "sales_owner" | "status" | "clients">>>(
    env,
    `/rest/v1/projects?select=project_type,project_manager_id,project_manager_name,status,clients(name),project_managers:user_profiles!projects_manager_profile_fkey(display_name)${ownershipAvailable ? ",sales_person_id,sales_owner:user_profiles!projects_sales_person_id_fkey(display_name)" : ""}&order=created_at.desc&limit=1000${facetScope}`,
    authorization,
  );
  const facetProjects = facetRows.map((row) => ({
    client: relationName(row.clients), manager: { value: row.project_manager_id ?? (row.project_manager_name ? `NAME:${row.project_manager_name}` : "UNASSIGNED"), label: row.project_manager_name || managerName(row.project_managers) }, salesPerson: { value: row.sales_person_id ?? "UNASSIGNED", label: row.sales_owner ? managerName(row.sales_owner) : "Unassigned" }, type: row.project_type ?? "Not set", status: row.status, completes: 0,
  }));
  const allClients = await supabaseJson<Array<{ name: string }>>(env, "/rest/v1/clients?select=name&order=name.asc&limit=1000", authorization);
  const salesAssignmentUnavailable = !ownershipAvailable && query.salesPerson && query.salesPerson !== "UNASSIGNED";
  const resolvedTotal = salesAssignmentUnavailable ? 0 : Number.isFinite(total) ? total : rows.length;
  return {
    data: salesAssignmentUnavailable ? [] : rows.map((row) => toProject(row, metrics.get(row.project_code))),
    meta: {
      total: resolvedTotal,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(resolvedTotal / query.pageSize)),
      source: "supabase" as const,
      canOperate,
      workspaceRole,
      fullPortfolio: ["OWNER", "ADMIN", "PM"].includes(workspaceRole),
      facets: {
        clients: Array.from(new Set(allClients.map((item) => item.name))).sort(),
        managers: Array.from(new Map(facetProjects.map((project) => [project.manager.value, project.manager])).values()).sort((a, b) => a.label.localeCompare(b.label)),
        salesPeople: Array.from(new Map(facetProjects.map((project) => [project.salesPerson.value, project.salesPerson])).values()).sort((a, b) => a.label.localeCompare(b.label)),
        types: Array.from(new Set([...projectTypes, ...facetProjects.map((project) => project.type)])).sort(),
        statuses,
      },
      summary: statusSummary(facetProjects),
    },
  };
}

export async function handleProjectsApi(request: Request, pathname: string, env: ProjectApiEnv): Promise<Response | null> {
  const geoMatch = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/geo-security$/i);
  if (geoMatch && request.method === "PUT") {
    const code = geoMatch[1].toUpperCase();
    const body = await request.json().catch(() => null) as { enabled?: unknown } | null;
    if (typeof body?.enabled !== "boolean") return Response.json({ error: "Choose whether to enable the country lock." }, { status: 400 });
    if (!isSupabaseConfigured(env)) {
      if (!mockProjects.some((project) => project.id === code)) return Response.json({ error: "Project not found" }, { status: 404 });
      return Response.json({ data: { enabled: body.enabled } });
    }
    const access = await authorizeWorkspace(request, env, workspacePermissions.operate);
    if (!access.ok) return authorizationError(access);
    try {
      const capability = await getProjectCapabilities(env, access.authorization, code);
      if (!capability?.can_operate) return Response.json({ error: "Project editor access is required" }, { status: 403 });
      const enabled = await supabaseJson<boolean>(env, "/rest/v1/rpc/configure_project_geo_security", access.authorization, {
        method: "POST",
        body: JSON.stringify({ p_project_code: code, p_enabled: body.enabled, p_organization_id: access.membership.organization_id }),
      });
      return Response.json({ data: { enabled } });
    } catch (error) {
      if (error instanceof SupabaseRequestError && error.detail === "Add a project market before enabling the country lock") {
        return Response.json({ error: error.detail }, { status: 409 });
      }
      return Response.json({ error: "The project country lock could not be saved." }, { status: 502 });
    }
  }
  if (!isSupabaseConfigured(env)) {
    if (pathname === "/api/projects/specifications" && request.method === "GET") { const codes = new URL(request.url).searchParams.get("codes")?.split(",").map((code) => code.toUpperCase()) ?? []; return Response.json({ data: mockProjects.filter((project) => !codes.length || codes.includes(project.id)).map((project) => ({ projectCode: project.id, liveSurveyUrl: project.surveyUrl ?? "", testSurveyUrl: project.testSurveyUrl ?? "", surveyParameters: project.surveyParameters ?? [{ name: "PID", value: "{{project_id}}" }, { name: "RID", value: "{{respondent_id}}" }], markets: [{ countryCode: "IN", languageCode: "en", targetQuota: project.quota ?? 500, expectedLoiMinutes: 12, expectedIr: 40 }], suppliers: [{ supplierName: "CPX Research", supplierProjectId: "CPX-1048", supplierCpi: 7.5, targetQuota: 250, status: "ACTIVE" }], eligibilityRules: [], quotaCells: [] })) }); }
    if (pathname === "/api/projects" && request.method === "GET") return Response.json(mockList(readListQuery(request)));
    if (pathname === "/api/projects" && request.method === "POST") {
      const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!parseCreatePayload(payload)) return Response.json({ error: "Valid project name, quota and CPI are required" }, { status: 400 });
      return Response.json({ data: { id: "ROP-1049", status: "PENDING", createdAt: new Date().toISOString() }, meta: { source: "mock" } }, { status: 201 });
    }
    const mockDetail = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)$/i);
    if (mockDetail && request.method === "GET") {
      const project = mockProjects.find((item) => item.id.toLowerCase() === mockDetail[1].toLowerCase());
      return project ? Response.json({ data: project, meta: { source: "mock", canOperate: true } }) : Response.json({ error: "Project not found" }, { status: 404 });
    }
    if (mockDetail && request.method === "PATCH") {
      const project = mockProjects.find((item) => item.id.toLowerCase() === mockDetail[1].toLowerCase());
      if (!project) return Response.json({ error: "Project not found" }, { status: 404 });
      const update = parseUpdatePayload(await request.json().catch(() => null) as Record<string, unknown> | null);
      if (!update) return Response.json({ error: "Valid project name, quota, CPI and dates are required" }, { status: 400 });
      return Response.json({ data: { ...project, name: update.p_project_name, clientPo: update.p_client_po, type: update.p_project_type, category: update.p_category, cpi: update.p_client_cpi, quota: update.p_quota, endDate: update.p_end_date ?? undefined }, meta: { source: "mock" } });
    }
    const mockTransition = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/transitions$/i);
    if (mockTransition && request.method === "POST") {
      const project = mockProjects.find((item) => item.id.toLowerCase() === mockTransition[1].toLowerCase());
      if (!project) return Response.json({ error: "Project not found" }, { status: 404 });
      const transitionPayload = await request.json().catch(() => null) as Record<string, unknown> | null;
      const status = requestedTransition(transitionPayload);
      if (status === "LIVE" && transitionPayload?.launchConfirmed !== true) return Response.json({ error: "Confirm the launch readiness check before moving the project live" }, { status: 400 });
      if (!status || !canTransition(project.status, status)) return Response.json({ error: `Cannot move a ${project.status} project to ${status ?? "that status"}` }, { status: 409 });
      return Response.json({ data: { id: project.id, previousStatus: project.status, status }, meta: { source: "mock" } });
    }
    const mockMarkets = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/markets$/i);
    if (mockMarkets && request.method === "GET") return Response.json({ data: [{ id: "market-demo", projectId: marketProjectId(mockMarkets[1].toUpperCase(), "IN"), countryCode: "IN", languageCode: "en", targetQuota: 500, expectedLoiMinutes: 12, expectedIr: 40 }], meta: { source: "mock" } });
    if (mockMarkets && request.method === "PUT") {
      const markets = parseMarkets(await request.json().catch(() => null) as Record<string, unknown> | null);
      return markets ? Response.json({ data: markets, meta: { source: "mock" } }) : Response.json({ error: "Valid, unique market rows are required" }, { status: 400 });
    }
    const mockAssignments = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/suppliers$/i);
    if (mockAssignments && request.method === "GET") { const base = assignmentLaunchTemplate(new URL(request.url).origin, "00000000-0000-4000-8000-000000000001"); return Response.json({ data: [{ id: "assignment-cpx", supplierId: "supplier-cpx", supplierName: "CPX Research", supplierProjectId: "CPX-1048", supplierCpi: 7.5, targetQuota: 250, status: "ACTIVE", testLink: `${base}&mode=test`, liveLink: base, testStarts: 0, starts: 0, reached: 0, completes: 0, terminates: 0, overQuota: 0, qualityTerm: 0, incidenceRate: 0, cost: 0 }], meta: { source: "mock" } }); }
    if (mockAssignments && request.method === "PUT") {
      const assignments = parseAssignments(await request.json().catch(() => null) as Record<string, unknown> | null);
      return assignments ? Response.json({ data: assignments, meta: { source: "mock" } }) : Response.json({ error: "Valid, unique supplier assignments are required" }, { status: 400 });
    }
    return null;
  }

  try {
    if (pathname === "/api/projects/specifications" && request.method === "GET") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.read); if (!access.ok) return authorizationError(access);
      const codes = (new URL(request.url).searchParams.get("codes") ?? "").split(",").map((code) => code.trim().toUpperCase()).filter((code) => /^[A-Z]{2,10}-[A-Z0-9-]+$/.test(code)).slice(0, 100);
      if (!codes.length) return Response.json({ data: [] });
      const canExportLinks = workspacePermissions.operate.includes(access.membership.role as "OWNER" | "ADMIN" | "PM"); const supplierFields = canExportLinks ? "name,redirect_token,redirect_mode" : "name,redirect_mode";
      type SpecRow = { id: string; project_code: string; survey_url: string | null; test_survey_url: string | null; survey_parameters: unknown; project_markets: DatabaseMarket[]; project_suppliers: Array<{ id: string; supplier_project_id: string | null; supplier_cpi: number | string; target_quota: number; status: string; suppliers: { name: string; redirect_mode: string } | { name: string; redirect_mode: string }[] }>; project_eligibility_rules: Array<{ variable_key: string; operator: string; values: string[]; required: boolean; active: boolean; sort_order: number }>; project_quota_cells: Array<{ id: string; name: string; target_quota: number; priority: number; active: boolean; conditions: unknown }> };
      const rows = await supabaseJson<SpecRow[]>(env, `/rest/v1/projects?select=id,project_code,survey_url,test_survey_url,survey_parameters,project_markets(id,country_code,market_number,language_code,target_quota,expected_loi_minutes,expected_ir,survey_url),project_suppliers(id,supplier_project_id,supplier_cpi,target_quota,status,suppliers(${supplierFields})),project_eligibility_rules(variable_key,operator,values,required,active,sort_order),project_quota_cells(id,name,target_quota,priority,active,conditions)&project_code=in.(${codes.join(",")})`, access.authorization);
      const projectIds = rows.map((row) => row.id); const quotaMetrics = projectIds.length ? await supabaseJson<Array<{ quota_cell_id: string; completes: number; reserved: number; remaining: number }>>(env, `/rest/v1/project_quota_cell_metrics?select=quota_cell_id,completes,reserved,remaining&project_id=in.(${projectIds.join(",")})`, access.authorization) : []; const quotaByCell = new Map(quotaMetrics.map((item) => [item.quota_cell_id, item])); const origin = new URL(request.url).origin;
      const data = rows.map((row) => ({ projectCode: row.project_code, liveSurveyUrl: row.survey_url ?? "", testSurveyUrl: row.test_survey_url ?? "", surveyParameters: Array.isArray(row.survey_parameters) ? row.survey_parameters : [], markets: row.project_markets.map((market, _, markets) => marketRow(market, projectIdForMarket(row.project_code, market, markets.length))), suppliers: row.project_suppliers.map((assignment) => { const supplier = Array.isArray(assignment.suppliers) ? assignment.suppliers[0] : assignment.suppliers; return { supplierName: supplier?.name ?? "Supplier", supplierProjectId: assignment.supplier_project_id ?? "", supplierCpi: Number(assignment.supplier_cpi), targetQuota: assignment.target_quota, status: assignment.status, redirectMode: supplier?.redirect_mode ?? "", ...supplierSurveyLinks(canExportLinks ? origin : undefined, assignment.id, row.project_code, row.project_markets) }; }), eligibilityRules: row.project_eligibility_rules.map((rule) => ({ variableKey: rule.variable_key, operator: rule.operator, values: rule.values, required: rule.required, active: rule.active, sortOrder: rule.sort_order })), quotaCells: row.project_quota_cells.map((cell) => ({ name: cell.name, targetQuota: cell.target_quota, priority: cell.priority, active: cell.active, conditions: cell.conditions, ...quotaByCell.get(cell.id) })) }));
      return Response.json({ data, meta: { source: "supabase" } }, { headers: { "cache-control": "private, no-store" } });
    }
    if (pathname === "/api/projects" && request.method === "GET") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.read);
      if (!access.ok) return authorizationError(access);
      await reconcileAbandoned(env);
      const result = await supabaseList(env, access.authorization, readListQuery(request), workspacePermissions.operate.includes(access.membership.role as "OWNER" | "ADMIN" | "PM"), access.membership.user_id ?? "", access.membership.role);
      return Response.json(result, { headers: { "cache-control": "private, no-store" } });
    }
    if (pathname === "/api/projects" && request.method === "POST") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.operate);
      if (!access.ok) return authorizationError(access);
      const payload = parseCreatePayload(await request.json().catch(() => null) as Record<string, unknown> | null);
      if (!payload || !payload.p_client_name) return Response.json({ error: "Valid project name, client, quota and CPI are required" }, { status: 400 });
      const { geoSecurityEnabled, referenceSetup, markets, endDate, ...createPayload } = payload;
      let created: { project_id: string; project_code: string; status: ProjectStatus } | undefined;

      try {
        const atomicRows = await supabaseJson<Array<{ project_id: string; project_code: string; status: ProjectStatus }>>(
          env,
          "/rest/v1/rpc/create_project_atomic",
          access.authorization,
          {
            method: "POST",
            body: JSON.stringify({
              p_project_name: createPayload.p_project_name,
              p_client_name: createPayload.p_client_name,
              p_client_po: createPayload.p_client_po,
              p_type: createPayload.p_project_type,
              p_category: createPayload.p_category,
              p_client_cpi: createPayload.p_client_cpi,
              p_currency: "USD",
              p_survey_url: createPayload.p_survey_url,
              p_test_survey_url: createPayload.p_test_survey_url,
              p_survey_parameters: createPayload.p_survey_parameters,
              p_supplier_assignments: createPayload.p_supplier_assignments,
              p_markets: markets,
              p_geo_security_enabled: Boolean(geoSecurityEnabled),
              p_reference_setup: { ...referenceSetup, end_date: endDate },
            }),
          }
        );
        created = atomicRows[0];
      } catch (error) {
        const missingAtomicFunction = error instanceof SupabaseRequestError && ["PGRST202", "42883"].includes(error.code ?? "");
        if (!missingAtomicFunction || markets.some((market) => "surveyUrl" in market && market.surveyUrl)) throw error;
        const rows = await supabaseJson<Array<{ project_id: string; project_code: string; status: ProjectStatus }>>(env, "/rest/v1/rpc/create_project_with_market_v4", access.authorization, { method: "POST", body: JSON.stringify(createPayload) });
        created = rows[0];
        if (!created) throw new Error("Supabase did not return the created project");
        if (markets.length > 1) await supabaseJson(env, "/rest/v1/rpc/replace_project_markets", access.authorization, { method: "POST", body: JSON.stringify({ p_project_code: created.project_code, p_markets: markets.map((market) => ({ country_code: market.countryCode, language_code: market.languageCode, target_quota: market.targetQuota, expected_loi_minutes: market.expectedLoiMinutes, expected_ir: market.expectedIr })) }) });
        if (geoSecurityEnabled) await supabaseJson(env, "/rest/v1/rpc/configure_project_geo_security", access.authorization, { method: "POST", body: JSON.stringify({ p_project_code: created.project_code, p_enabled: true }) });
        await supabaseRequest(env, `/rest/v1/projects?id=eq.${created.project_id}`, access.authorization, { method: "PATCH", body: JSON.stringify(referenceSetup) });
      }

      if (!created) throw new Error("Supabase did not return the created project");
      return Response.json({ data: { id: created.project_code, databaseId: created.project_id, status: created.status }, meta: { source: "supabase" } }, { status: 201 });
    }
    const detailMatch = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)$/i);
    if (detailMatch && request.method === "GET") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.read);
      if (!access.ok) return authorizationError(access);

      // SECURITY: Check project access BEFORE fetching sensitive data to prevent IDOR
      const capability = await getProjectCapabilities(env, access.authorization, detailMatch[1]);
      if (!capability?.can_access) {
        return Response.json({ error: "Project not found" }, { status: 404 });
      }

      await reconcileAbandoned(env);
      const code = encodeURIComponent(detailMatch[1]);
      let rows: DatabaseProject[];
      try { rows = await supabaseJson<DatabaseProject[]>(env, `/rest/v1/projects?select=${projectSelect("clients(name,code)", true)}&project_code=eq.${code}&limit=1`, access.authorization); }
      catch (error) {
        if (!ownershipSchemaUnavailable(error)) throw error;
        rows = await supabaseJson<DatabaseProject[]>(env, `/rest/v1/projects?select=${projectSelect("clients(name,code)", false)}&project_code=eq.${code}&limit=1`, access.authorization);
      }
      if (!rows[0]) return Response.json({ error: "Project not found" }, { status: 404 });
      const metricRows = await supabaseJson<ProjectMetrics[]>(env, `/rest/v1/project_event_metrics?select=*&project_code=eq.${code}&limit=1`, access.authorization);
      return Response.json({ data: toProject(rows[0], metricRows[0]), meta: { source: "supabase", canOperate: capability?.can_operate === true, canReview: capability?.can_review === true, canManageAccess: capability?.can_manage_access === true } }, { headers: { "cache-control": "private, no-store" } });
    }
    const marketsMatch = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/markets$/i);
    if (marketsMatch && request.method === "GET") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.read);
      if (!access.ok) return authorizationError(access);
      const data = await projectCountryMarkets(env, access.authorization, access.membership.organization_id, marketsMatch[1]);
      return Response.json({ data, meta: { source: "supabase" } }, { headers: { "cache-control": "private, no-store" } });
    }
    if (marketsMatch && request.method === "PUT") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.operate);
      if (!access.ok) return authorizationError(access);
      const capability = await getProjectCapabilities(env, access.authorization, marketsMatch[1]);
      if (!capability?.can_operate) return Response.json({ error: "Project editor access is required" }, { status: 403 });
      const markets = parseMarkets(await request.json().catch(() => null) as Record<string, unknown> | null);
      if (!markets) return Response.json({ error: "Enter one row per country with a valid target and distinct survey destinations." }, { status: 400 });
      const code = marketsMatch[1].toUpperCase();
      const organizationId = access.membership.organization_id;
      const rows = await supabaseJson<Array<{ id: string }>>(env, `/rest/v1/projects?select=id&organization_id=eq.${encodeURIComponent(organizationId)}&project_code=eq.${encodeURIComponent(code)}&limit=1`, access.authorization);
      if (!rows[0]) return Response.json({ error: "Project not found" }, { status: 404 });
      await supabaseRequest(env, "/rest/v1/rpc/save_project_country_markets", access.authorization, {
        method: "POST", body: JSON.stringify({ p_project_id: rows[0].id, p_markets: markets }),
      });
      const data = await projectCountryMarkets(env, access.authorization, organizationId, code);
      return Response.json({ data, meta: { source: "supabase" } });
    }
    const assignmentsMatch = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/suppliers$/i);
    if (assignmentsMatch && request.method === "GET") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.read);
      if (!access.ok) return authorizationError(access);
      const projectCode = assignmentsMatch[1].toUpperCase();
      const capability = await getProjectCapabilities(env, access.authorization, projectCode); const supplierFields = capability?.can_operate ? "name,redirect_token,redirect_mode" : "name,redirect_mode";
      const rows = await supabaseJson<Array<{ id: string; supplier_id: string; supplier_project_id: string | null; supplier_cpi: number | string; target_quota: number; status: SupplierAssignment["status"]; suppliers: { name: string; redirect_token?: string; redirect_mode?: string } | { name: string; redirect_token?: string; redirect_mode?: string }[]; projects: { project_code: string; project_markets?: MarketLinkRow[] } }>>(env, `/rest/v1/project_suppliers?select=id,supplier_id,supplier_project_id,supplier_cpi,target_quota,status,suppliers(${supplierFields}),projects!inner(project_code,project_markets(id,country_code,market_number))&projects.project_code=eq.${encodeURIComponent(projectCode)}&order=created_at.asc`, access.authorization);
      let metricRows: Array<{ supplier_id: string; test_starts?: number; starts: number; reached: number; completes: number; terminates: number; over_quota: number; quality_term: number; incidence_rate: number | string | null; cost: number | string }>;
      try {
        metricRows = await supabaseJson(env, `/rest/v1/project_supplier_event_metrics?select=supplier_id,test_starts,test_completes,test_terminates,test_over_quota,test_quality_term,starts,reached,completes,terminates,over_quota,quality_term,incidence_rate,conversion_rate,cost&project_code=eq.${encodeURIComponent(projectCode)}`, access.authorization);
      } catch {
        // Keep supplier delivery readable during a staged Worker-before-schema rollout.
        // Test traffic remains unavailable until migration 023 is applied.
        metricRows = await supabaseJson(env, `/rest/v1/project_supplier_event_metrics?select=supplier_id,starts,reached,completes,terminates,over_quota,quality_term,incidence_rate,cost&project_code=eq.${encodeURIComponent(projectCode)}`, access.authorization);
      }
      const metrics = new Map(metricRows.map((row) => [row.supplier_id, row]));
      return Response.json({ data: rows.map((row) => assignmentRow({ ...row, ...metrics.get(row.supplier_id) }, projectCode, capability?.can_operate ? new URL(request.url).origin : undefined, row.projects?.project_markets)), meta: { source: "supabase", canOperate: capability?.can_operate === true } });
    }
    if (assignmentsMatch && request.method === "PUT") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.operate);
      if (!access.ok) return authorizationError(access);
      const capability = await getProjectCapabilities(env, access.authorization, assignmentsMatch[1]);
      if (!capability?.can_operate) return Response.json({ error: "Project editor access is required" }, { status: 403 });
      const assignments = parseAssignments(await request.json().catch(() => null) as Record<string, unknown> | null);
      if (!assignments) return Response.json({ error: "Valid, unique supplier assignments are required" }, { status: 400 });
      const rows = await supabaseJson<Array<{ id: string; supplier_id: string; supplier_name: string; supplier_project_id: string | null; supplier_cpi: number | string; target_quota: number; status: SupplierAssignment["status"] }>>(env, "/rest/v1/rpc/replace_project_suppliers", access.authorization, { method: "POST", body: JSON.stringify({ p_project_code: assignmentsMatch[1].toUpperCase(), p_assignments: assignments.map((item) => ({ supplier_id: item.supplierId, supplier_project_id: item.supplierProjectId, supplier_cpi: item.supplierCpi, target_quota: item.targetQuota, status: item.status })) }) });
      return Response.json({ data: rows.map((row) => assignmentRow(row, assignmentsMatch[1].toUpperCase())), meta: { source: "supabase" } });
    }
    if (detailMatch && request.method === "PATCH") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.operate);
      if (!access.ok) return authorizationError(access);
      const capability = await getProjectCapabilities(env, access.authorization, detailMatch[1]);
      if (!capability?.can_operate) return Response.json({ error: "Project editor access is required" }, { status: 403 });
      const update = parseUpdatePayload(await request.json().catch(() => null) as Record<string, unknown> | null);
      if (!update) return Response.json({ error: "Valid project name, quota, CPI and dates are required" }, { status: 400 });
      await supabaseJson(env, "/rest/v1/rpc/update_project_core_v4", access.authorization, { method: "POST", body: JSON.stringify({ p_project_code: detailMatch[1].toUpperCase(), ...update }) });
      return Response.json({ data: { id: detailMatch[1].toUpperCase(), ...update }, meta: { source: "supabase" } });
    }
    const transitionMatch = pathname.match(/^\/api\/projects\/([A-Z]{2,10}-[A-Z0-9-]+)\/transitions$/i);
    if (transitionMatch && request.method === "POST") {
      const access = await authorizeWorkspace(request, env, workspacePermissions.operate);
      if (!access.ok) return authorizationError(access);
      const capability = await getProjectCapabilities(env, access.authorization, transitionMatch[1]);
      if (!capability?.can_operate) return Response.json({ error: "Project editor access is required" }, { status: 403 });
      const transitionPayload = await request.json().catch(() => null) as Record<string, unknown> | null;
      const status = requestedTransition(transitionPayload);
      if (status === "LIVE" && transitionPayload?.launchConfirmed !== true) return Response.json({ error: "Confirm the launch readiness check before moving the project live" }, { status: 400 });
      if (!status) return Response.json({ error: "A valid target status is required" }, { status: 400 });
      const rows = await supabaseJson<Array<{ project_code: string; previous_status: ProjectStatus; status: ProjectStatus }>>(env, "/rest/v1/rpc/transition_project_state", access.authorization, { method: "POST", body: JSON.stringify({ p_project_code: transitionMatch[1].toUpperCase(), p_next_status: status }) });
      const changed = rows[0];
      return Response.json({ data: { id: changed?.project_code, previousStatus: changed?.previous_status, status: changed?.status }, meta: { source: "supabase" } });
    }
  } catch (error) {
    const databaseError = error instanceof SupabaseRequestError ? error : null;
    if (databaseError?.code === "RO410") return Response.json({ error: "The project has reached its quota. Increase the target before resuming fieldwork." }, { status: 409 });
    if (databaseError?.code === "RO422") return Response.json({ error: databaseError.detail ?? "Check the project quota and market settings." }, { status: 422 });
    console.error("project_database_request_failed", { pathname, status: databaseError?.status, code: databaseError?.code, message: error instanceof Error ? error.message : "Unknown error" });
    const reference = databaseError?.code ? ` (${databaseError.code})` : "";
    const message = databaseError?.status === 404
      ? `The project creation function is unavailable while the database schema cache refreshes${reference}`
      : databaseError?.detail
          ? `The database rejected ${request.method === "GET" ? "project data" : "the project"}: ${databaseError.detail}${reference}`
          : `The project database request failed${reference}`;
    return Response.json({ error: message }, { status: 502 });
  }
  return null;
}
