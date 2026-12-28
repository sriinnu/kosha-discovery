/**
 * kosha-discovery — OpenAI-compatible model proxy.
 *
 * Adds POST /proxy/v1/chat/completions to the Hono server.
 * The caller sets `model` to one of:
 *
 *   "claude-opus-4-7"               — any canonical model ID or alias
 *   "kosha:cheapest"                — cheapest forwardable chat model
 *   "kosha:cheapest[tool_use]"      — cheapest with that capability
 *   "kosha:cheapest[128k,vision]"   — cheapest with min context + capability
 *   "kosha:cheapest[provider:groq]" — cheapest on a specific provider
 *   "kosha:plan"                    — subscription-plan route (deepest off-peak discount first)
 *   "kosha:plan[offpeak,reasoning]" — only plan routes currently in an off-peak discount window
 *
 * Filters inside brackets are comma-separated and combinable:
 *   <capability>   any tag in the model card (tool_use, vision, code, …)
 *   <N>k           minimum context window in tokens
 *   provider:<id>  pin to a specific serving-layer provider
 *
 * Supported transports: openai, openai-compatible-http, ollama, anthropic.
 * Anthropic is proxied through the OpenAI ↔ Anthropic wire translator
 * (`wire-anthropic.ts`): streaming, tools / tool calls, image_url parts,
 * response_format, and reasoning_effort are carried; audio input and
 * non-function tools fail over to a native OpenAI-compatible route. Google,
 * Bedrock, and Vertex speak cloud-SDK wire formats and are not yet proxied.
 *
 * Spend accounting: every successful forward writes a ledger row with the
 * pre-flight estimate AND, when the upstream returned a `usage` block (JSON
 * or SSE), the reconciled actual cost. Budget enforcement prefers the actual.
 *
 * Response headers added by the proxy:
 *   x-kosha-model               — resolved model ID
 *   x-kosha-provider            — resolved provider
 *   x-kosha-requested           — original model string from the caller
 *   x-kosha-attempt-chain       — provider:status for each attempt
 *   x-kosha-estimated-cost-usd  — pre-flight estimate
 *   x-kosha-actual-cost-usd     — reconciled from upstream usage (non-streaming)
 *   x-kosha-usage-source        — upstream | estimate (non-streaming)
 *   x-kosha-wire-notes          — Anthropic translator notes (dropped / degraded fields)
 * @module
 */

import { supportsProxyWire } from "./route-access.js";
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import {
	type ActualUsageCost,
	actualCostFromUsage,
	appendLedgerEntry,
	BudgetConfigError,
	estimateRequestCost,
	type LedgerEntry,
	readMonthlyBudgetUsd,
	readSpendForMonth,
	readTenantBudgetUsd,
	UNTAGGED_TENANT,
} from "./cost.js";
import { isPlanBilled } from "./discovery/free-tier.js";
import { isRetired } from "./lifecycle.js";
import { isUnverifiedZeroPrice } from "./price-trust.js";
import { activePlanMultiplier, resolvePricing } from "./pricing-resolve.js";
import {
	getProviderDescriptor,
	listProviderDescriptors,
	providerExecutionCredentialRequired,
} from "./provider-catalog.js";
import type { ModelRegistry } from "./registry.js";
import { parseRouteStrategy, type RouteStrategy } from "./registry-routing.js";
import { fallbackRegistryCredential, getRegistryCredentialResolver } from "./registry-runtime.js";
import { redactRequestSecrets } from "./security.js";
import type { CredentialResult, ModelCard, ModelMode } from "./types.js";
import {
	type AnthropicMessagesResponse,
	type AnthropicUsage,
	coerceOpenAIChatRequest,
	translateAnthropicStreamToOpenAI,
	translateAnthropicToOpenAI,
	translateOpenAIToAnthropicWithNotes,
	UnsupportedWireContentError,
	type WireTranslation,
} from "./wire-anthropic.js";

// ---------------------------------------------------------------------------
// Proxy hot-path metrics (exposed via /metrics)
// ---------------------------------------------------------------------------

interface ProxyProviderCounters {
	requests: number;
	errors: number;
	latencySumMs: number;
}

const proxyCounters: {
	requestsTotal: number;
	errorsTotal: number;
	byProvider: Record<string, ProxyProviderCounters>;
} = {
	requestsTotal: 0,
	errorsTotal: 0,
	byProvider: {},
};

/** Record one forwarded outcome: total + per-provider requests/errors/latency. */
function bumpProxyMetric(provider: string, ok: boolean, latencyMs: number): void {
	proxyCounters.requestsTotal += 1;
	if (!ok) proxyCounters.errorsTotal += 1;
	let c = proxyCounters.byProvider[provider];
	if (!c) {
		c = { requests: 0, errors: 0, latencySumMs: 0 };
		proxyCounters.byProvider[provider] = c;
	}
	c.requests += 1;
	if (!ok) c.errors += 1;
	c.latencySumMs += latencyMs;
}

/** In-memory snapshot of proxy hot-path counters for Prometheus `/metrics`. */
export interface ProxyMetricsSnapshot {
	requestsTotal: number;
	errorsTotal: number;
	byProvider: Record<string, { requests: number; errors: number; avgLatencyMs: number }>;
}

/**
 * Snapshot the proxy hot-path counters. In-memory only (resets on restart);
 * complements the breaker / provider-observation data the registry exposes.
 */
export function snapshotProxyMetrics(): ProxyMetricsSnapshot {
	const byProvider: ProxyMetricsSnapshot["byProvider"] = {};
	for (const [provider, c] of Object.entries(proxyCounters.byProvider)) {
		byProvider[provider] = {
			requests: c.requests,
			errors: c.errors,
			avgLatencyMs: c.requests > 0 ? Math.round(c.latencySumMs / c.requests) : 0,
		};
	}
	return { requestsTotal: proxyCounters.requestsTotal, errorsTotal: proxyCounters.errorsTotal, byProvider };
}

// ---------------------------------------------------------------------------
// Upstream host allowlist (SSRF guard)
// ---------------------------------------------------------------------------

/**
 * Hostnames the proxy is allowed to forward to. Built once at module load
 * from the in-process provider catalog (NOT from any file/cache value).
 * Even though buildUpstreamUrl already only takes the host from the in-process
 * catalog for non-local providers, validating the parsed URL's hostname
 * against this list here lets static analyzers (CodeQL `js/request-forgery`)
 * recognize this code as a sanitizer for the outbound fetch.
 */
const ALLOWED_UPSTREAM_HOSTS: readonly string[] = (() => {
	const hosts = new Set<string>();
	for (const descriptor of listProviderDescriptors()) {
		if (descriptor.isLocal) continue;
		try {
			hosts.add(new URL(descriptor.defaultBaseUrl).hostname);
		} catch {
			// A malformed catalog entry should not block loading the module.
		}
	}
	return Object.freeze(Array.from(hosts));
})();

/**
 * Return the upstream URL if-and-only-if its hostname is one we trust.
 * Returns null for an unparseable URL, an exotic protocol, or a hostname
 * outside the catalog allowlist / loopback families. The caller refuses the
 * request in that case rather than dialing a tainted host. Written with
 * explicit `===` checks against literal strings so static taint analysis
 * recognizes this function as a sanitizer.
 */
export function safeUpstreamUrl(rawUrl: string, isLocalProvider: boolean): URL | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	// Block exotic schemes that fetch would otherwise accept (data:, file:, …).
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	const host = parsed.hostname;
	if (isLocalProvider) {
		// Loopback-only for user-configurable local runtimes. Explicit literal
		// comparisons let CodeQL recognize this as a sanitizer.
		if (host === "localhost") return parsed;
		if (host === "127.0.0.1") return parsed;
		// WHATWG URL keeps IPv6 hostnames bracketed: new URL("http://[::1]").hostname === "[::1]".
		if (host === "[::1]") return parsed;
		return null;
	}
	// Non-local: hostname must match one drawn from the in-process catalog.
	for (const allowed of ALLOWED_UPSTREAM_HOSTS) {
		if (host === allowed) return parsed;
	}
	return null;
}

// native-http providers that speak the OpenAI wire format natively.
// All openai-compatible-http providers are implicitly forwardable.
const NATIVE_OPENAI_WIRE = new Set(["openai", "ollama"]);

// native-http providers whose wire format we translate into OpenAI-compatible
// at the proxy boundary, so the SDK contract stays OpenAI throughout.
const TRANSLATABLE_WIRE = new Set(["anthropic"]);

// ---------------------------------------------------------------------------
// Hint parsing
// ---------------------------------------------------------------------------

interface KoshaHint {
	/** Selection strategy: cheapest | fastest | reliable | balanced. */
	strategy: RouteStrategy;
	/** True for `kosha:plan[...]` — restricts to subscription-plan models ranked by active quota multiplier. */
	planOnly?: boolean;
	/** True when `offpeak` / `off-peak` filter is present on `kosha:plan[...]`. */
	offPeakOnly?: boolean;
	capability?: string;
	capabilities: string[];
	minContext?: number;
	provider?: string;
}

const KOSHA_PREFIX = "kosha:";

/** Longest `model` the proxy accepts; real ids and selectors are far shorter. */
const MAX_MODEL_FIELD_LENGTH = 256;

/**
 * Parse a `kosha:<strategy>[filters]` or `kosha:plan[filters]` selector.
 * Returns null when the model string is not a kosha selector or names an
 * unknown strategy (the caller then falls through to direct model/alias resolution).
 *
 * Examples: `kosha:cheapest`, `kosha:fastest[tool_use,128k]`,
 * `kosha:cheapest[vision,tool_use,128k]`, `kosha:reliable[provider:groq]`,
 * `kosha:plan`, `kosha:plan[offpeak,reasoning]`.
 */
function parseKoshaHint(model: string): KoshaHint | null {
	if (!model.startsWith(KOSHA_PREFIX)) return null;
	const rest = model.slice(KOSHA_PREFIX.length);
	// indexOf, not /\[([^\]]*)\]/: that regex rescans the tail from every `[`
	// when no `]` follows, which is quadratic on a caller-supplied string.
	const open = rest.indexOf("[");
	let close = -1;
	let filters: string | null = null;
	if (open !== -1) {
		close = rest.indexOf("]", open + 1);
		if (close === -1 || rest.slice(close + 1).trim() !== "") return null;
		filters = rest.slice(open + 1, close);
	}
	const head = (filters !== null ? rest.slice(0, open) : rest).trim();
	const isPlan = head.toLowerCase() === "plan";
	const strategy = isPlan ? "cheapest" : parseRouteStrategy(head);
	if (!strategy) return null;

	const hint: KoshaHint = { strategy, capabilities: [], ...(isPlan ? { planOnly: true } : {}) };
	if (filters === null) return hint;
	for (const part of filters
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)) {
		if (part.startsWith("provider:")) {
			const provider = part.slice("provider:".length).trim();
			if (!provider) return null;
			hint.provider = provider;
		} else if (/^\d+k$/i.test(part)) {
			hint.minContext = Number.parseInt(part, 10) * 1_000;
		} else if (isPlan && (part.toLowerCase() === "offpeak" || part.toLowerCase() === "off-peak")) {
			hint.offPeakOnly = true;
		} else {
			hint.capabilities.push(part);
		}
	}
	if (hint.capabilities.length > 0) hint.capability = hint.capabilities[0];
	return hint;
}

/**
 * True when a request on a plan model is guaranteed to bill the subscription
 * rather than a pay-as-you-go account sharing the same env var.
 *
 * Prefix-exclusive plan keys (e.g. Alibaba `sk-sp-`, Kimi `sk-kimi-`) cannot
 * authenticate against pay-as-you-go hosts, so once discovery verified the key
 * live (`authenticated === true`), it is safe under a spend budget even when
 * stored in a shared env var like `QWEN_API_KEY`.
 */
function isEffectivePlanBilled(
	registry: ModelRegistry,
	model: ModelCard,
	credential: CredentialResult,
): boolean {
	if (!isPlanBilled(model)) return false;
	const descriptor = getProviderDescriptor(model.provider);
	if (descriptor?.subscriptionPlan !== true) return false;
	if (credential.shared !== true) return true;
	return Boolean(descriptor.credentialKeyPrefix?.require) && registry.provider(model.provider)?.authenticated === true;
}

