import type { Invoice, InvoiceProject } from "../../src/features/projects/invoice.types";
import { projects } from "../../src/features/projects/mockProjects";
import { authorizationError, authorizeWorkspace, workspacePermissions } from "../lib/authorization";
import { requestId, safeLog } from "../lib/observability";
import { isSupabaseConfigured, SupabaseRequestError, supabaseJson, type SupabaseEnv } from "../lib/supabase";

const demoProject = projects[0];
const demoInvoice: Invoice = {
  number: `INV-${demoProject.id}`,
  issuedAt: "2026-11-26T00:00:00Z",
  workspaceName: "Demo workspace",
  projectCode: demoProject.id,
  projectName: demoProject.name,
  clientPo: demoProject.clientPo,
  clientName: demoProject.client,
  clientAddress: null,
  clientEmail: null,
  currency: "USD",
  total: demoProject.completes * demoProject.cpi,
  lines: [{ quantity: demoProject.completes, rate: demoProject.cpi, amount: demoProject.completes * demoProject.cpi }],
  liveStarts: demoProject.starts,
  reached: demoProject.reached,
  grossCompletes: demoProject.completes,
  validCompletes: demoProject.completes,
  billableCompletes: demoProject.completes,
};

export async function handleInvoicesApi(request: Request, pathname: string, env: SupabaseEnv): Promise<Response | null> {
  if (pathname !== "/api/invoices") return null;
  if (request.method !== "GET" && request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { allow: "GET, POST" } });
  }
  const headers = { "cache-control": "private, no-store" };
  const configured = isSupabaseConfigured(env);
  const workspace = configured ? await authorizeWorkspace(request, env, workspacePermissions.administer) : null;
  if (workspace && !workspace.ok) return authorizationError(workspace);
  try {
    if (request.method === "GET") {
      const search = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, 100);
      const data = workspace
        ? await supabaseJson<InvoiceProject[]>(env, "/rest/v1/rpc/list_invoice_projects", workspace.authorization, {
          method: "POST", body: JSON.stringify({ p_organization_id: workspace.membership.organization_id, p_search: search }),
        })
        : [`${demoProject.id} ${demoProject.name} ${demoProject.client}`.toLowerCase().includes(search.toLowerCase()) ? {
          project_code: demoProject.id, project_name: demoProject.name, client_name: demoProject.client, status: "ID_SUBMITTED", invoice: null,
        } : null].filter(Boolean);
      return Response.json({ data }, { headers });
    }

    const body = await request.json().catch(() => null) as { projectCode?: unknown } | null;
    const code = typeof body?.projectCode === "string" ? body.projectCode.trim().toUpperCase() : "";
    if (!/^[A-Z]{2,10}-[A-Z0-9-]{1,50}$/.test(code)) return Response.json({ error: "Choose a valid project." }, { status: 400, headers });
    if (!workspace && code !== demoProject.id) return Response.json({ error: "Project not found" }, { status: 404, headers });
    const data = workspace
      ? await supabaseJson<Invoice>(env, "/rest/v1/rpc/issue_project_invoice", workspace.authorization, {
        method: "POST", body: JSON.stringify({ p_organization_id: workspace.membership.organization_id, p_project_code: code }),
      })
      : demoInvoice;
    return Response.json({ data }, { headers });
  } catch (error) {
    if (error instanceof SupabaseRequestError) {
      if (error.code === "RO404") return Response.json({ error: "Project not found" }, { status: 404, headers });
      if (error.code === "RO422") return Response.json({ error: error.detail || "This project cannot be invoiced yet." }, { status: 422, headers });
      if (error.code === "42501") return Response.json({ error: "Workspace administrator access is required" }, { status: 403, headers });
    }
    safeLog("error", "invoice_database_request_failed", { requestId: requestId(request), code: error instanceof SupabaseRequestError ? error.code : undefined });
    return Response.json({ error: "The invoice request could not be completed." }, { status: 502, headers });
  }
}
