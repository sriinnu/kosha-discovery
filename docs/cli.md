# CLI Reference

```
USAGE
  kosha <command> [options]

COMMANDS
  discover                      Discover all providers and models
  enrich                        Re-enrich cached models with latest pricing data
  list                          List all known models
    --provider <name>             Filter by serving-layer provider
    --origin <name>               Filter by origin/creator provider (e.g. anthropic)
    --mode <mode>                 Filter by mode (chat, embedding, image, video, audio, moderation, rerank)
    --capability <cap>            Filter by capability (vision, function_calling, etc.)
  search <query>                Search models by name/ID (fuzzy match)
    --origin <name>               Restrict search to a specific origin provider
  model <id|alias>              Show detailed info for one model (incl. Plan Discount lines)
  roles                         Show provider -> model -> roles matrix
    --role <role>                 Filter by task role (e.g. embeddings, image, tool_use)
    --provider <name>             Filter by serving-layer provider
    --origin <name>               Filter by model creator provider
    --mode <mode>                 Filter by mode (chat, embedding, image, video, audio, moderation, rerank)
    --capability <cap>            Filter by capability tag
  capabilities (caps)           Show all capabilities across the ecosystem
    --provider <name>             Scope to one provider
  capable <capability>          List models with a given capability
    --provider <name>             Filter by serving-layer provider
    --origin <name>               Filter by origin/creator provider
    --mode <mode>                 Filter by mode (chat, embedding, image, video, audio, moderation, rerank)
    --limit <n>                   Maximum models to show
  cheapest                      Find cheapest eligible models
    --role <role>                 Task role, e.g. embeddings or image
    --capability <cap>            Capability filter (vision, embedding, function_calling)
    --mode <mode>                 Mode filter
    --limit <n>                   Maximum matches to return (default 5)
    --price-metric <metric>       input | output | blended
    --input-weight <n>            Weight for blended metric input price
    --output-weight <n>           Weight for blended metric output price
    --include-unpriced            Include unpriced models after ranked matches
    --min-context <k>             Only models with at least k thousand tokens of context
    --mine                        Only routes you can call
  ranked                        Routes in the order kosha:<strategy> tries them
    --strategy <name>             cheapest | fastest | reliable | balanced (default cheapest)
    --min-context <k>             Only models with at least k thousand tokens of context
    --mine                        Only routes you can call
  offpeak                       Active and upcoming off-peak discounts (plan & PAYG)
    --provider <name>             Filter by serving-layer provider
    --active                      Only models currently in an off-peak discount window
    --mine                        Only routes you can call
  routes <id|alias>             Show all provider routes for a model
  providers                     List all providers and their status
  resolve <alias>               Resolve an alias to canonical model ID
  latest                        Force-fetch latest model/provider details (bypass cache)
    --provider <name>             Scope latest fetch to one provider
  newest (new)                  The newest models, newest first (maker's route)
    --days <n>                    Window in days (default 30)
    --limit <n>                   Maximum rows (default 25)
    --provider <name>             Only this serving provider
    --mode <mode>                 Only this mode (chat, embedding, image…)
    --all                         Every route, not just the maker's
  refresh (update)              Force re-discover all providers (bypass cache)
    --provider <name>             Refresh only one provider
  doctor (health)               Deprecation warnings + provider health, no network
    --ci                          Exit non-zero on lifecycle findings (alias: --fail-on-warning)
  spend (usage)                 Roll up the proxy spend ledger
    --since <iso-date>            Start of the window (default: all rows)
    --until <iso-date>            End of the window (a bare date includes that day)
    --tenant <name>               Only rows tagged with this tenant
    --ledger <path>               Ledger file (default ~/.kosha/ledger.jsonl + monthly partitions)
  registry export               Write the catalog in snapshot format (for local mode)
    --output <file>               Write to a file instead of stdout
    --provider <name>             Export only one provider
  registry accept <prov>/<model>  Accept a price quarantine is holding, once checked
  serve [--port 3000]           Start HTTP API server (binds 127.0.0.1)
    --host <address>              Bind address; set KOSHA_PROXY_TOKEN before exposing

OPTIONS
  --json                          Output as JSON (works with any command)
  --help                          Show this help message
  --version                       Show version
```

