# Implementation notes

[← README](../README.md)

Current source semantics and lasting design decisions. The [expansion plan](EXPANSION_PLAN.md) supersedes the original Cottonwoods brief. PR descriptions and Git history hold change-specific evidence.

## Reporting locations

Prefer one fixed official mid-mountain series; never select the snowiest station, average stations or numerically adjust elevations. Catalog elevations are independently verified or unknown, not inferred from inconsistent feed metadata. Homepage names stay unchanged; detail pages disclose provenance.

| Resort | Selected report / caveat |
| --- | --- |
| Alta | Collins Study Plot, 9,662 ft; official report |
| Snowbird | Official Primary; explicit published report time separate from rolling computations |
| Solitude | Mid-Mountain, explicitly selected even if the upstream preference changes |
| Brighton | Official resort report; elevation not established |
| Park City | Official resort snow report; station elevation not published |
| Deer Valley | Mid-Mountain; elevation not established |
| Snowbasin | Official mountain report; elevation not established |
| Palisades Tahoe | Palisades Mid-Mountain, 8,000 ft |
| Mammoth Mountain | McCoy Station, 9,600 ft |
| Jackson Hole | Mid Mountain study plot, 8,180 ft |
| Big Sky | Official composite: highest amounts across reporting stations; not a single mid-mountain plot |
| Winter Park | Mid-Mountain; elevation not established |
| Steamboat | Mid-Mountain / Thunderhead, 9,080 ft |
| Telluride | Official snow report; elevation not established |
| Taos | Official snow report; station and elevation not published |
| Crystal Mountain | Mid-Mountain; elevation not established |
| Mt. Bachelor | Official Primary; elevation not established |

## Adapters

- **Alta:** parses `window.Alta` on lift/terrain status. `conditions.dated_at` is Denver local. The source supplies 12-hour/24-hour/storm/base/season values and independently timed weather/lifts/terrain/alerts. It does not publish every normalized snow window.
- **Park City:** parses official `FR.snowReportData` and visibility settings from the weather page. Hidden windows remain unavailable; measured inch totals and the explicit MST/MDT publication time stay separate from forecasts. Reporting elevation is unknown. An HTTP 200 CDN error page triggers one retry with a query parameter; a response without the report fails collection and retains the previous payload. Lift, terrain and observation feeds are not integrated.
- **Snowbird:** public Drupal/API snow, lifts, terrain, sensors and parking feeds. `updated` is publication time; `computed` rolling totals refer to fetch time, from published reports. Overnight is the latest Primary report. A fresh rolling zero does not prove a new morning publication. Optional subfeeds degrade independently. Sensor times without a year are interpreted locally.
- **Mountain Powder:** Solitude and Deer Valley plus Palisades, Mammoth, Winter Park, Steamboat and Crystal. Read public widget config at collection time; credentials are redacted and excluded from fixtures. Use `SnowReport.LastUpdate`, not the resort-wide update. Explicitly choose Mid-Mountain. Selected station depth is scalar; mountain-wide ranges such as 12–20″ remain separate ranges. Preserve published lift counts, which can differ from row counts; reconcile duplicate rows without inventing totals.
- **ReportPal:** Brighton and Big Sky; preserve published windows/counts and unknown fields. Big Sky remains an explicit official-composite exception.
- **Snowbasin / Telluride:** parse measured official HTML sections, publication times and lift rows. Exclude editorial forecast embeds and unrelated footer/phone labels. Local timestamps are Denver; source dates are not fetch dates.
- **Taos:** the official weather page loads `/api/conditions?season=winter` from skitaos.com: overnight, 24/48/72-hour, 7-day, season and base figures plus lift counts. Absent fields are unavailable; null fields are not reported. The route publishes no report time, so the report time is when collection first saw any snow figure change; unchanged figures keep the previous time, and the first collection's time is unknown, since an unchanged report may be yesterday's. A morning whose figures never change therefore records no fresh report rather than a repeated amount. Lift-count changes alone do not count as a new report. The route's current-weather and forecast blocks come from a third-party forecast service and are not used. Named lift and trail rows are only in the page's rendered data and are not integrated.
- **Jackson Hole:** `/api/snow.json` provides mid-mountain amounts. Empty objects are unavailable. Use `lastModified`, not `respTimestamp`; do not trust inconsistent altitude metadata. Its optional trail/lift feed supplies official counts, named statuses and a separate update time.
- **Mt. Bachelor:** latest Primary snow report, explicit `updated` epoch and inch units. Rolling totals are source-computed; the timezone-free `date` is not used as freshness. Winter lift rows are separate from summer duplicates, with their own publication epoch.
- **Cameras:** retain the original four resorts' verified discovery and featured ordering. Snowbasin resolves its published HDRelay player IDs through the provider's public player API to camera IDs, then verifies full-size stills. Jackson Hole uses the official `/api/web-cams.json` feed and verifies full-size image URLs; thumbnail URLs are not substituted. Taos compiles its camera list into its site script rather than page data, so its six official Brownrice stills are listed in code and verified on every run. Other favorites use official pages and supported YouTube/allowlisted players. HTTP 200 anti-bot challenge pages are reported as blocked discovery; an official camera-page link remains available when discovery fails. Successful YouTube titles are cached; transient errors retry after 15 minutes, unavailable/private videos (HTTP 401/404) after six hours. Legacy empty titles retry on the next collection. Retry times persist alongside titles in the optional `streamTitleRetryAt` source-payload field. A failed optional camera never makes snowfall zero or fails the resort report.

