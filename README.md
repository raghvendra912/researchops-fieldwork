# ResearchOps

A working research fieldwork operations application: organization overview, workspace-wide Project Center, controlled project creation, ISO country/language markets, contact directories, supplier traffic controls, masked respondent routing, event metrics, respondent/analytics exports, and a Cloudflare Worker API.

## Development status

Read [PROJECT_TRACKER.md](PROJECT_TRACKER.md) before continuing development. It is the source of truth for implemented features, the complete roadmap, acceptance criteria, blockers, required credentials, verification history, and the exact next task. Update it before ending every development session.

## Hosted staging

The publicly reachable hosted staging environment is available at:

```text
https://researchops-fieldwork.rav9912.chatgpt.site
```

It runs the Cloudflare Worker-compatible Vinext build through Sites and uses a hosted Supabase Free project in `ap-south-1`. The ResearchOps login remains mandatory and unauthenticated API requests are rejected. Migrations `001` through `020` and the local authentication/application records were migrated on 2026-08-29. Runtime credentials are managed by the hosting secret store and are not committed to this repository.

## Run locally

Requirements: Node.js 22.13 or newer and Docker Desktop running.

From the project folder, use these commands each time you want the complete local application with login and database support:

```powershell
npx supabase start
npm run dev
```

Open the local URL printed by Vite. When Supabase is not configured, the product runs in clearly labeled demo mode with realistic mock data. When credentials are present, `/login` uses Supabase email/password authentication and product routes require a valid session.

Run `npm install` once after first downloading the project or whenever dependencies change.

## Cloudflare Quick Tunnel

Quick Tunnels expose the local application at a temporary public `trycloudflare.com` URL. They are intended for development and demonstrations, not production.

Install `cloudflared` once on Windows:

```powershell
winget install --id Cloudflare.cloudflared
```

With Docker Desktop running, use these commands from the project folder to start the database, production application, health checks, and public tunnel:

```powershell
npx supabase start
npm run tunnel
```

Keep this terminal open. The command prints a fresh `https://...trycloudflare.com` address after the UI, API, database, and authentication checks pass. Press `Ctrl+C` to close the tunnel.

For development with live reload:

```powershell
npx supabase start
npm run tunnel:dev
```

Development mode runs on `http://127.0.0.1:3001` by default and keeps Vite hot reload active. The tunnel launcher validates the CSS using browser-style request headers because Vite otherwise returns its JavaScript hot-reload wrapper for a direct PowerShell request to a CSS module.

The script prints application, API, and database readiness before printing the public URL. It only reports the tunnel as verified after the public login page, stylesheet, API, and—when configured—the same-origin Supabase authentication gateway all respond correctly. The UI, Worker APIs, and local Supabase gateway use the same tunneled origin, so another device never tries to connect to the laptop's loopback address directly.

Every Quick Tunnel URL is temporary. If the tunnel process, Worker, Docker, or laptop stops, discard the old URL and run `npm run tunnel` again to get a fresh verified address.

### Temporary owner auto-login for testing

When `.env.testing` contains `DEV_AUTO_LOGIN=true`, the tunnel launcher prints a separate **Protected owner testing link**. Open that private link to enter the local workspace directly as its OWNER without using the login form. The normal tunnel URL still requires authentication, and the generated testing link changes whenever the tunnel workflow restarts.

Treat the protected link like a password and do not publish it. The service credential and generated browser session remain server-side/runtime-only and are not embedded in the frontend bundle. To restore normal login enforcement, delete `.env.testing` or change its setting to:

```text
DEV_AUTO_LOGIN=false
```

Never enable this testing switch in staging or production.

To stop the local Supabase containers when you are finished:

```powershell
npx supabase stop
```

## Supabase

Copy `.env.example` to `.env.local`, then supply your public Supabase URL and anon key. Never expose the service-role or provider secrets through a `VITE_` variable.

