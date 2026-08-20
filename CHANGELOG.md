# Changelog

## Unreleased — production hardening

### Performance and dashboard reliability

- Fixed a crash that emptied the "Derin Alan Analitiği" tab: the financial engine
  returns `null` for metrics it cannot compute (no cost column), while the client
  type still declared them as `number`, so `null.toLocaleString()` threw and React
  unmounted the whole view. Client specialized-analysis types are now re-exported
  from the server definition, missing metrics render as `—` with the reason, and
  the engine's warnings and source columns are shown.
- Added a render `ErrorBoundary` around dashboard tabs so a single bad value can
  no longer blank the entire screen.
- Fixed the dataset type used for deep analytics: it was read from `datasetIds[0]`
  (the oldest uploaded file) instead of the anchor dataset that drives the analysis
  group. `CombinedDataset` now exposes `anchorDatasetId`.
- Added an LRU parse cache so one dashboard request parses the CSV once instead of
  six to seven times.
- Added early exits and lazy distinct-value checks in `inferColumnKind`, plus an
  unambiguous-number fast path in `toNumber`; both are covered by equivalence tests
  against the previous implementation.
- Added a content-hash keyed result cache for `/api/dashboard/dynamic` and
  `/api/insights/auto`. The key contains every input that determines the result,
  so a data or type change produces a new key and stale results cannot be served.
- Measured on a 20.000-row / 1,8 MB dataset: `/api/dashboard/dynamic` 6,6 s → 1,7 s
  cold and 0,07 s warm; `/api/insights/auto` 5,4 s → 1,2 s cold and 0,07 s warm.
- Added an inline SVG favicon so browsers stop logging a `/favicon.ico` 404.

### User-facing correctness, found by walking every screen

Walked all nine navigation screens as a new user with real data and exercised the
actions a customer performs, rather than auditing internals.

- **The downloaded report carried a number 580× too large.** "Dashboard Raporu" showed
  a total of 187.716.499,64 where the true figure was 322.966,75. Column-level decimal
  inference had been applied to the sales engine and the forecast pipeline but not to
  `buildDatasetSummary`, which is what feeds both the dashboard headline and the CSV the
  user hands to their accountant. `buildDataProfile` and `selectTargetColumn` had the
  same gap; all three now share one decision per column, so the chart total and the headline
  can no longer disagree.
- **The risk engine reported "Sağlık Durumu: Mükemmel" without evaluating a single rule.**
  `overallHealthStatus` started at `EXCELLENT` and only degraded when a risk fired, so a
  file with no returns, churn or margin data produced a green badge and "Harika! Kritik
  bir iş riski tespit edilmedi". A shop owner reads that as "my business is fine"; the
  truthful sentence is "I found nothing to evaluate". The engine now counts how many
  rules actually had inputs, reports `UNKNOWN` when that count is zero, and the screen
  lists which data would enable an assessment.
- **Invite and password-reset links silently pointed at the wrong port.** `appLink` fell
  back to a hardcoded `localhost:3000` when `APP_URL` was unset, so the invitation mail
  went out with a dead link and the only symptom was the invited colleague saying "it
  doesn't work". Production now fails loudly on a missing `APP_URL`; development falls
  back to the port the server is actually listening on.
- Replaced engineer vocabulary on user-facing surfaces: "Kural Tabanlı Deterministik
  Karar Motoru (BI Engine)", "TF-IDF + NLP Motoru", "RAG & PDF Havuzu", "ETL İş Akışı",
  "RBAC rolleri" and "Median Imputation" now read as plain Turkish. A shopkeeper is the
  buyer; these labels described the implementation, not the value.

### The same column-level decision, applied everywhere it was still missing

Column-level inference of the decimal separator had been fixed in the sales engine,
the forecast pipeline, the accounting mapper and the dataset summary. A sweep of every
remaining per-value `toNumber` call found four more places doing it row by row, and a
real 1000-row retail file (`market_ay_once.csv`, plotly/datasets supermarket sales)
exposed a second, worse instance of the same class of bug in date parsing.

- **KPI alerts fired on numbers 97× too large.** `evaluateKpiDefinition` converted each
  cell on its own, so a column containing `12.50`, `8.75` and `1.234` summed to 4.677,30
  instead of 47,934 — and a "maximum 100" threshold reported a breach that had not
  happened. This is the path that writes notifications and calls outbound webhooks: a
  fabricated alarm costs more trust than a missing feature. `columnToNumbers` is now used
  for both the aggregation and the numeric-column list.