/** Record `<provider>:no-credential` once per provider in `attemptChain`. */
function pushNoCredentialOnce(attemptChain: string[], provider: string): void {
	const entry = `${provider}:no-credential`;
	if (!attemptChain.includes(entry)) attemptChain.push(entry);
}

/** Account for Anthropic extended-thinking `budget_tokens` in pre-flight budget estimation. */
function bodyForBudgetEstimate(body: Record<string, unknown>): Record<string, unknown> {
	const thinking = body.thinking as { type?: unknown; budget_tokens?: unknown } | undefined;
	if (
		thinking?.type === "enabled" &&
		typeof thinking.budget_tokens === "number" &&
		Number.isFinite(thinking.budget_tokens)
	) {
		const minMaxTokens = Math.max(0, Math.floor(thinking.budget_tokens)) + 1024;
		const existing = typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens) ? body.max_tokens : 0;
		if (minMaxTokens > existing) return { ...body, max_tokens: minMaxTokens };
	}
	return body;
}

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

function isForwardable(model: ModelCard): boolean {
	// Retired models are no longer served upstream — never offer them as a
	// proxy route, even when their transport would otherwise be forwardable.
	if (isRetired(model) || !supportsProxyWire(model)) return false;
	const descriptor = getProviderDescriptor(model.provider);
	if (!descriptor) return false;
	if (descriptor.transport === "openai-compatible-http") return true;
	if (descriptor.transport === "native-http") {
		return (
			NATIVE_OPENAI_WIRE.has(model.provider) || TRANSLATABLE_WIRE.has(model.provider) || descriptor.wire === "anthropic"
		);
	}
	return false; // cloud-sdk (bedrock, vertex) needs per-SDK translation
}

/**
 * Forwardable, and callable with what this machine holds: the same answer
 * `cheapest` and MCP give (see `routeAccess`). A refused key, a Claude
 * subscription token or a local runtime that is down no longer ranks first
 * only to be skipped at send time.
 */
function isExecutableRoute(registry: ModelRegistry, model: ModelCard): boolean {
	return isForwardable(model) && registry.routeAccess(model).callable;
}

/**
 * Resolve an ordered list of forwardable candidate routes for `requested`.
 *
 * The order is the failover sequence: routes we hold credentials for come
 * first (ranked by the selector's strategy for kosha: hints), then any other
 * forwardable route. Duplicates (same provider + model id) are removed. An
 * empty list means nothing forwardable matched.
 */
function isRouteForwardableForMode(model: ModelCard, mode: ModelMode): boolean {
	if (!isForwardable(model)) return false;
	if (mode === "embedding") {
		const descriptor = getProviderDescriptor(model.provider);
		if (model.provider === "anthropic" || descriptor?.wire === "anthropic") return false;
	}
	return true;
}

function resolveProxyCandidates(
	registry: ModelRegistry,
	requested: string,
	mode: ModelMode = "chat",
	extraWhere?: (model: ModelCard) => boolean,
): ModelCard[] {
	const hint = parseKoshaHint(requested);
	const now = Date.now();
	if (hint?.planOnly) {
		const planMatches = registry
			.models({ mode, provider: hint.provider })
			.filter(
				(model) =>
					isPlanBilled(model) &&
					isRouteForwardableForMode(model, mode) &&
					!isRetired(model) &&
					(hint.minContext === undefined || model.contextWindow >= hint.minContext) &&
					hint.capabilities.every((cap) => registry.modelSupportsRole(model, cap)) &&
					(!hint.offPeakOnly || activePlanMultiplier(model, now) < 1) &&
					(extraWhere ? extraWhere(model) : true),
			);
		const byPlanValue = (a: ModelCard, b: ModelCard): number =>
			Number(a.status === "deprecated") - Number(b.status === "deprecated") ||
			activePlanMultiplier(a, now) - activePlanMultiplier(b, now) ||
			b.contextWindow - a.contextWindow ||
			a.provider.localeCompare(b.provider) ||
			a.id.localeCompare(b.id);
		const exec = planMatches.filter((m) => isExecutableRoute(registry, m)).sort(byPlanValue);
		const nonExec = planMatches.filter((m) => !isExecutableRoute(registry, m)).sort(byPlanValue);
		const splitHealth = (list: ModelCard[]): ModelCard[] => [
			...list.filter((m) => registry.providerRouteHealth(m.provider).breakerState !== "open"),
			...list.filter((m) => registry.providerRouteHealth(m.provider).breakerState === "open"),
		];
		return dedupeModels([...splitHealth(exec), ...splitHealth(nonExec)]);
	}
	if (hint !== null) {
		const extraCaps = hint.capabilities.slice(1);
		const matchesExtra = (model: ModelCard): boolean =>
			extraCaps.every((cap) => registry.modelSupportsRole(model, cap)) && (extraWhere ? extraWhere(model) : true);
		// Context and forwardability filter the candidates before the cut to 20.
		// Filtering after it left nothing whenever the 20 cheapest failed them,
		// and in 1.10.0 those were all catalog $0 routes.
		// Routes with credentials and routes without get their own cut, so 20
		// cheaper routes we can't call never push out one we can.
		const query = {
			mode,
			capability: hint.capability,
			provider: hint.provider,
			minContextWindow: hint.minContext ?? undefined,
			limit: 20,
		};
		const exec = registry
			.rankedRoutes(
				{
					...query,
					where: (model) =>
						isRouteForwardableForMode(model, mode) && registry.routeAccess(model).callable && matchesExtra(model),
				},
				hint.strategy,
			)
			.map((r) => r.model);
		const fwd = registry
			.rankedRoutes(
				{
					...query,
					where: (model) =>
						isRouteForwardableForMode(model, mode) && !isExecutableRoute(registry, model) && matchesExtra(model),
				},
				hint.strategy,
			)
			.map((r) => r.model);
		// A catalog-only $0 would otherwise top every price ranking; the real
		// bill would be whatever the provider charges. Try those routes last,
		// while keeping credentialed routes (`exec`) strictly ahead of `fwd`.
		const splitTrust = (list: ModelCard[]): ModelCard[] => [
			...list.filter((m) => !isUnverifiedZeroPrice(m)),
			...list.filter((m) => isUnverifiedZeroPrice(m)),
		];
		return dedupeModels([...splitTrust(exec), ...splitTrust(fwd)]);
	}

	// For a specific model ID or alias, prefer the canonical card but fall back
	// to any forwardable route if the primary provider isn't proxiable (e.g.
	// "claude-sonnet-5" resolves to Anthropic by default, but if the caller
	// only has an OpenRouter key, we should route through OpenRouter instead).
	const primary = registry.model(requested);
	const routes = registry.modelRoutes(requested);
	const ordered: ModelCard[] = [];
	// A plan you hold already paid for this model: its route goes first, ahead
	// of the canonical pay-as-you-go one. (Only for a named model; across
	// models, `kosha:cheapest` keeps plans after priced routes, since plans
	// carry no price to rank by.)
	const matchesFilter = (m: ModelCard): boolean =>
		isRouteForwardableForMode(m, mode) && (extraWhere ? extraWhere(m) : true);
	const candidates = dedupeModels((primary ? [primary, ...routes] : routes).filter(matchesFilter));
	const explicitProviderPin = (() => {
		if (!primary || !requested.includes("/")) return false;
		const prefix = requested.slice(0, requested.indexOf("/")).trim().toLowerCase();
		const primaryDesc = getProviderDescriptor(primary.provider);
		return (
			prefix === primary.provider.toLowerCase() ||
			primaryDesc?.aliases.some((alias) => alias.toLowerCase() === prefix) === true
		);
	})();
	const planRoutes = candidates
		.filter((route) => isPlanBilled(route) && isExecutableRoute(registry, route))
		.sort((a, b) => {
			if (explicitProviderPin) {
				const pinDiff = Number(b === primary) - Number(a === primary);
				if (pinDiff !== 0) return pinDiff;
			}
			return (
				Number(a.status === "deprecated") - Number(b.status === "deprecated") ||
				activePlanMultiplier(a, now) - activePlanMultiplier(b, now) ||
				Number(b === primary) - Number(a === primary) ||
				a.provider.localeCompare(b.provider) ||
				a.id.localeCompare(b.id)
			);
		});
	ordered.push(...planRoutes);
	if (primary && matchesFilter(primary) && isExecutableRoute(registry, primary)) ordered.push(primary);
	for (const route of candidates) {
		if (matchesFilter(route) && isExecutableRoute(registry, route)) ordered.push(route);
	}
	if (primary && matchesFilter(primary)) ordered.push(primary);
	for (const route of candidates) {
		if (matchesFilter(route)) ordered.push(route);
	}
	const deduped = dedupeModels(ordered);
	const healthy = deduped.filter((m) => registry.providerRouteHealth(m.provider).breakerState !== "open");
	const opened = deduped.filter((m) => registry.providerRouteHealth(m.provider).breakerState === "open");
	return [...healthy, ...opened];
}

/** Allowed shape of a tenant tag: short, filesystem/log-safe identifier. */
const TENANT_TAG_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Extract a tenant tag from the request. Two carriers are accepted:
 *
 *   - `x-kosha-tenant: <name>` — preferred, and the only option when
 *     `KOSHA_PROXY_TOKEN` is set (the Authorization header then carries the
 *     operator token instead).
 *   - `Authorization: Bearer kosha-tenant-<name>` — legacy carrier, kept for
 *     callers that can only set a bearer token.
 *
 * The tag is a bucketing label only (per-tenant ledger rows + budget), never
 * authentication — the bearer is consumed and replaced with the resolved
 * upstream credential before forwarding. Returns null for any non-conforming
 * value so downstream code doesn't have to guard for empties.
 */
export function parseTenantTag(authHeader: string | undefined, tenantHeader?: string | undefined): string | null {
	const explicit = tenantHeader?.trim();
	if (explicit && TENANT_TAG_PATTERN.test(explicit)) return explicit;
	if (!authHeader) return null;
	const match = /^\s*Bearer\s+kosha-tenant-([A-Za-z0-9_.-]{1,64})\s*$/i.exec(authHeader);
	return match ? match[1] : null;
}

/**
 * Pull a `{ message, type }` error shape out of an Anthropic upstream error
 * body. Anthropic errors are `{ type, error: { type, message } }`; a flat
 * `{ message, type }` is also tolerated. Defaults keep the OpenAI error
 * envelope well-formed when the body doesn't match either shape.
 */
function extractAnthropicError(raw: unknown): { message: string; type: string } {
	if (raw && typeof raw === "object") {
		const obj = raw as Record<string, unknown>;
		const err = obj.error && typeof obj.error === "object" ? (obj.error as Record<string, unknown>) : obj;
		return {
			message: typeof err.message === "string" ? err.message : "anthropic upstream error",
			type: typeof err.type === "string" ? err.type : "upstream_error",
		};
	}
	return { message: "anthropic upstream error", type: "upstream_error" };
}

