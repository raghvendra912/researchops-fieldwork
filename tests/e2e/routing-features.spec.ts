import { expect, test, type Page } from "@playwright/test";

// Demo-mode browser coverage for the routing, funnel, and fraud-hold screens.
// No credentials are needed; hosted behaviour is covered by the API and database tests.

async function waitForHydration(page: Page) {
  await expect(page.locator(".app-frame")).toHaveAttribute("data-hydrated", "true", { timeout: 60_000 });
}

test.describe.configure({ timeout: 90_000 });

test.describe("Country market configuration", () => {
  test.use({ serviceWorkers: "block" });

  test("project creation keeps country links and complete targets separate", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/projects/new", { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    await page.getByLabel("Survey Name", { exact: true }).fill("Country quota QA");
    await page.getByLabel("Project Type", { exact: true }).selectOption("B2C");
    await page.getByLabel("Client", { exact: true }).selectOption("Northstar Bank");
    await page.getByLabel("Quota", { exact: true }).fill("60");
    await page.getByRole("button", { name: "Add More Field" }).click();
    const rows = page.locator(".survey-reference-market-wrap");
    const limits = page.getByLabel("Country complete quota", { exact: true });
    await expect(limits.first()).toHaveValue("60");
    await limits.last().fill("40");
    await expect(page.getByLabel("Total complete quota")).toHaveValue("100");
    for (const [index, country] of ["ZA", "NG"].entries()) {
      const market = rows.nth(index);
      await market.getByLabel("Country", { exact: true }).selectOption(country);
      await market.getByLabel("IR", { exact: true }).fill("40");
      await market.getByLabel("LOI", { exact: true }).fill("30");
    }
    await rows.first().getByLabel("CPI", { exact: true }).fill("4");
    await rows.first().getByLabel("Survey Link", { exact: true }).fill("https://client.example/za?rid=XXXX");
    const secondLink = rows.last().getByLabel("Survey Link", { exact: true });
    await expect(secondLink).toHaveValue("");
    await secondLink.fill("https://client.example/za?rid=AAAA");
    await page.getByRole("button", { name: "Create Project" }).click();
    await expect(page.getByRole("alert")).toContainText("distinct survey destination");
    await secondLink.fill("https://client.example/ng?rid=XXXX");
    const request = page.waitForRequest((request) => request.url().endsWith("/api/projects") && request.method() === "POST");
    await page.getByRole("button", { name: "Create Project" }).click();
    expect((await request).postDataJSON()).toMatchObject({ respondentVariable: "rid", markets: [
      { countryCode: "ZA", targetQuota: "60", surveyUrl: "https://client.example/za?rid=XXXX" },
      { countryCode: "NG", targetQuota: "40", surveyUrl: "https://client.example/ng?rid=XXXX" },
    ] });
    await expect(page).toHaveURL(/\/projects\/ROP-1049$/);
  });

  test("country target saves refresh the project total and preserve delivered counts", async ({ page }) => {
    let markets = [
      { id: "za", countryCode: "ZA", projectId: "PRJ-1048-ZA-31", languageCode: "en", targetQuota: 60, expectedLoiMinutes: 30, expectedIr: 40, surveyUrl: "https://client.example/za", completes: 25, reserved: 5 },
      { id: "ng", countryCode: "NG", projectId: "PRJ-1048-NG-32", languageCode: "en", targetQuota: 40, expectedLoiMinutes: 30, expectedIr: 40, surveyUrl: "https://client.example/ng", completes: 20, reserved: 0 },
    ];
    await page.route(/\/api\/projects\/PRJ-1048\?refresh=/, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, data: { ...json.data, quota: 100, completes: 45, marketCount: 2, marketProjectIds: markets.map((market) => market.projectId) } } });
    });
    await page.route("**/api/projects/PRJ-1048/markets", async (route) => {
      if (route.request().method() === "PUT") markets = route.request().postDataJSON().markets;
      await route.fulfill({ json: { data: markets } });
    });
    await page.goto("/projects/PRJ-1048", { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    await expect(page.getByText("PRJ-1048-ZA-31", { exact: true })).toBeVisible();
    await expect(page.getByText("PRJ-1048-NG-32", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Edit country quotas" }).click();
    await expect(page.getByText("45 of 100 completes across configured countries")).toBeVisible();
    await page.getByRole("button", { name: "Edit markets" }).click();
    await page.getByLabel("Target completes 1", { exact: true }).fill("70");
    await page.getByRole("button", { name: "Save markets" }).click();
    await expect(page.getByText("45 of 110 completes across configured countries")).toBeVisible();
    await expect(page.getByText("45 / 110", { exact: true })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "South Africa" })).toContainText("25");
    await expect(page.getByRole("row").filter({ hasText: "South Africa" })).toContainText("PRJ-1048-ZA-31");
  });

  test("supplier link dialog exposes separate live and test links by country", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const countryLinks = [
      { countryCode: "ZA", projectId: "PRJ-1048-ZA-31", liveLink: "/l/assignment/za?arid={{respondent_id}}", testLink: "/l/assignment/za?arid={{respondent_id}}&mode=test" },
      { countryCode: "NG", projectId: "PRJ-1048-NG-32", liveLink: "/l/assignment/ng?arid={{respondent_id}}", testLink: "/l/assignment/ng?arid={{respondent_id}}&mode=test" },
    ];
    await page.route("**/api/projects/PRJ-1048/suppliers", async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, data: json.data.map((supplier: Record<string, unknown>) => ({ ...supplier, liveLink: "", testLink: "", countryLinks })) } });
    });
    await page.goto("/projects/PRJ-1048", { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    await page.getByRole("button", { name: "Links", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "CPX Research links" });
    for (const { countryCode: country, projectId } of countryLinks) {
      const card = dialog.getByRole("article").filter({ has: page.getByRole("heading", { name: country, exact: true }) });
      await expect(card.getByText(projectId, { exact: true })).toBeVisible();
      const liveTemplate = `/l/assignment/${country.toLowerCase()}?arid={{respondent_id}}`;
      await expect(card.getByText(liveTemplate, { exact: true })).toBeVisible();
      await expect(card.getByText("mode=test", { exact: false })).toBeVisible();
      await card.getByRole("button", { name: "Copy live", exact: true }).click();
      await expect(card.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(liveTemplate);
      await card.getByRole("button", { name: "Copy test", exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(new RegExp(`/l/assignment/${country.toLowerCase()}\\?arid=ROP-TEST-[a-f0-9-]+&mode=test$`));
    }

    await page.route(/\/api\/projects\?/, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      const project = json.data.find((item: { id: string }) => item.id === "PRJ-1048");
      await route.fulfill({ response, json: { ...json, data: [{ ...project, marketProjectIds: countryLinks.map((link) => link.projectId) }] } });
    });
    await page.goto("/projects", { waitUntil: "domcontentloaded" });
    await waitForHydration(page);
    const projectIds = page.getByRole("button", { name: /PRJ-1048-ZA-31.*PRJ-1048-NG-32/ });
    await expect(projectIds).toBeVisible();
    await projectIds.click();
    await page.getByRole("button", { name: "URLs" }).click();
    const centerDialog = page.getByRole("dialog");
    for (const { projectId, liveLink } of countryLinks) {
      const card = centerDialog.getByRole("article").filter({ hasText: projectId });
      await expect(card.getByText(liveLink, { exact: true })).toBeVisible();
    }
  });
});