Apply the SQL files in `supabase/migrations/` in filename order. Migration `001_core_schema.sql` creates the tenant data model and Row Level Security policies. Later migrations add atomic onboarding and project creation, role-aware policies, audited lifecycle changes, multi-market quota replacement, persistent supplier assignments, workspace settings, opaque redirect tokens, contact and outcome configuration, survey routing, duration metrics, tenant-visible member profiles, commercial workflow states, durable project-manager display history, respondent outcome tracking, test/live traffic separation, versioned eligibility rules, atomic project/supplier/interlocked quota reservations, scoped access, repaired production RPC/RLS behavior, standardized outcome metrics, privacy-safe session context, controlled response-variable retention, respondent review/reconciliation, PM-wide portfolio visibility, performance indexes, tenant-checked secondary PM/sales assignments, supplier-scoped respondent references, optional privacy-limited geolocation security, reference workflow fields, client respondent-parameter configuration, browser-session routing context, operating-system session metadata, and access-controlled respondent network context. Apply through the highest numbered migration (currently `062`) before live verification. Review production table size and active traffic before applying the regular index builds in `037` or changing unique constraints in `039`.

Marketplace supply (migration `053`, numbered after the reserved `046`–`052`) lets the workspace broker its own suppliers' traffic into surveys listed on sample marketplaces (Cint, PureSpectrum, Dynata, Toluna style). It adds marketplaces, survey inventory, a qualification-code map, and a finance ledger. Operators (OWNER/ADMIN/PM) import an inventory feed (JSON or CSV), map the marketplace's qualification codes to eligibility variables, and import a survey as a pending project whose client is the marketplace. Each non-test complete then posts one revenue and one supplier-cost ledger row; marketplace completes stay `PENDING` until the marketplace confirms them through the signed `/api/marketplace-callbacks/:marketplaceId` endpoint (or its optional reversal window passes), and reversals are posted once and reverse both sides. Entry links can be HMAC-signed per marketplace. Secrets are never stored in the database: a marketplace names a server variable of the form `MARKETPLACE_<NAME>_SECRET`. The ledger records amounts in the project currency with no FX or tax assumption, and the provider-specific contracts (entry-link recipe, callback payloads) still use the generic adapter until each marketplace's sandbox documentation is available. Hosted `053` is not applied until explicitly approved.

Migration `054` adds the `routing_hits` log: every router hit, accepted or rejected, is recorded (hashed IP/user agent, target host only, decision, latency) in monthly partitions kept 90 days, and the router sets a 24-hour `ro_vid` visitor cookie. The maintenance cron creates and drops partitions; until `054` is applied, hit logging fails silently and routing is unaffected.

Entry latency: the router reads independent configuration concurrently and caches only slow-changing configuration (eligibility rules, quota cell definitions, marketplace entry config) in memory for up to `ROUTER_CONFIG_CACHE_SECONDS` seconds (default 60, max 60, `0` disables), so a rule edit can take up to that long to apply. Supplier, assignment and project status and the quota reservation are read fresh on every click. Entry redirects include a `Server-Timing: entry;dur=<ms>` header.

Migration `059` enforces LIVE status for every project-specific launch, including tests. Rejected launches display a ResearchOps error page before any survey activity is recorded. Previously admitted respondents can still return their outcomes. A project automatically moves to PAUSED when valid production completes reach its target. In Project Details → Security, the country lock allows only the project's market countries and terminates any unmatched or unverified location at entry. Use a unique supplier attempt reference for each live or test attempt.

L24 counts successful live survey entry redirects during the 24 hours ending at the time the project data is fetched. It uses the routing hit timestamp and excludes test traffic and rejected attempts. Use Refresh to fetch the current window.

Migration `060` adds project invoices. Owners and admins can create one invoice per project from Invoicing after respondent IDs are submitted. The saved invoice records the client and project details, delivery counts, billable completes, unit prices, and total. It excludes rejected, held, and previously reversed deliveries, and uses confirmed marketplace revenue for marketplace projects. Creating the invoice advances an ID-submitted project to INVOICED. Use Print or save PDF to export the saved invoice.

Migration `061` adds a separate client survey destination and opaque supplier launch link for each configured country. Operators paste the provider URLs under New Project or under Markets in Project Details. Each country launch routes to its saved destination and passes the attempt UUID as `rid`. Suppliers receive separate Live and Test templates by country. Legacy projects can use their shared links until country destinations are configured.

Migration `062` assigns a permanent number to every saved market. Project Center, Project Details, Markets, and supplier URL dialogs show market IDs such as `ROP-1189-KE` for a single country and `ROP-1189-KE-341` for a market on a multi-country project. Operators can search Project Center using the full market ID. Each market has its own masked Test and Live supplier links, including markets that use a shared client destination. The optional project Test URL takes precedence for Test traffic.

