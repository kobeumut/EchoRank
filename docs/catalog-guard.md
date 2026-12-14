# Catalog Guard: product checks, scheduled monitoring, Nextcloud tasks

Catalog Guard reads an online shop's product pages the way a search bot does, checks every product for SEO, GEO,
Schema.org, content integrity and regulation problems, optionally compares products with the manufacturer's own pages,
and tracks the fixes as Nextcloud tasks (Workhub, or Deck when Workhub is not installed).

- [Setup](#setup)
- [How a monitoring window works](#how-a-monitoring-window-works)
- [Checks](#checks)
- [Manufacturer comparison](#manufacturer-comparison)
- [Regulation check with Dify](#regulation-check-with-dify)
- [Notifications](#notifications)
- [Nextcloud tasks and the verification loop](#nextcloud-tasks-and-the-verification-loop)
- [API](#api)
- [Engine CLI](#engine-cli)
- [Limits and known gaps](#limits-and-known-gaps)

## Setup

1. Install the Python engine (`services/crawler`, see CONTRIBUTING.md) and set `GEO_AUDIT_BIN`. `geo-products` is
   found next to it; set `GEO_PRODUCTS_BIN` only for a different location.
2. Apply the migrations: `npm run db:deploy` (or `npm run db:migrate` in development).
3. Private services (Nextcloud on `http://localhost:18081`, a self-hosted Dify) must be listed exactly, with
   scheme and port, in `TRUSTED_INTERNAL_ORIGINS`. Everything else must be public HTTPS.
4. Set `SECRETS_ENCRYPTION_KEY` so the Nextcloud app password and the Dify key are encrypted at rest.
5. Set `ECHORANK_PUBLIC_URL` to the dashboard address used in links inside messages and tasks.
6. Start the worker: `npm run monitor:worker`. It is a separate long-running process, like `reports:worker`.
7. In the dashboard: **site → Products → Settings**. Turn the catalog check on, review the window (default: every day
   02:00, 60 minutes, Europe/Istanbul) and save. **Run now** starts one pass immediately.

## How a monitoring window works

The worker ticks every minute. Outside a window it only does light work:

- delivers pending notifications;
- sends the daily and weekly digests;
- syncs Nextcloud tasks every `tasks.pollMinutes`;
- re-checks a single page after its task was marked done. You can turn this off with `schedule.verifyOutsideWindow`.

Inside a window it runs one sequence, at most once per window occurrence:

1. **Discovery.** Reads the product sitemap (`/xml/sitemap/product.xml` for T-Soft), using ETag / Last-Modified.
   - New URLs are queued first.
   - A newer `lastmod` moves a product to the front of the queue.
   - URLs that disappeared become `removed`, and their items are resolved.
2. **Product checks.** Takes batches of due products, never-checked ones first.
   - `geo-products fetch` respects robots.txt and Crawl-delay.
   - With `crawl.rate: auto` (the default) the rate adapts. It starts at the previous window's average and grows by
     0.5 req/s every 2 minutes while p95 latency stays under 800 ms. It halves on 429, 503, timeouts or bot challenges.
     It never goes above `crawl.maxRps`.
   - The engine stops itself at the end of the window. Unchecked URLs stay queued for the next window.
   - Every product is re-checked at least every `crawl.rotationDays` days. Changed products come back after half that time.
3. **Catalog-wide rules.**
4. **Manufacturer comparison**, if it is enabled.
5. **Weekly full GEO audit**, on the weekday set in `schedule.jobs.siteAudit`.

Three consecutive bot challenges, for example a Cloudflare interstitial, stop the window early and raise a notification.
Transient failures (timeouts, 429/503, challenges) never produce "page is down" findings: the URL is simply retried later.

The settings page shows an estimate: pages per week at the current rate, and how many days a full pass over the catalog
takes. For example, 60 minutes per day at 2 req/s covers 18,500 products in about 3 days.

## Checks

Per-page rules are implemented in `services/crawler/src/geo_crawler/scoring/product.py` (`RULES_VERSION`). They are
localized from `locales/*/catalog.json`.

| Group | Rule ids |
| --- | --- |
| Technical SEO | `product.http_status`, `noindex`, `canonical`, `title_length`, `h1_mismatch`, `og_image_small`, `image_alt`, `thin_content` |
| Schema.org / GEO | `product.schema_missing`, `schema_field`, `gtin_checksum`, `gtin_sku_mismatch`, `price_mismatch`, `availability_mismatch`, `size_not_structured`, `ingredients_not_structured`, `description_bloat`, `answer_sections`, `faq_missing` |
| Content integrity | `product.required_sections`, `inci_spelling` (22.5k INCI names, fuzzy suggestions), `inci_format`, `size_consistency`, `brand_consistency`, `warning_hint` |
| Cosmetics claims | `compliance.medical_claim`, `absolute_claim`, `free_from_claim`, `drug_confusion` |
| Food supplements | `supplement.disease_claim`, `drug_claim`, `mandatory_statements`, `dosage_missing`, `health_claim_review`, `absolute_claim` |

Each product gets a 0–100 score: start at 100, then subtract 25 per critical, 10 per major and 3 per minor finding.

The claim lexicon (`data/claims_tr.json`) has not yet been verified against the full regulation texts, so lexicon
findings are marked **needs review**.

Catalog-wide rules are computed in TypeScript (`src/lib/catalog/catalog-rules.ts`). Each one produces one item per
group, not one per product:

- `catalog.title_duplicate`
- `catalog.meta_template`: templated meta descriptions after removing the product and brand name.
- `catalog.brand_inconsistent`: for example "Lumvera" vs "LumVera".
- `catalog.duplicate_description`
- `catalog.template`: theme-level rules that fire on almost every product page (`og_image_small`, `size_not_structured`,
  `ingredients_not_structured`, `description_bloat`). They stay in each product's findings and score, but become a
  single item because they are fixed once, in the theme.

Findings become action items (categories `product`, `compliance`, `accuracy`) and appear in **What to Do?**. The
(ruleId, product URL) pair identifies an item across checks:

- A rule that no longer fires resolves its item.
- A rule that fires again reopens a resolved item.
- Dismissed items stay dismissed.
- GEO audits never touch these namespaces.

## Manufacturer comparison

The comparison is optional: **Settings → Manufacturer comparison**. It is fully dynamic.

1. **Brands come from the products.** Spelling variants are merged under one key, with product counts, product kinds
   and GS1 company prefixes. **Products → Brands** lists them. Select the brands to compare and how often (every window,
   daily, weekly or monthly), or click "Select top 10".
2. **The official site is found automatically** for each selected brand (`geo-products brand-discover`).
   - Candidates come from three places: an AI web search, Wikidata's official website (P856), and guesses such as
     `{brand}.com.tr`.
   - Each candidate is fetched and scored. Signals:
     - one of our EANs on its product pages, or the same GS1 prefix (strongest);
     - Organization/Brand JSON-LD matching the brand;
     - the brand in the domain;
     - product pages of the brand;
     - Turkish locale.
   - Marketplaces, retailers, pharmacies and social networks are never accepted.
   - A score of at least `autoAcceptDomainScore` (default 0.8) is used without asking. A lower score shows the
     candidates for one-click confirmation. You can also set the site manually.
3. **The brand site is indexed** (`geo-products brand-index`): sitemap → product pages → name, EANs, sizes, INCI,
   usage, warnings, benefits, SPF.
4. **Products are matched.**
   - By EAN first (confidence 0.98).
   - Then by product family name plus size (at most 0.9). A different size is treated as a different variant.
   - Open Beauty Facts (cosmetics) or Open Food Facts (supplements) are used as fallback sources (ODbL).
   - Matches below 0.85 are only suggestions: their differences are stored, but no action items or notifications are
     created until you confirm the match in the product detail.
5. **Comparison.**
   - Deterministic checks: size, INCI (missing, extra, spelling and order of the first five), SPF.
   - AI check of free text (claims, usage, dosage, warnings, skin type, age). Every AI-reported difference must quote
     both pages verbatim, otherwise it is dropped.
   - Differences become `accuracy.<field>` items.

## Regulation check with Dify

Dify is off until enabled. **Settings → Regulation check**: choose *Lexicon*, *Dify* or *Lexicon + Dify*, then enter
the Dify base URL, the knowledge base (dataset) id and the knowledge base API key.

The **test search** box works before the feature is enabled. It shows the passages the knowledge base returns for a
sentence and, optionally, the AI verdict.

When enabled:

- Claim sentences go to `POST {base}/v1/datasets/{id}/retrieve`, at most `perWindowBudget` lookups per window, cached
  per sentence, product type and `kbVersion`. These are the evidence of lexicon findings plus benefit and summary
  sentences with claim verbs.
- The configured model decides *allowed / prohibited / needs review* from the returned passages only. Its quotes must
  occur in a passage; otherwise the verdict becomes *needs review*.
- References are attached to the findings.
- Prohibited sentences the lexicon missed become `compliance.regulation_claim`.

Bump `kbVersion` after re-indexing the knowledge base.

## Notifications

Channels:

- **In-app**: Products → Notifications.
- **Nextcloud Talk**: posted to the conversation named in `notify.talk.roomName` (default **Site Kontrolü**), found
  by name. Create it in Talk and add the people who should read it.
- **Nextcloud admin notifications**: to `notify.notifyUsers`.
- **E-mail**: through Resend, like reports.
- **Webhook**.

Default routing:

- Critical findings notify immediately.
- Major findings go into the daily summary (09:00).
- Minor findings go into the weekly summary (Monday).
- The same finding is not repeated within `muteHours`.

During quiet hours (default 22:00–08:30) external channels wait, so night-window findings arrive at 08:30 as one merged
message. In-app notifications appear immediately.

## Nextcloud tasks and the verification loop

**Settings → Nextcloud**: URL, user and an **app password** (Personal settings → Security), then **Test connection**.

The test shows:

- the Nextcloud version;
- Workhub or Deck, and which one will be used;
- the Talk conversation;
- the project.

With **Create and track tasks** on, every open catalog item at or above `tasks.minSeverity` (default major) becomes a
task:

- The project "EchoRank – {site}" is found by name or created, with the lists *Yapılacak / Yapılıyor / Kontrol Ediliyor /
  Tamamlandı*.
- Tasks are **not assigned to anyone**. The project is not shared: the owner sees it, and people the owner assigns see
  their tasks.
- Priority follows `priorityMap` (critical → urgent, major → high).
- The due date follows `dueDays`.
- Workhub creates are idempotent (`Idempotency-Key`), so a retry never duplicates a task.
- EchoRank only edits its own marked block in the description. Notes you add stay.

| In Nextcloud | In EchoRank |
| --- | --- |
| task moved to *Yapılıyor* | item `in_progress` |
| task marked done / moved to *Tamamlandı* | item `verifying`, task moved to *Kontrol Ediliyor*. About 2 minutes later EchoRank re-checks the page (and the manufacturer page for `accuracy.*`) |
| — fixed | item `resolved`, task done + *Tamamlandı*, comment ✅ |
| — still present | item `open`, task back to *Yapılacak*, comment ❌ with the new evidence, notification |
| task deleted | link forgotten; the item stays |
| item resolved by a regular check | task closed with comment ✅ |
| item dismissed in EchoRank | task archived |
| due date passed | one "overdue" summary per day |

Polling runs every `tasks.pollMinutes` minutes, using the Workhub list view or the Deck stacks. With Deck 1.18+ and the
`webhook_listeners` app, **Set up instant updates** registers a `CardUpdatedEvent` webhook pointing at
`/api/integrations/nextcloud/webhook/{siteId}`. The webhook is authenticated with a generated shared-secret header and
only triggers a pull. If Nextcloud runs in Docker on the same host, use `http://host.docker.internal:3000` as the
callback base.

## API

All routes are under `/api/sites/{id}`. With `API_TOKEN` set, they need the bearer token or a dashboard session. Without
it, state-changing and outbound calls are accepted only from the dashboard itself (same origin).

| Method & path | Purpose |
| --- | --- |
| `GET/PATCH catalog/settings` | Settings (merged per section), secret presence, capacity, next window, last run. `PATCH` body: `{ settings?, secrets? }` |
| `POST catalog/run` | Run now (`{ minutes }`, default 60) |
| `GET catalog/runs` | Recent monitor runs |
| `GET products`, `GET products/summary` | List (filters `q, kind, brand, status, issues, sort, limit, offset`) and summary |
| `GET/PATCH products/{productId}`, `POST products/{productId}/check` | Detail; `{ compareOptOut }`; check now |
| `PATCH products/{productId}/matches/{matchId}` | `{ status: confirmed \| rejected }` |
| `GET brands`, `PATCH brands/{brandKey}`, `POST brands/select-top` | Brand list; `{ selected, compareEvery, officialDomain }` |
| `GET/PATCH notifications`, `POST notifications/test` | List / mark read; test message on every channel |
| `POST integrations/nextcloud/test`, `POST integrations/nextcloud/webhook` | Connection test; webhook registration (`{ callbackBase }`) |
| `POST compliance/search` | Dify test search (`{ query, kind, judge }`) |
| `POST /api/integrations/nextcloud/webhook/{siteId}` | Nextcloud callback (shared-secret header `X-EchoRank-Secret`) |

## Engine CLI

```bash
geo-products sitemap --url https://shop.example.com/xml/sitemap/product.xml --out sitemap.json [--etag X]
geo-products fetch --urls-file urls.txt --out products.json --profile tsoft --lang tr \
  [--rate auto|<rps>] [--start-rps 1] [--max-rps 4] [--deadline 2026-11-27T00:00:00Z] [--progress]
geo-products brand-discover --brand "LumVera" --gtins-file eans.txt --exclude shop.example.com --out brand.json
geo-products brand-index --url https://www.lumvera.example --brand LumVera --max-pages 300 --rate 0.5 --out index.json
```

`npm run monitor:run` runs one tick. `npm run monitor:run -- --site <id> --ignore-window --minutes 30` runs one
sequence now.

## Limits and known gaps

- **Regulation texts.** The claim lexicon and the mandatory supplement statements are not yet verified against the full
  regulation texts. Findings from them need review until Dify supplies references.
- **JavaScript-only sites.** Manufacturer sites that render products only in JavaScript are not indexed. A headless
  `render: "browser"` profile is planned.
- **AI calls can use web search.** Comparison and verdict calls run through the same LLM transport as visibility checks,
  where web search stays enabled. Page text is passed as marked data, and outputs are only accepted with verbatim quotes.
- **Workhub has no outgoing webhook.** In its own-store mode, changes are polled.
- **Talk bot mode** (HMAC-signed bot messages) is not implemented. Messages are posted as the configured user.
