import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
  return nextResolve(specifier, context);
} });

const { handleProjectsApi } = await import("../worker/routes/projects.ts");
const { countrySurveyError } = await import("../worker/domain/survey-url.ts");
const { projectRoutingColumns } = await import("../src/features/projects/project-export.ts");
const env = { SUPABASE_URL: "https://db.example", SUPABASE_ANON_KEY: "public" };
const za = { countryCode: "ZA", languageCode: "en", targetQuota: 60, expectedLoiMinutes: 30, expectedIr: 40, surveyUrl: "https://survey.example/start?survey=ZA&rid=XXXX" };
const ng = { ...za, countryCode: "NG", targetQuota: 40, surveyUrl: "https://survey.example/start?survey=NG&rid=XXXX" };
const input = { projectName: "Country Study", client: "QA Client", clientCpi: 4, respondentVariable: "rid", surveyMultiLink: true };

function createRequest(markets, overrides = {}) {
  return new Request("https://workspace.example/api/projects", {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ ...input, ...overrides, markets }),
  });
}

test("create sends each country's survey URL and complete target in one atomic request", async (t) => {
  let payload;
  const upstream = t.mock.method(globalThis, "fetch", async (input, init) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/organization_members")) return Response.json([{ organization_id: "org", role: "OWNER" }]);
    assert.equal(path, "/rest/v1/rpc/create_project_atomic");
    payload = JSON.parse(init.body);
    return Response.json([{ project_id: "qa-project", project_code: "ROP-9001", status: "PENDING" }]);
  });
  const response = await handleProjectsApi(createRequest([za, ng]), "/api/projects", env);
  assert.equal(response.status, 201);
  assert.deepEqual(payload.p_markets, [za, ng]);
  assert.deepEqual(payload.p_survey_parameters[0], { name: "rid", value: "{{transaction_id}}" });
  assert.equal(upstream.mock.callCount(), 2);
});

test("duplicate countries and survey destinations with only a different RID are refused", async () => {
  const duplicate = { ...ng, surveyUrl: "https://survey.example/start?rid=DIFFERENT&survey=ZA#ignored" };
  assert.match(countrySurveyError([za, duplicate]), /distinct survey destination/);
  assert.match(countrySurveyError([za, { ...ng, countryCode: "ZA", languageCode: "fr" }]), /one market row per country/);
  for (const markets of [[za, duplicate], [za, { ...ng, surveyUrl: "" }], [za, { ...ng, countryCode: "ZA" }], [za, { ...ng, targetQuota: 1.5 }]]) {
    assert.equal((await handleProjectsApi(createRequest(markets), "/api/projects", {})).status, 400);
  }
  const noCountryDestinations = [za, ng].map((market) => ({ ...market, surveyUrl: "" }));
  assert.equal((await handleProjectsApi(createRequest(noCountryDestinations, { surveyMultiLink: false }), "/api/projects", {})).status, 400);
});

test("project CSV routing fields include each country link", () => {
  const fields = new Map(projectRoutingColumns({ supplierAssignments: [{
    supplierName: "Panel",
    status: "ACTIVE",
    countryLinks: [{ countryCode: "ZA", liveLink: "/l/a/za", testLink: "/l/a/za?mode=test" }, { countryCode: "NG", liveLink: "/l/a/ng", testLink: "/l/a/ng?mode=test" }],
  }] }));
  assert.equal(fields.get("Routing live links"), "ZA /l/a/za | NG /l/a/ng");
  assert.equal(fields.get("Routing test links"), "ZA /l/a/za?mode=test | NG /l/a/ng?mode=test");
});