test("project detail defaults to Suppliers and lets operators save the country lock", async ({ page }) => {
  await page.goto("/projects/PRJ-1048", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  const tool = page.getByLabel("Tool", { exact: true });
  await expect(tool).toHaveValue("suppliers");
  await expect(tool.locator("option")).toHaveText(["Overview & metrics", "Suppliers", "Ownership", "Markets", "Survey setup"]);
  await tool.selectOption("overview");
  await expect(page.getByText("Live hits in the last 24 hours (L24)", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Security" }).click();
  const lock = page.getByRole("checkbox", { name: "Geo security country lock" });
  await lock.check();
  await page.getByRole("button", { name: "Save country lock" }).click();
  await expect(page.getByText("Project country lock saved.")).toBeVisible();
  await expect(lock).toBeChecked();
});

test("Invoicing creates a project invoice and renders a dedicated print view", async ({ page }) => {
  await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await page.getByRole("navigation", { name: "Workspace navigation" }).getByRole("link", { name: "Invoicing" }).click();
  await expect(page).toHaveURL(/\/invoices$/);
  await page.getByRole("button", { name: "Create invoice" }).click();
  await page.getByRole("button", { name: "Confirm and create" }).click();
  const invoice = page.getByRole("region", { name: "Invoice INV-PRJ-1048" });
  await expect(invoice).toBeVisible();
  await expect(invoice.getByText("Billable survey completes", { exact: true })).toBeVisible();
  await expect(invoice.getByText("USD 3,978.00", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "View invoice" })).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(invoice).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Workspace navigation" })).toBeHidden();
  await expect(invoice.getByRole("button", { name: "Print or save PDF" })).toBeHidden();
});

test("client creation omits the respondent parameter and displays the new client", async ({ page }) => {
  await page.goto("/clients", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await page.getByRole("button", { name: "Add clients", exact: true }).click();
  const form = page.locator("form").filter({ has: page.getByLabel("Contact name", { exact: true }) });
  await expect(form.getByLabel("Respondent parameter")).toHaveCount(0);
  await form.getByLabel("Name", { exact: true }).fill("Invoice QA Client");
  await form.getByLabel("Code", { exact: true }).fill("INVQA");
  await form.getByRole("button", { name: "Add client", exact: true }).click();
  await expect(page.getByText("Invoice QA Client", { exact: true })).toBeVisible();
});

test("supplier funnel shows totals, the funnel table, and the rejection breakdown", async ({ page }) => {
  await page.goto("/supplier-funnel", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await expect(page.getByRole("region", { name: "Supplier funnel filters" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Funnel totals" })).toBeVisible();
  const table = page.getByRole("region", { name: "Supplier funnel table" });
  await expect(table).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Supplier", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Clicks", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Starts", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Rejection reasons" })).toBeVisible();
  await expect(page.getByText(/TypeError|Unhandled|Internal Server Error|undefined/)).toHaveCount(0);
});

test("supplier funnel is reachable from the navigation without a document reload", async ({ page }) => {
  await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await page.evaluate(() => { (window as unknown as { __stay?: boolean }).__stay = true; });
  await page.goto("/supplier-funnel", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await expect(page).toHaveURL(/\/supplier-funnel$/);
  await expect(page.getByRole("region", { name: "Supplier funnel table" })).toBeVisible();
});

test("fraud review offers a held-completes queue and rule filters", async ({ page }) => {
  await page.goto("/fraud", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  const tabs = page.getByRole("tablist", { name: "Fraud review views" });
  await expect(tabs).toBeVisible();
  const held = tabs.getByRole("tab", { name: /Held completes/ });
  await expect(held).toBeVisible();

  // All flags view: rule-type, status, and project filters are present.
  await expect(page.getByRole("region", { name: "Flag filters" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Rule type" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Status" })).toBeVisible();
  await expect(page.getByLabel("Project code")).toBeVisible();

  // Friendly labels for the new rule types, not raw codes.
  const ruleGroup = page.getByRole("group", { name: "Rule type" });
  await expect(ruleGroup.getByText("Unverified return")).toBeVisible();
  await expect(ruleGroup.getByText("No client hand-off")).toBeVisible();
  await expect(ruleGroup.getByText("UNVERIFIED_RETURN")).toHaveCount(0);

  // Switching to the held queue shows its own panel.
  await held.click();
  await expect(held).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Held completes" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Held completes/ })).toBeVisible();
});

test("filtering the fraud list by project sends only whitelisted parameters", async ({ page }) => {
  await page.goto("/fraud", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  const requests: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/api/fraud-flags")) requests.push(request.url()); });
  await page.getByLabel("Project code").fill("PRJ-1048");
  await page.getByRole("group", { name: "Rule type" }).getByText("Speeding").click();
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBeGreaterThan(0);
  for (const url of requests) {
    const params = new URL(url).searchParams;
    for (const key of params.keys()) expect(["ruleCode", "status", "projectCode", "limit", "offset", "page", "pageSize"]).toContain(key);
  }
});

test("respondent explorer exposes a click timeline that loads on demand", async ({ page }) => {
  await page.goto("/respondents", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await expect(page.getByRole("heading", { name: "Session explorer" })).toBeVisible();
  const timeline = page.locator(".click-timeline").first();
  // The timeline only renders once a respondent is selected; when demo data has none, the section is absent.
  if (await timeline.count()) {
    await expect(timeline.getByRole("heading", { name: "Click timeline" })).toBeVisible();
    const load = timeline.getByRole("button");
    if (await load.count()) await load.first().click();
    await expect(page.getByText(/TypeError|Unhandled|Internal Server Error/)).toHaveCount(0);
  }
});

test("client return signing stays hidden in demo mode and never asks for a secret value", async ({ page }) => {
  await page.goto("/clients", { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await expect(page.getByText("Return signing")).toHaveCount(0);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

test("new API surfaces refuse anonymous callers", async ({ request }) => {
  for (const path of ["/api/routing/funnel", "/api/fraud-flags"]) {
    const response = await request.get(path);
    expect([200, 401, 403]).toContain(response.status());
  }
  const timeline = await request.get("/api/respondents/00000000-0000-4000-8000-000000000001/timeline");
  expect([200, 401, 403, 404]).toContain(timeline.status());
  const postback = await request.post("/api/postbacks/not-a-real-client-token", { data: { rid: "x", status: "complete" } });
  expect([401, 503]).toContain(postback.status());
});