## Caching & Manifest

Every discovery path — `kosha discover`, `kosha update`, `kosha refresh`,
`kosha serve`, and any command that triggers a cold-start discovery
(`list`, `search`, `model`, `cheapest`, etc.) — writes two artifacts:

| Path | Purpose | Format |
|------|---------|--------|
| Default: `~/.kosha/cache/*.json` | Internal TTL cache (24h default) | Cache envelope `{ data, timestamp }` — **do not parse directly** |
| `~/.kosha/registry.json` | Stable, third-party-readable manifest | v1 `DiscoverySnapshot` — safe for any consumer |

The cache directory defaults to `~/.kosha/cache`, but it can be overridden via
the `cacheDir` configuration option. Third-party consumers should not hardcode
the default cache path.

### How it behaves

- **Cold start** — `kosha` hits every provider API, runs LiteLLM enrichment,
  writes both the cache and the manifest, and prints
  `Discovered N models from M providers.`
- **Warm start (within TTL)** — `kosha` hydrates from the configured cache
  directory (default `~/.kosha/cache`) in milliseconds, rewrites the manifest
  to match, and prints
  `Loaded N models from cache (Xh ago). Run "kosha update" to refresh.`
- **Force refresh** — `kosha update` (alias for `kosha refresh`) invalidates
  the cache, re-runs discovery, and rewrites both artifacts.

### Consuming the manifest

The manifest follows the [Discovery Plane v1](./discovery-plane-v1.md) schema,
so it is stable across kosha versions. Any language or tool that reads JSON
can use it directly:

```bash
# jq — list free models
jq '.models[] | select(.pricing.inputPerMillion == 0) | .modelId' ~/.kosha/registry.json

# jq — group model counts by provider
jq '.providers | map({providerId, modelCount}) | sort_by(-.modelCount)' ~/.kosha/registry.json
```

```python
import json, pathlib
data = json.loads(pathlib.Path("~/.kosha/registry.json").expanduser().read_text())
chat = [m for m in data["models"] if m["mode"] == "chat"]
print(f"{len(chat)} chat models across {len(data['providers'])} providers")
```

```go
// Go — read the manifest with encoding/json
f, _ := os.ReadFile(os.Getenv("HOME") + "/.kosha/registry.json")
var snap struct {
    SchemaVersion int              `json:"schemaVersion"`
    Providers     []map[string]any `json:"providers"`
    Models        []map[string]any `json:"models"`
}
json.Unmarshal(f, &snap)
```

### Configuring the TTL

Set `cacheTtlMs` in `~/.kosharc.json` or `./kosha.config.json`:

```json
{ "cacheTtlMs": 3600000 }
```

See [configuration.md](./configuration.md) for the full config surface.

## Examples

### `kosha list`

```
Provider     Model                              Mode       Context    $/M in   $/M out
──────────── ────────────────────────────────── ────────── ────────── ──────── ────────
anthropic    claude-opus-5                      chat       1M         $5.00    $25.00
anthropic    claude-sonnet-5                    chat       1M         $2.00    $10.00
anthropic    claude-haiku-4-5                   chat       200K       $1.00    $5.00
openai       gpt-4o                             chat       128K       $2.50    $10.00
openai       text-embedding-3-small             embedding  8K         $0.02    —
google       gemini-2.5-pro                     chat       1M         $1.25    $10.00
ollama       qwen3:8b                           chat       —          free     free
───────────────────────────────────────────────────────────────────────────────────────
234 models from 16 providers
```

### `kosha model sonnet`