Telluride’s captured report contains an overnight amount exceeding its zero 24/48-hour totals while its page timestamp advances. Shared [snowfall consistency checks](FRESHNESS.md) preserve these raw fields but withhold conflicting amounts from derived observations and AI evidence; a successful fetch or fresh page time does not resolve the conflict.

Captured fixtures retain real field values and source structure. Tests cover missing windows, real zeros, ranges, stale reports, timestamps, mid-mountain selection and partial failures.

## Weather and plumes

Each of 15 catalog mountain coordinates resolves through NWS `/points`. Grid elevation is shown explicitly and is not relabeled as the resort base or reporting station. Palisades' higher mountain point resolves to STO; Mammoth remains REV. The ten issuing offices are SLC, STO, REV, RIW, TFX, BOU, GJT, ABQ, SEW and PDT; Taos resolves to ABQ grid 147,185 (10,565 ft), a mid-mountain cell below the 11,448 ft ridge cell next to it; discussions deduplicate shared offices.

NWS interval accumulations are uniformly allocated to hours. Complete hourly coverage is required for comparable rolling totals and historical whole-day forecasts. Day/night blocks follow destination 6 AM/6 PM; missing values remain missing. Point failures keep their own previous forecast, check time and error.

Plume stations retain true names: PALT, MTH04, CMT and MBB are base references; CABTP is Berthoud Pass near Winter Park; RMPC2 is a San Juan reference, not a Telluride terrain forecast; TAONM is the plume site's own "Taos Ski Area, NM" station. The source PNG x-axis is UTC. Cropped panels draw local day boundaries without altering values; original fallbacks keep UTC.

Numerical ensemble tables are verified only for CLN: six tables, seven ordered percentile rows and forty six-hour leads. The parser validates location, units, headings and DST-safe UTC lead mapping. Exact published −0.01″ liquid traces normalize to zero and are counted; other negatives fail. Cumulative percentiles need not be monotone. Only wholly future P10/P50/P90 six-hour snow, liquid and supplied SLR reach Utah AI facts. Failed checks, old/future runs or old collection withhold usable values. There is no inferred regional numerical endpoint or arithmetic across percentiles.

## History, publication and limits

