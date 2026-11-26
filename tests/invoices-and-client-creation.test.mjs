import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
});

const { handleInvoicesApi } = await import("../worker/routes/invoices.ts");
const { handleDirectoriesApi } = await import("../worker/routes/directories.ts");
const env = { SUPABASE_URL: "https://db.example", SUPABASE_ANON_KEY: "test-public-key" };

function post(path, body, authorized = true) {
  return new Request(`https://workspace.example${path}`, {
    method: "POST",
    headers: authorized ? { authorization: "Bearer test", "content-type": "application/json" } : {},
    body: JSON.stringify(body),
  });
}

test("invoice creation scopes project lookup to the workspace and returns stored amounts", async (t) => {
  const path = "/api/invoices";
  const invoice = { number: "INV-ROP-42", total: 29.9, billableCompletes: 2, lines: [{ quantity: 2, rate: 14.95, amount: 29.9 }] };
  const upstream = t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test");
    if (url.pathname.endsWith("/organization_members")) return Response.json([{ organization_id: "org-1", role: "ADMIN" }]);
    assert.equal(url.pathname, "/rest/v1/rpc/issue_project_invoice");
    assert.deepEqual(JSON.parse(init.body), { p_organization_id: "org-1", p_project_code: "ROP-42" });
    return Response.json(invoice);
  });
  const unauthorized = await handleInvoicesApi(post(path, { projectCode: "ROP-42" }, false), path, env);
  assert.equal(unauthorized.status, 401);
  const invalid = await handleInvoicesApi(post(path, { projectCode: "../projects" }), path, env);
  assert.equal(invalid.status, 400);
  const created = await handleInvoicesApi(post(path, { projectCode: "rop-42", organizationId: "other", total: 0 }), path, env);
  assert.equal(created.status, 200);
  assert.deepEqual((await created.json()).data, invoice);
  assert.equal(upstream.mock.callCount(), 3);
});

test("invoice endpoints require workspace administrator access", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => Response.json([{ organization_id: "org-1", role: "PM" }]));
  const path = "/api/invoices";
  const headers = { authorization: "Bearer test" };
  assert.equal((await handleInvoicesApi(new Request(`https://workspace.example${path}`, { headers }), path, env)).status, 403);
  assert.equal((await handleInvoicesApi(post(path, { projectCode: "ROP-42" }), path, env)).status, 403);
  assert.equal(upstream.mock.callCount(), 2);
});

test("client POST omits absent respondent parameter and gives duplicate names and codes a clear error", async (t) => {
  const path = "/api/clients";
  let duplicate = false;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/organization_members")) return Response.json([{ organization_id: "org-1", role: "OWNER" }]);
    assert.equal(url.pathname, "/rest/v1/clients");
    const body = JSON.parse(init.body);
    assert.equal(body.organization_id, "org-1");
    assert.equal(body.respondent_parameter, undefined);
    if (duplicate) return Response.json({ code: "23505", message: "contains private conflicting values" }, { status: 409 });
    return Response.json([{ ...body, id: "client-id" }]);
  });
  const form = { name: "Client QA", code: "CQA" };
  const created = await handleDirectoriesApi(post(path, form), path, env);
  assert.equal(created.status, 201);
  assert.equal((await created.json()).data.name, form.name);
  duplicate = true;
  const conflict = await handleDirectoriesApi(post(path, form), path, env);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, "A client with that name or code already exists.");
});