Edit the complete target in Project Details for a single country or edit each target under Markets for a multi-country project. The total is the sum of the country targets. Markets shows valid live completes, active reservations, and available slots separately. Country capacity is enforced on live launches. Test traffic does not consume capacity. Supplier and interlocked quota limits still apply.

When a live country reservation expires, a late complete can reclaim a slot if the project is live and its quotas have room. If the slot is unavailable, ResearchOps records Quota Full and uses the supplier's quota-full return. A retry preserves the recorded outcome.

The router also logs the outbound hops: `CLIENT_REDIRECT` (entry to the client survey) and `SUPPLIER_EXIT` (supplier terminate / quota-full / security redirects at entry, and `HANDOFF_OFFERED` when an outcome page is shown with a supplier return link), each with the target host only. Live entries from known hosting/cloud ASNs (built-in list plus optional `NETWORK_RISK_ASNS`, comma-separated) are never blocked; the START event is tagged `networkRisk = HOSTING_ASN`, and migration `058` turns that into an advisory MEDIUM fraud flag that does not affect billing.

Migration `055` adds signed client returns. A client names a Worker env var `CLIENT_<NAME>_SECRET` and a policy: `OFF` (default), `HOLD` (unsigned completes are accepted but held for review as `UNVERIFIED_RETURN`), or `REJECT` (unsigned returns are refused). The client signs browser returns with `h = hex(HMAC-SHA256(secret, "<session uuid>|<complete|terminate|quota-full|security-terminate>"))`, or POSTs `{rid,status}` to `/api/postbacks/<client token>` with `x-researchops-timestamp` and `x-researchops-signature = HMAC-SHA256(secret, "<timestamp>.<raw body>")`. A verified postback automatically dismisses an earlier unsigned hold. Independently, any complete with no recorded client hand-off is held as `NO_CLIENT_REACH`. Held completes stay out of valid completes, supplier cost and consumed quota until an operator dismisses or confirms the flag.

Migration `055` adds signed client returns. A client names a Worker env var `CLIENT_<NAME>_SECRET` and a policy: `OFF` (default), `HOLD` (unsigned completes are accepted but held for review as `UNVERIFIED_RETURN`), or `REJECT` (unsigned returns are refused). The client signs browser returns with `h = hex(HMAC-SHA256(secret, "<session uuid>|<complete|terminate|quota-full|security-terminate>"))`, or POSTs `{rid,status}` to `/api/postbacks/<client token>` with `x-researchops-timestamp` and `x-researchops-signature = HMAC-SHA256(secret, "<timestamp>.<raw body>")`. A verified postback automatically dismisses an earlier unsigned hold. Independently, any complete with no recorded client hand-off is held as `NO_CLIENT_REACH`. Held completes stay out of valid completes, supplier cost and consumed quota until an operator dismisses or confirms the flag. Owners and admins configure the policy and secret variable name under Clients -> Edit -> Return signing (the secret value is only ever set in hosting environment variables); the Fraud review page labels `UNVERIFIED_RETURN` and `NO_CLIENT_REACH` and notes they hold the complete. The Fraud review page also has a Held completes tab (count badge; Release dismisses the flag so the complete counts, Reject confirms it) and filters by rule type, status and project, which `GET /api/fraud-flags` accepts as `ruleCode`, `status` and `projectCode` (whitelisted, unknown values ignored).

Until migration `038` is applied, project list and detail reads use the existing schema and the ownership editor shows a pending-migration message; secondary PM and sales assignments cannot be saved.

Add your local and deployed `/reset-password` URLs to the Supabase Auth redirect allowlist before testing password recovery.

For a local Supabase stack:

```powershell
npm install supabase --save-dev
npx supabase init
npx supabase start
```

## Worker endpoints