- **The financial engine, shown for accounting data, had the same defect** in revenue,
  cost, tax and gross columns: measured 4.677,30 revenue and 2.321,37 cost where the
  truth was 47,934 and 23,670.
- **The data profile carried its own copy of `toNumber` that stripped every dot** as a
  thousands separator, so the min/max/mean shown on screen disagreed with the numbers
  the analysis used. It also carried its own `Date.parse`-based date reader, which turned
  amounts like `1`, `2`, `3` into dates and listed a plain amount column as a "date
  column". Both local copies are gone; the profiler now uses the shared parser, and date
  statistics are computed only for columns actually classified as dates.
- **The ETL step wrote the corrupted numbers to disk.** `type_sync` rewrote `1.234` as
  `1234` and saved the result as a new dataset that becomes the analysis anchor — so the
  damage survived every later parser fix. Covered by a new `transform.test.ts`.
- **"Veriye Sor" answered with inflated totals and filtered the wrong rows.** The executor
  now resolves each column's separator once, before filtering, so the same column's total
  does not change scale depending on which filter the question applied.

- **373 of 1000 real dates were read in the wrong order.** The file is `aa/gg/yyyy` and
  covers January–March 2019; read value by value, `3/12/2019` became 3 December, and the
  three-month dataset appeared to span twelve months (Jan 352, Feb 303, Mar 345 became
  twelve buckets with invented April–December data). Every time-based output inherited it:
  the reported date range, monthly trends, the forecast series and "group by month"
  questions. The Python service already had this fix (`infer_dayfirst`); the TypeScript
  side did not. `inferDateOrder` / `parseDateWithOrder` / `columnToDates` now apply the
  same rule — decide once per column, let a row where a component exceeds 12 settle it,
  and refuse to guess when the column contradicts itself — and are wired into the forecast
  series, the profiler, the financial and sales and HR engines, ETL, NLQ time grouping and
  the accounting mapper. A real-data acceptance test asserts the month distribution,
  totals and date range against figures computed independently in Python.

### Forecast honesty and assistant availability

- **The forecast screen presented an in-sample fit score as accuracy.** The code's own
  comment said "this is an in-sample heuristic fit score, not holdout accuracy" while the
  screen showed it as a large percentage labelled "Heuristik Uyum Skoru". `buildMlForecast`
  now returns a `readiness` block — level, the time column actually used, how many points
  exist, what would improve it, and the standing caveats — and the downloaded prediction
  report carries that text inside the file, where it travels with the numbers.
- A perfectly linear series produced an error of exactly zero, which the engine treats as
  suspicious and scores 0. The screen then said "data is very noisy" — the opposite of the
  truth. It now says what a perfect fit actually means: the target is probably derived from
  the date (a counter or running total), which is not forecasting power.
- `src/views/Predictions.tsx` was unreachable dead code — nothing imported it — and it was
  the screen with the misleading label. Removed; the reachable forecast in "Sonuçları Gör"
  uses the validated holdout engine.
- **The assistant told users "AI özelliği için servis anahtarı henüz yapılandırılmadı"**
  after they had typed a question. A shopkeeper does not know what a service key is, who
  sets it, or whether the rest of the product still works. `checkAiAvailability` now
  produces one message that answers all three, `GET /api/chat/availability` lets the screen
  say so before the user types, and the input is disabled with an explanation instead of
  accepting text that will fail.
- Replaced remaining engineer language on user-facing surfaces: "Churn Riski", "ML
  modellerinin ve kural motorunun", "% heuristik uyum".
- **"Aksiyonu Başlat" claimed to start something that did not exist.** It wrote a note to
  the browser's localStorage and reported "aksiyon başlatıldı ve operasyon takip listesine
  alındı". There is no operation tracking list, nothing is started, and the note is lost on
  another device. The button and its confirmation now say what actually happens: a reminder
  saved on this device.

### Security items closed