```
Model: claude-sonnet-5
Provider: Anthropic
Mode: chat
Aliases: sonnet, sonnet-5
Context Window: 1,000,000 tokens
Max Output: 128,000 tokens
Capabilities: chat, vision, function_calling, reasoning, structured_output, prompt_caching, code, nlu
Pricing: $2.00 / $10.00 per million tokens (in/out)
Source: api + litellm
Discovered: 2026-02-26T10:30:00Z
```

### `kosha model claude-haiku-5-5`

A model with cited prices also shows its cache tiers, the rates above its long-prompt line, any dated price change, and the page the price came from:

```
Pricing: $0.10 / $0.50 per million tokens (in/out)
Cache Pricing: $0.01 read, write 5m $0.125 / 1h $0.20 per million tokens
Long Prompts: over 100K prompt tokens: $0.50 / $2.50 in/out, $0.05 read, write 5m $0.625 / 1h $1.00 (whole request)
Price Source: https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-11-17)
Batch Pricing: $0.05 in / $0.25 out per million tokens (50% off)
Released: 2026-10-07
```

`Price Change:` appears when a cited price changes on a date, for example Gemini 4 Carbon doubling on 2026-12-01. A bare id resolves to the maker's own route, so `kosha model grok-4.7` is xAI, not a reseller, and `provider/alias` (for example `anthropic/opus`) resolves within that provider. `kosha model` also prints `Unit Pricing:`, `Price Provenance:`, `Status:`/`Sunset:`, and `Cache Behavior:` when present. Long and short flags support `--flag=value`, `--flag value`, `-h`, `-v`, and `--`.

### `kosha newest --days 10 --limit 6`

```
Released     Model                              Provider     Context    $/M in  $/M out  Cache rd
──────────── ────────────────────────────────── ──────────── ──────── ──────── ──────── ─────────
2026-11-17   gpt-6.2-astra                      openai       1.1M        $8.00   $40.00     $0.40
2026-11-17   gpt-6.2-sol                        openai       1.1M        $2.00   $10.00     $0.10
2026-11-16   omni-moderation-csam-latest        openai       32.8K        free     free         —
2026-11-16*  qwen4-max                          alibaba      991.8K      $1.50    $4.50    $0.075
2026-11-16   tencent/hy4-flash                  novita       1M          $0.07   $0.281    $0.003
2026-11-12   gemini-4-hydrogen                  google       1.0M        $1.50    $7.50    $0.075
─────────────────────────────────────────────────────────────────────────────────────────────────
6 models in the last 10 days. * dated by another route   ~ first seen by kosha
```