- `GET /api/health`
- `GET /api/readiness`
- `GET /api/projects`
- `GET /api/projects/:projectId`
- `GET/PUT /api/projects/:projectId/ownership`
- `GET/PUT /api/projects/:projectId/eligibility`
- `GET/PUT /api/projects/:projectId/quota-cells`
- `POST /api/projects`
- `GET /api/organizations/current`
- `POST /api/organizations`
- `GET/POST /api/organization-members`
- `PATCH/DELETE /api/organization-members/:userId`
- `GET/POST /api/clients`
- `GET/POST /api/invoices`
- `PATCH /api/clients/:clientId`
- `PUT /api/projects/:projectId/geo-security`
- `GET/POST /api/suppliers`
- `PATCH /api/suppliers/:supplierId`
- `POST /api/events`
- `POST /api/callbacks/:provider`
- `POST /api/postbacks/:clientRedirectToken` (client server-to-server outcome; HMAC-signed, see Signed client returns)
- `GET/PUT /api/clients/:clientId/return-signing` (OWNER/ADMIN)
- `GET /api/respondents`
- `PATCH /api/respondents/:sessionId/review`
- `GET /api/respondents/:sessionId/timeline` (ordered router hits, survey events and review flags for one respondent; no hashes, IPs or full URLs; router hits are operator-only via RLS)
- `GET /api/routing/funnel?from=&to=&projectCode=&supplierId=&limit=&offset=` (operators only; per-supplier clicks, routed/rejected with decision breakdown, starts, reached, completes; default 30 days, max 92; calls migration `057` function `supplier_funnel_report` with the caller token)
- `GET/PUT /api/projects/:projectId/response-variables`
- `GET/PUT /api/projects/:projectId/screening-questions`
- `GET/PATCH /api/fraud-flags/:flagId`
- `GET /api/analytics`
- `GET/PATCH /api/notifications/:notificationId`
- `GET/PUT /api/notification-rules`
- `GET/POST /api/marketplaces`, `PATCH /api/marketplaces/:id` (OWNER/ADMIN to change)
- `POST /api/marketplaces/:id/sync` (JSON or CSV inventory; optional full snapshot)
- `GET/PUT/DELETE /api/marketplaces/:id/qualification-map`
- `GET /api/marketplace-surveys`, `POST /api/marketplace-surveys/:id/import`
- `GET /api/finance/summary`, `GET /api/finance/suppliers`, `POST /api/finance/reversals`, `POST /api/finance/confirmations`
- `POST /api/marketplace-callbacks/:marketplaceId` (signed server-to-server confirmations and reversals)
- `GET /api/cron/marketplace` (scheduled maintenance; requires `Authorization: Bearer $CRON_SECRET`)
- `GET /r/supplier/:token/test`
- `GET /r/supplier/:token/live?project=PRJ-...&respondent=...`
- `GET /l/:assignmentToken?arid=...` (masked project-specific launch)
- `GET /r/client/:token/:outcome`

Without Supabase configuration, these endpoints return demo data. With `SUPABASE_URL` and `SUPABASE_ANON_KEY` configured, project endpoints require the browser's bearer token and read/write through tenant-scoped Supabase policies. No service-role key is used for normal project operations.

`GET /api/projects` supports `q`, `projectId`, `client`, `manager`, `salesPerson`, `status`, `type`, `from`, `to`, `page`, `pageSize`, `sortBy`, `sortDirection`, and `scope`. Project Center and Overview request `scope=all`; RLS still limits ANALYST/MEMBER to explicitly granted projects. Responses include total results, total pages, filter options, and portfolio status counts.

Client records are administered by OWNER/ADMIN roles and contain contact and outcome configuration. Supplier records contain contacts, STATIC/DYNAMIC redirect mode, outcome destinations, and two supplier-level base routes. The directory `/test` route sends synthetic identifiers to a configured supplier return destination as a configuration check. Project details generate ready-to-send assignment-specific Test and Live links under `/l/:assignmentToken?arid=...`; these expose neither the project code/name nor the supplier identity, and the Worker resolves both internally. `arid` is the preferred supplier attempt parameter; legacy `respondent`, `rid`, and `uid` aliases and supplier `/live?project=...` links remain accepted for compatibility. The four separate client outcome links are for Complete, Terminate, Quota Full, and Security Terminate returns from the survey platform. Live launch links enforce project/supplier state, atomically reserve project/supplier and matching interlocked quota capacity, apply eligibility and fraud controls, record events, inject masked client callbacks, and return terminal outcomes to the supplier. Project-specific Test launches are counted separately and never reserve production quota. STATIC/DYNAMIC is currently stored as supplier metadata; vendor-specific redirect behavior and parameter contracts still require certification.