- **A locked-down install could never get its first admin.** With
  `ALLOW_PUBLIC_REGISTRATION` off — the production default — the registration-closed check
  ran before the bootstrap-token check, so even the correct `BOOTSTRAP_ADMIN_TOKEN` got a
  403, and with no user there was nobody to send an invitation. The bootstrap path is now
  evaluated first and opens the gate only when the email matches `BOOTSTRAP_ADMIN_EMAIL`
  and a ≥32-character token passes a constant-time comparison; six tests cover the wrong
  token, the missing token, a short token and a different email.
- **Changing a password revoked access tokens and refresh tokens in two separate awaits.**
  A crash in between left the password changed while a stolen refresh token stayed valid —
  the user believes they have locked the attacker out while the attacker keeps minting
  access tokens. Both writes now happen in one transaction, in `updateUser` and in
  `replacePassword`.
- **`NODE_ENV=test` alone disabled three controls at once**, including falling back to a
  JWT secret committed to the repository. A single mis-set environment variable — a hosting
  default, a copied `.env` — was enough. `isTestRuntime()` now also requires the process to
  be running under the test runner, which a deployment cannot produce by accident; a
  misconfigured deployment fails closed with "authentication not configured" instead of
  running on a publicly known secret.

### Data lifecycle: delete, scope and anchor flows

Audited the interactive flows on the "Verilerim" and "Muhasebe Aktar" screens the
same way — deleting a file, changing which file anchors the analysis, and correcting
a column mapping before importing. Every finding below was reproduced against the
running system before it was changed.

- **Deleting a file did not delete the file's data.** The row in `user_datasets_v2`
  was removed, but `dataset_intelligence` kept the profile — which stores the first
  five real values of every column, so customer names and amounts survived — and
  `analysis_runs` kept the result JSON produced from it. Measured: after deleting a
  three-row sales file, the profile still contained `["Ahmet Yilmaz","Mehmet Demir",
  "Ayse Kaya"]`. Deletion now removes the intelligence record and every analysis run
  that touched the dataset, in the same transaction; `deleteAllDatasets` does the
  same. The in-process analysis caches for the organisation are dropped as well —
  `invalidateOrganization` existed but was never called from a production path.
- **The "Ana Dosya" badge pointed at the wrong file.** Excluding the active file from
  the analysis scope left `is_active = 1` on it while the analysis silently anchored
  on a different file. The screen therefore told the user that a file which was not
  being analysed at all was driving the results. Excluding the anchor now hands the
  flag to the most recent file still in scope (unless there is none), and
  `/api/dataset/analysis-group` returns `anchorDatasetId` so the screen badges the
  file that actually anchors the group rather than inferring it from `is_active`.
- **Choosing a file as the anchor had no effect if it was out of scope.** The API
  accepted `POST /api/dataset/:id/active` for an excluded dataset and reported
  success; the file stayed out of the analysis. Making a file the anchor now brings
  it into the analysis scope, which is what the action means.
- **"Önce veri yükleyin" was shown to users who had already uploaded data.** When
  every file was excluded from analysis, the dashboard, the summary endpoint, the ML
  endpoints, reports, "Veriye Sor" and the ETL runner all reported that no data
  existed and asked the user to upload a file. The fix that was needed was the
  opposite — re-include a file. `getAnalysisScopeState` now distinguishes
  `NO_DATASET` from `ALL_EXCLUDED` and all of those endpoints return the message
  that matches the situation. "Verilerim" shows a banner explaining it, and no file
  is badged as the anchor while no analysis group exists.
- **Accounting imports, ETL output and connector syncs produced datasets the deep
  analytics tab could not classify.** Dataset intelligence was written by the file
  upload route only, so three of the four ways data enters the system left no
  classification record. The dashboard reads the anchor's type to pick a specialised
  engine, fell back to `generic_tabular`, and skipped the specialised analysis — the
  most visible feature of the product did not run on data that arrived through the
  accounting integration. `refreshDatasetIntelligence` is now called on all four
  paths, including on re-import and re-sync, where a stale classification would
  otherwise describe content that had already been replaced.
- An unrecognised field name in a hand-built column mapping was accepted silently:
  the preview listed it under `resolvedColumns`, so the mapping looked correct while
  every row was rejected with "tutar bilgisi okunamadı" and nothing on screen linked
  the two. Unknown fields are now reported as a `TANINMAYAN_ALAN` error listing the
  valid names.
