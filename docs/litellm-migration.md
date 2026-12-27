# Migrating from LiteLLM to Kosha

If you want OpenAI-compatible routing, live pricing, budgets, and an MCP server without a heavy Python dependency tree or long-lived publish tokens, Kosha is a drop-in local or self-hosted alternative for routing and cost control.

## Why teams switch after LiteLLM `1.107.0`

- **2 runtime dependencies** (`hono`, `@hono/node-server`) — auditable in minutes.
- **Zero npm publish tokens** — releases are OIDC trusted-published, stage-only, 2FA-approved, and signed with FIDO2 hardware keys (`SLSA v1` provenance + CycloneDX 1.5 SBOM).
- **Quarantine-not-reject payload scanning** — bad catalog entries are isolated instead of poisoning or breaking discovery.
- **Outbound opaque-credential redaction** — auth headers and query-string secrets are scrubbed before error truncation and from transport exceptions.
- **Fail-closed proxy defaults** — binds `127.0.0.1`; non-loopback binds refuse to start without `KOSHA_PROXY_TOKEN`.

## 1. Run Kosha (5 seconds)

```bash
# Local CLI + proxy
npm install -g @sriinnu/kosha-discovery
kosha serve --port 4141

# Or multi-arch Docker
docker run -p 4141:4141 -e KOSHA_PROXY_TOKEN=<secret> ghcr.io/sriinnu/kosha
```

## 2. Point your OpenAI SDK at Kosha

No code rewrite required — change `base_url` and choose a virtual routing selector:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4141/proxy/v1", api_key="local")

# Cheapest callable model matching capabilities
resp = client.chat.completions.create(
    model="kosha:cheapest[tool_use,128k]",
    messages=[{"role": "user", "content": "Summarize this diff"}],
)

# Deepest active off-peak coding plan discount (Alibaba 0.4x, Z.AI/BigModel/MiniMax 0.5x)
resp = client.chat.completions.create(
    model="kosha:plan[offpeak]",
    messages=[{"role": "user", "content": "Write unit tests"}],
)
```

If `KOSHA_PROXY_TOKEN` is set, pass it as `api_key="<token>"` (or `x-kosha-token`).

## 3. Concept mapping

| LiteLLM | Kosha |
|---|---|
| `model_list` YAML | Auto-discovered from env vars, Claude CLI, Codex, gcloud ADC, AWS SSO, and local runtimes |
| `router` cheapest/fallback | `kosha:cheapest`, `kosha:fastest`, `kosha:reliable`, `kosha:balanced`, `kosha:plan[offpeak]` |
| `spend_logs` DB | Zero-DB append-only JSONL ledger (`~/.kosha/ledger.jsonl` + `kosha spend`) |
| Pricing JSON sync | Live API + curated first-party citations + models.dev / LiteLLM with 75%-jump quarantine |
| MCP integration | Built-in `kosha-mcp` stdio server (15 tools incl. `kosha_offpeak_status`) |
| Supply-chain audit | `kosha doctor --verify-trust` |

## 4. Verify your installation

```bash
kosha doctor --verify-trust
npm audit signatures
```

For full release integrity architecture, see [security.md](security.md#release-integrity).