Project creation uses the compact single-page survey form and accepts the client Live survey URL directly. Each client may define its respondent parameter (for example `arid`, `vid`, or `pid`). The router first detects a placeholder parameter already present in the pasted link, then uses the client's configured parameter as its fallback, and maps it to the ResearchOps transaction ID automatically. Each real launch also appends the project ID and signed Complete, Terminate, Quota Full, and Security Terminate callback URLs.

Project creation supports multiple country/language markets with independent quota, LOI, and incidence values; the project target is their sum. The compact form keeps project, pre-screening, client, market, survey-link, and supplier inputs on one page, with `Add More Field` for another market row. OWNER/ADMIN users also receive a draggable ResearchOps Copilot that can rank conversion, audit missing or malformed links, and download an authorized portfolio CSV. Free-form model answers require a server-only `OPENAI_API_KEY`; the key must never be exposed to the browser or committed.

When `OPENAI_API_KEY` is configured, other Copilot questions use the admin-only `/api/assistant` endpoint and OpenAI Responses API. The server sends bounded, tenant-authorized project summaries, rate-limits requests, and never returns the API key to the client. Deterministic exports and operational checks stay application-controlled rather than allowing the model to execute arbitrary actions.

Respondent routing preserves two attempt identifiers: the supplier supplies its own unique reference in the project launch link, and ResearchOps creates a stable session UUID for that launch. The client survey receives the ResearchOps UUID as `{{respondent_id}}`/`rid`; its outcome return must send that UUID back. ResearchOps resolves the UUID to the stored supplier reference and returns the supplier reference, not the ResearchOps UUID, in the supplier destination. Client outcomes from surveys launched before this separation can still resolve the legacy supplier reference; ambiguous legacy references are rejected rather than attributed to the wrong supplier. Every recorded Complete, Terminate, Quota Full, or Quality Terminate callback renders a ResearchOps end page; when a supplier return is configured, the page shows a five-second countdown and Continue action before preserving the standard supplier handoff. The Respondents explorer and CSV show both IDs for reconciliation and accept searches by either ID. Migration `039` makes session and quota-reservation uniqueness assignment-scoped, so different suppliers may use the same external value on one project without sharing an internal session. Until `039` is applied, the router rejects a known cross-supplier collision. Apply `039` during a controlled database window and verify concurrent launches, quota accounting, terminal outcomes, and historical redirects before enabling external traffic with overlapping supplier values.

The Respondents page supports project filtering, risk/session context, separate internal and vendor review decisions, and an access-controlled CSV export containing the captured launch IP and hosting-edge city for new routed sessions. Project Center retains its project CSV and also produces a six-sheet XLSX fieldwork workbook covering project summary, survey logs (including detected country/region/city and geo-check result when enabled), screen conditions, quota status, vendor survey links, and allowlisted response variables. Geo security is opt-in per project for country-mismatch enforcement and uses hosting-edge location data rather than browser GPS. Historical sessions created before migration `045` cannot be backfilled with missing IP or city values. Analytics supports date-scoped CSV export across portfolio, supplier, client, and market sources.

## Structure

- `app/` — product routes and React UI
- `src/features/projects/` — project domain types and mock records
- `src/lib/` — API and Supabase clients
- `worker/` — Cloudflare Worker entry point and API routing
- `supabase/` — PostgreSQL migration and development seed
- `tests/` — server-render and API smoke tests

## Verify

```powershell
npm run build
npm test
npm run test:e2e
```

Complete product and technical behavior is documented in [docs/PRODUCT_AND_TECHNICAL_GUIDE.md](docs/PRODUCT_AND_TECHNICAL_GUIDE.md). The target user hierarchy and prioritized market-research gap analysis are in [docs/ROLE_HIERARCHY_AND_GAP_ANALYSIS.md](docs/ROLE_HIERARCHY_AND_GAP_ANALYSIS.md). Operational procedures are documented in [docs/OPERATIONS.md](docs/OPERATIONS.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Shared rate limiting

Migration `056` adds a Postgres-backed rate limiter (`check_rate_limit`, service role only). `checkSharedRateLimit` in `worker/lib/rate-limit.ts` uses it so limits hold across serverless instances, and falls back to the in-memory limiter if the database call fails or exceeds 800 ms. Postback endpoints use it today; call `purgeSharedRateLimitBuckets` from maintenance to prune stale buckets.