- Locked in with 14 new tests (`datasets/lifecycle.test.ts`,
  `routes/accounting.intelligence.test.ts`, `routes/accounting.correction.test.ts`),
  each written to fail against the previous behaviour. The mapping-correction test
  asserts totals computed by hand from the fixture, not values produced by the engine.

### Security and session logic, found by module audit

A module-by-module audit of the auth stack found six logic defects. Each was
reproduced in code before being changed, and each is now covered by a test that
fails against the previous implementation.

- **A client-controlled header disabled HttpOnly protection.** `shouldReturnBearerToken`
  decided whether to put tokens in the response body based solely on `X-Client-Type`,
  a header the caller writes. Any XSS on the app origin could call
  `fetch('/api/refresh', {headers:{'X-Client-Type':'api'}})` and read the 30-day
  refresh token in plaintext, defeating the entire point of the HttpOnly cookie.
  The deployment must now opt in with `ALLOW_BEARER_TOKEN_CLIENTS=true`; the header
  alone changes nothing. Only the native APK needs it.
- **No account-level brute-force lock.** Both the login counter and the email-action
  counter were keyed by `IP:email`, so a 200-address pool got 200 × 5 = 1000 password
  attempts against one account without ever locking it. The same gap let an attacker
  repeatedly trigger password-reset mails, and since each new token invalidates the
  previous one, the victim's own reset link kept breaking. Added IP-independent
  per-account ceilings alongside the existing per-IP ones.
- **Logging out of one device logged out all of them.** Logout revoked every refresh
  family and bumped `token_version` globally, so leaving on the phone dropped the
  desktop session instantly. The `family_id` column exists precisely to scope a
  session chain; logout now revokes only the presented token's family, and
  `allDevices: true` remains available for the deliberate "sign out everywhere".
- **Concurrent refresh was treated as token theft.** Two tabs refreshing at once — or
  one retry after a lost response — hit the "consumed token" branch, which revoked the
  whole family and bumped `token_version`, ejecting the user from every device with no
  attack taking place. A replay is now benign only if it lands within
  `REFRESH_REUSE_GRACE_MS` (default 30 s) **and** the successor token is still alive;
  the endpoint answers 409 `REFRESH_IN_PROGRESS` and the client retries. Outside that
  window the family is still revoked, so the theft protection is intact.

### Making it sellable — one engineer, end to end

Applied the "never fabricate an input" contract to every remaining domain engine
and added an acceptance suite that gates releases.

- **HR**: average tenure was invented as 2,5 years when no tenure column existed;
  attrition risk keyed off a hardcoded `salary < 45000`, a threshold meaningless in
  any other currency, country or year. Risk now derives from the dataset's own
  lower-quartile salary, tenure is parsed with the strict date parser, and every
  metric is `null` when its input is missing.
- **Inventory**: the critical-stock threshold was invented as 25% of current stock —
  circular by construction, so the resulting "critical SKU count" carried no
  information. Turnover was `4,2 + (critical/total) × 2`, where 4,2 is unrelated to
  the data, and days-of-inventory derived from that. Thresholds now come from the
  file; turnover requires real outflow data or returns `null`.
- **Operations**: missing output defaulted to 100 units and missing downtime to 15
  minutes per row, and OEE was computed from those invented numbers and shown as a
  percentage. OEE now requires planned time and downtime, states that it is partial
  (performance needs ideal cycle time, which no export carries), and is `null`
  otherwise.
- **Feedback**: with no score column the engine synthesised a 0–100 score from text
  and displayed it in the same field as real ratings, mixing two scales. Sentiment
  thresholds were also pinned to a 5-point scale, inverting the signal on 10-point
  data. Scale is now inferred and reported; no score is invented from text.
- **Root cause**: impact was a within-dimension share but was presented as "%N of
  total variance", so any two-group dimension scored ~50% by construction, and
  scores from different dimensions were ranked against each other. Replaced with
  omega squared — eta squared inflates with group count, which made a clock-time
  column (~500 groups of two rows) the top "driver" on real retail data. On that
  dataset the honest answer is that no dimension explains revenue, and the engine
  now says so instead of manufacturing three drivers from noise.
