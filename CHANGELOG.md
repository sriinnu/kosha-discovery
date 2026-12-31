# Changelog

All notable changes to **kosha-discovery** (कोश) are recorded here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries are ordered newest-first. The public surface is the `@sriinnu/kosha-discovery`
npm package; the stable JSON contract consumed by Chitragupta and other daemons
is tracked separately via `DISCOVERY_SCHEMA_VERSION` (v1 as of 0.8.0).

---

## [Unreleased]

## [1.21.2] — 2026-12-31

### Added

- **MCP auto-discovery & OpenAPI coverage** — Added root `.mcp.json` for zero-config MCP client auto-discovery (#164) and documented all 5 live `/api/discovery*` routes in `docs/openapi.yaml` (#165).
- **Regression tests** — Added tests for hashed `credentialStamp()`, `enabled: false` / `includeLocal: false` cache filtering, and atomic nudge state writes (#165).

### Fixed

- **Security & supply chain** — Upgraded `hono` to exact `5.0.5` (CVSS 7.5 fixes; respects 7-day `minimumReleaseAge`), pinned `Dockerfile` `node:22-alpine` multi-arch digest, verified `npm-11.21.0.tgz` via SHA-256 in `release-npm.yml`, scoped workflow write permissions to individual jobs (#161–#163, #165), fingerprinted `credentialStamp()` with `scryptSync` (clearing CodeQL `js/insufficient-password-hash`), and switched `writeNudgeState()` to atomic temp-file + rename (#165).
- **Cache filtering & docs drift** — Honored `enabled: false` and `includeLocal: false` on cache hydration; fixed `/api/models` query param `origin` → `originProvider` in `docs/openapi.yaml`; synced `SKILL.md` (added `kosha_newest_models`, fixed table), `README.md` (`npx -y @sriinnu/kosha-discovery mcp`), `docs/mcp.md` (`kosha_estimate_cost` args), and `action.yml` comment (#165).

### Changed

- **Dependencies & MCP descriptions** — Upgraded `@hono/node-server` (`^2.2.0`), `@biomejs/biome` (`^2.6.12`, migrated `biome.json`), and `vite` (`^8.4.6`); upgraded all 15 MCP `TOOLS` descriptions with sibling disambiguation, return fields, ordering, and unpriced behavior (#165); added the TensorBlock MCP Index badge to `README.md` (#163).

## [1.21.1] — 2026-12-28

### Added

- **`npx` binary & MCP launch ergonomics** — Added `bin["kosha-discovery"]` in `package.json` so `npx @sriinnu/kosha-discovery <cmd>` resolves cleanly across npm, PowerShell, and WSL; added `kosha mcp` / `kosha-mcp` CLI subcommands launching stdio MCP before config/registry load; added `runtimeHint: "npx"` and `packageArguments: ["mcp"]` to `server.json`; declared `glama.json` maintainer manifest and added the Glama MCP badge on `README.md` (#156, #158).
- **MCP tool metadata & validation** — Added `annotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `additionalProperties: false`, enums, and input bounds across all 15 MCP tools; added `serverInfo.title` and `instructions`; added strict `jsonrpc === "2.0"` checks, silent notification handling, `isError: true` for `ToolExecutionError`, and `-32002` for unknown resource URIs (#158).
- **Cold zero-key CI smoke test** — Added a Linux Node 24 UTC packed-tarball smoke step (`npx --yes --package="$TGZ" kosha-discovery ...`) verifying `offpeak`, `cheapest --capability tool_use`, and `mcp` initialization (#158).

### Fixed

- **Ollama & digest handling** — Read Ollama `capabilities` arrays (`tools`, `thinking`, `vision`, `embedding`) and removed a duplicate branch; exempted exact 64/128-hex values on hash field names (`digest`, `sha256`, `sha512`, `checksum`, `etag`) from `hex_payload` rejection (#158).
- **Snapshot catalog redirects & verification** — Implemented bounded manual redirects (max 3 hops, HTTPS-only, private/loopback IP blocking, GitHub release asset host pinning for the default URL) and raw-byte Ed25519 signature verification (#158).
- **Discovery, routing & cold `offpeak`** — Normalized capability aliases such as `tool_use` in `registryModels`, demoted `~`-prefixed router aliases behind pinned IDs on tie-break, parsed OpenRouter `supported_parameters`, stripped leading `~` from `originProvider`, and surfaced public unauthenticated plan schedules on cold zero-key `offpeak` / `kosha_offpeak_status` when not `--mine` / when `includeUncallable` (#158).
- **Proxy security, streaming & CLI polish** — Checked `requireOperatorToken` before `bodyLimit`, stripped IPv6 brackets from `bindHost`, shared `redactRequestSecrets` across proxy and Anthropic stream errors, required `descriptor?.subscriptionPlan === true` for `isEffectivePlanBilled`, counted `thinking`/`document` blocks in input token estimates, deduplicated `attemptChain` no-credential entries, returned HTTP `499` on client/shutdown abort without poisoning circuit breakers, added `AbortSignal` listener cleanup in `registryWatchDiscovery`, guarded SSE `enqueue`/`close`, aligned `showSplash()` borders, and set `engines.node` to `>=22.12.0` (#158).

### Changed

- **Dependencies & CI** — Upgraded `hono` (`4.13.23` → `5.0.3`, #143), `@hono/node-server` (`2.1.11` → `2.1.13`, #141), SHA-pinned GitHub Actions (`setup-node` `v7.2.0`, `codeql-action` `v4.39.7`, `action-gh-release` `v3.1.0`, #152), and dev toolchain updates (`@biomejs/biome` `2.6.11`, `@types/node` `26.6.12`, `typescript` `7.1.2`, `vite` `8.4.4`, #155).

## [1.21.0] — 2026-12-27

### Added

- **Supply-chain trust & verification** — Added `kosha doctor --verify-trust [--json]`, deterministic zero-dependency CycloneDX 1.5 SBOM generation (`scripts/generate-sbom.mjs`, attached to GitHub Releases as `sbom.cdx.json`), OpenSSF Scorecard workflow, multi-arch `ghcr.io/sriinnu/kosha` Docker image (`Dockerfile` + `.dockerignore`), OpenAPI 3.1.0 spec (`docs/openapi.yaml`), and `docs/litellm-migration.md` (#150, #151).
- **Polite opt-out CLI nudge & quickstarts** — Added `kosha nudge [off|on|status]` (TTY-only, 5-run threshold, 30-day cooldown, permanent opt-out via `kosha nudge off`, `KOSHA_NO_NUDGE=1`, `DO_NOT_TRACK=1`, CI vars, or `"nudge": false` in `~/.kosharc.json`) and upgraded `README.md` top-of-fold with trust badges, 5-second `npx` commands, 1-click MCP snippets, and Python OpenAI SDK quickstart (#149).
- **Windows CI coverage** — Added `test (windows, node 24)` to `.github/workflows/ci.yml` (#150).

### Fixed

- **Discovery error redaction** — `BaseDiscoverer.fetchJSON` now extracts outbound opaque credentials from auth headers (including scheme-stripped tokens) and credential URL query parameters, redacts both raw and URL-encoded forms before truncating HTTP error bodies, and redacts caught network/transport error messages while preserving errno `.code` (#147, #148).
- **Windows path normalization** — Normalized `~/` and `~\` expansion via `path.join` in `src/catalog-source.ts` and cross-platform XDG assertions in `test/credentials/resolver.test.ts` (#150).

## [1.20.0] — 2026-12-25

### Added

- **Discovery** — Kunavo chat models from the authenticated catalog or models.dev when no key is configured (#138).
- **Off-peak plan discount schedules & `kosha:plan` routing** — Curated UTC quota discount schedules for Alibaba Token Plan (global & CN: `0.4×` night discount on `auto`, `qwen3.8-max`, `qwen3.8-flash`; `0.5×` off-peak on DeepSeek v4 models), Z.AI Coding Plan (`0.5×` outside Mon–Fri 14:00–18:00 UTC+8), Zhipu AI / BigModel Coding Plan (`0.5×` outside Mon–Fri 14:00–18:00 UTC+8), and MiniMax Token Plan (global & CN: `0.5×` daily 23:00–09:00 UTC+8 on `chat` `minimax-*` models). Kimi For Coding has no time-of-day discount and stays unscheduled. Adds `PlanDiscountSchedule` on `ModelCard` / `DiscoveryModelV1`, `CheapestModelOptions.at`, `kosha:plan[offpeak,...]` proxy routing, `kosha offpeak`, `Quota` column in `cheapest`, `Plan Discount:` lines in `model`, and MCP `kosha_offpeak_status` (plus `planDiscount` / `scheduleStatus` on sibling tools) (#144).

### Fixed

- **Alibaba Token Plan discovery** — Merged same-mode `models.dev` capabilities (`vision`, `reasoning`, `structured_output`) onto live plan cards while stripping `free_tier`, `catalog_only`, and `subscription_plan`; avoided duplicating generic `"audio"` with `speech_to_text`/`text_to_speech`; inherited `deprecationDate`, `replacedBy`, and `dimensions` without hiding live API cards; switched ASR matching to delimiter-bounded token check (#144).
- **Schedule math & proxy routing** — Fixed midnight-wrapping UTC weekday evaluation, failed closed on invalid dates, guarded `MAX_DATE_MS` and subnormal multipliers, made `activePlanMultiplier()` O(1), added shared `resolvePaygScheduleDiscount()`, preserved explicit `provider/model` pinning across regions, skipped failing providers per request to avoid failover starvation across `MAX_FETCHES`, allowed live-verified prefix-exclusive shared plan keys (`sk-sp-`, `sk-kimi-`) under spend budgets, aligned `planRefusedSharedKey` across all 3 proxy handlers, and demoted deprecated plan models (#144).
- **CLI & MCP** — Added `--mine`, `--include-unpriced`, `--ci`, and `--fail-on-warning` to `BOOLEAN_FLAGS`, fixed heterogeneous `peakWindows` formatting and table column widths, short-circuited `ensureDiscovered` on already-populated registries, and validated boolean arguments plus `accessFields` on `kosha_offpeak_status` (#144).

## [1.19.0] — 2026-12-18

### Added

- OpenCode Zen and Go discovery, subscription-aware billing and Chat Completions routing. Use `kosha opencode --json` or `listOpenCodeModels()` to list local OpenCode models separately.

### Fixed

- **Discovery** — models.dev prices now use the published context thresholds, including multiple bands and their explicit cache-write prices. The legacy 200K rate is used only when no usable context tier exists.

## [1.18.3] — 2026-12-15

### Fixed

- The MCP server finishes writing pending JSON-RPC replies when a piped client closes stdin. Slow readers now receive complete responses, including large `tools/list` results.
- Updated the Hono server packages and development tools in the lockfile.

## [1.18.2] — 2026-12-12

### Fixed

- Proxy budget checks count all requested completions and native Anthropic tool inputs and results. An interrupted embeddings or non-streaming Messages body returns HTTP 502. Embedding reads keep their upstream timeout until the body finishes.
- Catalog switches isolate price history by mode and local file path. Refreshing one provider preserves other providers' accepted price holds.

## [1.18.1] — 2026-11-25

### Fixed

- **Cache/manifest false-positive unblock (`src/security.ts`)**: narrowed Perplexity credential matching to `/\bpplx-[A-Za-z0-9]{32,}/` so real model ID `pplx-decider-flash-latest` no longer triggers false-positive `credential_leak` rejection on `providers_all.json` and `registry.json`.
- **Upstream secret redaction & Anthropic SSE error handling (`src/proxy.ts`, `src/wire-anthropic.ts`)**: redacted non-OK upstream response bodies across OpenAI chat, Anthropic chat, `/v1/embeddings`, and `/v1/messages` plus streamed Anthropic `error` frames; stopped emitting synthetic `finish_reason: "stop"` chunks after SSE error events; rejected JSON arrays in `parseToolArguments`.
- **Direct pricing & freshness (`src/enrichment/direct-pricing.ts`, `src/discovery/direct-pricing-parse.ts`, `src/enrichment/litellm.ts`, `src/enrichment/catalog.ts`, `src/registry-runtime.ts`)**: ran `DirectProviderPricingEnricher` before `LiteLLMEnricher`, let live provider prices update stale base rates (and `kosha enrich` refresh stale non-live catalog rates), fixed Vercel `request` / `web_search` 1K-unit scaling, prevented LiteLLM origin prices from leaking onto reseller proxy rows, kept `seed`-priced API cards attributed accurately (`static-seed` / `litellm`), synced LiteLLM capability additions to `rawCapabilities`, and fixed `structured_output` vs false `reasoning` inference in `trustedCapabilitiesForModel`.
- **Quarantine & cache isolation (`src/manifest-merge.ts`, `src/catalog-source.ts`)**: checked `originPricing` collapse to `$0` when proxy pricing is absent and hash-scoped `local` catalog cache keys by resolved `KOSHA_CATALOG_FILE` path.
- **Cost math, ledger & proxy resilience (`src/cost.ts`, `src/pricing-resolve.ts`, `src/tally.ts`, `src/mcp-server.ts`, `src/resilience.ts`, `src/provider-catalog.ts`, `src/proxy.ts`, `src/server.ts`)**: deduplicated monthly `KOSHA_LEDGER_PATH` reads, preserved `serviceTier` scaling on long-context bands, aligned `$0` cache-read fallback in `tally.ts`, added `reasoning_tokens` & `cache_write_1h_tokens` support to `kosha_estimate_cost`, allowed `CircuitBreaker.onSuccess()` recovery from `"open"` state, fixed `cohere` (`/v1/chat/completions`) and `thinkingmachines` (`wire: "anthropic"` + path), wrapped `runWithBudgetLock` spend reads in fail-closed `503` handling, recorded final `429` / `401` / `403` proxy outcomes uniformly, isolated `bootStatus` per `createServer()` instance, and validated `GET /api/roles?mode=`.
- **CLI & Vertex OAuth hardening (`src/cli.ts`, `src/cli-commands.ts`, `src/cli-format.ts`, `src/cli-cmd-model.ts`, `src/cli-pricing-detail.ts`, `src/discovery/vertex.ts`, `src/discovery/modelsdev-catalog.ts`, `src/enrichment/litellm-catalog.ts`, `src/discovery/snapshot-catalog.ts`)**: prevented boolean flags (`--json`, `--pricing`, `--refresh`, etc.) from consuming positional commands/args, honored `--refresh`/`--force` in `kosha discover`, fixed ANSI-aware right-aligned `renderTable`, distinguished `"unit"` vs `"free"` and public catalog vs `"local"`, surfaced `serviceTiers`/warnings/unit rates in `kosha model`, and added `redirect: "error"` + timeout on catalog/OAuth fetches.

## [1.18.0] — 2026-11-25

### Added

- **Direct provider pricing extractor & fallback enricher** (`provider-live`, `"provider-api"` witness): extracts inline model pricing directly from provider responses (`Together`, `OpenRouter`, `Vercel`) and falls back in `community` mode only when public catalogs lack pricing or a provider witness.
- **Registry secondary indexes (`src/registry-index.ts`)**: $O(1)$ lookups with coherence validation on provider model arrays, pre-indexed `CITED_RELEASES`, and `WeakMap`-grouped LiteLLM seeds; fixes `"provider/alias"` resolution (e.g. `anthropic/opus`).
- **Additional proxy endpoints & multi-capability selectors**: added `POST /proxy/v1/embeddings` and native `POST /proxy/v1/messages` (with SSRF allowlist, atomic budget reservation lock, `CircuitBreaker` failover on `5xx`/`429`/non-final `401`/`403`, and SSE usage reconciliation), plus multi-capability filters (`kosha:cheapest[vision,tool_use,128k]`) and Anthropic `cache_control` / `thinking` preservation in `wire-anthropic.ts`.
- **Expanded MCP surface**: added 5 tools (`kosha_compare_models`, `kosha_estimate_cost`, `kosha_pricing_anomalies`, `kosha_list_providers`, `kosha_refresh_registry`) and MCP resources (`kosha://snapshot`, `kosha://providers`, `kosha://anomalies`).
- **Anomaly & CLI upgrades**: added `GET /api/pricing-anomalies`, surfaced anomalies in `kosha doctor`, unified sub-cent `formatPrice`, extended `ModelPricing` with `currency` and `serviceTiers`, added CLI `--flag=value` / `-h` / `-v` / `--` support, and added `package.json` subpath `exports` (`./registry`, `./types`, `./cost`, `./proxy`, `./security`, `./pricing-resolve`, `./discovery-contract`).

### Fixed

- Preserved unscoped providers, `credential_stamps`, manifest holds, and `providers_all` cache TTLs across scoped `refresh(provider)` runs; invalidated dropped per-provider cache entries.
- Eliminated OpenAI Responses API double-billing of `input_tokens_details.cached_tokens` and `output_tokens_details.reasoning_tokens` in `tally.ts` and `cost.ts`, and stopped LiteLLM reseller rates from polluting `originPricing`.
- Stripped stale `"free_tier"` tags when quarantine holds or curated price layers restore non-zero pricing.
- Hardened daemon security & freshness: fail-fast on non-loopback binds without `KOSHA_PROXY_TOKEN` (unless `KOSHA_ALLOW_UNAUTHENTICATED=1`), kept `Host` validation active unless `KOSHA_ALLOWED_HOSTS=*`, 5-minute in-memory catalog TTLs, optional `KOSHA_AUTO_REFRESH_MS` background refresh, `drainPendingLedgerWrites()` on shutdown, strict MCP JSON-RPC validation (`-32600`/`-32602`), and secret redaction across health snapshots and doctor output.
- Upgraded `rerank` mode classification (`cohere`, `nvidia`, `litellm`), OpenAI (`transcribe`, `sora`, `moderation`, `gpt-5`/`gpt-6`, `o3`/`o4`), Google (`imagen`, `veo`, `lyria`), OpenRouter, and Cohere OpenAI-compatible transport alignment.

## [1.17.1] — 2026-11-19

### Documentation

- The npm README now covers `kosha newest`, cited cache pricing and `kosha_newest_models` (#113).
- Release steps moved out of the README into the [release runbook](https://github.com/sriinnu/kosha-discovery/wiki/Release-Runbook), which now describes the staged npm flow (#114).

## [1.17.0] — 2026-11-17

### Added

- **Cache prices by lifetime.** `pricing.cacheWrites` lists one write price per cache lifetime: Anthropic 5m and 1h, OpenAI 30m and 12h. `cacheWriteBilling: "as-input"` marks the providers that bill a cache write at the input price (DeepSeek, xAI, z.ai, Google, Kimi's 5m), so a catalog's write price of 0 no longer reads as free.
- **Long-prompt rates.** `pricing.bands` holds the higher rates that bill the whole request once a prompt passes a size line: gpt-6.2 over 272K, Haiku 5.5 over 100K, Grok from 200K, Gemini 3.1 Pro over 200K, MiniMax M3 over 512K. Cost math counts cached tokens toward the line.
- **Dated price changes.** `pricing.changes` and `pricingValidUntil`: Gemini 4 Carbon and Argon double on 2026-12-01 (Pacific), and Gemini 3.x Flash on 2027-01-01. A snapshot taken before the date still bills the new price after it.
- **First-party prices cited to the provider's page** (Anthropic, OpenAI, Google, xAI, MiniMax, z.ai, DeepSeek, Moonshot, Alibaba; checked 2026-11-17). Each priced row has `pricing.citation`. A cited price passes the price quarantine only where it matches kosha's own table, so a row that merely claims a citation is still held.
- **`kosha newest`** (alias `new`) and MCP `kosha_newest_models`: the newest models, newest first, on the maker's own route. A model no catalog dates is dated by another route, then by the provider's changelog, then by the day kosha first saw it (new `firstSeenAt`).
- **`kosha model <id>`** shows cache tiers, long-prompt rates, the next price change, the price source and the release date.

### Changed

- **Catalog cache rates are checked.** These are dropped as unknown: a read above input; a write below input (0 included) or above 2.5x input; a 1h write below input, below the short write, or above 4x input. Real examples dropped: OpenRouter's kimi-k3 write (15.6x input) and OpenRouter's Gemini storage fee filed as a write price.
- **A bare model id resolves to its maker.** `kosha model grok-4.7` goes to xAI, `kimi-k3` to Moonshot, not to a reseller that tags itself as origin. `provider/model` works too.

## [1.16.1] — 2026-11-15

### Fixed

- **A cache written under other keys is rediscovered, not trusted.** Every kosha on a machine shares `~/.kosha/cache`. An MCP server launched by a GUI app has no shell env, so it wrote a keyless cache, and for the next 24h the keyed CLI and agents read every route as needing a key: `cheapest --mine` came back empty, and MCP said nothing was callable. The other way round, a keyless reader was told a keyed route was callable. Discovery now records which credential each provider was listed with (its source and env var name, never the key), and a cache read under a different set is rediscovered. A cache from 1.16.0 or earlier is rediscovered once.

## [1.16.0] — 2026-11-14

### Changed

- **MCP returns routes you can call.** `kosha_cheapest_model` and `kosha_ranked_routes` rank only routes kosha can call now: a key the provider accepted, or a provider that needs no key and answered. An agent acts on row one, and row one used to need a key the user didn't have. `include_uncallable: true` restores the full list. When a cheaper route needs a key, `kosha_cheapest_model` returns it as `cheapestOverall`, with `toCall` naming the env var. When nothing is callable, the list is empty and `message` says so.
- **The proxy tries callable routes first.** Routes on a refused key (served from the last good cache) or a Claude subscription token used to rank first and fail at send time. A refusal is read from the provider's status (401/403, or a 400 naming the key), so a timeout or a 5xx leaves a working key callable, just unchecked.

### Added

- Every match and ranked route says whether you can call it: `callable`, `credentialSource`, `keyVerified` (a list that needs a key answered with it; never for OpenRouter or Vercel, which list publicly) and `uncallableReason` (`no-key`, `key-refused`, `subscription-oauth`, `unreachable`). This covers the library, `--json`, HTTP and the v1 discovery plane (`callable`).
- `callableOnly` for `cheapestModels` and `rankedRoutes`, applied before `limit`; `registry.routeAccess(provider)`; `providerAccess` and `routeAccessHint` exports.
- CLI: a Key column on `cheapest` and `ranked`, a callable count, and `--mine`.
- HTTP: `GET /api/models/cheapest?callable=true`. Without it, `cheapest` is still the market's cheapest route, as in 1.x.

## [1.15.1] — 2026-11-14

### Fixed

- The npm description and `SKILL.md` said 22 subscription plans; there are 21.
  A test now derives the provider and plan counts from the catalog and checks
  them against README, `package.json`, `server.json` and `SKILL.md`.
- The Model Check Action failed with `kosha: not found` when run inside
  kosha's own checkout; npx now runs from `$RUNNER_TEMP` (#104).

## [1.15.0] — 2026-11-14

Fixes from an independent review of the whole codebase.

### Fixed

- A price the manifest merge quarantines is now the price kosha itself uses. Before, the hold lived only in `registry.json`: `cheapest`, the MCP tools, the proxy and the budget all used the suspect fresh rate. The held price and the `pricing_quarantined`, `pricing_sources_disagree` and `pricing_single_source` tags are copied back into memory and the cache.
- A cache hit (`kosha list` and friends) no longer rewrites the manifest. Each one counted as a discovery pass, so 15 runs dropped a model meant to survive 14 discoveries, and it reset price holds.
- Negative, NaN and infinite rates are dropped at discovery and when a registry is loaded. A negative price ranked first in `cheapest` and wrote a negative ledger row that erased the month's budget. A request row now never counts below $0.
- Budget env vars are parsed strictly. `0` used to mean "no budget", `$50` too, and `1,000` meant $1. Now `0` means nothing paid, and anything that isn't a plain amount stops `kosha serve` and makes the proxy answer `503`.
- A tenant cap applies to requests without a tenant tag (they share an `untagged` bucket).
- Streamed requests record real usage: the proxy asks for `include_usage` and hides that chunk from callers who didn't. They were all recorded at a 512-output-token guess. The input estimate now counts tool definitions, earlier tool-call arguments and images.
- Failover no longer sends a shared env var's key, and the prompt, to a sibling region that never accepted it (seen with `MOONSHOT_API_KEY` going to `api.moonshot.cn`).
- A plan that refuses a borrowed pay-as-you-go key with `401`/`403` fails over to the paid route.
- The proxy uses `providers.<id>.apiKey` from config, like discovery does, and never forwards a Claude subscription OAuth token.
- Moonshot, MiniMax, LM Studio and vLLM requests go to `/v1/chat/completions`; they went to `/chat/completions` and 404ed.
- MiniMax's China Token Plan now points at `api.minimaxi.com`, like every other MiniMax China entry, instead of `api.minimax.cn`.
- The proxy accepts `[::1]` for a local runtime.
- Quarantine checks every rate that bills or ranks, not only input, output and cache. An image price falling 99.9% went straight through.
- A billed rate cut to under 1% of the last one is held like a $0 rate: waiting doesn't release it.
- A cache rate a catalog reports as `0` keeps its last real value, and the cost of a $0 cache read on paid input is estimated, not taken as free.
- Only kosha's own cited price schedules skip quarantine. Any row with a `schedule` field used to, including one from a snapshot or a local file.
- A held price applies even when the manifest write fails (lock timeout, full disk), and an unreadable manifest falls back to its newest `.bak` instead of dropping every price baseline.
- A model missing from discovery keeps its price baseline for 30 days, not 14 runs (about 15 hours on an hourly loop).
- While a price is held or its sources disagree, kosha routes and budgets on the highest rate any source reports. The `pricing_sources_disagree` flag used to change nothing.
- A price can no longer walk down in steps under the quarantine threshold. Each move was compared only with the last accepted price, so three 74% cuts took $10 to $0.18 unchecked. Now the input and output rates are also compared with an anchor, the highest price accepted in the last 30 days. Under half of it, or over 4×, is held. One real 50% cut still goes straight through.
- A move back up toward the anchor is taken at once, even past the threshold. A wrong low price that got in used to be protected by its own hold.
- The first run seeds the anchor, so a fresh install's second refresh is already checked.
- The weekly snapshot gets the same price quarantine, judged against the last published one. It seeds `pinned` users, the outage fallback and first runs, and was published raw, so one bad catalog week reached them unchecked. A suspect cut is published at the previous price and listed in the release notes; a rise goes out at once. A held collapse is released with the workflow's `accept` input.

- The weekly snapshot is signed (Ed25519, `kosha-latest.json.sig`), and kosha refuses a snapshot from the default URL whose signature doesn't verify. A mirror can pin its own key with `KOSHA_SNAPSHOT_PUBKEY`.
- `kosha discover --json` printed a progress line before the JSON, so piping it to `jq` failed.
- Every other `--json` query command (`list`, `search`, `model`, `routes`, `providers`) printed its "Loaded N models from cache" line to stdout before the JSON. Status lines now go to stderr.
- A model past its sunset date is treated as retired. Catalogs often keep it `deprecated` after the date, so `cheapest`, routing and the proxy still offered it, and `kosha routes` could mark a shut-down route (for example Bedrock's Claude Sonnet 4) as preferred. `routes` now marks those rows `x`.
- Vercel's speech, transcription and realtime models are `audio`, and its evaluation models are `judgment`. They were all `chat`, and their per-second prices read as $0.00 per token, so transcription models topped `kosha cheapest --mode chat`.
- `kosha doctor` says "sunset 75d ago" instead of "sunsets in -75d", opens the lifecycle section with counts, and lists the 25 most urgent (`--json` keeps every row). A provider kosha has never called shows under "no calls yet" instead of "ok, reliability=100%".
- One streamed request the provider rejects with `400` (a bad `temperature`, say) no longer stops kosha asking that provider for stream usage until restart. Only a `400` that goes away without `stream_options` means the provider refuses it.
- A cache-write, image or audio rate a catalog reports as `0` keeps its last real value in memory too, not only in `registry.json`, so routing and the budget use it.
- A snapshot reader (pinned mode, the outage fallback, first runs) no longer gets models the last weekly run didn't see. The gate keeps them for 30 days as price baselines only.
- The snapshot workflow stops instead of publishing ungated prices when it can't download or parse the previous snapshot, or when that snapshot's signature doesn't verify. Only a missing release counts as the first snapshot.
- The snapshot gate logs which `accept` refs actually matched a held price, and names the ones that didn't.
- `kosha registry accept OpenRouter/…` finds the model; provider ids are matched in lower case.
- `BudgetConfigError` is exported, so library callers can tell a bad budget apart.

### Added

- `kosha registry accept <provider>/<model>` accepts the exact rates quarantine is holding, once you've checked them. It replaces moving `registry.json` aside, which cleared every hold at once.

### Tests

- Tests can't reach the network or see your shell's provider keys. The suite was making real requests to models.dev.
- New tests fail when the SSRF allowlist, the loopback-only rule or the ledger fail-closed path is removed. Before, you could delete any of the three and the suite still passed.

## [1.14.0] — 2026-11-12

### Added

- Subscription plans are providers now: 22 "token plans" and "coding plans" from 12 vendors (Alibaba Token Plan and Coding Plan, Kimi For Coding, Z.AI and Zhipu Coding Plan, MiniMax Token Plan, Xiaomi, StepFun Step Plan, Tencent, Volcengine Ark, SCNet, Umans, KUAE). A plan serves from its own host, and often lists models pay-as-you-go doesn't: Alibaba's `qwen4-max-preview` shipped on Token Plan only. One table, `src/subscription-plans.ts`, generates each plan's catalog entry, discoverer and catalog mapping.
- A plan is listed only when a key resolves for it. Without one, its models stay price-only rows in `catalog-only.json`, and kosha doesn't prompt for a key.
- A plan's models carry no per-token price, $0 or otherwise; the subscription pays. Under a budget they count as $0 extra. `cheapest` lists them in their own "Included in your plans" group (CLI, `--json`, MCP `includedInPlans`, HTTP), never ranked as free. For a named model, the proxy tries a plan route you hold before the pay-as-you-go one.
- The proxy speaks the Anthropic Messages wire to any provider whose descriptor declares it, which MiniMax's plan needs.
- `kosha update` marks a provider whose key was rejected with `!` and the provider's error, and `kosha doctor` has a Credentials section (also in `--json`). Before, a rejected key printed the same green tick as a working one, and the models silently came from the public catalog or an old cache.

### Changed

- A key in an env var several providers read (`QWEN_API_KEY`, `KIMI_API_KEY`, `ZAI_API_KEY`, `MINIMAX_API_KEY`…) goes to whichever of them accepts it. Key shapes rule hosts out first (`sk-sp-` is never Alibaba pay-as-you-go, `sk-kimi-` is only Kimi For Coding). A sibling's refusal is quiet, and a key every reader refuses is reported once, naming each host. Plans whose model list can't test a key read only their dedicated env var. `KOSHA_PLAN_KEY_PROBE=off` keeps every plan to its dedicated var.
- The fallback credential path reads the same env vars, with the same rules, as the credential resolver.

### Fixed

- A plan key in `QWEN_API_KEY` was sent to pay-as-you-go DashScope, rejected, and the plan's models never appeared.
- A China-region key under a shared name (moonshot.cn in `KIMI_API_KEY`, SiliconFlow's international key read by `siliconflow-cn`) produced a rejected-key failure on the other region's host.
- Live cards on a plan no longer pick up a pay-as-you-go price from LiteLLM.
- "Set QWEN_API_KEY to enable…" no longer appears when that var is set and its key went to a plan.

### Security

- `hono` 4.13.13 → 4.13.18. The one advisory here that reaches kosha is GHSA-39q9-qp46-w8xg: `bodyLimit()` kept every chunk of a request body in memory, so a body sent in tiny chunks could exhaust it, and `kosha serve` uses `bodyLimit`. The release also fixes `mount()`, `RegExpRouter`, `validator`, `css` and `csrf` advisories (GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-4h7h-rv7c-7m2v, GHSA-92p4-j3wq-jmqx, GHSA-3gg2-335m-rxc6, GHSA-h25j-2p75-qj33, GHSA-46wx-v44x-9hh2), which kosha doesn't use.
- 4.13.18 is a day old, under the 7-day `minimumReleaseAge`, so `hono` alone is exempted in `pnpm-workspace.yaml` for this fix. Before taking it I checked it by hand: published by GitHub Actions with SLSA provenance, its `gitHead` is the commit of the signed `v4.13.18` tag, and it has no install scripts. The exemption comes out on 2026-11-18.
- `@hono/node-server` 2.1.5 → 2.1.6: a backslash in the request path no longer reaches the app as `/` (GHSA-jpvv-r467-5p4w), plus two `upgradeWebSocket` fixes kosha doesn't use (GHSA-7v5p-43qr-wch5, GHSA-qv5m-9pm6-hqp3).
- Dev dependencies: biome 2.6.5, vitest 5.1.0, vite 8.3.6, @types/node 26.6.6.
- CI actions: pnpm/action-setup v6.1.1 and github/codeql-action v4.39.3, each pinned to the commit its tag names.

## [1.13.0] — 2026-11-04

### Added

- `keyless: true` makes discovery use public data only. Kosha reads no API key from the environment, config or a CLI's files, runs no cloud CLI, and sends no credential.

### Added

- Every models.dev provider now reaches kosha with no list to edit. The hardcoded list covered 40 of 235 providers, so OpenCode's free models and thousands of others were missing. Providers kosha has no discoverer for are saved to `~/.kosha/catalog-only.json`, beside the registry. Read it for prices from a provider you name.
- That file is separate on purpose. `registry.json`, the provider cache, `cheapest`, `routes` and `model()` are unchanged, and an older kosha or tokmeter never sees these rows.
- A subscription plan's $0 isn't a price. Plan providers such as `zai-coding-plan`, and GitLab Duo, get no `free_tier` flag and no $0 rate, and carry a `subscription_plan` raw capability.

### Changed

- How long a price move of 75% or more is held now depends on its sources: models.dev, LiteLLM and the provider's own API. Two agreeing means a day. One alone means three days, and the row carries `pricing_single_source`. While they disagree it's held for seven days, then accepted, and the row keeps `pricing_sources_disagree`, so a source going stale can't pin the old price forever. A billed $0 stays refused, and a change in the rates restarts the wait.
- A smaller move still takes effect, but carries `pricing_sources_disagree` if the sources dispute it, and kosha prints one line the first time a model gets there.
- Cards and manifest rows carry `priceEvidence` when more than one source listed the model.

## [1.12.1] — 2026-11-03

### Fixed

- A real price move of 75% or more is no longer refused forever. Quarantine kept the old rate with no way out, so 83 models were stuck on it; rates a catalog keeps publishing for three days are now accepted. A billed rate that falls to $0 stays refused, and a change in the published rates restarts the wait.

### Docs

- The release commands in the README and runbook now pass `--ref vX.Y.Z`. Without it the run starts from `main`, and the `npm-release` environment rejects it with no logs.

## [1.12.0] — 2026-11-03

### Fixed

- **DeepSeek's peak and off-peak prices.** DeepSeek charges half price outside
  01:00–04:00 and 06:00–10:00 UTC on weekdays, and the catalogs publish one
  rate. `deepseek-flash` and `deepseek-v4-pro` now carry their peak rates plus
  `pricing.schedule`, which holds the off-peak rates and the peak windows.
  Chinese public holidays, also off-peak, aren't modelled.
- **The same pricing warnings on every run.** A quarantined price keeps the old
  rate in the manifest, so each export saw the same move again and printed it:
  about 170 lines per export, into the terminal of any program using kosha. A
  move is now logged once, and an export prints at most one line pointing at
  `anomalies.json`. A scheduled price skips quarantine.

## [1.11.0] — 2026-10-31

### Fixed

- **`kosha:cheapest` routed to unknown prices, or refused everything under a
  budget.** Every ranking cut the list to its limit first and filtered it
  second. On the real catalog the 20 cheapest chat routes were all catalog
  $0 prices, so the 1.10.0 $0 guard left the proxy nothing to send under a
  budget (422 on every request) and a $0 guess without one. Filters (context
  size, a usable key) now run before the cut, everywhere.
- **A remote $0 price is an unknown price on every surface.** The proxy,
  `/api/models/cheapest`, the CLI and the MCP tools rank it after every priced
  route and mark it `priceUnverified: true`. The test is the score for the
  query: an image model's per-image rate scores above $0 for an image query
  and ranks as a price, while a chat query on a $0-token card scores $0 and is
  unverified, whatever image or cache rate the card also lists (a cache rate
  like that showed up on `gemini-exp-1206`). The proxy costs chat by tokens,
  so under a budget it refuses $0-token routes outright. Local runtimes and OpenRouter
  `:free` ids stay real $0. A $0 from a provider's own API counts as unknown
  too, since an adapter can fill a rate the API left out with 0. Speech and
  TTS models with $0 tokens are scored by their per-second or per-character
  rate.
- **`kosha:fastest`, `:reliable` and `:balanced` only saw the cheapest few.**
  Ranked routes were cut by price before the strategy ranked them; now the
  strategy ranks the whole pool, and catalog-$0 routes sit behind priced ones
  in every strategy.
- **20 cheaper routes without a key could hide the one with a key.** The
  proxy's selectors now cut routes it can call and routes it can't
  separately.
- **MCP `min_context_k` returned nothing** past the cheapest few models, and
  `kosha_context_strategy` offered no alternative that could hold the
  conversation. Both filter before the cut now.
- **`kosha doctor` counted sunset days from local midnight**, a day short west
  of UTC, which moved the `--ci` gate edge. It counts on the UTC calendar.
- **`kosha spend` took a bad `--since`/`--until` as "all time".** It's an error
  now, and a bare `--until 2026-10-31` includes the 31st.
- **Tests:** three ledger tests broke on month-end dates (they blocked the
  1.10.0 GitHub and MCP release run); a test-home cleanup raced pending
  writes. CI now also runs the suite in America/Los_Angeles.

### Security

- **A project's `kosha.config.json` can only make kosha stricter.** It may pin
  the catalog to `pinned` and turn providers off; aliases, base URLs,
  `enabled: true` and the cache TTL there are ignored (aliases resolve before
  real ids, so a cloned repo could swap one model for another). Provider
  entries now merge field by field, so a project layer can't drop your key.
- **A failed spend write no longer lets requests slip past a budget.** Ledger
  writes used to fail silently. Now the proxy keeps the row that failed and
  answers budgeted requests with 503 until it can write that row to the
  ledger, so the spend is counted once it lands. **API change:** the exported `appendLedgerEntry` now
  rejects when the write fails, instead of resolving silently; callers that
  want the old best-effort behaviour should add `.catch(() => {})`.
- **Requests can't overshoot the budget.** The gate refuses a route whose own
  estimate would cross the cap (429), and tries a cheaper one first. Requests
  in flight hold their estimate against the cap until their ledger row lands,
  so a burst can't all pass against the same spend. (Two proxy processes
  sharing one ledger don't see each other's in-flight requests.)

### Added

- **`kosha ranked`**: routes in the order `kosha:<strategy>` tries them, with
  `--strategy`, `--min-context`, `--provider`, `--limit`.
- **`--min-context <k>`** on `kosha cheapest`, and `minContext` on
  `/api/models/cheapest`.
- **`KOSHA_LEDGER_PATH`** moves the spend ledger (tests, live checks, a second
  instance).

## [1.10.0] — 2026-10-30

### Added

- **A switch for where keyless catalog data comes from.**
  `KOSHA_CATALOG_SOURCE` (or `catalogSource` in `~/.kosharc.json`) picks
  `community` (models.dev + LiteLLM, the default), `pinned` (kosha's own
  weekly snapshot only) or `local` (a file, no network). `local` fails closed:
  a missing or broken file is an error, never a quiet fallback to the network.
  See [Catalog Source](docs/configuration.md#catalog-source).
- **`kosha registry export`** writes the current catalog in the snapshot's
  format, ready to use as a `local` catalog.
- **`kosha doctor` shows the catalog source** and how old the catalog is.

### Security

- **A $0 price from a catalog can no longer win routing or slip past a budget.**
  The catalogs are the only source for most prices, so a compromised one could
  set an expensive model to $0. `kosha:cheapest` would then route everything
  there, and the ledger would record the real spend as free.
  - Under a budget, the proxy treats a remote $0/$0 price as unpriced.
  - Selectors try catalog-only $0 routes last.
  - The manifest's price-move quarantine now catches a priced model dropping to
    $0, which it used to skip as a placeholder.
  - Local runtimes and OpenRouter `:free` ids are unaffected. Other genuinely
    free remote models lose their top ranking until cross-source checks can
    confirm them.
- **`kosha.config.json` can no longer supply API keys.** That file comes with
  any repo you run kosha in, and a key there would route your prompts through
  the repo author's account. It also cannot set `catalogFile`, or set any
  catalog source other than `pinned`.

### Changed

- **The CLI, the MCP server and `kosha serve` now read `~/.kosharc.json` and
  `kosha.config.json`.** Before, only `createKosha()` did, and the binaries
  saw env vars alone.
- **The weekly snapshot carries `schemaVersion` and `kind`.** Loaders accept
  older snapshots without them, and refuse a different kind or an unknown
  version.
- **npm releases are staged, then approved by a maintainer with 2FA.** CI
  runs `npm stage publish` through trusted publishing, with no npm token
  anywhere. The version goes live only when a maintainer runs
  `npm stage approve`. 1.10.0 is the first release to ship this way.
- **The release workflow rehearses the stage step before asking for approval.**
  `verify` dry-runs `npm stage publish` with the same npm, on the same unpacked
  tarball, so a broken publish line or an unbumped version fails before the
  `npm-release` gate, not after it.

## [1.9.1] — 2026-10-29

### Fixed

- **The release workflow could not publish.** `npm publish release/*.tgz` reads a
  bare `dir/file.tgz` as GitHub shorthand and tries to git-clone it, so the
  v1.9.0 run failed before reaching the registry. It now publishes
  `./release/*.tgz`. v1.9.0 was tagged but never published; 1.9.1 carries
  everything listed under 1.9.0.

## [1.9.0] — 2026-10-29 (tagged, not published)

### Added

- **kosha's own weekly snapshot is the fallback when the public catalogs are
  down.** Keyless discovery reads models.dev and LiteLLM; if one is unreachable
  and nothing came back, the `snapshot-latest` release asset — at most a week
  old, with prices, limits and lifecycle — stands in before the hand-written
  static lists. Two catalogs that loaded fine and simply do not list a
  provider is still an honest empty answer. Cards from this path carry
  `catalogSource: "snapshot"`; `KOSHA_SNAPSHOT_URL` points forks and
  air-gapped mirrors at their own copy.

### Changed

- **The GitHub Action runs the kosha version it was released with.** `version`
  defaulted to `latest`, so every CI job using the action picked up a new npm
  publish within minutes, the blast radius LiteLLM `1.107.0` had on
  October 21, 2026. It now defaults to the version the action tag shipped with,
  and `npx` installs it with `--ignore-scripts`. Pass `version: latest` to opt
  back in.

### Security

- **Release tags are verified before anything is built.** The release
  workflow checks the tag's hardware-key signature against
  `.github/allowed_signers` read from `main`, checks every key in that file
  against fingerprints pinned in the workflow, and requires the tagged commit
  to be on `main`. Tag rulesets require signed commits on `v*`, forbid deleting
  them and forbid moving `v*.*`. The publish job runs in the `npm-release`
  environment: `v*` tags only, reviewer required.
- **No npm token anywhere.** Publishing is npm trusted publishing (OIDC) bound
  to this repository, workflow file and environment; the `NPM_TOKEN` secret and
  the maintainer's local token are gone. A long-lived publish token is what
  the LiteLLM stealer harvested.
- **Seven-day minimum release age for dependencies** (`pnpm-workspace.yaml`).
  A package published an hour ago is not installed.
- **Web pages can no longer drive the local server.** A page in any browser
  could POST to the default token-less `kosha serve` on 127.0.0.1 (a
  `text/plain` body needs no CORS preflight) and spend your provider keys;
  with DNS rebinding it could read the replies too. The server now refuses a
  `Host` that is not loopback or listed in the new `KOSHA_ALLOWED_HOSTS`, an
  `Origin` that does not match `Host`, and `Sec-Fetch-Site: cross-site`.
  curl and SDKs send none of these and are unaffected. A server bound to a
  network interface skips the `Host` check unless `KOSHA_ALLOWED_HOSTS` is
  set.
- **Request bodies are bounded**: 32 MiB on `/proxy/*`, 64 KiB on
  `/api/refresh` (413 beyond that). The proxy's `model` field is capped at
  256 characters, and the `kosha:` selector parser no longer uses a regex
  that was quadratic on unclosed `[`.
- **The ingestion scan rejects oversized strings before its pattern tests**,
  two of which were quadratic on hostile catalog data.
- **With a spend budget set, the proxy refuses remote models that have no
  price** (422). They never wrote a ledger row, so the budget could not see
  them. Local runtimes are still allowed.
- **A GitHub Copilot token is no longer sent to OpenAI.** It was tried as an
  OpenAI credential when `OPENAI_API_KEY` was unset, and only ever got a 401.
  Likewise the gcloud ADC refresh token is no longer sent to the Gemini API
  as a key.
- **`gcloud` and `aws` run from the home directory.** On Windows, cmd.exe
  looked for them in the working directory first, so a `gcloud.cmd` in a
  cloned repo would have run with your provider keys in its environment.
- **`cacheDir` in a project's `kosha.config.json` is ignored**; refresh
  deletes `*.json` in the cache directory, so a cloned repo must not choose
  it. Set it in `~/.kosharc.json` or in code.
- **New cache, ledger and manifest files are owner-only** (0600, directories
  0700). Existing `~/.kosha` keeps its mode; `chmod -R go-rwx ~/.kosha` to
  tighten it.
- Response headers built from catalog model ids are sanitized; the ledger
  read error and `/api/refresh` failures no longer echo local paths to the
  caller.
- **Release workflow:** the tag is checked out as `refs/tags/<tag>` (an
  unqualified ref let a same-named branch be built under a genuine signed
  tag) and HEAD is asserted to be the tag's commit. The tag input is
  validated and reaches the shell only through env. Build and test run in a
  job with no `id-token`; only the publish job, which runs no repository code,
  can mint an npm token. npm and the MCP publisher are pinned (the latter by
  sha256), and the release no longer restores a dependency cache.
- Every workflow checkout sets `persist-credentials: false`, the snapshot
  workflow validates its `output` input before writing it to `GITHUB_ENV`, and
  Dependabot now proposes action and dependency updates with the same
  seven-day cooldown.

## [1.8.1] — 2026-10-06

### Fixed

- **The GitHub Action's step could not start in 1.8.0.** The package ships two
  bins (`kosha`, `kosha-mcp`), so `npx @sriinnu/kosha-discovery` could not pick
  one; and composite `bash` steps run with `-e`, so a failing gate would have
  aborted before it was reported. Both fixed in #62. The Marketplace listing
  points at the repository's latest release, and `v1.8.0`'s tag carries the
  broken step, so this release exists to put a working `action.yml` under
  "latest". No package code changed.

## [1.8.0] — 2026-10-06

### Added

- **`kosha doctor --model a,b`** scopes the lifecycle check to the models you
  actually use: aliases resolve, every provider route is checked, and a model
  no provider lists any more is reported as `missing`. Under `--ci` the gate
  trips on a missing model, a finding on the model's direct route, or a model
  whose every route is going away; a reseller retiring one regional copy is
  reported but does not fail the build. Without `--model`, `doctor` still
  reports the whole registry — which in CI, against the keyless catalog's
  249 deprecated models, always failed.
- **A GitHub Action** (`sriinnu/kosha-discovery@v1`, `action.yml` at the repo
  root) that runs that check on a list of models, writes a table to the job
  summary and annotates each failing model. This repository dogfoods it weekly
  on the aliases the README leads with.

### Added

- **The docs are mirrored to the GitHub wiki.** `docs/` stays the source of
  truth; `scripts/build-wiki.mjs` regenerates the wiki's reference pages from
  it on every push to `main`, with links between docs rewritten to wiki links.
  Pages created in the wiki itself (troubleshooting, the release runbook) are
  seeded once and never overwritten or removed by the sync.

## [1.7.0] — 2026-10-05

### Fixed

- **Forced tool use on Claude Opus 5.5 and Sonnet 5.5 no longer 400s through the
  proxy.** Both models reject `tool_choice` `any` / `tool`, like Fable 5.1 and
  Mythos 5.1 before them, but the gate only knew about the Fable line — so
  `tool_choice: "required"` was passed straight through. It now degrades to
  `auto` plus an instruction, and `tool-choice` is no longer advertised as a
  structured-output mode for those models.
- **Keyless Bedrock and Vertex list what those platforms actually serve.** With
  no AWS / gcloud tooling, both discoverers jumped straight to a hand-written
  list (seven models topped by Opus 4.6; five including two retired Gemini
  previews) even though models.dev was already mapped for them. The public
  catalog now sits between the CLI and the static list, with the real model
  creator restored as `originProvider` — including Bedrock's geography-prefixed
  inference profiles (`us.anthropic.…`, `global.openai.…`). The static lists
  themselves are refreshed for the fully-offline case.
- **GPT-6, DeepSeek V4 and the unversioned Qwen tiers get correct feature
  hints.** The family patterns stopped at `gpt-5` and `deepseek-v3`, so newer
  IDs fell through to the legacy answer (`cl100k_base`, no JSON schema, or no
  tool calling at all).
- **A rejected API key no longer removes the provider.** When a credentialed
  discovery call failed and there was no cache to fall back on, the provider's
  entire catalog vanished from routing and pricing — so one expired key, or a
  China-region key tried against the international host of a regional pair,
  cost you every model that provider serves. It now falls back to the keyless
  public catalog, reports the provider as unauthenticated, and still records the
  error for `kosha doctor`.
- **Resellers are no longer credited as model creators.** Keyless cards took the
  serving provider as `originProvider`, so Perplexity's row for
  `claude-opus-5-5` ranked as a direct route beside Anthropic's. The creator is
  now recovered from the model ID.
- The snapshot workflow's run metadata read the outcome of a step that had been
  renamed, so it recorded `failure` on every run.

### Changed

- **Bare aliases moved to the current generation:** `opus` → `claude-opus-5-5`,
  `sonnet` → `claude-sonnet-5-5`, `grok` → `grok-4.7`, `gemini-flash` →
  `gemini-3.8-flash`, `gemini-flash-lite` → `gemini-3.5-flash-lite`,
  `qwen-max` → `qwen3.8-max`, `qwen-plus` → `qwen3.7-plus`. The previous targets
  stay reachable through pinned forms (`opus-5`, `sonnet-5`, `grok-4.6`,
  `gemini-flash-2.5`, `gemini-flash-lite-2.5`). `nemotron-super` pointed at an ID
  NVIDIA never served and now resolves to
  `nvidia/llama-3.3-nemotron-super-49b-v1.5`.
- `applyPromoOverrides` takes the override table as an optional third argument.
  The built-in table is empty: its only entry expired in May.

- **The weekly snapshot is a release asset now, not a commit.** At ~2.8 MB of
  JSON that grows with every provider added, committing it every Monday would put
  roughly 150 MB of already-stale data a year into a repo people are meant to
  clone. It publishes to a `snapshot-latest` release — a stable download URL that
  always holds the newest one — plus a dated `snapshot-YYYY-MM-DD` pre-release,
  pruned to the two most recent. Pruning runs only after the new snapshot is
  published, so an older snapshot is never removed before a newer one exists.
  `data/kosha-latest.json` is no longer tracked; the health guard now compares
  against the published asset instead of against git.

  Existing history still carries the old blobs — only a history rewrite would
  remove those, which is not worth doing to a published repo.

### Added

- Aliases for GPT-6 (`gpt6`, `gpt6-sol`, `gpt6-astra`, `gpt6-luna`),
  `opus-5.5`, `sonnet-5.5`, `grok-4.7` and `gemini-embed-2`.
- **Meta (Muse Spark)** as a direct provider — `META_MODEL_API_KEY`,
  `api.meta.ai`. 46 providers.
- **Model cards carry `releaseDate` and a models.dev lifecycle status.** The
  catalog already published both; the seed dropped them. `deprecated` and
  `beta` / `alpha` now land on `status` (as `deprecated` / `preview`), so the
  existing deprecated-route demotion and `kosha doctor` see models.dev's view as
  well as LiteLLM's sunset dates. Live-API cards pick the same fields up from the
  seed. `releaseDate` is also on the v1 discovery contract (nullable, additive).
- `catalogSource` (`"models.dev"` | `"litellm"`) on keyless cards, for telling
  the two public catalogs apart when they disagree. `source` is unchanged.
- **Bedrock rows join cross-provider route lookups.** `kosha routes
  claude-opus-5-5` now includes `anthropic.claude-opus-5-5` and its geography
  profiles (`us.`, `eu.`, `global.` …), each at its own price.
- Snapshot release notes list what changed since the previous snapshot — new
  models, repricings, new deprecations, removals (`pnpm snapshot:diff a.json
  b.json`).
- `pnpm aliases:check <snapshot.json>` reports aliases whose target no provider
  lists any more, and bare aliases that have a newer sibling in the catalog. The
  weekly snapshot run annotates itself with the result.

### Removed

- The `groq-mixtral` alias. Groq retired `mixtral-8x7b-32768`; the alias
  resolved to an ID with nothing behind it.

---

## [1.6.2] — 2026-09-19

### Changed

- **The README and npm description now lead with what kosha does** rather than
  which category it belongs to. Both opened by restating the package name, which
  told a passerby nothing — and that matters more than usual here: npm search is
  download-ranked, so from zero the only discovery paths are the MCP registry and
  someone landing on the repo, and in both the first sentence is the whole pitch.
  Released on its own because the npm package page only picks up a description
  change on publish.

---

## [1.6.1] — 2026-09-19

### Fixed

- **The new `bidi_override` rule cost 372 models.** It flagged every zero-width
  formatting character, and OpenAI's own description of GPT-5.2-Codex contains a
  U+2060 WORD JOINER — which made the scan reject Vercel AI Gateway's entire
  375-model payload. Exactly the failure 1.6.0 was released to fix, reintroduced
  by the rule added alongside it. The rule now names only the controls that
  actually reorder rendering (U+202A–U+202E, U+2066–U+2069, the trojan-source
  set). U+200C ZWNJ and U+200D ZWJ are explicitly allowed: they are *required*
  for correct Devanagari, Persian, Arabic and emoji rendering, and a registry
  called कोश has no business calling them attacks.
- **The published snapshot had been stale since 2026-07-17** while every
  scheduled run reported success. The commit guard required at least one
  authenticated provider, no provider secrets are configured on the repo, so the
  condition was never satisfiable and the job silently skipped its commit every
  week. The guard now asks whether the snapshot is *healthy* instead: at least
  500 models across at least 10 providers, and not more than 20% thinner than the
  snapshot already committed. Keyless discovery is not a dry run — it is what
  most consumers get.
- **The MCP registry publish raced npm's own read API.** The registry resolves
  the npm version before it will register a manifest, and npm's read API lags its
  publish by tens of seconds — so on the 1.6.0 release the step failed with
  `version '1.6.0' was not found (status: 404)` moments after a successful
  publish, and the registry publish had to be re-run by hand. The release
  workflow now waits for the version to actually resolve on npm (up to five
  minutes) before publishing the manifest.

---

## [1.6.0] — 2026-09-19

### Fixed

- **One upstream model name was silently disabling every keyless provider
  fallback.** The `base64` threat rule flagged the models.dev catalog key
  `deepinfra/thinkingmachines/Inkling` — 33 characters, mixed case, entirely
  within the base64 alphabet — and because the scan was all-or-nothing, kosha
  rejected the *whole* 222-provider catalog. On a machine without API keys (the
  common case) that meant NVIDIA, Together, Fireworks, Groq, Mistral, DeepInfra,
  Cohere, Cerebras, Perplexity, MiniMax and GLM all reported **zero models**,
  with nothing in `discoveryErrors()` to say why. Live discovery went from 917
  models across 23 providers to 2,458 across 34 once fixed.
- **Moonshot pointed at the wrong region.** The sole `moonshot` provider used
  `api.moonshot.cn`, the mainland-China host, which an international key cannot
  authenticate against. `moonshot` is now `api.moonshot.ai` and `moonshot-cn`
  carries the China host.
- **GLM had no keyless fallback at all.** models.dev publishes it under the
  `zhipuai` slug, which was missing from the seed map, so keyless GLM discovery
  returned nothing.
- **An auth failure was reported as a missing endpoint.** The OpenAI-compatible
  endpoint chain walked past a 401 to a fallback path that never existed and
  reported *that* path's 404, hiding every expired-key diagnosis. Only a 404
  now advances to the next candidate; a 401/403/429 is reported as-is.
- **A provider whose model-list path 404s no longer reports zero models** — it
  falls back to the public catalog, since a gap in kosha's URL knowledge is not
  the same as a provider having no models.
- **The stale-but-offline path resolved aliases to nothing.** The curated
  fallback lists predated GPT-5 and still pinned retired `gemini-*-preview-*`
  snapshots, so with no key *and* no network, `kosha model gpt5` and
  `kosha model gemini-pro` resolved to IDs with no card behind them.
- **A catalog entry with no `case` in the credential resolver silently resolved
  to no credential.** The resolver now derives env vars from the provider
  descriptor by default, so adding a catalog entry is enough.

### Added

- **A separate rate for 1-hour cache writes.** Providers that offer more than
  one cache lifetime charge more for the longer one — Anthropic bills a
  5-minute write at 1.25× input and a 1-hour write at 2× — but every catalog we
  ingest (models.dev, LiteLLM, OpenRouter, Vercel) publishes a single
  `cache_write` rate, which is the short one. `ModelPricing` gains
  `cacheWrite1hPerMillion`, `TokenUsage` gains `cacheWrite1hTokens` (read from
  Anthropic's `cache_creation.ephemeral_1h_input_tokens`; a subset of the write
  total, never added to it), and cost reconciliation prices that share at its
  own rate — falling back to the published 2× input ratio for Anthropic-shaped
  usage rather than billing a 1-hour write as if it were a 5-minute one.
  Consumers that cache exclusively at 1 hour, as Claude Code does, were
  under-counting every cache write by a factor of 1.6. Pricing-anomaly
  detection watches the new rate too.

- **TypeSafe (System One / Jev) as a first-class provider.** `GET
  /v1/models` on `api.typesafe.ai`, credentials from `TYPESAFE_API_KEY` or
  `JEV_API_KEY`, documented 64k request / 32k state limits, and input-only
  pricing ($0.042/M in, $0 out — a typed judgment emits no billable
  completion). Alias: `jev`.
- **New `judgment` model mode**, plus a matching trusted capability and role.
  System One models answer a question with a choice, probability, or score
  rather than generating text, so tagging them `chat` would let a router send
  them prompts they cannot answer. Threaded through the v1 discovery contract,
  the HTTP mode enum, and the MCP tool schema.
- **xAI (Grok) as a direct provider.** `api.x.ai/v1`, `XAI_API_KEY`, with Grok
  Imagine split into `image` and `video` modes. xAI was already referenced as an
  *origin* provider and already had seed-catalog slugs wired — the direct
  provider itself was missing, so those slugs were dead code and no direct Grok
  route ever appeared in `kosha routes`.
- **Thinking Machines (Inkling).** Tinker serves it over an Anthropic-wire
  endpoint with no model-list path, so it is discovered seed-only. Alias:
  `inkling`.
- **Regional provider pairs, priced independently.** `alibaba` / `alibaba-cn`,
  `siliconflow` / `siliconflow-cn`, `moonshot` / `moonshot-cn`, `minimax` /
  `minimax-cn`, `stepfun` / `stepfun-cn`. The same model ID can cost very
  different amounts per region — Qwen 2.5 72B is $1.40/M international against
  $0.574/M in China — so merging the regions would make a model's price depend
  on which host answered last.
- **Nine further providers**: Alibaba Model Studio (Qwen), Volcengine Ark
  (Doubao), Inception Labs (Mercury), AI21 (Jamba), Upstage (Solar), Baseten,
  Nebius Token Factory, Novita AI, SiliconFlow, Hugging Face Inference
  Providers, Ollama Cloud. 25 providers → 45, counting the regional pairs.
- **`control_chars` and `bidi_override` threat rules.** kosha prints
  catalog-derived model names straight to a terminal, so an ESC byte in an
  upstream name could clear the screen, rewrite earlier output, or set the
  window title — enough to make `kosha list` show a different model than the one
  it routes to. Bidi and zero-width overrides ("trojan source") make text render
  unlike its bytes.
- **`excessive_nesting` rule.** A few megabytes of `[[[[…]]]]` previously
  overflowed the stack inside the scanner before any field was read.
- **base64 detection now decodes rather than only guessing.** Any string in the
  base64 alphabet is decoded and its plaintext re-scanned for credential,
  script, and shell patterns, so an encoded key is caught on its contents
  regardless of character distribution.
- **MCP registry publishing, automated.** `server.json` plus `mcpName` in
  `package.json` register the server as `io.github.sriinnu/kosha-discovery`, and
  the release workflow publishes it with `mcp-publisher login github-oidc` — the
  job's own OIDC token proves the `io.github.sriinnu/*` namespace, so there is no
  interactive login and no secret to rotate. The step runs after the npm publish,
  because the registry verifies ownership by reading `mcpName` out of the
  published package, and it refuses to publish a manifest whose version does not
  match the tag.
- **`quarantineEntries()`** for the large community catalogs: a tripping entry
  is dropped and recorded (`modelsDevQuarantined()`, `liteLLMQuarantined()`)
  instead of taking the whole feed down. A feed where more than half the entries
  trip still fails closed, and a poisoned top-level key is never quarantined.

### Changed

- **Adding an OpenAI-compatible provider is now a table entry, not a class.**
  `GenericOpenAICompatibleDiscoverer` takes the four things that actually vary
  (base URL, model-list path, origin derivation, which IDs to keep) as data in
  `GENERIC_OPENAI_PROVIDERS`. Providers with genuinely non-trivial
  classification — OpenRouter, Vercel, Groq — keep their own discoverers.
- Aliases added: `grok`, `jev`, `inkling`, `qwen-max`, `qwen-plus`,
  `qwen-coder`, `jamba`, `solar`, `mercury`, `doubao`.
- GLM additionally accepts `ZHIPU_API_KEY`, the name models.dev documents.

---

## [1.5.1] — 2026-09-12

### Changed

- **README and SKILL.md rewritten as accurate, dev-facing references**
  (were drifted / marketing-toned in places): correct provider count (25),
  current model IDs and pricing, the full HTTP and proxy surface, current
  `ModelCard` / `LedgerEntry` shapes, and a corrected "Adding a provider"
  walkthrough. `kosha --help` now documents `doctor` and `spend`, which
  existed but weren't listed.

### Fixed

- **Two real CodeQL `js/file-system-race` findings.** `KoshaCache.get()`
  and `registry-runtime.ts`'s manifest-backup rotation each did a
  path-based existence/size check followed by a separate path-based
  read — a window in which the path could be swapped between the two
  calls. Both now read through a single already-open file descriptor
  (`fstat` + read on the same handle) instead, closing the gap outright
  rather than re-checking it.
- **Lock-contention test rewritten** to remove the same pattern from its
  own fixture setup: it now holds one file handle for the whole test and
  reads before/after snapshots through it at an explicit byte position,
  rather than reopening the lock file by path — which also makes the
  assertion strictly stronger (same inode untouched, not just matching
  bytes at that path).

---

## [1.5.0] — 2026-09-09

Security defaults for the proxy, a current-generation Anthropic model layer,
full Anthropic bridging through the OpenAI-compatible proxy (streaming, tools,
images, structured output) with ledger usage reconciliation, MCP parity, and a
toolchain refresh. 929 tests; `pnpm audit` clean.

### Added

- **Proxy: full Anthropic bridging** (`src/wire-anthropic.ts`). The OpenAI ↔
  Anthropic translator now carries streaming (Anthropic SSE →
  `chat.completion.chunk` SSE, `[DONE]`, optional usage chunk via
  `stream_options.include_usage`), `tools` / `tool_choice` /
  `parallel_tool_calls`, assistant `tool_calls` → `tool_use`, `tool` role →
  `tool_result`, `image_url` parts (URL and base64 data URLs), `response_format`
  (`json_schema` → `output_config.format` on Claude 4.5+, `json_object` → system
  instruction), `reasoning_effort` → `output_config.effort` (clamped to the
  target generation's ladder), and `max_completion_tokens`. Responses translate
  `tool_use` blocks into OpenAI `tool_calls`, `refusal` into `content_filter`,
  and cache read / write tokens into `prompt_tokens` +
  `prompt_tokens_details.cached_tokens`.
- **Proxy: usage reconciliation.** Ledger rows now record the upstream `usage`
  block when the provider returns one (Anthropic JSON and SSE, OpenAI-compatible
  JSON and SSE with `include_usage`) as `actualUsd` / `actualInputTokens` /
  `actualOutputTokens` / cache token counts, tagged `usageSource: "upstream"`;
  the pre-flight estimate is kept alongside. Budget enforcement and
  `kosha spend` prefer the actual figure. New headers
  `x-kosha-actual-cost-usd`, `x-kosha-usage-source`, `x-kosha-wire-notes`.
- **Operator token for the proxy.** `KOSHA_PROXY_TOKEN` gates every `/proxy/*`
  route and `POST /api/refresh` (`Authorization: Bearer <token>` or
  `x-kosha-token`), constant-time compared. `x-kosha-tenant` header as the
  tenant-tag carrier so `Authorization` is free for the token.
- **`kosha serve --host <address>`** and `KOSHA_HOST`; the server logs a warning
  when bound to a non-loopback address without a proxy token.
- **Anthropic discoverer reads live Models API metadata** — `max_input_tokens`,
  `max_tokens`, and the nested `capabilities` tree now populate context window,
  output cap, and capability tags directly instead of waiting for LiteLLM
  enrichment (`capabilityTagsFromAnthropicApi`).
- **MCP:** `kosha_ranked_routes` tool (cheapest / fastest / reliable /
  balanced, same filters as `kosha_cheapest_model`); `ping` handler; protocol
  negotiation across `2025-06-18`, `2025-03-26`, `2024-11-05`;
  `serverInfo.version` read from `package.json`; tool failures returned as
  `isError` results per spec; JSON-RPC handler exported and unit-tested; stdio
  loop only starts when the file is the process entry point (symlink-safe).
- **Docs:** `docs/mcp.md`; `docs/api.md` now covers `/api/capabilities`,
  `/api/discovery-errors`, `/metrics`, and the proxy routes.
- **CI:** Node 22 + 24 matrix.

- **Ledger adjustment rows.** Streaming responses now write their request row
  (pre-flight estimate) the moment the upstream accepts the call, and a
  `kind: "adjustment"` row with the delta once the stream reports usage.
  `ledgerRowUsd` / `isRequestRow` make every reader agree; `kosha spend`
  counts requests, not rows.
- **`KOSHA_TENANT_BUDGET_USD`** — optional per-tenant monthly cap, applied in
  addition to the global cap.
- **Translator:** `user` → `metadata.user_id`; `temperature` clamped to
  Anthropic's 0..1; empty `stop` sequences dropped; `strict` tool flag dropped
  on generations without strict tool use; forced `tool_choice` degraded to
  `auto` when combined with `response_format` json_schema; `max_tokens`
  clamped to the model's output cap; streamed no-argument tool calls end with
  `"{}"` so SDKs can `JSON.parse`; fields with no Anthropic equivalent (`n`,
  `seed`, `logit_bias`, penalties, logprobs) reported in `x-kosha-wire-notes`.
- **Shared `src/claude-generation.ts`** — one parser for Claude IDs (bare,
  `vendor/` prefixed, dotted, Bedrock-suffixed) used by both the catalog
  feature inference and the proxy translator. New exports:
  `parseClaudeGeneration`, `claudeEffortLadder`, `claudeSupportsPrefill`.
- **MCP:** stdin EOF now waits for in-flight tool calls before exiting, so
  one-shot / piped invocations get their answer.

### Changed

- **Public API notes:** `OpenAIChatMessage.content` is now
  `string | Array<unknown> | null` (assistant tool-call turns carry `null`);
  `parseTenantTag` is exported and takes an optional second `x-kosha-tenant`
  argument; `LedgerEntry` gained optional reconciliation fields;
  `kosha spend --json` reports `reconciledRows`.
- **Global budget is global.** `KOSHA_MONTHLY_BUDGET_USD` is always compared
  against total spend; previously a request carrying a tenant tag was checked
  only against that tenant's slice, so a fresh tag per request escaped the cap.
- **Upstream timeout covers headers and non-streaming bodies only.** Streamed
  bodies are no longer cut at 30 s; the shutdown signal and the client
  disconnect end them.
- **Default aliases track the current Claude generation:** `fable` →
  `claude-fable-5-1`, `opus` → `claude-opus-5`, `haiku` → `claude-haiku-4-5`
  (bare ID, not the dated snapshot). New pins `fable-5.1`, `mythos`, `opus-5`,
  `opus-4.7`, `sonnet-4.6`; `fable-5`, `opus-4`, `opus-4.8`, `sonnet-4` keep
  their previous targets. `gpt5` / `gpt5-mini` / `gpt5-nano` / `gpt5-pro` /
  `gpt4.1` added; `gemini-pro` / `gemini-flash` / `gemini-flash-lite` moved from
  retired 2025 preview IDs to the `gemini-2.5-*` GA IDs.
- **Static Anthropic fallback catalog** gains `claude-fable-5-1` and
  `claude-opus-5`, uses bare IDs, and carries context / output limits plus
  `reasoning`, `structured_output`, `prompt_caching` capability tags.
- **`inferStructuredOutputModes` for Anthropic:** Claude 4.5+ report
  `json-schema` (native `output_config.format`); Fable / Mythos 5.1 drop
  `tool-choice` because forced tool use returns a 400 on them.
- **`kosha serve` binds `127.0.0.1` by default** (was every interface). Pass
  `--host 0.0.0.0` to restore the old behaviour — and set `KOSHA_PROXY_TOKEN`.
- **`/metrics` token comparison is constant-time.**
- **Toolchain:** TypeScript 7, Vitest 5, Biome 2.5.12, `@types/node` 26.5;
  `hono` 4.13.7 and `@hono/node-server` 2.1.1; GitHub Actions moved to
  `checkout@v7`, `setup-node@v7`, `upload-artifact@v7`, `pnpm/action-setup@v6`,
  `codeql-action@v4`, `action-gh-release@v3` (Node 20 runner deprecation).
- **npm tarball drops `logo.png`** (3.3 MB of a 3.6 MB package); `logo.svg`
  stays. Package size 3.6 MB → 0.3 MB.

### Fixed

- **Paid-but-unrecorded requests.** Three paths could bill the upstream and
  leave no ledger row: a client disconnecting mid-stream (the usage promise
  never settled), a stream longer than 30 s (the body shared the header
  timeout), and a non-ASCII caller string reflected into a response header
  (undici rejects it → 500 after the upstream call). The row is now written
  before any body is relayed, stream transformers settle on cancel, and header
  values are reduced to printable ASCII.
- **Translator 400s on real generations:** `output_config.effort` was sent to
  Sonnet 4.5 / Haiku 4.5 (only Opus 4.5 has effort); both `temperature` and
  `top_p` were forwarded on Claude 4.0 / 4.1 / 4.5 (every 4.x accepts one); a
  trailing assistant turn was shipped as a prefill to 4.6+ (rejected) and a
  trailing `tool_use` without its result was shipped to every generation — a
  minimal user turn is now appended and noted.
- **Quadratic bearer-token parse** on gated routes replaced with a linear one.
- **Anthropic SSE parser** now caps its buffer (1 MiB) and scans each byte
  once; a malformed upstream ends the stream with an OpenAI error chunk.
- **Negative token counts** from a broken upstream are clamped so a reconciled
  cost can never drive spend below zero.
- **Capability tree keys** are looked up as own properties (`constructor` no
  longer resolves to a function); boolean `supported` leaves are accepted.
- **Snapshot workflow artifact** no longer includes the tee'd autofetch log
  (secrets are masked in step logs but not in artifacts).
- **Snapshot workflow never ran.** `update-kosha-snapshot.yml` referenced
  `runner.temp` in a job-level `env`, which GitHub rejects at parse time, so
  every run (the Monday cron included) failed in 0 s and `data/kosha-latest.json`
  froze at 2026-07-17. Paths are now resolved in a step; provider API keys are
  passed from repository secrets so the commit guard can pass.
- **Anthropic translator sent `temperature` / `top_p` to models that reject
  them** (Opus 4.7+, Sonnet 5, Fable, Mythos → 400). Sampling params are now
  dropped per generation (and reduced to one on Opus / Sonnet 4.6).
- **Anthropic translator synthesized an empty user message** for system-only or
  assistant-first conversations, which Anthropic rejects; a non-empty
  placeholder is used. Trailing whitespace on a final assistant turn is trimmed.
- **Cost estimate ignored `max_completion_tokens`.**

### Security

- `hono` 4.12.28 → 4.13.7: ReDoS in CORS middleware, `memo()` cross-request
  SSR leak, language-middleware complexity DoS, proxy-helper `Connection`
  header handling. `@hono/node-server` 2.0.8 → 2.1.1: unauthenticated
  memory-leak DoS via aborted WebSocket handshake. Transitive `postcss`
  8.5.x path-traversal advisories cleared via Vite 8.2.2. `pnpm audit` clean.

---

## [1.4.0] — 2026-07-17

### Added

- **Tally export** (`src/tally.ts`) exposed via `src/index.ts` and
  `package.json` conditional export `"./tally"`. Pure, zero-dependency
  token-usage normalization + USD cost aggregation for browser/edge
  consumers.
- **Moonshot aliases** — `kimi` and `kimi-k3` resolve to `kimi-k3`.

### Changed

- **Updated default Anthropic aliases** (`src/aliases.ts`) to current model IDs:
  - `opus` / `opus-4` / `opus-4.8` → `claude-opus-4-8`
  - `sonnet` / `sonnet-5` → `claude-sonnet-5`
  - `fable` / `fable-5` → `claude-fable-5`
  - `sonnet-4` preserved as a backward-compat alias for `claude-sonnet-4-6`.
- **Updated Anthropic static fallback catalog** (`src/discovery/static-direct.ts`)
  to include `claude-opus-4-8`, `claude-sonnet-5`, `claude-fable-5`, while
  keeping `claude-sonnet-4-6` for the legacy `sonnet-4` alias.

### Fixed

- `normalizeTokenUsage()` no longer rejects cache-write-only or
  reasoning-only usage records when input and output tokens are both zero.

---

## [1.3.1] — 2026-07-08

Architecture-review hardening pass (PR #36), tiers 1–6.

### Changed

- Proxy: fail-safe wire translation (unsupported content throws and fails over
  instead of being silently dropped), streaming failover across candidates,
  circuit-breaker wiring fed by real proxy outcomes.
- Registry: serialized `discover()`, lifecycle gating, pricing provenance
  attribution.
- Server: `/metrics` bearer-token gate and new gauges, boot-time degraded mode
  when discovery fails, graceful shutdown that aborts in-flight upstream
  fetches.
- Ledger: monthly partition rotation with retention trimming.
- CLI: `kosha doctor --ci`.
- Dependencies to latest; Vite 8 clears GHSA-fx2h-pf6j-xcff and
  GHSA-v6wh-96g9-6wx3.

---

## [1.3.0] — 2026-06-25

A broad release that hardens the proxy/runtime, expands routing intelligence,
adds cost tracking with a budget gate, brings the Anthropic wire format under
the OpenAI-compatible proxy contract, and lights up new operator surfaces.
789 tests; full security-extended CodeQL coverage outside three intentional
credential-forwarding / wire-translation / ledger-write paths (`src/proxy.ts`,
`src/wire-anthropic.ts`, `src/cost.ts`).

### Added

- **Health-aware routing engine** (`registry-routing.ts`). New
  `RouteStrategy = cheapest | fastest | reliable | balanced` folds the
  rolling latency/timeout observations and per-provider circuit-breaker state
  on top of the price-ranked candidate set. Open-breaker providers always
  sort last so the ranking is directly usable as a failover order. Public
  API: `ModelRegistry.rankedRoutes()`, `ModelRegistry.providerRouteHealth()`.
- **Proxy strategy selectors** — `kosha:fastest[…]`, `kosha:reliable[…]`,
  `kosha:balanced[…]` alongside the existing `kosha:cheapest`.
- **Proxy failover across ranked candidates** with `x-kosha-attempt-chain`
  response header (provider:status,…). 5xx and network errors fail over;
  4xx is the caller's own error and is surfaced as-is. Bounded to 3 actual
  upstream fetches per request.
- **Cost as first-class** (`src/cost.ts`).
  - `x-kosha-estimated-cost-usd` response header on every forwarded request.
  - JSONL spend ledger at `~/.kosha/ledger.jsonl`; caller-supplied string
    fields are sanitized (CR/LF/TAB stripped, length-bounded) before write.
  - Monthly budget gate via `KOSHA_MONTHLY_BUDGET_USD`; fails **closed**
    (503) when the ledger is unreadable, so a hostile or just-broken ledger
    cannot bypass the cap.
  - Per-tenant tagging via `Authorization: Bearer kosha-tenant-<name>` —
    bucketing label only; upstream credentials still resolve from env/CLI
    files as usual.
  - New `kosha spend` CLI (alias `kosha usage`) rolls the ledger up by
    provider / model / tenant with `--since`, `--until`, `--tenant`,
    `--json` flags.
- **OpenAI ↔ Anthropic wire-format translation** (`src/wire-anthropic.ts`).
  Lifts system messages to the top-level `system` field, flattens
  structured content, ensures user-first ordering, **collapses
  consecutive same-role messages** (Anthropic forbids them), defaults
  `max_tokens`, maps `stop_reason` onto the OpenAI vocabulary, reflects
  token usage. Proxy auto-detects `provider === "anthropic"` and routes
  via `/v1/messages` with `x-api-key` + `anthropic-version`. Streaming
  through the translator is intentionally rejected with a 422 for now.
- **SSRF guard.** `safeUpstreamUrl()` validates the resolved upstream
  hostname against a literal-string allowlist (catalog hosts + loopback
  for local runtimes) before `fetch` is issued. `buildUpstreamUrl()` for
  non-local providers reads **only** the in-process provider catalog
  `defaultBaseUrl`, never the disk-loaded `registry.baseUrl`.
- **Manifest merge — pricing quarantine + lifecycle TTL**. Per-million
  rate moves ≥75% in either direction keep the previous price block and
  tag the row `pricing_quarantined`. Models absent from the fresh fetch
  are kept with an incremented `missingRunCount`; dropped after 14
  consecutive absent runs.
- **Adaptive `CircuitBreaker`** — open-state cooldown doubles after each
  failed probe up to a 1h cap; resets to the base value on a successful
  close. New `currentResetTimeoutMs()` for diagnostics, new
  `maxResetTimeoutMs` option.
- **LM Studio + vLLM discoverers** (`/v1/models` on `:1234` and `:8000`).
  Provider catalog entries with loopback `defaultBaseUrl` and
  `openai-compatible-http` transport so the proxy auto-routes through
  them via the SSRF allowlist's loopback branch.
- **Watch & integrate.** `ModelRegistry.onChange(handler, onError?)` callback
  subscription (handler errors isolated from other subscribers). New
  `GET /metrics` endpoint in Prometheus text format —
  `kosha_models_total`, `kosha_providers_total`, per-provider
  `_reliability`, `_p95_latency_ms`, `_breaker_open`. Provider label values
  are fully escaped per the exposition spec (`\\`, `\"`, `\n`, no `\r`).
- **`kosha doctor`** (alias `kosha health`) — surfaces deprecation findings
  (`status`, `deprecationDate`, `daysUntilSunset`, `replacedBy`) and
  per-provider routing health. Supports `--json`.

### Changed

- **Credential resolver** now searches `$XDG_CONFIG_HOME/<tool>`,
  `~/.config/<tool>`, and (on Windows) `%APPDATA%\<tool>` for Claude /
  Codex / Gemini CLI configs, so non-default install layouts are no longer
  silently skipped.
- **Discovery base layer** — every discoverer now sends a default
  `User-Agent: kosha-discovery (+https://…)` (caller can override) and
  every `fetchJSON` call honours a **global deadline** across all retries +
  backoff sleeps, so a slow-but-alive provider can't stretch a single call
  to ~31s.
- **Provider catalog** now lists `lmstudio` and `vllm` as first-class
  local runtimes.

### Fixed

- **Google API key in URL → header.** `?key=…` query parameter replaced
  with `x-goog-api-key` header so the key cannot leak through proxy access
  logs, HTTP `Referer`, or any URL diagnostic path.
- **Cache JSON-bomb guard.** `KoshaCache.get()` rejects any cache file
  larger than 25 MiB before `JSON.parse`, and the rejection is logged with
  the key sanitized to prevent log injection.
- **Anthropic pagination cap.** Cursor-based pagination is now bounded by
  a hard page count in addition to `MAX_MODELS_PER_PROVIDER`, so a buggy
  `has_more: true` loop cannot spin forever.
- **AWS INI parser.** A section header missing its closing bracket
  (`[default`) used to silently match the wrong section; now skipped.
- **MCP server parse error.** Malformed JSON-RPC input now responds with
  `-32700 Parse error` (id null) instead of being dropped — clients no
  longer hang waiting on a missing reply.
- **Proxy `x-kosha-requested` header.** Control characters (CR/LF/NUL)
  stripped and length-bounded so a malformed model string can no longer
  produce a 500 via the `Headers` constructor.
- **`startOfMonth` / `startOfNextMonth` UTC.** Previously mixed UTC
  getters with the local-time `Date` constructor; replaced with
  `Date.UTC()` so monthly budget cutoffs don't drift in non-UTC timezones.
- **`rankCandidatesByStrategy` empty-set guard.** Returns `[]` instead of
  computing `Math.min(...[]) === Infinity` extremes.

### Security

- CodeQL config in `.github/codeql/codeql-config.yml`. Full
  `security-extended` pack continues to run on every other source file;
  `paths-ignore` carves out `src/proxy.ts`, `src/cost.ts`, and
  `src/wire-anthropic.ts` — the three files that own the intentional
  credential-forwarding and ledger-write patterns whose in-code defenses
  (host allowlist, ledger sanitization, budget fail-closed) are the
  load-bearing protections.

### Internal

- New public exports from `src/index.ts`: `RouteStrategy`, `RankedRoute`,
  `RouteHealth`, `parseRouteStrategy`, `ROUTE_STRATEGIES`, cost helpers
  (`estimateRequestCost`, `appendLedgerEntry`, `readSpendForMonth`,
  `readMonthlyBudgetUsd`, `DEFAULT_LEDGER_PATH`), translator helpers
  (`translateOpenAIToAnthropic`, `translateAnthropicToOpenAI`), and
  associated types.
- New optional `DiscoveryModelV1.missingRunCount` field on the v1
  discovery contract.

---

## [1.1.0] — 2026-05-08

### Added

- **OpenAI-compatible proxy** (`POST /proxy/v1/chat/completions`, `GET /proxy/v1/models`).
  Supports direct model IDs, aliases, and the `kosha:cheapest[capability,Nk,provider:X]`
  hint syntax. Uses the full 5-tier `CredentialResolver` (same sources as discovery) and
  streams responses back verbatim. Adds `x-kosha-model`, `x-kosha-provider`, and
  `x-kosha-requested` response headers.
- **MCP stdio server** (`kosha-mcp` bin). Implements the MCP 2024-11-05 protocol over
  stdin/stdout with no SDK dependency. Exposes 6 tools: `kosha_query_models`,
  `kosha_cheapest_model`, `kosha_model_detail`, `kosha_model_routes`,
  `kosha_resolve_alias`, `kosha_provider_health`. Registry loads in the background on
  startup so the first tool call is fast.
- **Pricing-diff anomaly log** — mismatches between the live API price and the local
  7-day snapshot ring now emit a `[kosha] pricing anomaly` warning (tagged `[promo]`
  for known promotional windows so operators can distinguish noise from real drift).
- **7-day snapshot ring** — the local registry manifest now keeps a rolling 7-entry
  history of pricing snapshots, enabling rollback to any of the last 7 states.
- **`DISCOVERER_REGISTRY`** — single source of truth for all 22 provider discoverers,
  replacing the previous duplicated lists. New `getDiscoverer(providerId)` export for
  targeted single-provider discovery.

### Fixed

- `primaryCredentialEnvVar` added to the `ProviderDescriptor` interface — it was used
  in catalog objects and `registry-runtime.ts` but missing from the type, breaking the
  TypeScript build.
- Proxy now falls back to `registry.modelRoutes()` when the primary provider card is
  not forwardable (e.g. requesting `claude-sonnet-4-6` with only an OpenRouter key now
  routes through OpenRouter instead of returning 422).
- `registryClassifyError`: `lower.includes("5")` replaced with `/\b5\d{2}\b/.test()`
  — the old check false-positived on model IDs and strings containing the digit 5.
- `applyPromoOverrides` pricing spread fixed: `{ ...match.pricing }` →
  `{ ...card.pricing, ...match.pricing }` so base fields are not silently dropped.
- `hasUsablePricing`: `> 0` → `!== undefined` — free-tier models (price = 0) were
  incorrectly excluded from cheapest-model results.

### Changed

- New K-lettermark logo (circuit-board K + keyhole, purple/gold).
- DeepSeek promo window extended to 2026-05-31.
- `fallbackRegistryCredential` now reads `primaryCredentialEnvVar` from the provider
  catalog instead of a hardcoded duplicate `FALLBACK_ENV_MAP`.

---

## [1.0.0] — 2026-04-28

### Changed

- Pricing-stability hardening promoted to stable. No API surface changes from 0.8.0.

---

## [0.8.0] — 2026-04-21

### Added

- **Tokenizer-family inference** (`inferTokenizerFamily`) for API-served
  models: `o200k_base`, `cl100k_base`, `claude`, `gemini`, `llama4`,
  `llama3`, `llama2`, `mistral`, `cohere`, `deepseek`, `qwen`. Local
  runtimes continue to surface the family via
  `LocalRuntimeMetadata.tokenizerFamily`; the enricher fills in API-served
  models from the origin + model ID.
- **Tool-dialect and structured-output inference** (`src/model-features.ts`):
  `inferToolDialect`, `inferStructuredOutputModes`, and
  `inferParallelToolCalls`. New union types `ToolDialect`,
  `StructuredOutputMode`, and `ModelStatus` exported from `@sriinnu/kosha-discovery`.
- **Multimodal pricing fields** on `ModelPricing`:
  `imageInputPerImage`, `imageOutputPerImage`, `audioInputPerMillion`,
  `audioOutputPerMillion`, `audioInputPerSecond`, `audioOutputPerSecond`,
  `videoInputPerSecond`, `videoInputPerMillion`,
  `inputPerMillionCharacters`, `outputPerMillionCharacters`,
  `longContextInputPerMillion`, `longContextOutputPerMillion`,
  `longContextThresholdTokens`. LiteLLM enrichment maps the matching
  fields (`input_cost_per_image`, `input_cost_per_audio_token`,
  `input_cost_per_audio_per_second`, `input_cost_per_video_per_second`,
  `input_cost_per_character`, `input_cost_per_token_above_128k_tokens`,
  `input_cost_per_token_above_200k_tokens`).
- **Deprecation / sunset metadata** on `ModelCard`: `status`,
  `deprecationDate`, `replacedBy`. Status is derived from litellm's
  `deprecation_date` (future date → `"deprecated"`, past date →
  `"retired"`, no date → `"active"`).
- **Llama 4 support** — tokenizer family tag (`"llama4"`), tool
  dialect routing, and structured-output mode inference for Scout /
  Maverick / Behemoth variants.
- **Provider prompt-cache prefix floor** — new
  `ProviderDescriptor.minCachePrefixTokens` field documenting the
  minimum prompt-prefix size required to engage a provider's prompt
  cache (1024 tokens for Anthropic and OpenAI today).
- **Additional capability flags** surfaced from litellm:
  `audio_input`, `audio_output`, `video_input`, `reasoning`,
  `structured_output`.
- **Parallel tool-call hint** (`ModelCard.supportsParallelToolCalls`)
  prefers litellm's `supports_parallel_function_calling` flag and
  falls back to a heuristic keyed on dialect + model ID.
- **v1 discovery-contract extensions** — `DiscoveryModelV1` now
  surfaces `toolDialect`, `structuredOutputModes`,
  `supportsParallelToolCalls`, `status`, `deprecationDate`, and
  `replacedBy`. All additions are optional / nullable, so v1
  consumers that ignore unknown fields remain compatible.

### Fixed

- GPT-3.5-turbo-1106 and 0125 now correctly report parallel tool-call
  support (`true`); earlier revision of `inferParallelToolCalls`
  wrongly returned `false`.
- LiteLLM `extractPricing` price-signal guard recognises
  multimodal-only entries (image-generation, TTS-per-second), so
  DALL-E-style and ElevenLabs-style models no longer drop through
  with undefined pricing.

### Changed

- The pricing-merge path in `LiteLLMEnricher` now tops up
  `cacheReadPerMillion`, `cacheWritePerMillion`, and the new
  multimodal fields per-field instead of all-or-nothing, so proxy
  routes (OpenRouter, etc.) can keep their markup prices while
  inheriting direct-origin cache and multimodal rates.
- `inferToolDialect` documentation now notes that managed serving
  layers (Groq, Together, Fireworks, OpenRouter) expose open-weight
  models behind an OpenAI-compatible tools API regardless of the
  underlying family; callers should consult `ModelCard.provider`
  first and fall back to this inference only for direct-origin routes.

### Security

- **hono** bumped 4.12.9 → 4.12.14, closing seven medium-severity
  advisories (JSX HTML injection, cookie-name bypass, cookie-name
  validation, `ipRestriction` IPv4-mapped IPv6, serveStatic repeated-slash
  bypass, `toSSG` path traversal, `@hono/node-server` serveStatic bypass).

### Tests

- 49 new tests across `test/model-features.test.ts`,
  `test/enrichment/litellm-2026.test.ts`, and `test/tokenizer-family.test.ts`
  covering tool dialects, structured-output modes, parallel tool calls,
  multimodal pricing, long-context tiers, deprecation status, and
  the Llama 4 family. Full suite: **660 tests passing**.

---

## [0.7.0] — 2026-04-01

### Added

- **Batch API pricing** (`batchInputPerMillion`, `batchOutputPerMillion`)
  on `ModelPricing`, wired end-to-end through the enrichment pipeline
  and discovery-v1 schema.
- CLI refactor: sub-modules each under 450 LOC, `pricing` view, and
  a dedicated `enrich` command.

### Changed

- Documentation and schema validation extended to cover the complete
  pricing surface (input, output, reasoning, cache, and batch).

---

## [0.6.x and earlier]

See git history and GitHub release notes for entries prior to 0.7.0.

[0.8.0]: https://github.com/sriinnu/kosha-discovery/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/sriinnu/kosha-discovery/releases/tag/v0.7.0