One row per model, on the maker's own route. When that route has no release date, the date comes from another route that has one (`*`), then from the provider's changelog, then from the day kosha first saw the model (`~`, the manifest's `firstSeenAt`). `--all` lists every route; `--json` adds `dateSource` and `alsoOn`.

### `kosha providers`

```
Provider     Status          Models  Credential Source
──────────── ─────────────── ─────── ─────────────────
anthropic    ✓ authenticated     12  env (ANTHROPIC_API_KEY)
openai       ✓ authenticated      8  env (OPENAI_API_KEY)
google       ✓ authenticated     15  env (GOOGLE_API_KEY)
ollama       ✓ local              6  none (local)
openrouter   ✗ no credentials     0  —
nvidia       ✓ authenticated     42  env (NVIDIA_API_KEY)
together     ✓ authenticated     38  env (TOGETHER_API_KEY)
fireworks    ✓ authenticated     25  env (FIREWORKS_API_KEY)
groq         ✓ authenticated     12  env (GROQ_API_KEY)
mistral      ✓ authenticated      8  env (MISTRAL_API_KEY)
deepinfra    ✓ authenticated     50  env (DEEPINFRA_API_KEY)
cohere       ✓ authenticated      6  env (CO_API_KEY)
cerebras     ✓ authenticated      4  env (CEREBRAS_API_KEY)
perplexity   ✓ authenticated      8  env (PERPLEXITY_API_KEY)
```

### `kosha roles --role embeddings`

```
Provider     Model                                   Mode       Roles
──────────── ─────────────────────────────────────── ────────── ───────────────────────────────
openai       text-embedding-3-small                  embedding  embedding
google       text-embedding-004                      embedding  embedding
```

### `kosha cheapest --role image --limit 2`

```
Provider     Model                                   Key        Mode       Metric      Score    $/M in  $/M out
──────────── ─────────────────────────────────────── ────────── ────────── ──────── ────────── ──────── ────────
openrouter   openai/dall-e-3                         ✓ key      image      blended     $8.00    $8.00    $0.00
together     black-forest-labs/flux-1-schnell        needs key  image      blended    $10.00   $10.00    $0.00

1/2 listed routes are callable with your keys; --mine shows only those.
```

`cheapest` and `ranked` list every route. The Key column says whether you can call it:

| Key | Meaning |
|---|---|
| `✓ key` | A key the provider's live list accepted |
| `✓ unchecked` | A key that was never tested against a live list (a seed-only provider, or a list served from the catalog) |
| `✓ no key` | The provider needs no key (a local runtime that answered) |
| `needs key` | No key found |
| `refused` | The provider refused the key on the last discovery |
| `oauth only` | Only a Claude subscription token, which can't make API calls |
| `down` | The provider didn't answer on the last discovery |

`--mine` shows only the routes you can call; the proxy tries those first. With `--json`, every match carries `callable`, `credentialSource`, `keyVerified` and `uncallableReason`.

### `kosha capabilities`

```
Capability           Models
──────────────────── ──────
chat                     38
vision                   12
function_calling         10
code                      8
embedding                 6
image_generation          4
audio                     2
```

### `kosha capable vision --limit 3`

```
Provider     Model                              Mode       Context    $/M in   $/M out
──────────── ────────────────────────────────── ────────── ────────── ──────── ────────
anthropic    claude-sonnet-5                    chat       1M         $2.00    $10.00
openai       gpt-4o                             chat       128K       $2.50    $10.00
google       gemini-2.5-pro                     chat       1M         $1.25    $10.00
```

### `kosha routes gpt-4o`

```
Model: gpt-4o
Preferred provider: openai

Provider     Origin     Base URL                     Direct  Preferred
──────────── ────────── ──────────────────────────── ─────── ─────────
openai       openai     https://api.openai.com       ✓       ✓
openrouter   openai     https://openrouter.ai        —       —
```

### `kosha doctor --ci --model opus,gpt6`

```
Model lifecycle
  sunsets in 9d  bedrock/eu.anthropic.claude-haiku-4-5-20251001-v1:0

Provider health
  ok  anthropic      reliability=100%  p95=412ms
  ok  bedrock        reliability=100%  p95=no samples
  …
```

`--model` scopes the check to those IDs or aliases; every provider route for each is checked, and a model no provider lists any more is reported as `missing`. With `--ci` the exit code is 2 when the gate trips: a missing model, a finding on the model's direct route, or a model whose every route is going away. A reseller retiring one regional copy, like the Bedrock row above, is reported but does not fail the run while the model's own provider still serves it. `--deprecation-window <days>` (default 30) sets how far ahead a sunset counts. Without `--model`, `doctor` reports the whole registry, which is for reading, not for gating, including recent `Pricing anomalies` from `<manifestDir>/anomalies.json` (also included in `--json` as `anomalies`).

### `kosha nudge [off|on|status]`

Controls the polite, opt-out support reminder printed to `stderr` at most once every 30 days after 5 interactive TTY runs. It never prints in CI, pipes, `--json`, `--quiet`, `--raw`, `--ci`, or `serve`.

- `kosha nudge off` — permanently disables the reminder (`~/.kosha/nudge.json`)
- `kosha nudge on` — re-enables the reminder
- `kosha nudge status [--json]` — reports whether it is active and why it may be suppressed

You can also disable it via `KOSHA_NO_NUDGE=1`, `DO_NOT_TRACK=1`, or `"nudge": false` in `~/.kosharc.json`.