- Added `src/server/accounting/acceptance.test.ts`: 20 tests across Paraşüt sales
  and expenses, Mikro mixed documents, Logo vouchers, Bizim Hesap, malformed rows
  and a 5.000-row penny-drift check. Expected totals are hand-computed constants,
  not values produced by the code under test. It immediately caught a live defect:
  the accounting mapping path still parsed decimals per value, reading a
  three-decimal amount column as 4.378.159,50 instead of 6.376,66.
- Registration now signs the user straight in through the same `/api/login` endpoint
  instead of returning them to the login form to retype credentials; email
  verification, rate limiting and password checks are unchanged. The first screen
  also states what the product does.
- Every domain panel now shows which columns produced the numbers, how many rows were
  analysed and skipped, and why a metric is missing.

### Correctness found by testing with a real dataset

Tested end to end with a real public retail dataset (1.000 supermarket invoices,
Jan–Mar 2019) and compared every displayed figure against an independent pandas
calculation. Five defects only real data exposed:

- The sales engine reported revenue of 551.000 where the true figure was
  322.966,75. Two causes. It looked for a revenue column matching
  `ciro|tutar|sales|gelir|amount|fiyat` — `total`, the most common revenue header
  in the world, was absent — and when no column matched it **fabricated** revenue
  as `quantity × 100`. Column detection now covers total/toplam/net and picks the
  largest-summing candidate; when no revenue column exists the metric is `null`
  with an explicit warning instead of an invented number.
- Cohort retention rates were generated with `Math.random()` and displayed as
  analysis. They are now computed from the data, or omitted when the dataset has
  no customer identity.
- All five non-financial engines carried a private `parseNum` that stripped every
  dot as a thousands separator: `"0.5"` became 5 and `"548.9715"` became
  5.489.715. They now use the shared parser.
- Decimal separators are now inferred **per column** rather than per value.
  `"548.972"` alone is ambiguous, but a column containing `"80.22"` settles it.
  604 of 1.000 values in the real file had three decimals; treating them as
  thousands inflated revenue to 187.716.499,64. The same fix was applied to the
  forecast pipeline, where it had turned a MAE of 1.550 into 1.208.137.
- `Customer stratification rating` (a 4–10 score) was accepted as a customer
  identity, so RFM segments and cohorts were computed over ratings. Numeric and
  score-like columns are now rejected as identities.

### Forecast honesty

- Held-out accuracy measured on the same real data: forecasting 12 days from 77
  days of history gave MAE 1.092 against a "use the training mean" baseline of
  1.100 — a 0,8% improvement, MAPE 37,5%. The engine graded itself `low` and
  reported R² −0,06, which is correct and honest; the screen did not show it.
  A weak forecast now leads with "Bu tahmin zayıf: karar dayanağı olarak
  kullanmayın", states the average deviation, explains what would improve it,
  and the action recommendation is suppressed.
- Prediction intervals no longer extend below zero for quantities that cannot be
  negative. The screen was showing "olası en düşük: -2.596,00 ₺" for revenue.
  Point estimates are still not clipped — a negative prediction carries
  information and keeps its existing warning.

### Forecasting and column type inference

- Fixed date recognition. `inferColumnKind` and `pickDateColumn` relied on JavaScript's
  `Date.parse`, which accepts product and customer codes as dates
  (`Date.parse("URN-100")` returns year -100, `Date.parse("Musteri-5")` returns May 2001)
  and rejects real Turkish dates (`Date.parse("14.02.2026")` is `NaN`, because the value
  is read as mm.dd.yyyy). SKU columns were therefore classified as time axes while genuine
  date columns were classified as numbers. `parseFlexibleDate` is now strict: only
  explicitly recognized shapes are accepted, including dd.mm.yyyy, ISO dates and datetimes,
  and Turkish/English month names. Out-of-calendar dates such as 31.02.2026 are rejected.
- Fixed `toNumber` silently coercing codes to numbers. Letters were stripped before
  parsing, so `"Temsilci-17"` became `-17` and `"URN-100"` became `-100`; those columns
  were then summed on dashboards and offered as forecast targets. Currency symbols and
  leading/trailing currency codes are still honoured; anything with residual letters
  returns `null`.
- Added `listForecastTargets`: the server now decides which columns can be forecast and
  which one is recommended. The client built that list itself from
  `type === 'numeric' | 'currency'` and defaulted to the first column in file order, so it
  offered date and name columns and defaulted to `adet` — and a date target was then
  rejected by the API with 400.
