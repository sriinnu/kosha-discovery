/**
 * kosha-discovery — HTTP API server (Hono-based).
 *
 * Exposes the model registry over a lightweight REST API so that
 * editor extensions, scripts, and other tools can query discovered
 * models without importing the library directly.
 *
 * Routes:
 *   GET  /api/models                     — List models (query: ?provider, ?originProvider, ?mode, ?capability)
 *   GET  /api/capabilities               — Capability summary across the catalog (?provider)
 *   GET  /api/models/cheapest            — Cheapest eligible models for a role/capability
 *   GET  /api/models/:idOrAlias/routes   — All provider routes with preferred/direct metadata
 *   GET  /api/models/:idOrAlias          — Get a single model by ID or alias (+ baseUrl/version)
 *   GET  /api/roles                      — Provider->model->roles matrix
 *   GET  /api/providers                  — List all providers (summary)
 *   GET  /api/providers/:id              — Get a single provider with its models
 *   POST /api/refresh                    — Trigger re-discovery (body: { provider?: string })
 *   GET  /api/resolve/:alias             — Resolve an alias to its canonical model ID
 *   GET  /api/discovery-errors            — Errors from last discovery pass
 *   GET  /api/discovery                  — Stable v1 discovery snapshot (see discovery-routes.ts)
 *   GET  /api/discovery/delta            — Changes since a cursor
 *   GET  /api/discovery/watch            — SSE stream of discovery changes
 *   GET  /api/discovery/cheapest         — Cheapest candidates (v1 contract)
 *   GET  /api/discovery/binding          — Binding hints for a query (v1 contract)
 *   GET  /health                         — Health check
 *   GET  /metrics                        — Prometheus exposition (optional KOSHA_METRICS_TOKEN gate)
 *   GET  /proxy/v1/models                — OpenAI-compatible model list (forwardable models)
 *   POST /proxy/v1/chat/completions      — OpenAI-compatible proxy with model routing
 *
 * Security defaults:
 *   - The standalone server binds to 127.0.0.1 unless `--host` / `KOSHA_HOST`
 *     says otherwise. The proxy spends the operator's provider credentials, so
 *     it must never be reachable from the network by accident.
 *   - When `KOSHA_PROXY_TOKEN` is set, every `/proxy/*` route and
 *     `POST /api/refresh` require `Authorization: Bearer <token>` (or an
 *     `x-kosha-token` header). Unset → open, which is only safe on loopback.
 *   - Every route refuses a non-loopback `Host` (unless in `KOSHA_ALLOWED_HOSTS`),
 *     a mismatched `Origin` and `Sec-Fetch-Site: cross-site`, so a web page
 *     cannot drive the server through the browser (see `browserGuard`).
 * @module
 */

import { timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { readMonthlyBudgetUsd, readSpendForMonth, readTenantBudgetUsd } from "./cost.js";
import { registerDiscoveryRoutes } from "./discovery-routes.js";
import { isMainModule } from "./entry.js";
import { extractModelVersion, normalizeModelId } from "./normalize.js";
import { normalizeProviderId } from "./provider-catalog.js";
import { registerProxyRoutes, drainPendingLedgerWrites, snapshotProxyMetrics } from "./proxy.js";
import { ModelRegistry } from "./registry.js";
import { redactSecrets } from "./security.js";
import type { CheapestModelOptions, ModelMode, RoleQueryOptions } from "./types.js";

const MODEL_MODES: readonly ModelMode[] = [
	"chat",
	"embedding",
	"image",
	"video",
	"audio",
	"moderation",
	"rerank",
	"judgment",
];
const PRICE_METRICS: readonly NonNullable<CheapestModelOptions["priceMetric"]>[] = ["input", "output", "blended"];

/** Loopback addresses the standalone server treats as "safe without a token". */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Resolve the interface the standalone server binds to.
 *
 * Precedence: explicit argument → `KOSHA_HOST` env → `127.0.0.1`. The default
 * is loopback on purpose: `kosha serve` fronts an unauthenticated (unless
 * `KOSHA_PROXY_TOKEN` is set) proxy that forwards requests using the
 * operator's own provider API keys. Binding every interface by default would
 * let anyone on the same network spend those keys.
 */
export function resolveBindHost(explicit?: string): string {
	const candidate = (explicit ?? process.env.KOSHA_HOST ?? "").trim();
	return candidate.length > 0 ? candidate : "127.0.0.1";
}

/** True when `host` is a loopback-only bind. */
export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Options for {@link createServer}. */
export interface CreateServerOptions {
	/**
	 * Host names (without port) a request may name in its `Host` header.
	 * Defaults to the loopback names plus `KOSHA_ALLOWED_HOSTS`
	 * (comma-separated, `*` for any). `"any"` turns the check off, which is
	 * what a deliberately exposed server behind its own token wants.
	 */
	allowedHosts?: readonly string[] | "any";
	/** Per-server boot status handle (shared with startServer's background refresh timer). */
	bootStatus?: { degraded: boolean };
}

/** Proxy bodies carry base64 images; 32 MiB matches Anthropic's own request cap. */
const PROXY_BODY_LIMIT_BYTES = 32 * 1024 * 1024;
const REFRESH_BODY_LIMIT_BYTES = 64 * 1024;

/** `KOSHA_ALLOWED_HOSTS` as a list, or "any" for `*`. */
function allowedHostsFromEnv(): string[] | "any" {
	const names = (process.env.KOSHA_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter(Boolean);
	return names.includes("*") ? "any" : names;
}

/** The host part of a `Host` header: `[::1]:3000` → `[::1]`, `localhost:3000` → `localhost`. */
function hostNameOf(hostHeader: string): string {
	const value = hostHeader.trim().toLowerCase();
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		return end === -1 ? value : value.slice(0, end + 1);
	}
	const colon = value.indexOf(":");
	return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Refuse requests a browser sent on behalf of another site.
 *
 * The default server holds the operator's provider keys and, on loopback,
 * needs no token. Any web page can POST to `http://127.0.0.1:3000` (a
 * `text/plain` body needs no CORS preflight, and the proxy parses it as
 * JSON), and a DNS-rebinding page can also read the replies. So:
 *   - the `Host` header must name an allowed host (stops rebinding, where the
 *     browser sends the attacker's domain);
 *   - an `Origin` must match `Host`, and `Sec-Fetch-Site: cross-site` is
 *     refused (stops cross-site requests).
 * Non-browser clients send neither header and a loopback Host, so curl and
 * SDKs are unaffected.
 */
function browserGuard(allowedHosts: readonly string[] | "any"): MiddlewareHandler {
	const allowed =
		allowedHosts === "any" ? null : new Set([...LOOPBACK_HOSTS, ...allowedHosts.map((h) => h.toLowerCase())]);
	const forbidden = (ctx: Parameters<MiddlewareHandler>[0], message: string) =>
		ctx.json({ error: { message, type: "forbidden", code: "403" } }, 403);
	return async (ctx, next) => {
		const host = ctx.req.header("host");
		if (allowed && host !== undefined && !allowed.has(hostNameOf(host))) {
			return forbidden(ctx, "host not allowed; add it to KOSHA_ALLOWED_HOSTS to serve it");
		}
		if (ctx.req.header("sec-fetch-site") === "cross-site") {
			return forbidden(ctx, "cross-site requests are not allowed");
		}
		const origin = ctx.req.header("origin");
		if (origin !== undefined) {
			let originHost: string | null = null;
			try {
				originHost = new URL(origin).host;
			} catch {
				// `Origin: null` (sandboxed frames, file://) and junk land here.
			}
			if (!originHost || !host || originHost !== host.trim().toLowerCase()) {
				return forbidden(ctx, "cross-origin requests are not allowed");
			}
		}
		await next();
	};
}

function bodyTooLarge(ctx: Parameters<MiddlewareHandler>[0]) {
	return ctx.json({ error: { message: "request body too large", type: "invalid_request_error", code: "413" } }, 413);
}

/**
 * Constant-time bearer/token comparison. Length mismatch is an early false,
 * which leaks only the token length — acceptable for an operator-set secret
 * and far better than a `===` that leaks the matching prefix length.
 */
function tokenMatches(provided: string | undefined, expected: string): boolean {
	if (!provided) return false;
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/**
 * Extract the bearer credential from an `Authorization` header, if any.
 * Deliberately regex-free: this runs on every unauthenticated request to a
 * gated route, and a lazy-quantifier regex here was measurably quadratic on
 * a 16 KB header.
 */
function bearerFrom(authHeader: string | undefined): string | undefined {
	if (!authHeader) return undefined;
	const trimmed = authHeader.trim();
	if (trimmed.length < 7 || trimmed.slice(0, 6).toLowerCase() !== "bearer") return undefined;
	if (trimmed[6] !== " " && trimmed[6] !== "\t") return undefined;
	const token = trimmed.slice(7).trim();
	return token.length > 0 ? token : undefined;
}

/**
 * Check a request against the operator token in `KOSHA_PROXY_TOKEN`.
 * Accepts the token either as `Authorization: Bearer <token>` or in an
 * `x-kosha-token` header (the latter leaves `Authorization` free for the
 * `kosha-tenant-<name>` bucketing tag). Returns true when no token is
 * configured — the gate is opt-in.
 */
export function proxyRequestAuthorized(headers: { get(name: string): string | null | undefined }): boolean {
	const expected = process.env.KOSHA_PROXY_TOKEN;
	if (!expected) return true;
	const viaHeader = headers.get("x-kosha-token") ?? undefined;
	if (tokenMatches(viaHeader, expected)) return true;
	return tokenMatches(bearerFrom(headers.get("authorization") ?? undefined), expected);
}

function parseMode(value: string | undefined): ModelMode | undefined {
	if (!value) return undefined;
	if ((MODEL_MODES as readonly string[]).includes(value)) {
		return value as ModelMode;
	}
	return undefined;
}

function parseNumber(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const n = Number(value);
	if (!Number.isFinite(n)) return undefined;
	return n;
}

function parsePriceMetric(value: string | undefined): CheapestModelOptions["priceMetric"] | undefined {
	if (!value) return undefined;
	if ((PRICE_METRICS as readonly string[]).includes(value)) {
		return value as CheapestModelOptions["priceMetric"];
	}
	return undefined;
}

// ---------------------------------------------------------------------------
//  Server factory
// ---------------------------------------------------------------------------

/**
 * Create a Hono application wired to the given {@link ModelRegistry}.
 *
 * The returned app is not yet listening — call `serve()` or mount it
 * inside another Hono app to start accepting requests.
 *
 * @param registry - A pre-populated (or lazy) ModelRegistry instance.
 * @returns A configured Hono app with all kosha REST routes.
 */
export function createServer(
	registry: ModelRegistry,
	shutdownSignal?: AbortSignal,
	options: CreateServerOptions = {},
): Hono {
	const app = new Hono();
	const bootStatus = options.bootStatus ?? { degraded: false };

	app.use("*", browserGuard(options.allowedHosts ?? allowedHostsFromEnv()));

	// ── Operator token gate (opt-in via KOSHA_PROXY_TOKEN) ──────────────
	// Registered before bodyLimit and protected routes so unauthenticated
	// requests cannot buffer up to 32 MiB before receiving 401.
	const requireOperatorToken: MiddlewareHandler = async (ctx, next) => {
		if (!proxyRequestAuthorized({ get: (name) => ctx.req.header(name) })) {
			return ctx.json(
				{
					error: {
						message:
							"kosha proxy requires a valid operator token (Authorization: Bearer <KOSHA_PROXY_TOKEN> or x-kosha-token header)",
						type: "authentication_error",
						code: "401",
					},
				},
				401,
			);
		}
		await next();
	};
	app.use("/proxy/*", requireOperatorToken);
	app.use("/api/refresh", requireOperatorToken);

	// Bounded before any route buffers a body: `req.json()` reads it whole.
	app.use("/proxy/*", bodyLimit({ maxSize: PROXY_BODY_LIMIT_BYTES, onError: bodyTooLarge }));
	app.use("/api/refresh", bodyLimit({ maxSize: REFRESH_BODY_LIMIT_BYTES, onError: bodyTooLarge }));

	registerDiscoveryRoutes(app, registry);
	registerProxyRoutes(app, registry, shutdownSignal);

	// ── Model listing & lookup routes ────────────────────────────────
	//
	// GET /api/models supports four optional query parameters:
	//   ?provider=anthropic        — filter by serving-layer provider slug
	//   ?originProvider=anthropic  — filter by original model creator
	//   ?mode=chat                 — filter by ModelMode
	//   ?capability=vision         — filter by capability flag
	app.get("/api/models", (ctx) => {
		const provider = ctx.req.query("provider") ?? undefined;
		const originProvider = ctx.req.query("originProvider") ?? undefined;
		// Distinguish "absent" (no filter) from "present-but-invalid" (400):
		// a typo'd ?mode=chat2 used to silently return the unfiltered catalog,
		// which is the worst failure mode for a discovery tool.
		const modeRaw = ctx.req.query("mode");
		const mode = parseMode(modeRaw);
		if (modeRaw !== undefined && mode === undefined) {
			return ctx.json(
				{ error: "invalid query parameter", param: "mode", received: modeRaw, allowedValues: MODEL_MODES },
				400,
			);
		}
		const capability = ctx.req.query("capability") ?? undefined;

		const models = registry.models({ provider, originProvider, mode, capability });

		return ctx.json({
			models,
			count: models.length,
		});
	});

	// Ranked cheapest model lookup for routing decisions. Route must be
	// registered before dynamic /api/models/:idOrAlias.
	app.get("/api/models/cheapest", (ctx) => {
		// Validate each typed query param up front: present-but-invalid → 400
		// with the allowed values, so a typo can't silently select the wrong
		// (or unfiltered) result set. Absent params stay no-ops as before.
		const modeRaw = ctx.req.query("mode");
		const mode = parseMode(modeRaw);
		if (modeRaw !== undefined && mode === undefined) {
			return ctx.json(
				{ error: "invalid query parameter", param: "mode", received: modeRaw, allowedValues: MODEL_MODES },
				400,
			);
		}
		const limitRaw = ctx.req.query("limit");
		const limit = parseNumber(limitRaw);
		if (limitRaw !== undefined && limit === undefined) {
			return ctx.json({ error: "invalid query parameter", param: "limit", received: limitRaw }, 400);
		}
		const minContextRaw = ctx.req.query("minContext");
		const minContext = parseNumber(minContextRaw);
		if (minContextRaw !== undefined && minContext === undefined) {
			return ctx.json({ error: "invalid query parameter", param: "minContext", received: minContextRaw }, 400);
		}
		const priceMetricRaw = ctx.req.query("priceMetric");
		const priceMetric = parsePriceMetric(priceMetricRaw);
		if (priceMetricRaw !== undefined && priceMetric === undefined) {
			return ctx.json(
				{
					error: "invalid query parameter",
					param: "priceMetric",
					received: priceMetricRaw,
					allowedValues: PRICE_METRICS,
				},
				400,
			);
		}
		const inputWeightRaw = ctx.req.query("inputWeight");
		const inputWeight = parseNumber(inputWeightRaw);
		if (inputWeightRaw !== undefined && inputWeight === undefined) {
			return ctx.json({ error: "invalid query parameter", param: "inputWeight", received: inputWeightRaw }, 400);
		}
		const outputWeightRaw = ctx.req.query("outputWeight");
		const outputWeight = parseNumber(outputWeightRaw);
		if (outputWeightRaw !== undefined && outputWeight === undefined) {
			return ctx.json({ error: "invalid query parameter", param: "outputWeight", received: outputWeightRaw }, 400);
		}
		const includeUnpricedRaw = ctx.req.query("includeUnpriced");
		if (includeUnpricedRaw !== undefined && includeUnpricedRaw !== "true" && includeUnpricedRaw !== "false") {
			return ctx.json(
				{
					error: "invalid query parameter",
					param: "includeUnpriced",
					received: includeUnpricedRaw,
					allowedValues: ["true", "false"],
				},
				400,
			);
		}

		const options: CheapestModelOptions = {
			role: ctx.req.query("role") ?? undefined,
			capability: ctx.req.query("capability") ?? undefined,
			provider: ctx.req.query("provider") ?? undefined,
			originProvider: ctx.req.query("originProvider") ?? undefined,
			mode,
			limit,
			priceMetric,
			inputWeight,
			outputWeight,
			includeUnpriced: includeUnpricedRaw === "true",
			minContextWindow: minContext,
			// Every match says whether you can call it. `cheapest` stays the
			// market's cheapest in 1.x (callers depend on it); ?callable=true
			// asks for routes you can call only.
			callableOnly: ["true", "1"].includes(ctx.req.query("callable") ?? ""),
		};

		const result = registry.cheapestModels(options);
		const message =
			result.matches.length > 0
				? undefined
				: result.includedInPlans.length > 0
					? "No priced models matched; matching models are included in your plans (see includedInPlans)."
					: result.missingCredentials.length > 0
						? "No priced models found. Add credentials for one of the missing providers."
						: "No priced models found for the requested filters.";

		return ctx.json({
			...result,
			cheapest: result.matches[0] ?? null,
			message,
		});
	});

	// Provider/model role matrix for assistant planners and model routers.
	app.get("/api/roles", (ctx) => {
		const rawMode = ctx.req.query("mode");
		const mode = parseMode(rawMode);
		if (rawMode && !mode) {
			return ctx.json({ error: `Invalid mode "${rawMode}". Expected one of: ${MODEL_MODES.join(", ")}` }, 400);
		}
		const options: RoleQueryOptions = {
			role: ctx.req.query("role") ?? undefined,
			capability: ctx.req.query("capability") ?? undefined,
			provider: ctx.req.query("provider") ?? undefined,
			originProvider: ctx.req.query("originProvider") ?? undefined,
			mode,
		};

		const providers = registry.providerRoles(options);
		const providerIds = options.provider
			? [options.provider]
			: registry.providers_list().map((provider) => provider.id);
		const modelCount = providers.reduce((sum, provider) => sum + provider.models.length, 0);

		return ctx.json({
			providers,
			count: providers.length,
			modelCount,
			missingCredentials: registry.missingCredentialPrompts(providerIds),
		});
	});

	// ── Capability aggregation route ─────────────────────────────────
	//
	// Returns a summary of all capabilities across the ecosystem.
	// Optional ?provider= filter to scope to one provider.
	app.get("/api/capabilities", (ctx) => {
		const provider = ctx.req.query("provider") ?? undefined;
		const caps = registry.capabilities({ provider });
		const providerIds = provider ? [provider] : registry.providers_list().map((p) => p.id);

		return ctx.json({
			capabilities: caps,
			count: caps.length,
			missingCredentials: registry.missingCredentialPrompts(providerIds),
		});
	});

	// All provider routes for a single model — must be registered BEFORE the
	// generic /:idOrAlias route so that Hono matches "/routes" as a literal
	// segment rather than treating it as a dynamic parameter value.
	//
	// Returns the normalized base ID plus every serving-layer ModelCard that
	// resolves to the same underlying model (direct, openrouter, bedrock, etc.).
	app.get("/api/models/:idOrAlias/routes", (ctx) => {
		const idOrAlias = ctx.req.param("idOrAlias");
		const routes = registry.modelRouteInfo(idOrAlias);

		if (routes.length === 0) {
			return ctx.json({ error: "Model not found", id: idOrAlias }, 404);
		}

		return ctx.json({
			model: normalizeModelId(idOrAlias),
			preferredProvider: routes.find((route) => route.isPreferred)?.provider,
			routes,
		});
	});

	// Single model lookup — accepts a canonical ID or a short alias
	app.get("/api/models/:idOrAlias", (ctx) => {
		const idOrAlias = ctx.req.param("idOrAlias");
		const model = registry.model(idOrAlias);

		if (!model) {
			return ctx.json({ error: "Model not found", id: idOrAlias }, 404);
		}

		const provider = registry.provider(model.provider);
		const origin = model.originProvider ?? model.provider;
		return ctx.json({
			...model,
			baseUrl: provider?.baseUrl,
			version: extractModelVersion(model.id),
			resolvedOriginProvider: origin,
			isDirectProvider:
				!model.originProvider ||
				(normalizeProviderId(model.originProvider) ?? model.originProvider) ===
					(normalizeProviderId(model.provider) ?? model.provider),
		});
	});

	// ── Provider listing & lookup routes ─────────────────────────────
	//
	// The list endpoint returns a lightweight summary (no full model arrays)
	// to keep payloads small; use /api/providers/:id for the full detail.
	app.get("/api/providers", (ctx) => {
		const prompts = registry.missingCredentialPrompts();
		const promptByProvider = new Map(prompts.map((prompt) => [prompt.providerId, prompt]));
		const providers = registry.providers_list().map((p) => {
			const prompt = promptByProvider.get(p.id);
			return {
				id: p.id,
				name: p.name,
				baseUrl: p.baseUrl,
				authenticated: p.authenticated,
				credentialSource: p.credentialSource,
				modelCount: p.models.length,
				lastRefreshed: p.lastRefreshed,
				missingCredentialPrompt: prompt?.message,
				credentialEnvVars: prompt?.envVars ?? [],
			};
		});

		return ctx.json({
			providers,
			count: providers.length,
			missingCredentials: prompts,
		});
	});

	// Full provider detail including all of its models
	app.get("/api/providers/:id", (ctx) => {
		const id = ctx.req.param("id");
		const provider = registry.provider(id);

		if (!provider) {
			return ctx.json({ error: "Provider not found", id }, 404);
		}

		const prompt = registry.missingCredentialPrompts([provider.id])[0];
		return ctx.json({
			...provider,
			missingCredentialPrompt: prompt?.message,
			credentialEnvVars: prompt?.envVars ?? [],
		});
	});

	// ── Mutation routes ──────────────────────────────────────────────
	//
	// POST /api/refresh triggers a fresh discovery pass. Optionally
	// accepts { provider: "anthropic" } to refresh only one provider.
	app.post("/api/refresh", async (ctx) => {
		const rawBody = await ctx.req.text();
		let providerId: string | undefined;
		if (rawBody.trim().length > 0) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(rawBody);
			} catch {
				return ctx.json({ error: "request body must be valid JSON" }, 400);
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return ctx.json({ error: "request body must be a JSON object" }, 400);
			}
			const rawProvider = (parsed as Record<string, unknown>).provider;
			if (rawProvider !== undefined && typeof rawProvider !== "string") {
				return ctx.json({ error: "provider must be a string" }, 400);
			}
			providerId = rawProvider;
		}

		try {
			await registry.refresh(providerId);
			bootStatus.degraded = false;
			const providers = registry.providers_list();
			const totalModels = providers.reduce((sum, p) => sum + p.models.length, 0);

			return ctx.json({
				status: "ok",
				providers: providers.length,
				models: totalModels,
				refreshedAt: Date.now(),
			});
		} catch (err: unknown) {
			// Details stay in the operator's log: they can carry local paths.
			console.error("kosha: /api/refresh failed:", err instanceof Error ? err.message : String(err));
			return ctx.json({ error: "Refresh failed", message: "see the kosha server log" }, 500);
		}
	});

	// ── Alias resolution route ───────────────────────────────────────
	app.get("/api/resolve/:alias", (ctx) => {
		const alias = ctx.req.param("alias");
		const resolved = registry.resolve(alias);

		return ctx.json({
			alias,
			resolved,
			isAlias: resolved !== alias,
		});
	});

	// ── Discovery error reporting ────────────────────────────────────
	//
	// Returns errors from the most recent discovery pass so operators
	// can diagnose which providers failed and why.
	app.get("/api/discovery-errors", (ctx) => {
		const errors = registry.discoveryErrors().map((entry) => ({
			...entry,
			error: redactSecrets(entry.error),
		}));
		return ctx.json({
			errors,
			count: errors.length,
			hasErrors: errors.length > 0,
		});
	});

	app.get("/api/pricing-anomalies", async (ctx) => {
		const anomalies = await registry.pricingAnomalies();
		return ctx.json({
			anomalies,
			count: anomalies.length,
		});
	});

	// ── Health check ─────────────────────────────────────────────────
	app.get("/health", (ctx) => {
		const providers = registry.providers_list();
		return ctx.json({
			// "degraded" when boot discovery threw and we bound on cached/partial
			// state — load-balancer liveness/readiness probes need to see this
			// so they stop routing to a node whose catalog went stale at boot.
			status: bootStatus.degraded ? "degraded" : "ok",
			degraded: bootStatus.degraded,
			models: registry.models().length,
			providers: providers.length,
			uptime: process.uptime(),
		});
	});

	// Provider ids come from a JSON-loaded registry; per the Prometheus
	// exposition spec, label values need '\\', '\"', and '\n' escaped — a
	// plain quote-strip is not sufficient and could let a crafted id break
	// the exposition format. https://prometheus.io/docs/instrumenting/exposition_formats/
	const escapePrometheusLabel = (value: string): string =>
		value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "");

	// ── Prometheus metrics ───────────────────────────────────────────
	// Plain-text exposition format. Operators can scrape this directly with
	// Prometheus / Grafana Agent / VictoriaMetrics; no extra dependency.
	app.get("/metrics", async (ctx) => {
		// Optional bearer-token gate. Unset → open (default, single-process dev);
		// set → required, so a shared/multi-tenant deployment doesn't leak
		// per-provider breaker state, reliability scores, and p95 latencies.
		const metricsToken = process.env.KOSHA_METRICS_TOKEN;
		if (metricsToken) {
			if (!tokenMatches(bearerFrom(ctx.req.header("authorization")), metricsToken)) {
				return ctx.text("metrics endpoint requires a valid bearer token\n", 403);
			}
		}

		const lines: string[] = [];
		const providers = registry.providers_list();

		lines.push("# HELP kosha_models_total Total models known to the registry.");
		lines.push("# TYPE kosha_models_total gauge");
		lines.push(`kosha_models_total ${registry.models().length}`);

		lines.push("# HELP kosha_providers_total Total providers known to the registry.");
		lines.push("# TYPE kosha_providers_total gauge");
		lines.push(`kosha_providers_total ${providers.length}`);

		lines.push(
			"# HELP kosha_discovery_degraded 1 when boot discovery failed and the server is serving cached/partial state.",
		);
		lines.push("# TYPE kosha_discovery_degraded gauge");
		lines.push(`kosha_discovery_degraded ${bootStatus.degraded ? 1 : 0}`);

		lines.push("# HELP kosha_provider_reliability Reliability score per provider in [0,1].");
		lines.push("# TYPE kosha_provider_reliability gauge");
		lines.push("# HELP kosha_provider_p95_latency_ms Observed p95 latency per provider in ms.");
		lines.push("# TYPE kosha_provider_p95_latency_ms gauge");
		lines.push("# HELP kosha_provider_breaker_open Whether the per-provider breaker is open (1) or available (0).");
		lines.push("# TYPE kosha_provider_breaker_open gauge");
		for (const provider of providers) {
			const health = registry.providerRouteHealth(provider.id);
			const safeId = escapePrometheusLabel(provider.id);
			lines.push(`kosha_provider_reliability{provider="${safeId}"} ${health.reliabilityScore}`);
			if (typeof health.p95LatencyMs === "number") {
				lines.push(`kosha_provider_p95_latency_ms{provider="${safeId}"} ${health.p95LatencyMs}`);
			}
			lines.push(`kosha_provider_breaker_open{provider="${safeId}"} ${health.available ? 0 : 1}`);
		}

		lines.push("# HELP kosha_discovery_errors_total Discovery errors captured during the most recent pass.");
		lines.push("# TYPE kosha_discovery_errors_total gauge");
		lines.push(`kosha_discovery_errors_total ${registry.discoveryErrors().length}`);

		// ── Proxy hot-path counters (real inference traffic) ────────────
		const proxy = snapshotProxyMetrics();
		lines.push("# HELP kosha_proxy_requests_total Total requests forwarded by the proxy.");
		lines.push("# TYPE kosha_proxy_requests_total counter");
		lines.push(`kosha_proxy_requests_total ${proxy.requestsTotal}`);
		lines.push("# HELP kosha_proxy_errors_total Total proxy requests that failed upstream.");
		lines.push("# TYPE kosha_proxy_errors_total counter");
		lines.push(`kosha_proxy_errors_total ${proxy.errorsTotal}`);
		lines.push("# HELP kosha_proxy_provider_requests Proxy requests per provider.");
		lines.push("# TYPE kosha_proxy_provider_requests counter");
		lines.push("# HELP kosha_proxy_provider_errors Proxy errors per provider.");
		lines.push("# TYPE kosha_proxy_provider_errors counter");
		lines.push("# HELP kosha_proxy_provider_avg_latency_ms Rolling average proxy latency per provider in ms.");
		lines.push("# TYPE kosha_proxy_provider_avg_latency_ms gauge");
		for (const [providerId, c] of Object.entries(proxy.byProvider)) {
			const safeId = escapePrometheusLabel(providerId);
			lines.push(`kosha_proxy_provider_requests{provider="${safeId}"} ${c.requests}`);
			lines.push(`kosha_proxy_provider_errors{provider="${safeId}"} ${c.errors}`);
			lines.push(`kosha_proxy_provider_avg_latency_ms{provider="${safeId}"} ${c.avgLatencyMs}`);
		}

		// ── Spend / budget ──────────────────────────────────────────────
		lines.push("# HELP kosha_spend_usd_month Estimated spend for the current month in USD.");
		lines.push("# TYPE kosha_spend_usd_month gauge");
		let monthSpend = 0;
		try {
			monthSpend = await readSpendForMonth(Date.now());
		} catch {
			// Unreadable ledger → omit the spend gauge rather than fail /metrics.
		}
		lines.push(`kosha_spend_usd_month ${monthSpend.toFixed(6)}`);
		let budget: number | null = null;
		try {
			budget = readMonthlyBudgetUsd();
		} catch {
			// A malformed budget is reported at boot and by the proxy; omit the gauges.
		}
		if (budget !== null) {
			lines.push("# HELP kosha_budget_remaining_usd Remaining monthly budget in USD.");
			lines.push("# TYPE kosha_budget_remaining_usd gauge");
			lines.push(`kosha_budget_remaining_usd ${Math.max(0, budget - monthSpend).toFixed(6)}`);
			lines.push(`kosha_budget_usd ${budget.toFixed(2)}`);
		}

		// ── Pricing-provenance coverage ────────────────────────────────
		// Fraction of priced models whose price came from a live provider API
		// or LiteLLM (not a static seed / unknown). A drop signals that the
		// pricing source is unreachable/stale — the registry's headline value
		// (pricing) is silently degrading.
		const priced = registry.models().filter((m) => m.pricing);
		const livePriced = priced.filter(
			(m) => m.pricingSource === "provider-live" || m.pricingSource === "litellm",
		).length;
		const coverage = priced.length > 0 ? livePriced / priced.length : 0;
		lines.push("# HELP kosha_pricing_coverage Fraction of priced models with provider-live or litellm pricing.");
		lines.push("# TYPE kosha_pricing_coverage gauge");
		lines.push(`kosha_pricing_coverage ${coverage.toFixed(4)}`);

		return ctx.text(`${lines.join("\n")}\n`, 200, { "content-type": "text/plain; version=0.0.4" });
	});

	return app;
}

// ---------------------------------------------------------------------------
//  Standalone server entry point
// ---------------------------------------------------------------------------

/**
 * Boot a standalone kosha API server.
 *
 * Runs full discovery, then starts an HTTP listener on the given port.
 * @param port - TCP port to bind (default `3000`, overridable via `PORT` env var).
 * @param host - Interface to bind (default `127.0.0.1`, overridable via
 *               `KOSHA_HOST` or `kosha serve --host`). Binding a non-loopback
 *               address without `KOSHA_PROXY_TOKEN` logs a loud warning: the
 *               proxy would be spending your provider keys for anyone who can
 *               reach the port.
 */
export async function startServer(port = 3000, host?: string): Promise<void> {
	// A budget that doesn't parse would make every proxied request fail with a
	// 503; say so once, at start, instead of starting a proxy that can't serve.
	readMonthlyBudgetUsd();
	readTenantBudgetUsd();
	const bindHost = resolveBindHost(host);
	if (!isLoopbackHost(bindHost) && !process.env.KOSHA_PROXY_TOKEN && process.env.KOSHA_ALLOW_UNAUTHENTICATED !== "1") {
		throw new Error(
			`Refusing to bind non-loopback host ${bindHost} without KOSHA_PROXY_TOKEN. ` +
				"Set KOSHA_PROXY_TOKEN, bind 127.0.0.1, or pass KOSHA_ALLOW_UNAUTHENTICATED=1 to override.",
		);
	}
	const loadedConfig = await ModelRegistry.loadConfigFile();
	const registry = new ModelRegistry(loadedConfig);

	console.log("Discovering providers and models...");
	// Boot is fault-tolerant: if discovery throws (network outage on this host,
	// every provider erroring at once, a corrupt cache) we still bind on
	// whatever the registry cached and mark ourselves degraded. The worst time
	// for the service to be down is during the outage it exists to observe.
	const bootStatus = { degraded: false };
	let providers = registry.providers_list();
	try {
		await registry.discover();
		providers = registry.providers_list();
	} catch (err) {
		bootStatus.degraded = true;
		const message = err instanceof Error ? err.message : String(err);
		console.error(
			`Warning: boot discovery failed (${message}); serving cached/partial state. POST /api/refresh to recover.`,
		);
		providers = registry.providers_list();
	}

	const totalModels = registry.models().length;
	console.log(
		`Found ${totalModels} models from ${providers.length} providers${bootStatus.degraded ? " (degraded)" : ""}`,
	);

	// Abort in-flight proxy fetches on shutdown so the server drains instead of
	// dropping streams mid-response; the proxy threads this signal into every
	// upstream fetch alongside its per-request timeout.
	const shutdownController = new AbortController();
	// Enforce Host header validation unless KOSHA_ALLOWED_HOSTS=* explicitly disables it.
	const allowedHosts = allowedHostsFromEnv();
	const app = createServer(registry, shutdownController.signal, { allowedHosts, bootStatus });

	// IPv6 literals need brackets in a URL; everything else prints as-is.
	const urlHost = bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost;
	const base = `http://${urlHost}:${port}`;
	console.log(
		`\nKosha API server listening on ${base}${process.env.KOSHA_PROXY_TOKEN ? " (proxy token required)" : ""}`,
	);
	console.log(`  GET  ${base}/api/models`);
	console.log(`  GET  ${base}/api/models/cheapest`);
	console.log(`  GET  ${base}/api/models/:id/routes`);
	console.log(`  GET  ${base}/api/capabilities`);
	console.log(`  GET  ${base}/api/roles`);
	console.log(`  GET  ${base}/api/providers`);
	console.log(`  GET  ${base}/api/discovery`);
	console.log(`  GET  ${base}/api/discovery/delta`);
	console.log(`  GET  ${base}/api/discovery/watch`);
	console.log(`  GET  ${base}/health`);
	console.log(`  GET  ${base}/metrics`);
	console.log(`  GET  ${base}/proxy/v1/models`);
	console.log(`  POST ${base}/proxy/v1/chat/completions`);

	const listenHost = bindHost.startsWith("[") && bindHost.endsWith("]") ? bindHost.slice(1, -1) : bindHost;
	const server = serve({ fetch: app.fetch, port, hostname: listenHost });

	const rawAutoRefresh = process.env.KOSHA_AUTO_REFRESH_MS;
	const autoRefreshMs =
		rawAutoRefresh !== undefined
			? Number(rawAutoRefresh)
			: Math.max(60_000, Math.min(loadedConfig.cacheTtlMs ?? 6 * 60 * 60 * 1000, 86_400_000));
	const refreshTimer =
		Number.isFinite(autoRefreshMs) && autoRefreshMs > 0
			? setInterval(() => {
					void registry
						.refresh()
						.then(() => {
							bootStatus.degraded = false;
						})
						.catch(() => {});
				}, autoRefreshMs).unref()
			: null;

	// Graceful shutdown: stop accepting new connections, abort in-flight
	// upstream fetches, drain ledger writes, then exit.
	const shutdown = (signal: string): void => {
		console.log(`\n${signal} received — draining in-flight requests and shutting down.`);
		if (refreshTimer) clearInterval(refreshTimer);
		shutdownController.abort();
		const drainAndExit = (): void => {
			void drainPendingLedgerWrites()
				.catch(() => {})
				.finally(() => process.exit(0));
		};
		server.close(drainAndExit);
		setTimeout(drainAndExit, 5_000).unref();
	};
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
}

// ---------------------------------------------------------------------------
//  Auto-start when executed directly (e.g. `node dist/server.js`)
// ---------------------------------------------------------------------------

if (isMainModule(import.meta.url)) {
	const port = parseInt(process.env.PORT || "3000", 10);
	startServer(port, process.env.KOSHA_HOST).catch((err: unknown) => {
		console.error(`kosha: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