/** Stable de-dup of model cards by provider + id, preserving first occurrence. */
function dedupeModels(models: ModelCard[]): ModelCard[] {
	const seen = new Set<string>();
	const out: ModelCard[] = [];
	for (const model of models) {
		const key = `${model.provider}:${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(model);
	}
	return out;
}

// ---------------------------------------------------------------------------
// URL builder
// ---------------------------------------------------------------------------

function buildUpstreamUrl(model: ModelCard, registry: ModelRegistry): string {
	const descriptor = getProviderDescriptor(model.provider);
	// For non-local providers we ONLY use the in-process catalog's
	// defaultBaseUrl. The registry's `baseUrl` is loaded from disk and is
	// untrusted for routing decisions; using it in the URL would let a
	// poisoned cache redirect outbound traffic (SSRF / request forgery).
	// Local providers are user-configurable, so we still let the registry
	// override the default host — but the safeUpstreamUrl() loopback check
	// in the request handler refuses anything outside the loopback families.
	let base: string;
	if (descriptor?.isLocal) {
		const info = registry.provider(model.provider);
		base = (info?.baseUrl ?? descriptor.defaultBaseUrl).replace(/\/$/, "");
	} else {
		base = (descriptor?.defaultBaseUrl ?? "").replace(/\/$/, "");
	}
	// Roots that serve chat-completions under /v1 declare it on the descriptor.
	// A configured local base that already ends in /v1 isn't given a second one.
	let path = descriptor?.chatCompletionsPath ?? "/chat/completions";
	if (base.endsWith("/v1") && path.startsWith("/v1/")) path = path.slice(3);
	return `${base}${path}`;
}

function buildEmbeddingsUpstreamUrl(safeChatUrl: URL): string {
	const next = new URL(safeChatUrl.toString());
	if (next.pathname.endsWith("/chat/completions")) {
		next.pathname = `${next.pathname.slice(0, -"/chat/completions".length)}/embeddings`;
	} else if (next.pathname.endsWith("/v1") || next.pathname.endsWith("/v1/")) {
		next.pathname = `${next.pathname.replace(/\/$/, "")}/embeddings`;
	} else {
		next.pathname = "/v1/embeddings";
	}
	return next.toString();
}

function estimateEmbeddingTokens(input: unknown): number {
	if (typeof input === "string") return Math.max(1, Math.ceil(input.length / 4));
	if (Array.isArray(input)) {
		if (input.length === 0) return 1;
		if (typeof input[0] === "number") return Math.max(1, input.length);
		let total = 0;
		for (const item of input) {
			if (typeof item === "string") total += Math.max(1, Math.ceil(item.length / 4));
			else if (Array.isArray(item)) total += Math.max(1, item.length);
			else total += 1;
		}
		return Math.max(1, total);
	}
	return 1;
}

function estimateEmbeddingCost(
	model: ModelCard,
	body: Record<string, unknown>,
): { estimatedUsd: number; inputTokens: number; expectedOutputTokens: 0 } | null {
	if (!model.pricing) return null;
	const inputTokens = estimateEmbeddingTokens(body.input);
	const resolved = resolvePricing(model.pricing, { promptTokens: inputTokens });
	if (!Number.isFinite(resolved.inputPerMillion) || resolved.inputPerMillion < 0) return null;
	return {
		estimatedUsd: (inputTokens * resolved.inputPerMillion) / 1_000_000,
		inputTokens,
		expectedOutputTokens: 0,
	};
}

/** Pass native Anthropic SSE bytes through untouched while capturing final usage. */
function observeAnthropicStreamUsage(upstream: ReadableStream<Uint8Array>): {
	stream: ReadableStream<Uint8Array>;
	usage: Promise<AnthropicUsage | null>;
} {
	const decoder = new TextDecoder();
	let buffer = "";
	const usage: AnthropicUsage = {};
	let sawUsage = false;
	let sawDelta = false;
	let resolve!: (value: AnthropicUsage | null) => void;
	const usagePromise = new Promise<AnthropicUsage | null>((r) => {
		resolve = r;
	});
	const settle = () =>
		resolve(
			sawUsage && sawDelta
				? { ...usage, ...(usage.cache_creation ? { cache_creation: { ...usage.cache_creation } } : {}) }
				: null,
		);
	const mergeUsage = (src: unknown): void => {
		if (!src || typeof src !== "object") return;
		const u = src as Record<string, unknown>;
		for (const key of [
			"input_tokens",
			"output_tokens",
			"cache_creation_input_tokens",
			"cache_read_input_tokens",
		] as const) {
			if (typeof u[key] === "number") {
				usage[key] = u[key] as number;
				sawUsage = true;
			}
		}
		if (u.cache_creation && typeof u.cache_creation === "object" && !Array.isArray(u.cache_creation)) {
			const cc = u.cache_creation as Record<string, unknown>;
			const next = { ...(usage.cache_creation ?? {}) };
			let updated = false;
			if (typeof cc.ephemeral_5m_input_tokens === "number") {
				next.ephemeral_5m_input_tokens = cc.ephemeral_5m_input_tokens;
				updated = true;
			}
			if (typeof cc.ephemeral_1h_input_tokens === "number") {
				next.ephemeral_1h_input_tokens = cc.ephemeral_1h_input_tokens;
				updated = true;
			}
			if (updated) {
				usage.cache_creation = next;
				sawUsage = true;
			}
		}
	};
	const scan = (flushAll: boolean): void => {
		const parts = buffer.split(/\r?\n\r?\n/);
		buffer = flushAll ? "" : (parts.pop() ?? "");
		if (buffer.length > 1_048_576) buffer = "";
		for (const raw of parts) {
			const dataLine = raw
				.split(/\r?\n/)
				.find((l) => l.startsWith("data:"))
				?.slice(5)
				.trim();
			if (!dataLine || dataLine === "[DONE]") continue;
			try {
				const ev = JSON.parse(dataLine) as {
					type?: unknown;
					message?: { usage?: unknown };
					usage?: unknown;
				};
				if (ev.type === "message_start") mergeUsage(ev.message?.usage);
				if (ev.type === "message_delta") {
					mergeUsage(ev.usage);
					sawDelta = true;
				}
			} catch {
				// ignore malformed frame
			}
		}
	};
	const stream = upstream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				controller.enqueue(chunk);
				buffer += decoder.decode(chunk, { stream: true });
				scan(false);
			},
			flush() {
				buffer += decoder.decode();
				scan(true);
				settle();
			},
			cancel() {
				settle();
			},
		}),
	);
	return { stream, usage: usagePromise };
}

/**
 * Make caller- or upstream-derived text safe to reflect into a response
 * header: printable ASCII only, bounded length. HTTP header values must be
 * ISO-8859-1 and undici's `Headers.set` throws on anything above U+00FF —
 * which, if it happened after the upstream call, would turn a paid request
 * into an unrecorded 500.
 */
function headerSafe(value: string, max = 400): string {
	return value.replace(/[^\x20-\x7e]/g, "?").slice(0, max);
}

/**
 * Pass an OpenAI-compatible SSE stream through byte-for-byte while watching
 * for a `usage` object in the events (providers emit it on the final chunk
 * when the caller set `stream_options.include_usage`). Resolves with the last
 * usage seen, or null when the stream never carried one — on every terminal
 * path, including the client cancelling or the upstream erroring.
 */
function observeOpenAIStreamUsage(
	upstream: ReadableStream<Uint8Array>,
	options: { dropUsageChunk?: boolean } = {},
): {
	stream: ReadableStream<Uint8Array>;
	usage: Promise<unknown | null>;
} {
	if (options.dropUsageChunk) return relayDroppingUsageChunk(upstream);
	const decoder = new TextDecoder();
	let buffer = "";
	let lastUsage: unknown | null = null;
	let resolve!: (value: unknown | null) => void;
	const usage = new Promise<unknown | null>((r) => {
		resolve = r;
	});
	const scan = (flushAll: boolean): void => {
		const parts = buffer.split(/\r?\n\r?\n/);
		buffer = flushAll ? "" : (parts.pop() ?? "");
		// Never let a stream without blank-line separators grow the buffer unbounded.
		if (buffer.length > 65_536) buffer = buffer.slice(-65_536);
		for (const part of parts) {
			for (const line of part.split(/\r?\n/)) {
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (!data || data === "[DONE]") continue;
				try {
					const evt = JSON.parse(data) as { usage?: unknown };
					if (evt && typeof evt === "object" && evt.usage && typeof evt.usage === "object") lastUsage = evt.usage;
				} catch {
					// partial / non-JSON line — ignore
				}
			}
		}
	};
	const stream = upstream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				controller.enqueue(chunk);
				buffer += decoder.decode(chunk, { stream: true });
				scan(false);
			},
			flush() {
				buffer += decoder.decode();
				scan(true);
				resolve(lastUsage);
			},
			cancel() {
				resolve(lastUsage);
			},
		}),
	);
	return { stream, usage };
}

/**
 * The stream relay for a request kosha asked usage for on the caller's
 * behalf: re-frames the SSE stream event by event, records the usage, and
 * drops the usage-only chunk (`choices: []` plus `usage`) the caller didn't
 * ask for. Every other event passes through byte for byte.
 */
function relayDroppingUsageChunk(upstream: ReadableStream<Uint8Array>): {
	stream: ReadableStream<Uint8Array>;
	usage: Promise<unknown | null>;
} {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = "";
	let lastUsage: unknown | null = null;
	let resolve!: (value: unknown | null) => void;
	const usage = new Promise<unknown | null>((r) => {
		resolve = r;
	});
	const keep = (event: string): boolean => {
		for (const line of event.split(/\r?\n/)) {
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (!data || data === "[DONE]") continue;
			try {
				const evt = JSON.parse(data) as { usage?: unknown; choices?: unknown };
				if (evt && typeof evt === "object" && evt.usage && typeof evt.usage === "object") {
					lastUsage = evt.usage;
					if (Array.isArray(evt.choices) && evt.choices.length === 0) return false;
				}
			} catch {
				// partial / non-JSON line — pass it through
			}
		}
		return true;
	};
	const emit = (controller: TransformStreamDefaultController<Uint8Array>, flushAll: boolean): void => {
		const separator = /\r?\n\r?\n/g;
		let start = 0;
		for (let match = separator.exec(buffer); match; match = separator.exec(buffer)) {
			const end = match.index + match[0].length;
			const event = buffer.slice(start, end);
			if (keep(event)) controller.enqueue(encoder.encode(event));
			start = end;
		}
		buffer = buffer.slice(start);
		if (flushAll && buffer) {
			if (keep(buffer)) controller.enqueue(encoder.encode(buffer));
			buffer = "";
		}
		// An event bigger than this has no business in a chat stream: pass it on.
		if (buffer.length > 1_048_576) {
			controller.enqueue(encoder.encode(buffer));
			buffer = "";
		}
	};
	const stream = upstream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				buffer += decoder.decode(chunk, { stream: true });
				emit(controller, false);
			},
			flush(controller) {
				buffer += decoder.decode();
				emit(controller, true);
				resolve(lastUsage);
			},
			cancel() {
				resolve(lastUsage);
			},
		}),
	);
	return { stream, usage };
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

const STREAM_IDLE_TIMEOUT_MS = 120_000;
const RESOLVER_CACHE_TTL_MS = 60_000;

const activeLedgerWrites = new Set<Promise<void>>();

function trackLedgerWrite(promise: Promise<void>): Promise<void> {
	activeLedgerWrites.add(promise);
	return promise.finally(() => {
		activeLedgerWrites.delete(promise);
	});
}

/** Await every in-flight proxy ledger row/adjustment before process exit. */
export async function drainPendingLedgerWrites(): Promise<void> {
	while (activeLedgerWrites.size > 0) {
		await Promise.allSettled(Array.from(activeLedgerWrites));
	}
}

/** Cancel a slow upstream SSE stream if no chunk arrives inside `idleMs`. */
function withStreamIdleTimeout(
	stream: ReadableStream<Uint8Array>,
	idleMs = STREAM_IDLE_TIMEOUT_MS,
): ReadableStream<Uint8Array> {
	const reader = stream.getReader();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const chunk = await Promise.race([
					reader.read(),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => {
							void reader.cancel("stream idle timeout").catch(() => {});
							reject(new Error(`upstream SSE idle timeout after ${idleMs}ms`));
						}, idleMs);
					}),
				]);
				if (chunk.done) controller.close();
				else controller.enqueue(chunk.value);
			} catch (err) {
				controller.error(err);
			} finally {
				if (timer) clearTimeout(timer);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}

export function registerProxyRoutes(app: Hono, registry: ModelRegistry, shutdownSignal?: AbortSignal): void {
	// Providers that answered 400 to stream_options.include_usage.
	const streamUsageRefused = new Set<string>();
	// Spend rows that didn't reach the ledger. Budgets are enforced against
	// the ledger, so while any are held, budgeted requests are refused, like a
	// failed read. Each budgeted request first writes the held rows again, in
	// order, to their real partition files; only when all of them land does it
	// go ahead. A probe file beside the ledger can't prove that (a read-only
	// partition in a writable directory passes it), and the lost spend would
	// never be counted.
	const unwrittenRows: LedgerEntry[] = [];
	let replaying: Promise<boolean> | null = null;
	const writeLedgerRow = (entry: LedgerEntry): Promise<void> =>
		trackLedgerWrite(
			appendLedgerEntry(entry).catch((err: unknown) => {
				unwrittenRows.push(entry);
				console.error("kosha: ledger write failed:", err instanceof Error ? err.message : String(err));
			}),
		);
	let cachedResolver: Awaited<ReturnType<typeof getRegistryCredentialResolver>> | null = null;
	let cachedResolverAt = 0;
	const resolveCredentials = async () => {
		const now = Date.now();
		if (cachedResolver && now - cachedResolverAt < RESOLVER_CACHE_TTL_MS) return cachedResolver;
		cachedResolver = await getRegistryCredentialResolver();
		cachedResolverAt = now;
		return cachedResolver;
	};
	let budgetAdmissionTail: Promise<void> = Promise.resolve();
	const runWithBudgetLock = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = budgetAdmissionTail.then(fn, fn);
		budgetAdmissionTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};
	const ledgerCaughtUp = (): Promise<boolean> => {
		if (unwrittenRows.length === 0) return Promise.resolve(true);
		// One replay at a time, so concurrent requests don't write a row twice.
		replaying ??= (async () => {
			try {
				while (unwrittenRows.length > 0) {
					await appendLedgerEntry(unwrittenRows[0]);
					unwrittenRows.shift();
				}
				return true;
			} catch {
				return false;
			} finally {
				replaying = null;
			}
		})();
		return replaying;
	};
	// Estimates of requests cleared to go upstream whose ledger rows haven't
	// landed yet. The budget check counts them, so concurrent requests can't
	// all pass against the same committed spend. In-process only: two proxy
	// processes sharing one ledger can still overshoot by their in-flight work.
	let reservedUsd = 0;
	const reservedByTenant = new Map<string, number>();
	const reserve = (usd: number, tenant: string | null): (() => void) => {
		reservedUsd += usd;
		if (tenant) reservedByTenant.set(tenant, (reservedByTenant.get(tenant) ?? 0) + usd);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const remainingGlobal = reservedUsd - usd;
			reservedUsd = remainingGlobal > 1e-12 ? remainingGlobal : 0;
			if (!tenant) return;
			const left = (reservedByTenant.get(tenant) ?? 0) - usd;
			if (left > 1e-12) reservedByTenant.set(tenant, left);
			else reservedByTenant.delete(tenant);
		};
	};
	const reserveWithBudgetCheck = async (
		ctx: Context,
		hold: SpendHold,
		routeEstimate: number,
		budget: number | null,
		tenantBudget: number | null,
		tenant: string | null,
	): Promise<{ overCap?: "global" | "tenant"; errorResponse?: Response }> => {
		if (budget === null && tenantBudget === null) {
			hold.release = reserve(routeEstimate, tenant);
			return {};
		}
		return runWithBudgetLock(async () => {
			if (!(await ledgerCaughtUp())) {
				return {
					errorResponse: ctx.json(
						{
							error: "budget enforcement unavailable — spend could not be written to the ledger",
							budgetUsd: budget ?? tenantBudget,
						},
						503,
					),
				};
			}
			let spentNow = 0;
			let tenantSpentNow = 0;
			try {
				const now = Date.now();
				if (budget !== null) spentNow = await readSpendForMonth(now);
				if (tenantBudget !== null) tenantSpentNow = await readSpendForMonth(now, tenant);
			} catch (err) {
				console.error("kosha: ledger read failed:", err instanceof Error ? err.message : String(err));
				return {
					errorResponse: ctx.json(
						{
							error: "budget enforcement unavailable — ledger could not be read",
							budgetUsd: budget ?? tenantBudget,
						},
						503,
					),
				};
			}
			const tenantReserved = tenant ? (reservedByTenant.get(tenant) ?? 0) : 0;
			const overGlobal = budget !== null && spentNow + reservedUsd + routeEstimate > budget;
			const overTenant = tenantBudget !== null && tenantSpentNow + tenantReserved + routeEstimate > tenantBudget;
			if (overGlobal || overTenant) {
				return { overCap: overGlobal ? ("global" as const) : ("tenant" as const) };
			}
			hold.release = reserve(routeEstimate, tenant);
			return {};
		});
	};
	const recordTerminalOutcome = (
		provider: string,
		status: number,
		latencyMs: number,
		ok: boolean,
		planRefusedSharedKey = false,
	): void => {
		if (ok) {
			registry.recordProxyOutcome(provider, { ok: true, status, latencyMs });
			bumpProxyMetric(provider, true, latencyMs);
			return;
		}
		if (status >= 500 || status === 429 || ((status === 401 || status === 403) && !planRefusedSharedKey)) {
			const errorType = status === 429 ? "throttled" : status >= 500 ? "transport" : "auth_error";
			registry.recordProxyOutcome(provider, { ok: false, status, latencyMs, errorType });
			bumpProxyMetric(provider, false, latencyMs);
		}
	};

	// OpenAI-compatible model list — returns all models the proxy can forward.
	// Required for SDK compatibility: OpenAI clients call this before chat requests.
	app.get("/proxy/v1/models", (ctx) => {
		const models = registry.models({ mode: "chat" }).filter(isForwardable);
		return ctx.json({
			object: "list",
			data: models.map((m) => ({
				id: m.id,
				object: "model",
				created: Math.floor((m.discoveredAt ?? Date.now()) / 1000),
				owned_by: m.originProvider ?? m.provider,
			})),
		});
	});

	const handleChat = async (ctx: Context, hold: SpendHold): Promise<Response> => {
		// ── Parse request ──────────────────────────────────────────────
		let body: Record<string, unknown>;
		try {
			const parsed: unknown = await ctx.req.json();
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return ctx.json({ error: "request body must be a JSON object" }, 400);
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return ctx.json({ error: "request body must be valid JSON" }, 400);
		}

		const requested = typeof body.model === "string" ? body.model : undefined;
		if (!requested) {
			return ctx.json({ error: "missing required field: model" }, 400);
		}
		if (requested.length > MAX_MODEL_FIELD_LENGTH) {
			return ctx.json({ error: `model must be at most ${MAX_MODEL_FIELD_LENGTH} characters` }, 400);
		}

		// ── Resolve candidate routes (failover order) ──────────────────
		const candidates = resolveProxyCandidates(registry, requested);
		if (candidates.length === 0) {
			// Distinguish "found but not proxiable" (422) from "not found" (404).
			const primary = registry.model(requested);
			if (primary && !isForwardable(primary)) {
				const descriptor = getProviderDescriptor(primary.provider);
				const error = isRetired(primary)
					? `model '${primary.id}' on '${primary.provider}' is retired and no longer served`
					: `provider '${primary.provider}' uses '${descriptor?.transport ?? "unknown"}' transport — proxy not yet supported`;
				return ctx.json(
					{
						error,
						resolvedModel: primary.id,
						resolvedProvider: primary.provider,
					},
					422,
				);
			}
			return ctx.json({ error: `no model found for '${requested}'` }, 404);
		}

		// `requested` is caller-controlled. Reduce it to printable ASCII and
		// bound the length before reflecting it into a response header: the
		// Headers API throws on CR/LF and on any non-Latin-1 character, which
		// would turn a malformed model string into an unhandled 500.
		const safeRequested = headerSafe(requested, 200);

		// Optional per-tenant tag, drawn from a kosha-tenant-<name> bearer token.
		// We don't trust the value as authentication — it just buckets ledger
		// rows and per-tenant budgets. The proxy still resolves real upstream
		// credentials from env / CLI files as usual.
		const taggedTenant = parseTenantTag(ctx.req.header("authorization"), ctx.req.header("x-kosha-tenant"));

		// ── Budget gate ────────────────────────────────────────────────
		// When a budget is configured we MUST fail closed: if the ledger is
		// unreadable (permissions, FS error, partial mount) we cannot prove the
		// caller is under budget, so we refuse. Treating the read failure as
		// $0 spent would let an attacker bypass the cap by corrupting the
		// ledger file.
		// The global cap is always checked against TOTAL spend — never a
		// tenant's slice — so a caller cannot escape it by inventing a fresh
		// tenant tag per request. A per-tenant cap is an additional gate.
		let budget: number | null;
		let tenantBudget: number | null;
		try {
			budget = readMonthlyBudgetUsd();
			tenantBudget = readTenantBudgetUsd();
		} catch (err) {
			// A budget kosha can't read is not "no budget": refuse until it's fixed.
			const message = err instanceof BudgetConfigError ? err.message : "budget could not be read";
			console.error(`kosha: ${message}`);
			return ctx.json({ error: `budget enforcement unavailable — ${message}` }, 503);
		}
		// Leaving the tenant tag off must not skip a tenant cap: untagged
		// requests share one bucket.
		const tenant = taggedTenant ?? (tenantBudget !== null ? UNTAGGED_TENANT : null);
		let spent = 0;
		let tenantSpent = 0;
		if (budget !== null || tenantBudget !== null) {
			if (!(await ledgerCaughtUp())) {
				return ctx.json(
					{
						error: "budget enforcement unavailable — spend could not be written to the ledger",
						budgetUsd: budget ?? tenantBudget,
					},
					503,
				);
			}
			try {
				if (budget !== null) spent = await readSpendForMonth(Date.now());
				if (tenantBudget !== null) tenantSpent = await readSpendForMonth(Date.now(), tenant);
			} catch (err) {
				// The reason (e.g. an EACCES with the ledger's home-directory
				// path) goes to the operator's log, not to the caller.
				console.error("kosha: ledger read failed:", err instanceof Error ? err.message : String(err));
				return ctx.json(
					{
						error: "budget enforcement unavailable — ledger could not be read",
						budgetUsd: budget ?? tenantBudget,
					},
					503,
				);
			}
			// A $0 budget refuses paid routes one by one below, so free ones
			// (local runtimes, plans you hold) still run; any other reached cap
			// stops everything here.
			if (budget !== null && spent >= budget && (budget > 0 || spent > 0)) {
				return ctx.json({ error: "monthly budget exceeded", spentUsd: spent, budgetUsd: budget }, 429, {
					"x-kosha-budget-remaining-usd": Math.max(0, budget - spent).toFixed(4),
					"x-kosha-budget-usd": budget.toFixed(2),
				});
			}
			if (tenantBudget !== null && tenantSpent >= tenantBudget && (tenantBudget > 0 || tenantSpent > 0)) {
				return ctx.json(
					{ error: "tenant monthly budget exceeded", tenant, spentUsd: tenantSpent, budgetUsd: tenantBudget },
					429,
					{
						"x-kosha-budget-remaining-usd": Math.max(0, tenantBudget - tenantSpent).toFixed(4),
						"x-kosha-budget-usd": tenantBudget.toFixed(2),
					},
				);
			}
		}

		// Use the full 5-tier CredentialResolver (CLI files, ADC, OAuth, env vars)
		// cached per proxy instance with a short TTL.
		const resolver = await resolveCredentials();

		// ── Forward, failing over on transport / 5xx errors ────────────
		// We try ranked candidates in order, bounding the number of actual
		// upstream fetches so a wave of dead providers can't stall the caller.
		// A 4xx is the caller's own fault (bad request, bad key) and is returned
		// as-is; a 5xx or network error rolls over to the next candidate.
		const MAX_FETCHES = 3;
		// Hard ceiling on a single upstream call so a hung provider can't stall
		// the caller or hold a connection open past shutdown.
		const UPSTREAM_TIMEOUT_MS = 30_000;
		const attemptChain: string[] = [];
		const failedProviders = new Set<string>();
		let fetchAttempts = 0;
		let lastNoCred: { provider: string; envHint: string | undefined } | null = null;
		let sawCredentialedRoute = false;
		let lastUnsupportedWire: string | null = null;
		let skippedUnpriced = false;
		let sharedKeyPlanHint: { provider: string; envVar?: string } | null = null;
		let overBudgetCap: "global" | "tenant" | null = null;
		const wantsStream = body.stream === true;
		const includeUsage =
			wantsStream && (body.stream_options as { include_usage?: unknown } | undefined)?.include_usage === true;

		for (let candidateIdx = 0; candidateIdx < candidates.length; candidateIdx++) {
			const model = candidates[candidateIdx];
			if (failedProviders.has(model.provider)) continue;
			const hasMoreCandidates = candidates.slice(candidateIdx + 1).some((c) => !failedProviders.has(c.provider));
			// Release any prior candidate's budget hold immediately on failover so a
			// subsequent unpriced/over-budget candidate cannot carry a stale hold.
			hold.release?.();
			hold.release = null;
			// A key in config outranks env vars, exactly as it does for discovery.
			const configuredKey = registry.configuredApiKey(model.provider);
			const credential = resolver
				? await resolver.resolve(model.provider, configuredKey)
				: fallbackRegistryCredential(model.provider, configuredKey);
			const descriptor = getProviderDescriptor(model.provider);
			// A key from a shared env var (one vendor's regions and plans read the
			// same one) belongs only to the providers that accepted it at
			// discovery. Sending it, and the prompt, to a sibling region that
			// never accepted it leaks both across a data-residency line.
			if (credential.shared && registry.provider(model.provider)?.authenticated !== true) {
				attemptChain.push(`${model.provider}:unverified-shared-key`);
				continue;
			}
			// A Claude subscription OAuth token is for Claude's own apps, not for
			// a proxy to spend: it is not an API key and isn't forwarded.
			const bearerToken = credential.apiKey ?? (credential.source === "oauth" ? undefined : credential.accessToken);
			if (descriptor && providerExecutionCredentialRequired(descriptor) && !bearerToken) {
				const envHint = descriptor.credentialEnvVars.length
					? descriptor.credentialEnvVars.join(" or ")
					: descriptor.primaryCredentialEnvVar;
				lastNoCred = { provider: model.provider, envHint };
				pushNoCredentialOnce(attemptChain, model.provider);
				continue; // can't call this provider — try the next route
			}
			sawCredentialedRoute = true;
			if (fetchAttempts >= MAX_FETCHES) break;

			const upstreamUrl = buildUpstreamUrl(model, registry);
			// The proxy never forwards to a host outside the in-process catalog
			// allowlist. The registry's `provider.baseUrl` is loaded from disk
			// cache (or could come from a user config file), so a poisoned
			// value must NOT redirect a request to an attacker-chosen host —
			// this is the SSRF / `js/request-forgery` guard.
			const safeUrl = safeUpstreamUrl(upstreamUrl, descriptor?.isLocal === true);
			if (!safeUrl) {
				attemptChain.push(`${model.provider}:untrusted-host`);
				continue;
			}
			// With no price kosha writes no ledger row, so a budget would never
			// see this spend. Local runtimes cost nothing and stay allowed.
			// A remote $0/$0 price counts as no price: the catalogs are the only
			// source for it, and a poisoned $0 would otherwise win kosha:cheapest
			// and land in the ledger as free.
			// A subscription plan's model has no price either, but the plan is
			// already paid: the request adds $0, so it passes and, like any
			// route without a price, writes no ledger row.
			// A shared key on a subscription plan host may be a pay-as-you-go key,
			// so only exclusive plan credentials bypass budget checks and ledger writes.
			const effectivePlanBilled = isEffectivePlanBilled(registry, model, credential);
			if (
				(budget !== null || tenantBudget !== null) &&
				descriptor?.isLocal !== true &&
				!effectivePlanBilled &&
				(!estimateRequestCost(model, body) || isUnverifiedZeroPrice(model))
			) {
				if (isPlanBilled(model) && credential.shared === true) {
					attemptChain.push(`${model.provider}:shared-key-unpriced`);
					sharedKeyPlanHint ??= { provider: model.provider, envVar: descriptor?.primaryCredentialEnvVar };
				} else {
					attemptChain.push(`${model.provider}:unpriced`);
				}
				skippedUnpriced = true;
				continue;
			}
			// The gate above only knows the cap isn't reached yet. A request
			// whose own estimate would cross it is refused here, per route, so a
			// cheaper route can still take it.
			const estimateBody = bodyForBudgetEstimate(body);
			const routeEstimate = effectivePlanBilled ? 0 : (estimateRequestCost(model, estimateBody)?.estimatedUsd ?? 0);
			const gateRes = await reserveWithBudgetCheck(ctx, hold, routeEstimate, budget, tenantBudget, tenant);
			if (gateRes.errorResponse) return gateRes.errorResponse;
			if (gateRes.overCap) {
				attemptChain.push(`${model.provider}:over-budget`);
				overBudgetCap ??= gateRes.overCap;
				continue;
			}
			const usesAnthropicWire = model.provider === "anthropic" || descriptor?.wire === "anthropic";
			const upstreamHeaders: Record<string, string> = { "content-type": "application/json" };
			let upstreamBody: string;
			let upstreamUrlString: string;
			let wireNotes: string[] = [];
			// Without include_usage an OpenAI stream carries no usage, and the
			// ledger would keep a guess (512 output tokens by default). Ask for
			// it; the usage-only chunk is dropped again if the caller didn't.
			const injectUsage = !usesAnthropicWire && wantsStream && !includeUsage && !streamUsageRefused.has(model.provider);
			let plainBody: string | null = null;
			if (usesAnthropicWire) {
				// Anthropic /v1/messages: auth via x-api-key + anthropic-version,
				// body translated from OpenAI chat-completions on the way in,
				// response (JSON or SSE) translated back on the way out. The
				// translator is fail-safe: content it cannot carry throws
				// UnsupportedWireContentError rather than being silently mangled;
				// we then fail over to a native-OpenAI route for the same model
				// (OpenRouter, etc.) and only 422 if none exists.
				upstreamHeaders["x-api-key"] = bearerToken ?? "";
				upstreamHeaders["anthropic-version"] = "2023-06-01";
				let translation: WireTranslation;
				try {
					translation = translateOpenAIToAnthropicWithNotes({ ...coerceOpenAIChatRequest(body), model: model.id });
				} catch (err) {
					if (err instanceof UnsupportedWireContentError) {
						attemptChain.push(`${model.provider}:unsupported-wire-content`);
						lastUnsupportedWire = err.message;
						continue;
					}
					throw err;
				}
				wireNotes = translation.notes;
				if (model.maxOutputTokens > 0 && translation.request.max_tokens > model.maxOutputTokens) {
					wireNotes.push(
						`clamped max_tokens ${translation.request.max_tokens} to ${model.maxOutputTokens}: model output cap`,
					);
					translation.request.max_tokens = model.maxOutputTokens;
				}
				upstreamBody = JSON.stringify(translation.request);
				// Rebuild the URL via the WHATWG URL API rather than a string
				// `replace`, so the pathname swap can't be tripped by a fragment
				// or query-string that happens to contain `/chat/completions`.
				// `safeUrl` is already allowlist-validated, so reusing its
				// origin keeps the SSRF guarantee intact.
				const anthropicUrl = new URL(safeUrl.toString());
				anthropicUrl.pathname = descriptor?.anthropicMessagesPath ?? "/v1/messages";
				upstreamUrlString = anthropicUrl.toString();
			} else {
				if (bearerToken) upstreamHeaders.authorization = `Bearer ${bearerToken}`;
				upstreamBody = JSON.stringify({ ...body, model: model.id });
				if (injectUsage) {
					plainBody = upstreamBody;
					const callerOptions =
						body.stream_options && typeof body.stream_options === "object" ? (body.stream_options as object) : {};
					upstreamBody = JSON.stringify({
						...body,
						model: model.id,
						stream_options: { ...callerOptions, include_usage: true },
					});
				}
				upstreamUrlString = safeUrl.toString();
			}
			fetchAttempts += 1;

			const attemptStart = Date.now();
			// Bound the upstream call so a hung provider can't stall the caller,
			// and abort in-flight requests when kosha is shutting down so we
			// drain instead of dropping streams mid-flight. The timer covers
			// headers and non-streaming bodies only: a streamed body legitimately
			// runs for minutes on 128K-output models, so once we start relaying
			// a stream the timer is released and only the shutdown signal (and
			// the client hanging up) can end it.
			const upstreamAbort = new AbortController();
			const upstreamTimer = setTimeout(
				() =>
					upstreamAbort.abort(
						new DOMException(`upstream did not respond within ${UPSTREAM_TIMEOUT_MS}ms`, "TimeoutError"),
					),
				UPSTREAM_TIMEOUT_MS,
			);
			const releaseTimer = (): void => clearTimeout(upstreamTimer);
			let upstream: Response;
			try {
				const signals = [upstreamAbort.signal];
				if (shutdownSignal) signals.push(shutdownSignal);
				if (ctx.req.raw?.signal) signals.push(ctx.req.raw.signal);
				const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
				upstream = await fetch(upstreamUrlString, {
					method: "POST",
					headers: upstreamHeaders,
					body: upstreamBody,
					signal,
					redirect: "error",
				});
				// A 400 here may be the provider refusing stream_options rather
				// than the caller's request: retry once as the caller sent it. Only
				// when that retry gets past the 400 was it the option, so only then
				// stop asking this provider; a bad request (any caller can send
				// one) used to turn off usage reconciliation until restart.
				if (plainBody !== null && upstream.status === 400) {
					await upstream.body?.cancel().catch(() => {});
					upstream = await fetch(upstreamUrlString, {
						method: "POST",
						headers: upstreamHeaders,
						body: plainBody,
						signal,
						redirect: "error",
					});
					if (upstream.status !== 400) streamUsageRefused.add(model.provider);
					plainBody = null;
				}
			} catch (err) {
				releaseTimer();
				if (ctx.req.raw?.signal?.aborted || shutdownSignal?.aborted) {
					return new Response(JSON.stringify({ error: "request aborted", attemptChain }), {
						status: 499,
						headers: { "content-type": "application/json" },
					});
				}
				attemptChain.push(`${model.provider}:error`);
				const errLatency = Date.now() - attemptStart;
				const errorType = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "transport";
				registry.recordProxyOutcome(model.provider, { ok: false, latencyMs: errLatency, errorType });
				bumpProxyMetric(model.provider, false, errLatency);
				failedProviders.add(model.provider);
				if (fetchAttempts < MAX_FETCHES) continue; // fail over
				const message = redactRequestSecrets(err instanceof Error ? err.message : String(err), [bearerToken]);
				return ctx.json(
					{ error: `upstream unreachable: ${message}`, resolvedProvider: model.provider, attemptChain },
					502,
				);
			}

			// Retryable failures roll over when another candidate exists and our
			// fetch budget isn't exhausted: 5xx server errors, 429 rate limits, and
			// shared-key or fallback-eligible 401/403 auth failures.
			const planRefusedSharedKey =
				(isPlanBilled(model) || descriptor?.subscriptionPlan === true) &&
				credential.shared === true &&
				(upstream.status === 401 || upstream.status === 403);
			const retryableAuthFailure = hasMoreCandidates && (upstream.status === 401 || upstream.status === 403);
			const retryableThrottle = hasMoreCandidates && upstream.status === 429;
			if (
				hasMoreCandidates &&
				(upstream.status >= 500 || planRefusedSharedKey || retryableAuthFailure || retryableThrottle) &&
				fetchAttempts < MAX_FETCHES
			) {
				releaseTimer();
				attemptChain.push(`${model.provider}:${upstream.status}`);
				await upstream.body?.cancel().catch(() => {});
				failedProviders.add(model.provider);
				// A refused shared plan key says nothing about the provider's health.
				if (!planRefusedSharedKey) {
					const errorType =
						upstream.status === 429
							? "throttled"
							: upstream.status === 401 || upstream.status === 403
								? "auth_error"
								: "transport";
					registry.recordProxyOutcome(model.provider, {
						ok: false,
						status: upstream.status,
						latencyMs: Date.now() - attemptStart,
						errorType,
					});
					bumpProxyMetric(model.provider, false, Date.now() - attemptStart);
				}
				continue;
			}

			attemptChain.push(`${model.provider}:${upstream.status}`);
			// Feed the real inference outcome into the health tracker so
			// kosha:reliable/fastest/balanced rank on actual proxy traffic, not
			// just discovery-ping latency. Caller-side 400/404/422 leave health
			// unchanged, while 5xx, 429, and non-shared 401/403 count as failures.
			const attemptLatencyMs = Date.now() - attemptStart;
			recordTerminalOutcome(model.provider, upstream.status, attemptLatencyMs, upstream.ok, planRefusedSharedKey);

			// Pre-flight cost estimate: (input tokens × inputRate + expected
			// output × outputRate), reflected on the response so the caller can
			// audit before paying. When the upstream returns a usage block we
			// also reconcile the actual cost and record both on the ledger.
			// A plan-billed route has no estimate: nothing is charged per token.
			const estimate = effectivePlanBilled ? null : estimateRequestCost(model, body);
			// Catalog ids come from provider APIs and public catalogs; the scan
			// allows newlines and non-Latin-1 text, either of which makes
			// Headers throw after the upstream has already been paid.
			const responseHeaders = new Headers({
				"x-kosha-model": headerSafe(model.id, 200),
				"x-kosha-provider": headerSafe(model.provider, 100),
				"x-kosha-requested": safeRequested,
				"x-kosha-attempt-chain": headerSafe(attemptChain.join(",")),
			});
			if (wireNotes.length > 0) responseHeaders.set("x-kosha-wire-notes", headerSafe(wireNotes.join("; ")));
			if (estimate) responseHeaders.set("x-kosha-estimated-cost-usd", estimate.estimatedUsd.toFixed(6));

			const upstreamStatus = upstream.status;
			const upstreamOk = upstream.ok;
			const requestId = randomUUID();
			// Capture one timestamp so request and async stream adjustment rows
			// always land in the same calendar-month partition.
			const requestTs = Date.now();
			// Only charge the ledger on a successful upstream response. A 4xx
			// is the caller's fault (malformed request, bad key) and costs
			// nothing upstream — charging it would let malformed traffic
			// exhaust a tenant's monthly budget. Append failures are
			// observability losses, never a reason to fail the request.
			//
			// The request row is written the moment we know the upstream said
			// yes — before any body is read or relayed — so a client that
			// disconnects mid-stream, a stream that errors, or a later header
			// failure can never leave a paid request unrecorded. Streaming
			// responses learn their real usage only at the end; that lands as a
			// separate `adjustment` row carrying the delta.
			const recordSpend = (actual: ActualUsageCost | null): void => {
				if (!estimate || !upstreamOk) return;
				hold.write = writeLedgerRow({
					ts: requestTs,
					provider: model.provider,
					modelId: model.id,
					requested: safeRequested,
					tenant,
					estimatedUsd: estimate.estimatedUsd,
					estimatedInputTokens: estimate.inputTokens,
					estimatedOutputTokens: estimate.expectedOutputTokens,
					upstreamStatus,
					kind: "request",
					requestId,
					...(actual
						? {
								actualUsd: actual.usd,
								actualInputTokens: actual.inputTokens,
								actualOutputTokens: actual.outputTokens,
								cacheReadTokens: actual.cacheReadTokens,
								cacheWriteTokens: actual.cacheWriteTokens,
								usageSource: "upstream" as const,
							}
						: { usageSource: "estimate" as const }),
				});
			};
			const recordAdjustment = (actual: ActualUsageCost | null): void => {
				if (!estimate || !upstreamOk || !actual) return;
				void writeLedgerRow({
					ts: requestTs,
					provider: model.provider,
					modelId: model.id,
					requested: safeRequested,
					tenant,
					estimatedUsd: 0,
					estimatedInputTokens: 0,
					estimatedOutputTokens: 0,
					upstreamStatus,
					kind: "adjustment",
					requestId,
					adjustmentUsd: actual.usd - estimate.estimatedUsd,
					adjustmentInputTokens: actual.inputTokens - estimate.inputTokens,
					adjustmentOutputTokens: actual.outputTokens - estimate.expectedOutputTokens,
					actualUsd: actual.usd,
					actualInputTokens: actual.inputTokens,
					actualOutputTokens: actual.outputTokens,
					cacheReadTokens: actual.cacheReadTokens,
					cacheWriteTokens: actual.cacheWriteTokens,
					usageSource: "upstream",
				});
			};
			const reflectActual = (actual: ActualUsageCost | null): void => {
				if (actual) {
					responseHeaders.set("x-kosha-actual-cost-usd", actual.usd.toFixed(6));
					responseHeaders.set("x-kosha-usage-source", "upstream");
				} else {
					responseHeaders.set("x-kosha-usage-source", "estimate");
				}
			};

			if (usesAnthropicWire) {
				// Error bodies are re-shaped into the OpenAI error envelope
				// ({ error: { message, type, code } }) so a client using the
				// OpenAI SDK reads a structured error instead of an Anthropic
				// blob it can't parse. Anthropic returns JSON errors even for
				// stream requests, so this branch runs before the SSE one.
				responseHeaders.set("content-type", "application/json");
				if (!upstream.ok) {
					let raw: unknown;
					try {
						raw = await upstream.json();
					} catch {
						raw = null;
					}
					releaseTimer();
					const aErr = extractAnthropicError(raw);
					return new Response(
						JSON.stringify({
							error: {
								...aErr,
								type: redactRequestSecrets(aErr.type, [bearerToken]),
								message: redactRequestSecrets(aErr.message, [bearerToken]),
								code: String(upstream.status),
							},
						}),
						{
							status: upstream.status,
							headers: responseHeaders,
						},
					);
				}
				if (wantsStream) {
					if (!upstream.body) {
						releaseTimer();
						recordSpend(null);
						return new Response(
							JSON.stringify({
								error: { message: "anthropic upstream returned no stream body", type: "upstream_error" },
							}),
							{ status: 502, headers: responseHeaders },
						);
					}
					// Estimate now; reconcile when (if) the stream reports usage.
					recordSpend(null);
					const { stream, usage } = translateAnthropicStreamToOpenAI(upstream.body, model.id, {
						includeUsage,
						requestSecrets: [bearerToken],
					});
					void trackLedgerWrite(
						usage.then((u) => recordAdjustment(actualCostFromUsage(model, u, "anthropic"))).catch(() => {}),
					);
					releaseTimer();
					responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
					responseHeaders.set("cache-control", "no-cache");
					return new Response(withStreamIdleTimeout(stream), { status: 200, headers: responseHeaders });
				}
				let raw: unknown;
				try {
					raw = await upstream.json();
				} catch {
					releaseTimer();
					recordSpend(null);
					return new Response(
						JSON.stringify({
							error: { message: "anthropic upstream returned unparseable JSON", type: "upstream_error" },
						}),
						{ status: 502, headers: responseHeaders },
					);
				}
				releaseTimer();
				const anthropicResponse = raw as AnthropicMessagesResponse;
				const actual = actualCostFromUsage(model, anthropicResponse.usage, "anthropic");
				reflectActual(actual);
				recordSpend(actual);
				const translated = translateAnthropicToOpenAI(anthropicResponse, model.id);
				return new Response(JSON.stringify(translated), { status: upstream.status, headers: responseHeaders });
			}

			// ── Native OpenAI-compatible passthrough ───────────────────────
			const contentType = upstream.headers.get("content-type") ?? "";
			if (contentType) responseHeaders.set("content-type", headerSafe(contentType, 200));
			if (!upstream.ok) {
				releaseTimer();
				const errText = await upstream.text().catch(() => "");
				return new Response(redactRequestSecrets(errText, [bearerToken]), { status: upstream.status, headers: responseHeaders });
			}
			if (!upstream.body) {
				releaseTimer();
				recordSpend(null);
				return new Response(null, { status: upstream.status, headers: responseHeaders });
			}
			if (contentType.includes("text/event-stream")) {
				// Bytes pass through untouched; we only watch for a trailing
				// usage chunk (present when the caller asked for include_usage).
				// Estimate now; reconcile when the stream ends with usage.
				recordSpend(null);
				const { stream, usage } = observeOpenAIStreamUsage(upstream.body, { dropUsageChunk: plainBody !== null });
				void trackLedgerWrite(
					usage.then((u) => recordAdjustment(actualCostFromUsage(model, u, "openai"))).catch(() => {}),
				);
				releaseTimer();
				return new Response(withStreamIdleTimeout(stream), { status: upstream.status, headers: responseHeaders });
			}
			if (contentType.includes("application/json")) {
				let text: string;
				try {
					text = await upstream.text();
				} catch (err) {
					releaseTimer();
					recordSpend(null);
					const message = redactRequestSecrets(err instanceof Error ? err.message : String(err), [bearerToken]);
					return ctx.json(
						{ error: `upstream body could not be read: ${message}`, resolvedProvider: model.provider, attemptChain },
						502,
					);
				}
				releaseTimer();
				let usageRaw: unknown = null;
				try {
					usageRaw = (JSON.parse(text) as { usage?: unknown }).usage ?? null;
				} catch {
					// Not JSON after all — forward as-is with the estimate only.
				}
				const actual = actualCostFromUsage(model, usageRaw, "openai");
				reflectActual(actual);
				recordSpend(actual);
				return new Response(text, { status: upstream.status, headers: responseHeaders });
			}
			releaseTimer();
			reflectActual(null);
			recordSpend(null);
			return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
		}

		// Exhausted candidates without a returnable response.
		if (!sawCredentialedRoute && lastNoCred) {
			return ctx.json(
				{
					error: `no credential found for '${lastNoCred.provider}'`,
					hint: lastNoCred.envHint ? `set ${lastNoCred.envHint}` : "configure credentials for this provider",
					resolvedProvider: lastNoCred.provider,
					attemptChain,
				},
				401,
			);
		}
		// 422 only when NO upstream was ever contacted: the translator skipped
		// every candidate. If a native route was actually tried and failed,
		// that failure (502) is the honest answer.
		if (lastUnsupportedWire && fetchAttempts === 0) {
			return ctx.json(
				{
					error: `request uses content the Anthropic wire translator cannot carry and no native OpenAI-compatible route was available: ${lastUnsupportedWire}`,
					attemptChain,
				},
				422,
			);
		}
		if (overBudgetCap !== null && fetchAttempts === 0) {
			// Report the cap that refused it, with the same headers as the other 429s.
			const tenantCap = overBudgetCap === "tenant";
			const capUsd = (tenantCap ? tenantBudget : budget) as number;
			const capSpent = tenantCap ? tenantSpent : spent;
			return ctx.json(
				{
					error: tenantCap
						? "this request would exceed the tenant monthly budget"
						: "this request would exceed the monthly budget",
					...(tenantCap ? { tenant } : {}),
					spentUsd: capSpent,
					budgetUsd: capUsd,
					attemptChain,
				},
				429,
				{
					"x-kosha-budget-remaining-usd": Math.max(0, capUsd - capSpent).toFixed(4),
					"x-kosha-budget-usd": capUsd.toFixed(2),
				},
			);
		}
		if (skippedUnpriced && fetchAttempts === 0) {
			const hint = sharedKeyPlanHint?.envVar
				? ` (set dedicated ${sharedKeyPlanHint.envVar} for '${sharedKeyPlanHint.provider}' so budget checks treat it as plan-billed)`
				: "";
			return ctx.json(
				{
					error: `no priced route for this model; with a spend budget set, kosha only forwards models it can charge to the ledger${hint}`,
					attemptChain,
				},
				422,
			);
		}
		return ctx.json({ error: "all upstream providers failed", attemptChain }, 502);
	};

	const withHold = async (
		ctx: Context,
		handler: (ctx: Context, hold: SpendHold) => Promise<Response>,
	): Promise<Response> => {
		const hold: SpendHold = { release: null, write: null };
		try {
			return await handler(ctx, hold);
		} finally {
			// Release the budget hold once the spend it stood for is in the
			// ledger (or held for replay, which blocks budgeted requests anyway).
			const release = hold.release;
			if (release) {
				if (hold.write) void hold.write.finally(release);
				else release();
			}
		}
	};

	interface BudgetGateContext {
		budget: number | null;
		tenantBudget: number | null;
		tenant: string | null;
		spent: number;
		tenantSpent: number;
	}

	const checkBudgetPrecheck = async (ctx: Context): Promise<BudgetGateContext | Response> => {
		const taggedTenant = parseTenantTag(ctx.req.header("authorization"), ctx.req.header("x-kosha-tenant"));
		let budget: number | null;
		let tenantBudget: number | null;
		try {
			budget = readMonthlyBudgetUsd();
			tenantBudget = readTenantBudgetUsd();
		} catch (err) {
			const message = err instanceof BudgetConfigError ? err.message : "budget could not be read";
			console.error(`kosha: ${message}`);
			return ctx.json({ error: `budget enforcement unavailable — ${message}` }, 503);
		}
		const tenant = taggedTenant ?? (tenantBudget !== null ? UNTAGGED_TENANT : null);
		let spent = 0;
		let tenantSpent = 0;
		if (budget !== null || tenantBudget !== null) {
			if (!(await ledgerCaughtUp())) {
				return ctx.json(
					{
						error: "budget enforcement unavailable — spend could not be written to the ledger",
						budgetUsd: budget ?? tenantBudget,
					},
					503,
				);
			}
			try {
				if (budget !== null) spent = await readSpendForMonth(Date.now());
				if (tenantBudget !== null) tenantSpent = await readSpendForMonth(Date.now(), tenant);
			} catch (err) {
				console.error("kosha: ledger read failed:", err instanceof Error ? err.message : String(err));
				return ctx.json(
					{
						error: "budget enforcement unavailable — ledger could not be read",
						budgetUsd: budget ?? tenantBudget,
					},
					503,
				);
			}
			if (budget !== null && spent >= budget && (budget > 0 || spent > 0)) {
				return ctx.json({ error: "monthly budget exceeded", spentUsd: spent, budgetUsd: budget }, 429, {
					"x-kosha-budget-remaining-usd": Math.max(0, budget - spent).toFixed(4),
					"x-kosha-budget-usd": budget.toFixed(2),
				});
			}
			if (tenantBudget !== null && tenantSpent >= tenantBudget && (tenantBudget > 0 || tenantSpent > 0)) {
				return ctx.json(
					{ error: "tenant monthly budget exceeded", tenant, spentUsd: tenantSpent, budgetUsd: tenantBudget },
					429,
					{
						"x-kosha-budget-remaining-usd": Math.max(0, tenantBudget - tenantSpent).toFixed(4),
						"x-kosha-budget-usd": tenantBudget.toFixed(2),
					},
				);
			}
		}
		return { budget, tenantBudget, tenant, spent, tenantSpent };
	};

	const parseProxyBody = async (
		ctx: Context,
	): Promise<{ body: Record<string, unknown>; requested: string } | Response> => {
		let body: Record<string, unknown>;
		try {
			const parsed: unknown = await ctx.req.json();
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return ctx.json({ error: "request body must be a JSON object" }, 400);
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return ctx.json({ error: "request body must be valid JSON" }, 400);
		}
		const requested = typeof body.model === "string" ? body.model : undefined;
		if (!requested) {
			return ctx.json({ error: "missing required field: model" }, 400);
		}
		if (requested.length > MAX_MODEL_FIELD_LENGTH) {
			return ctx.json({ error: `model must be at most ${MAX_MODEL_FIELD_LENGTH} characters` }, 400);
		}
		return { body, requested };
	};

	const handleEmbeddings = async (ctx: Context, hold: SpendHold): Promise<Response> => {
		const parsedBody = await parseProxyBody(ctx);
		if (parsedBody instanceof Response) return parsedBody;
		const { body, requested } = parsedBody;
		const candidates = resolveProxyCandidates(registry, requested, "embedding");
		if (candidates.length === 0) {
			return ctx.json({ error: `no embedding route found for '${requested}'` }, 404);
		}
		const safeRequested = headerSafe(requested, 200);
		const gate = await checkBudgetPrecheck(ctx);
		if (gate instanceof Response) return gate;
		const { budget, tenantBudget, tenant } = gate;
		const resolver = await resolveCredentials();
		const MAX_FETCHES = 3;
		const UPSTREAM_TIMEOUT_MS = 30_000;
		const attemptChain: string[] = [];
		const failedProviders = new Set<string>();
		let fetchAttempts = 0;
		let sawCredentialedRoute = false;
		let lastNoCred: { provider: string; envHint?: string } | null = null;
		let skippedUnpriced = false;
		let sharedKeyPlanHint: { provider: string; envVar?: string } | null = null;
		let overBudgetCap: "global" | "tenant" | null = null;

		for (let candidateIdx = 0; candidateIdx < candidates.length; candidateIdx++) {
			const model = candidates[candidateIdx];
			if (failedProviders.has(model.provider)) continue;
			const hasMoreCandidates = candidates.slice(candidateIdx + 1).some((c) => !failedProviders.has(c.provider));
			hold.release?.();
			hold.release = null;
			const configuredKey = registry.configuredApiKey(model.provider);
			const credential = resolver
				? await resolver.resolve(model.provider, configuredKey)
				: fallbackRegistryCredential(model.provider, configuredKey);
			const descriptor = getProviderDescriptor(model.provider);
			if (credential.shared && registry.provider(model.provider)?.authenticated !== true) {
				attemptChain.push(`${model.provider}:unverified-shared-key`);
				continue;
			}
			const bearerToken = credential.apiKey ?? (credential.source === "oauth" ? undefined : credential.accessToken);
			if (descriptor && providerExecutionCredentialRequired(descriptor) && !bearerToken) {
				lastNoCred = { provider: model.provider, envHint: descriptor.credentialEnvVars.join(" or ") };
				attemptChain.push(`${model.provider}:no-credential`);
				continue;
			}
			sawCredentialedRoute = true;
			if (fetchAttempts >= MAX_FETCHES) break;
			const safeUrl = safeUpstreamUrl(buildUpstreamUrl(model, registry), descriptor?.isLocal === true);
			if (!safeUrl) {
				attemptChain.push(`${model.provider}:untrusted-host`);
				continue;
			}
			const effectivePlanBilled = isEffectivePlanBilled(registry, model, credential);
			const estimate = effectivePlanBilled ? null : estimateEmbeddingCost(model, body);
			if (
				(budget !== null || tenantBudget !== null) &&
				descriptor?.isLocal !== true &&
				!effectivePlanBilled &&
				(!estimate || isUnverifiedZeroPrice(model))
			) {
				if (isPlanBilled(model) && credential.shared === true) {
					attemptChain.push(`${model.provider}:shared-key-unpriced`);
					sharedKeyPlanHint ??= { provider: model.provider, envVar: descriptor?.primaryCredentialEnvVar };
				} else {
					attemptChain.push(`${model.provider}:unpriced`);
				}
				skippedUnpriced = true;
				continue;
			}
			const routeEstimate = effectivePlanBilled ? 0 : (estimate?.estimatedUsd ?? 0);
			const gateRes = await reserveWithBudgetCheck(ctx, hold, routeEstimate, budget, tenantBudget, tenant);
			if (gateRes.errorResponse) return gateRes.errorResponse;
			if (gateRes.overCap) {
				attemptChain.push(`${model.provider}:over-budget`);
				overBudgetCap ??= gateRes.overCap;
				continue;
			}
			fetchAttempts += 1;
			const attemptStart = Date.now();
			const upstreamAbort = new AbortController();
			const upstreamTimer = setTimeout(
				() =>
					upstreamAbort.abort(
						new DOMException(`upstream did not respond within ${UPSTREAM_TIMEOUT_MS}ms`, "TimeoutError"),
					),
				UPSTREAM_TIMEOUT_MS,
			);
			const upstreamHeaders: Record<string, string> = { "content-type": "application/json" };
			if (bearerToken) upstreamHeaders.authorization = `Bearer ${bearerToken}`;
			let upstream: Response;
			try {
				const signals = [upstreamAbort.signal];
				if (shutdownSignal) signals.push(shutdownSignal);
				if (ctx.req.raw?.signal) signals.push(ctx.req.raw.signal);
				upstream = await fetch(buildEmbeddingsUpstreamUrl(safeUrl), {
					method: "POST",
					headers: upstreamHeaders,
					body: JSON.stringify({ ...body, model: model.id }),
					signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
					redirect: "error",
				});
			} catch (err) {
				clearTimeout(upstreamTimer);
				if (ctx.req.raw?.signal?.aborted || shutdownSignal?.aborted) {
					return new Response(JSON.stringify({ error: "request aborted", attemptChain }), {
						status: 499,
						headers: { "content-type": "application/json" },
					});
				}
				attemptChain.push(`${model.provider}:error`);
				const errLatency = Date.now() - attemptStart;
				const errorType = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "transport";
				registry.recordProxyOutcome(model.provider, { ok: false, latencyMs: errLatency, errorType });
				bumpProxyMetric(model.provider, false, errLatency);
				failedProviders.add(model.provider);
				if (fetchAttempts < MAX_FETCHES) continue;
				const message = redactRequestSecrets(err instanceof Error ? err.message : String(err), [bearerToken]);
				return ctx.json(
					{ error: `upstream unreachable: ${message}`, resolvedProvider: model.provider, attemptChain },
					502,
				);
			}
			const planRefusedSharedKey =
				(isPlanBilled(model) || descriptor?.subscriptionPlan === true) &&
				credential.shared === true &&
				(upstream.status === 401 || upstream.status === 403);
			const retryable =
				hasMoreCandidates &&
				(upstream.status >= 500 ||
					planRefusedSharedKey ||
					upstream.status === 429 ||
					upstream.status === 401 ||
					upstream.status === 403);
			if (retryable && fetchAttempts < MAX_FETCHES) {
				clearTimeout(upstreamTimer);
				attemptChain.push(`${model.provider}:${upstream.status}`);
				await upstream.body?.cancel().catch(() => {});
				failedProviders.add(model.provider);
				if (!planRefusedSharedKey) {
					const errorType = upstream.status === 429 ? "throttled" : upstream.status >= 500 ? "transport" : "auth_error";
					registry.recordProxyOutcome(model.provider, {
						ok: false,
						status: upstream.status,
						latencyMs: Date.now() - attemptStart,
						errorType,
					});
					bumpProxyMetric(model.provider, false, Date.now() - attemptStart);
				}
				continue;
			}
			attemptChain.push(`${model.provider}:${upstream.status}`);
			const latencyMs = Date.now() - attemptStart;
			const responseHeaders = new Headers({
				"x-kosha-model": headerSafe(model.id, 200),
				"x-kosha-provider": headerSafe(model.provider, 100),
				"x-kosha-requested": safeRequested,
				"x-kosha-attempt-chain": headerSafe(attemptChain.join(",")),
			});
			const contentType = upstream.headers.get("content-type") ?? "";
			if (contentType) responseHeaders.set("content-type", headerSafe(contentType, 200));
			if (estimate) responseHeaders.set("x-kosha-estimated-cost-usd", estimate.estimatedUsd.toFixed(6));
			// A 2xx may already be billable even if the body fails. Keep the
			// estimate below, but never retry or return an empty success.
			const text = await upstream
				.text()
				.catch(() => null)
				.finally(() => clearTimeout(upstreamTimer));
			recordTerminalOutcome(
				model.provider,
				text === null ? 502 : upstream.status,
				latencyMs,
				text !== null && upstream.ok,
				planRefusedSharedKey,
			);
			let usageRaw: unknown = null;
			try {
				if (text !== null) usageRaw = (JSON.parse(text) as { usage?: unknown }).usage ?? null;
			} catch {
				// non-JSON
			}
			const actual = upstream.ok ? actualCostFromUsage(model, usageRaw, "openai") : null;
			if (upstream.ok) {
				if (actual) {
					responseHeaders.set("x-kosha-actual-cost-usd", actual.usd.toFixed(6));
					responseHeaders.set("x-kosha-usage-source", "upstream");
				} else {
					responseHeaders.set("x-kosha-usage-source", "estimate");
				}
			}
			if (estimate && upstream.ok) {
				hold.write = writeLedgerRow({
					ts: Date.now(),
					provider: model.provider,
					modelId: model.id,
					requested: safeRequested,
					tenant,
					estimatedUsd: estimate.estimatedUsd,
					estimatedInputTokens: estimate.inputTokens,
					estimatedOutputTokens: 0,
					upstreamStatus: upstream.status,
					kind: "request",
					requestId: randomUUID(),
					...(actual
						? {
								actualUsd: actual.usd,
								actualInputTokens: actual.inputTokens,
								actualOutputTokens: actual.outputTokens,
								usageSource: "upstream" as const,
							}
						: { usageSource: "estimate" as const }),
				});
			}
			if (text === null) return ctx.json({ error: "upstream body could not be read" }, 502);
			return new Response(upstream.ok ? text : redactRequestSecrets(text, [bearerToken]), {
				status: upstream.status,
				headers: responseHeaders,
			});
		}
		if (!sawCredentialedRoute && lastNoCred) {
			return ctx.json({ error: `no credential found for '${lastNoCred.provider}'`, attemptChain }, 401);
		}
		if (overBudgetCap !== null && fetchAttempts === 0) {
			return ctx.json({ error: "monthly budget exceeded", attemptChain }, 429);
		}
		if (skippedUnpriced && fetchAttempts === 0) {
			const hint = sharedKeyPlanHint?.envVar
				? ` (set dedicated ${sharedKeyPlanHint.envVar} for '${sharedKeyPlanHint.provider}' so budget checks treat it as plan-billed)`
				: "";
			return ctx.json({ error: `no priced route for this embedding model${hint}`, attemptChain }, 422);
		}
		return ctx.json({ error: "all upstream providers failed", attemptChain }, 502);
	};

	const handleAnthropicMessages = async (ctx: Context, hold: SpendHold): Promise<Response> => {
		const parsedBody = await parseProxyBody(ctx);
		if (parsedBody instanceof Response) return parsedBody;
		const { body, requested } = parsedBody;
		const isAnthropicWire = (m: ModelCard): boolean => {
			const desc = getProviderDescriptor(m.provider);
			return m.provider === "anthropic" || desc?.wire === "anthropic";
		};
		const candidates = resolveProxyCandidates(registry, requested, "chat", isAnthropicWire);
		if (candidates.length === 0) {
			return ctx.json({ error: `no Anthropic-wire route found for '${requested}'` }, 404);
		}
		const safeRequested = headerSafe(requested, 200);
		const gate = await checkBudgetPrecheck(ctx);
		if (gate instanceof Response) return gate;
		const { budget, tenantBudget, tenant } = gate;
		const resolver = await resolveCredentials();
		const MAX_FETCHES = 3;
		const UPSTREAM_TIMEOUT_MS = 30_000;
		const attemptChain: string[] = [];
		const failedProviders = new Set<string>();
		let fetchAttempts = 0;
		let sawCredentialedRoute = false;
		let lastNoCred: { provider: string; envHint?: string } | null = null;
		let skippedUnpriced = false;
		let sharedKeyPlanHint: { provider: string; envVar?: string } | null = null;
		let overBudgetCap: "global" | "tenant" | null = null;

		for (let candidateIdx = 0; candidateIdx < candidates.length; candidateIdx++) {
			const model = candidates[candidateIdx];
			if (failedProviders.has(model.provider)) continue;
			const hasMoreCandidates = candidates.slice(candidateIdx + 1).some((c) => !failedProviders.has(c.provider));
			hold.release?.();
			hold.release = null;
			const configuredKey = registry.configuredApiKey(model.provider);
			const credential = resolver
				? await resolver.resolve(model.provider, configuredKey)
				: fallbackRegistryCredential(model.provider, configuredKey);
			const descriptor = getProviderDescriptor(model.provider);
			if (credential.shared && registry.provider(model.provider)?.authenticated !== true) {
				attemptChain.push(`${model.provider}:unverified-shared-key`);
				continue;
			}
			const bearerToken = credential.apiKey ?? (credential.source === "oauth" ? undefined : credential.accessToken);
			if (descriptor && providerExecutionCredentialRequired(descriptor) && !bearerToken) {
				lastNoCred = { provider: model.provider, envHint: descriptor.credentialEnvVars.join(" or ") };
				attemptChain.push(`${model.provider}:no-credential`);
				continue;
			}
			sawCredentialedRoute = true;
			if (fetchAttempts >= MAX_FETCHES) break;
			const safeUrl = safeUpstreamUrl(buildUpstreamUrl(model, registry), descriptor?.isLocal === true);
			if (!safeUrl) {
				attemptChain.push(`${model.provider}:untrusted-host`);
				continue;
			}
			const effectivePlanBilled = isEffectivePlanBilled(registry, model, credential);
			const estimate = effectivePlanBilled ? null : estimateRequestCost(model, body);
			if (
				(budget !== null || tenantBudget !== null) &&
				descriptor?.isLocal !== true &&
				!effectivePlanBilled &&
				(!estimate || isUnverifiedZeroPrice(model))
			) {
				if (isPlanBilled(model) && credential.shared === true) {
					attemptChain.push(`${model.provider}:shared-key-unpriced`);
					sharedKeyPlanHint ??= { provider: model.provider, envVar: descriptor?.primaryCredentialEnvVar };
				} else {
					attemptChain.push(`${model.provider}:unpriced`);
				}
				skippedUnpriced = true;
				continue;
			}
			const routeEstimate = effectivePlanBilled ? 0 : (estimate?.estimatedUsd ?? 0);
			const gateRes = await reserveWithBudgetCheck(ctx, hold, routeEstimate, budget, tenantBudget, tenant);
			if (gateRes.errorResponse) return gateRes.errorResponse;
			if (gateRes.overCap) {
				attemptChain.push(`${model.provider}:over-budget`);
				overBudgetCap ??= gateRes.overCap;
				continue;
			}
			const targetUrl = new URL(safeUrl.toString());
			targetUrl.pathname = descriptor?.anthropicMessagesPath ?? "/v1/messages";
			const upstreamHeaders: Record<string, string> = {
				"content-type": "application/json",
				"x-api-key": bearerToken ?? "",
				"anthropic-version": headerSafe(ctx.req.header("anthropic-version") ?? "2023-06-01", 32),
			};
			const betaHeader = ctx.req.header("anthropic-beta");
			if (betaHeader) upstreamHeaders["anthropic-beta"] = headerSafe(betaHeader, 200);
			fetchAttempts += 1;
			const attemptStart = Date.now();
			const upstreamAbort = new AbortController();
			const upstreamTimer = setTimeout(
				() =>
					upstreamAbort.abort(
						new DOMException(`upstream did not respond within ${UPSTREAM_TIMEOUT_MS}ms`, "TimeoutError"),
					),
				UPSTREAM_TIMEOUT_MS,
			);
			const releaseTimer = () => clearTimeout(upstreamTimer);
			let upstream: Response;
			try {
				const signals = [upstreamAbort.signal];
				if (shutdownSignal) signals.push(shutdownSignal);
				if (ctx.req.raw?.signal) signals.push(ctx.req.raw.signal);
				upstream = await fetch(targetUrl.toString(), {
					method: "POST",
					headers: upstreamHeaders,
					body: JSON.stringify({ ...body, model: model.id }),
					signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
					redirect: "error",
				});
			} catch (err) {
				releaseTimer();
				if (ctx.req.raw?.signal?.aborted || shutdownSignal?.aborted) {
					return new Response(JSON.stringify({ error: "request aborted", attemptChain }), {
						status: 499,
						headers: { "content-type": "application/json" },
					});
				}
				attemptChain.push(`${model.provider}:error`);
				const errLatency = Date.now() - attemptStart;
				const errorType = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "transport";
				registry.recordProxyOutcome(model.provider, { ok: false, latencyMs: errLatency, errorType });
				bumpProxyMetric(model.provider, false, errLatency);
				failedProviders.add(model.provider);
				if (fetchAttempts < MAX_FETCHES) continue;
				const message = redactRequestSecrets(err instanceof Error ? err.message : String(err), [bearerToken]);
				return ctx.json(
					{ error: `upstream unreachable: ${message}`, resolvedProvider: model.provider, attemptChain },
					502,
				);
			}
			const planRefusedSharedKey =
				(isPlanBilled(model) || descriptor?.subscriptionPlan === true) &&
				credential.shared === true &&
				(upstream.status === 401 || upstream.status === 403);
			const retryable =
				hasMoreCandidates &&
				(upstream.status >= 500 ||
					planRefusedSharedKey ||
					upstream.status === 429 ||
					upstream.status === 401 ||
					upstream.status === 403) &&
				fetchAttempts < MAX_FETCHES;
			if (retryable) {
				releaseTimer();
				attemptChain.push(`${model.provider}:${upstream.status}`);
				await upstream.body?.cancel().catch(() => {});
				failedProviders.add(model.provider);
				if (!planRefusedSharedKey) {
					const errorType = upstream.status === 429 ? "throttled" : upstream.status >= 500 ? "transport" : "auth_error";
					registry.recordProxyOutcome(model.provider, {
						ok: false,
						status: upstream.status,
						latencyMs: Date.now() - attemptStart,
						errorType,
					});
					bumpProxyMetric(model.provider, false, Date.now() - attemptStart);
				}
				continue;
			}
			attemptChain.push(`${model.provider}:${upstream.status}`);
			const latencyMs = Date.now() - attemptStart;
			const responseHeaders = new Headers({
				"x-kosha-model": headerSafe(model.id, 200),
				"x-kosha-provider": headerSafe(model.provider, 100),
				"x-kosha-requested": safeRequested,
				"x-kosha-attempt-chain": headerSafe(attemptChain.join(",")),
			});
			const contentType = upstream.headers.get("content-type") ?? "";
			if (contentType) responseHeaders.set("content-type", headerSafe(contentType, 200));
			if (estimate) responseHeaders.set("x-kosha-estimated-cost-usd", estimate.estimatedUsd.toFixed(6));
			const requestId = randomUUID();
			const requestTs = Date.now();
			const recordRow = (actual: ActualUsageCost | null, kind: "request" | "adjustment" = "request") => {
				if (!estimate || !upstream.ok) return;
				const entry: LedgerEntry = {
					ts: requestTs,
					provider: model.provider,
					modelId: model.id,
					requested: safeRequested,
					tenant,
					estimatedUsd: kind === "request" ? estimate.estimatedUsd : 0,
					estimatedInputTokens: kind === "request" ? estimate.inputTokens : 0,
					estimatedOutputTokens: kind === "request" ? estimate.expectedOutputTokens : 0,
					upstreamStatus: upstream.status,
					kind,
					requestId,
					...(actual
						? {
								...(kind === "adjustment"
									? {
											adjustmentUsd: actual.usd - estimate.estimatedUsd,
											adjustmentInputTokens: actual.inputTokens - estimate.inputTokens,
											adjustmentOutputTokens: actual.outputTokens - estimate.expectedOutputTokens,
										}
									: {}),
								actualUsd: actual.usd,
								actualInputTokens: actual.inputTokens,
								actualOutputTokens: actual.outputTokens,
								cacheReadTokens: actual.cacheReadTokens,
								cacheWriteTokens: actual.cacheWriteTokens,
								usageSource: "upstream" as const,
							}
						: { usageSource: "estimate" as const }),
				};
				const p = writeLedgerRow(entry);
				if (kind === "request") hold.write = p;
			};
			if (upstream.ok && upstream.body && contentType.includes("text/event-stream")) {
				recordTerminalOutcome(model.provider, upstream.status, latencyMs, true);
				recordRow(null, "request");
				const { stream, usage } = observeAnthropicStreamUsage(upstream.body);
				void trackLedgerWrite(
					usage.then((u) => recordRow(actualCostFromUsage(model, u, "anthropic"), "adjustment")).catch(() => {}),
				);
				releaseTimer();
				return new Response(withStreamIdleTimeout(stream), { status: upstream.status, headers: responseHeaders });
			}
			const text = await upstream
				.text()
				.catch(() => null)
				.finally(releaseTimer);
			if (text === null) {
				recordTerminalOutcome(model.provider, 502, latencyMs, false);
				recordRow(null);
				return ctx.json({ error: "upstream body could not be read" }, 502);
			}
			recordTerminalOutcome(model.provider, upstream.status, latencyMs, upstream.ok, planRefusedSharedKey);
			let usageRaw: unknown = null;
			try {
				usageRaw = (JSON.parse(text) as { usage?: unknown }).usage ?? null;
			} catch {
				// non-JSON
			}
			const actual = upstream.ok ? actualCostFromUsage(model, usageRaw, "anthropic") : null;
			if (upstream.ok) {
				if (actual) {
					responseHeaders.set("x-kosha-actual-cost-usd", actual.usd.toFixed(6));
					responseHeaders.set("x-kosha-usage-source", "upstream");
				} else {
					responseHeaders.set("x-kosha-usage-source", "estimate");
				}
			}
			recordRow(actual, "request");
			return new Response(upstream.ok ? text : redactRequestSecrets(text, [bearerToken]), {
				status: upstream.status,
				headers: responseHeaders,
			});
		}
		if (!sawCredentialedRoute && lastNoCred) {
			return ctx.json({ error: `no credential found for '${lastNoCred.provider}'`, attemptChain }, 401);
		}
		if (overBudgetCap !== null && fetchAttempts === 0) {
			return ctx.json({ error: "monthly budget exceeded", attemptChain }, 429);
		}
		if (skippedUnpriced && fetchAttempts === 0) {
			const hint = sharedKeyPlanHint?.envVar
				? ` (set dedicated ${sharedKeyPlanHint.envVar} for '${sharedKeyPlanHint.provider}' so budget checks treat it as plan-billed)`
				: "";
			return ctx.json({ error: `no priced route for this model${hint}`, attemptChain }, 422);
		}
		return ctx.json({ error: "all upstream providers failed", attemptChain }, 502);
	};

	app.post("/proxy/v1/chat/completions", (ctx) => withHold(ctx, handleChat));
	app.post("/proxy/v1/embeddings", (ctx) => withHold(ctx, handleEmbeddings));
	app.post("/proxy/v1/messages", (ctx) => withHold(ctx, handleAnthropicMessages));
}

/** A request's claim on the budget while it is in flight. */
interface SpendHold {
	release: (() => void) | null;
	write: Promise<void> | null;
}