- Added a server-side guard: a target that is not a numeric business measure now returns
  `TARGET_COLUMN_NOT_MEASURABLE` with the list of valid columns instead of a fabricated
  forecast. No quota is spent on a rejected request.
- The forecast tab now runs automatically on open with the recommended metric, and
  re-runs when the metric or horizon changes; results are cached by content hash so a
  repeat run spends no ML quota and returns immediately.
- The horizon selector now names its unit ("Kaç gün ileri?", "3 gün") derived from the
  produced forecast dates, instead of the unexplained "3 dönem".
- Target-specific warnings are surfaced in the selector: tax columns, unit-price columns,
  quantity columns and low-coverage columns each explain themselves.

- Added `ml-service/app/dates.py`: a single format-aware date parser used across the
  forecasting service. A single `dayfirst` flag cannot serve both formats — `2026-05-01`
  is ISO and means 1 May, while `05.01.2026` is Turkish and means 5 January; same digits,
  opposite meaning. The parser routes by the shape of the value instead: year-first values
  are read as ISO, everything else day-first, so both formats parse correctly even when
  mixed in one column. It also normalizes mixed-timezone columns, which pandas otherwise
  degrades to `object` dtype and silently breaks time-axis maths on. Measured on the full
  service suite: with the previous code pandas 2.2.3 passed 73/73 but pandas 3.0.2 failed
  8 of them, because that version reads ISO dates as year-day-month under `dayfirst=True`.
  With the shared parser both versions pass 101/101 (73 existing tests plus 28 new ones).
- Fixed two inconsistent date parses in the Python forecasting service.
  `_infer_frequency` and `_future_dates` called `pd.to_datetime` without the
  `dayfirst=True, format="mixed"` arguments used everywhere else in the file. Measured on
  pandas 2.2.3 with a daily Turkish series (05, 06, 07, 14, 15, 20 January): two of the six
  dates became `NaT` and the survivors were read as May/June, so the median gap came out as
  30,5 days instead of 1 and the horizon was projected months past the last observation.
  `_future_dates` also lacked `errors="coerce"`, so a single unparseable value raised.
  Covered by seven new tests, four of which fail against the previous implementation.

### Security

- Added fail-closed production configuration validation and mandatory internal ML authentication.
- Added short-lived access tokens, refresh rotation/reuse detection and session revocation.
- Enforced PostgreSQL forced RLS across tenant data-plane, usage and billing tables.
- Replaced e-mail-based demo bypasses with organization entitlements and atomic quotas.
- Hardened CSV/XLSX upload validation and removed the vulnerable `xlsx` dependency.
- Hashed provider checkout tokens and normalized subscription state transitions.

### Operations

- Hardened Compose isolation/resources/log rotation and removed PostgreSQL from the edge network.
- Added encrypted age PostgreSQL backups, backup health and isolated restore checks.
- Added structured request correlation and ML/LLM Prometheus metrics.
- Added pinned Trivy container/repository security gates.

### RAG and document search

- Replaced the per-request keyword scan with a persistent `document_chunks` index covered by forced RLS.
- Added sentence-aware overlapping chunking that records each chunk's exact character range in the source document.
- Added an embedding provider layer (Gemini / NVIDIA) with passage-vs-query input types, batching, bounded retries and cost accounting.
- Added hybrid retrieval: vector similarity fused with IDF-weighted keyword scoring via Reciprocal Rank Fusion.
- Added a relevance threshold and per-document diversity cap so weak matches never enter the prompt.
- Added structured `sources` in chat responses and clickable citation chips with a chunk preview in the client.
- Added `scripts/backfill-document-embeddings.ts` for existing documents.
- Switched the PostgreSQL image to `pgvector/pgvector:pg17` and enabled the extension during database initialization (ADR-012, supersedes ADR-008).
- Retrieval degrades to keyword-only when no embedding key is configured, so the feature never hard-fails.

### Accounting integration

- Closed a silent direction error: a purchase-invoice export with the same headers as a sales export matched the sales template and its amounts were counted as **revenue**. Mapping now reports where the document type came from (`column`, `explicit`, `profile_default`), the unattended connector path refuses to guess and asks the user to pick the type once in the connector settings, and the import screen shows a warning naming the assumed type before anything is stored.
- Added a cheap direction sanity check: if the counterparty column looks like "Tedarikçi/Supplier" while the documents are marked as sales (or the reverse), the mismatch is reported as a warning rather than silently accepted.
- The import audit record now includes where the document type came from, so a wrong import can be traced afterwards.