History begins with this deployment. Each destination uses a 6 AM local snow day, with source reporting windows preserved. Source timestamps remain UTC. The snow-day module resolves a date and explicit destination zone into one `snowDayWindow` with UTC epoch-millisecond boundaries. Snow and liquid aggregation consume that window without time-zone arguments; timeline formatting uses the destination zone for display. The log keys a snow day by the morning it ends, when resorts report it; the timeline names it for the day it starts, the day its snow falls (Brighton's report on the morning of Nov 15 draws on Nov 14), and its 24 h figure is a number between past and forecast, never a second bar for the same snow. History pruning also follows each destination’s local snow day. A published report before the prior evening cutoff is not reused as a new morning reading; future timestamps cannot become history. A fresh 24 h total can still repeat snow the previous morning reported (Brighton reported 4″ at 7:09 AM on 2026-11-14, then 24/48/72 h and 7 days all 5″ the next morning). Each morning reading keeps the same report's 48 h total; when the two mornings are about a day apart, the timeline counts only the 24 h snow the 48 h total leaves room for, withholds the day when the 48 h total is below the previous morning's 24 h, and says so in the day's description. Resorts without a 48 h total (Alta) keep their published 24 h figure. Readings logged before 48 h totals were kept take the live report's 48 h total when it is the same report. Local days can be 23 or 25 hours; forecast descriptions state the 6 AM-to-6 AM local window without a fixed duration. Relative report labels compare local calendar dates so “Yesterday” and “Tomorrow” remain correct across clock changes. Plume initialization labels show the selected region's local date/time followed by the UTC model cycle; collection check time remains separate.

Storm observations persist independently for each forecast area and are archived on material changes. A tracking or archive failure in one area keeps that area's previous memory and never blocks source collection or publication; archives are written after the snapshot and retried on the next run. Earlier rolling observations never become event totals; source counters can reset into separately labeled segments. A retained rolling amount follows a source correction (a lower amount whose report also lowered the season total, as Snowbird's 48-hour total did when it revised 5″ to 4″ on 2026-11-14) but not snow aging out of the window. New resort participants join an existing event when their reports arrive later.

The source snapshot has a single writer (`CollectorObject`; see [architecture](ARCHITECTURE.md#collection-and-history)), which replaced best-effort merging of concurrent KV writes. Snow-log recording retains only resorts and forecast areas in the current catalog, so retired identifiers in a stored snapshot cannot fail collection or reappear in history. Channel states, including AI attempt records, live outside the source snapshot. Late source writes cannot erase regional articles. Edition stills are revision-addressed; article/figure identities always include the channel. Inference is collection-time only.

Morning editions, retries and storm updates share the same per-channel schedule. There are no app-side request counters or attempt caps; the OpenRouter API key's spend limit controls cost. Each attempt can take five minutes plus one same-model retry; the twelve-minute in-flight window covers both and figure copies, and also bounds an attempt whose alarm never completes. Each channel is a `ChannelObject` that owns its state ([architecture](ARCHITECTURE.md#publications-and-artifacts)). An earlier Durable Object coordinator that sat beside KV state was removed because it duplicated limits; owning the state instead replaced the KV workarounds (pre-publish re-reads, the shared four-channel cap and the separate Western cron). Quiet winter publishing uses a conservative November–May default unless a source explicitly declares the season closed; current/recent operations and snow activity extend eligibility. Missing inputs cannot establish an off-season pause.

Free-prose grounding is necessarily imperfect. Schemas, amount checks and explicit eligibility reduce errors, while real output review checks semantic attribution, windows and unseen-image claims. No automated check proves that every sentence associates a supplied number with the correct source.

## Deployment boundary

Production Worker/KV are distinct from Cottonwoods, and Daily Snow calls DeepSeek V4.1 Flash 1017 through OpenRouter with no Cloudflare AI Gateway. Each PR deploys as a Worker Preview with its own persistent KV namespace, initialized from production reads and refreshed from real sources on each deployment; previews run no crons. Explicit Daily Snow generation uses the Preview's `OPENROUTER_API_KEY` secret. Each Preview runs its own `CollectorObject` and `ChannelObject`s; the Action seeds empty objects with the PR's baseline in the request body (never through an edge KV read that may not see a just-copied value), then refreshes and generates through the Preview's admin endpoints. PR closure deletes its Preview and namespace. See [preview operations](DEPLOYMENT.md#refresh-or-regenerate-a-hosted-pr-preview). Production writes outside an owner-requested operation require approval.