- A connector can now be marked as an accounting source (any type: plain REST, authenticated REST or PostgreSQL). Each sync then produces the canonical accounting dataset directly, so the user configures the mapping once instead of re-running the import screen after every refresh.
- If the mapping produces no documents — for example after the source renames its fields — the sync fails with a clear reason and the previous dataset is preserved, rather than silently overwriting good data with an empty file.
- The import screen now auto-applies a matching vendor template when the user hasn't chosen one: previously the first preview showed "0 documents" for a typical export until the user noticed the suggestion and clicked it.

- Canonical CSV no longer emits optional columns that are empty in every row; an all-empty column was being profiled as a categorical field, hijacking dashboard grouping and dragging the data-quality score down to 50%.
- The dashboard's headline metric no longer picks a VAT column: tax-named columns are penalised and `matrah` counts as a revenue hint, so an accounting import shows revenue rather than collected VAT as "Toplam Değer".
- The import screen now names the missing field when nothing maps — a single-type export with no document-type column previously produced a generic "fix the mapping" message.

- Added the "Muhasebe Aktar" screen: file or existing dataset, template selection, editable column mapping, validation report and import, with the mapping/validation logic extracted into a tested module rather than living in the component.
- Added an authenticated REST connector type (`rest_auth`) supporting bearer tokens, custom API-key headers, basic auth and OAuth2 client-credentials, with page/offset/cursor pagination and a JSON path to the record list — the previous REST connector could only send an unauthenticated GET, which made every cloud accounting API unreachable.
- `safeFetch` gained an authenticated request path that keeps every existing guard (host allowlist, private-address refusal, redirect ban, size and time limits) and rejects header injection attempts.
- Connector creation now returns a clear quota error instead of a 500 when the plan's connector limit is reached.

- Added a canonical accounting document model and a data-driven mapping engine: any program's export (Paraşüt, Logo, Mikro, Netsis, Luca, Bizim Hesap, e-invoice summaries) is mapped onto one shape instead of requiring a per-vendor client (ADR-014).
- Added built-in mapping templates plus header-based auto-detection and template suggestion, so an unlisted program still imports on day one with manual correction.
- Added `GET /api/accounting/profiles`, `POST /api/accounting/preview` and `POST /api/accounting/import`: preview stores nothing and reports resolved columns, rejected rows, duplicate document numbers and amount inconsistencies before import.
- Imports materialise a canonical CSV whose headers match what the financial engine, KPIs, dashboards and natural-language query already read, so accounting data needs no downstream changes.
- Purchase and expense documents post to cost excluding recoverable input VAT; payments post to their own columns so cash movement is never counted as revenue.

### Accounting and financial analytics

- Replaced the financial engine's local number parser with the tested `toNumber` helper: decimal values such as `10.5` were being read as `105` because a dot was always assumed to be a thousands separator.
- Replaced string-slicing month keys with `parseFlexibleDate`, so `05.01.2026` no longer produces a `"05/01/2"` bucket.
- Stopped fabricating profitability: with no cost column the engine now returns `null` for cost, gross profit and margin instead of assuming zero cost and reporting a 100% gross margin to the model.
- Break-even is computed only from a real fixed/variable cost split (`gider_turu`); the previous total-cost formula had no financial meaning. Cash runway is no longer derived from gross profit.
- VAT rate and VAT amount columns are now told apart by column name rather than magnitude, and `matrah + KDV = net tutar` is checked with a warning on mismatch.
- Monthly flow is labelled `accrual` or `cash` depending on whether a collection/payment date column exists, and VAT is kept as its own line rather than being summed into cost.
- Every result now carries the source columns it was computed from, analysed/skipped row counts and a `warnings` list; the system prompt instructs the model to report a null metric's reason instead of estimating it.

### Dataset type detection

- Added content-based column signatures so files with meaningless headers (`kolon_1`, `a`, `b`) can still be typed: Turkish tax number (VKN) and identity number (TCKN) with official checksums, IBAN with mod-97, EAN-13 with its check digit, e-invoice ETTN (UUID), currency-formatted amounts, percentages, SKU codes, e-mail, mobile phone, free text, logistics status labels and rating scales.
- Content evidence adds to a category's score instead of sharing its denominator, so defining new signals cannot silently demote datasets that were previously classified correctly; two strong signatures can classify a headerless file on their own, one weak one cannot.
- Tightened two false positives found while testing: a UUID/e-mail/SKU column no longer counts as "customer feedback free text", and ISO dates are no longer read as SKU codes.
- Added an opt-in AI type suggestion (`POST /api/dataset/:id/intelligence/suggest-type`) that runs **only** when the rule engine returns `generic_tabular` and the user asks for it. Sample values are masked per value (checksum-verified identifiers, IBANs, e-mails, phones and UUIDs never leave in clear), the returned type is validated against the known enum, the model's self-declared "high" confidence is capped at medium, and the suggestion is never applied automatically — the user applies it through the existing override.

- Broadened the `operations` category beyond manufacturing/maintenance: delivery, shipment, logistics, SLA, delay and carrier/status vocabulary is now recognised, so logistics data no longer falls through to `generic_tabular` even though the operations engine already computed delay metrics for it.
- Added a classification accuracy suite covering twelve realistic Turkish and English datasets (accounting, canonical accounting export, raw Paraşüt export, sales TR/EN, HR, inventory, logistics, customer feedback, mixed sales+accounting, unrelated person list, IoT sensor) plus regression cases proving that order data with delivery columns stays `sales`, that unknown data reports `generic_tabular` rather than guessing, and that the user override wins over auto-detection.

### Machine learning

- Rewrote the built-in fallback forecast engine around real chronological hold-out validation: metrics are now measured on data the model never saw, instead of being fitted and scored on the same points (which reported MAE 0 / R² 1 on any linear series).
- Every run now evaluates a naive baseline and reports `naive_rmse` and `skill_score`; a model that cannot beat "repeat the last value" can no longer be graded high or described as budget-ready.
- Removed the fabricated confidence floor (`max(0.65, …)`) — confidence is derived from measured hold-out error, and is `null` when the series is too short to validate.
- Removed fabricated data: a dataset with no usable numeric series previously got an invented `[100, 120, 110]` series and a forecast on top of it; it now returns no forecast plus the reason.
- Forecast intervals derive from test-split residuals and widen with the horizon; negative forecasts are reported with a warning instead of being silently clipped to a positive number.
- Future period labels follow the detected series cadence (daily/weekly/monthly) rather than always stepping by months.
- Anomaly detection uses median/MAD modified z-scores so several outliers cannot mask each other; segmentation runs an actual deterministic 1-D k-means instead of labelling quantile buckets as k-means.
- Fallback policy is now explicit: infrastructure failures fall back to the built-in engine with `engine: "builtin"` and a visible warning, while data rejections (4xx) surface to the caller and refund the reserved quota.
- Fixed a unit assumption in the FastAPI service's frequency inference (`asi8` is unit-dependent) that made a monthly series look like a 0.03-day cadence on newer pandas builds.

### Natural language query ("Veriye Sor")

- Added a closed-schema JSON query plan the model must produce instead of SQL, validated against a per-request column catalog derived from the tenant's own dataset (ADR-013, implements ADR-007 structurally).
- Added a deterministic in-process execution engine over the combined dataset with filters, grouping, seven aggregate functions, `having`, ordering, limits and day/week/month/quarter/year time bucketing — no database query and no external engine.
- Added a soft execution time budget (`MAX_NLQ_EXECUTION_MS`) and bounded plan sizes, all configurable and clamped.
- Added a single validator-guided repair attempt: the model sees the exact validation errors once, and a second failure is rejected.
- Added a Turkish plan explanation rendered above the result so the user sees how the question was interpreted before reading the numbers.
- Added `GET /api/nlq/columns` and `POST /api/nlq/query` behind the existing AI rate limit, `ai_requests` quota with refund on failure, provider usage accounting and audit logging of question plus generated plan.
- Added the "Veriye Sor" client tab with a result table, plan inspector and CSV export.

### Clients and AI

- Removed the Android hardcoded API IP; production mobile builds require an explicit HTTPS endpoint.
- Added client-wide access-token refresh support.
- Added bounded LLM retry, token accounting and micro-USD cost audit records.
