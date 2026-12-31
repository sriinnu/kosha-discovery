/**
 * kosha-discovery — Thin registry façade.
 *
 * I keep `ModelRegistry` as the stable public API while the heavy lifting
 * lives in focused helper modules that stay under the file-size policy.
 * @module
 */

import { readFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";
import { assertCatalogReady, configureCatalogSource } from "./catalog-source.js";
import { applyDueChanges } from "./discovery/cited-prices.js";
import type {
	DiscoveryBindingHintsV1,
	DiscoveryBindingQuery,
	DiscoveryCheapestResultV1,
	DiscoveryDeltaV1,
	DiscoverySnapshotV1,
} from "./discovery-contract.js";
import { resolveManifestPath } from "./manifest-store.js";
import { isMakerRoute } from "./newest.js";
import { normalizeModelId } from "./normalize.js";
import { sanitizeModelPricing } from "./price-trust.js";
import { type PricingAnomaly, readAnomalies } from "./pricing-anomalies.js";
import { getProviderConfig, normalizeProviderId } from "./provider-catalog.js";
import { getRegistryIndex, toLooseLookupKey } from "./registry-index.js";
import {
	registryBuildSnapshot,
	registryClassifyError,
	registryDiscoveryDelta,
	registryDiscoverySnapshot,
	registryMakeCursor,
	registryRecordDiscoveryMutation,
	registryRecordObservation,
	registrySnapshotForDelta,
	registryWatchDiscovery,
} from "./registry-discovery.js";
import {
	modelRoles,
	modelSupportsRole,
	normalizeLimit,
	normalizeRoleToken,
	registryCapabilities,
	registryCheapestModels,
	registryMissingCredentialPrompts,
	registryModelRouteInfo,
	registryModelRoutes,
	registryModels,
	registryProviderRoles,
} from "./registry-query.js";
import {
	providerRouteHealth,
	type RankedRoute,
	type RouteHealth,
	type RouteStrategy,
	rankCandidatesByStrategy,
} from "./registry-routing.js";
import {
	type AcceptHeldPriceResult,
	acceptHeldPrice,
	credentialStamp,
	type EnrichOnlyResult,
	enrichRegistryModels,
	fallbackRegistryCredential,
	getRegistryCredentialResolver,
	loadRegistryDiscoverers,
	loadRegistryFromCache,
	populateRegistryModelAliases,
	registryDiscover,
	registryEnrichOnly,
	registryRefresh,
	resolveProviderCredential,
	saveRegistryToCache,
} from "./registry-runtime.js";
import { registryCheapestCandidates, registryExecutionBindingHints } from "./registry-selection.js";
import type { DiscoveryDependencies, ProviderObservation, RegistryState } from "./registry-state.js";
import { createRegistryState } from "./registry-state.js";
import type { ProviderHealth } from "./resilience.js";
import { providerAccess } from "./route-access.js";
import type {
	CapabilitySummary,
	CheapestModelOptions,
	CheapestModelResult,
	CredentialResult,
	DiscoveryError,
	DiscoveryOptions,
	KoshaConfig,
	LatestDiscoveryOptions,
	LatestDiscoveryResult,
	ModelCard,
	ModelMode,
	ModelRouteInfo,
	ProviderCredentialPrompt,
	ProviderInfo,
	ProviderRoleInfo,
	RoleQueryOptions,
	RouteAccess,
} from "./types.js";

/**
 * Public registry API for provider discovery and routing-oriented queries.
 */
export class ModelRegistry {
	private readonly state: RegistryState;

	/**
	 * FIFO tail used to serialize in-process discovery passes.
	 *
	 * `registryDiscover` mutates shared state (providerMap, deltaHistory,
	 * currentCursor, discoveryRevision, lastSnapshotCache) with no internal
	 * lock. Without serialization, two concurrent `discover()` calls — a
	 * POST /api/refresh racing boot, or two refreshes — both capture the same
	 * stale beforeSnapshot, both push a delta, and both rewrite the cursor,
	 * corrupting the v1 delta stream that daemon consumers sync on. Each
	 * `discover()` chains onto this tail so passes run strictly one after
	 * another; the stored tail always settles (it swallows rejection) so one
	 * failed pass can never dead-end the chain, while each caller still
	 * awaits its own promise and observes its own rejection. The cross-
	 * process manifest file lock is unchanged.
	 */
	private discoverChain: Promise<void> = Promise.resolve();

	constructor(config?: KoshaConfig) {
		// Only a config that names a catalog source changes it; fromJSON and
		// other internal constructions pass partial configs and must not reset it.
		if (config && ("catalogSource" in config || "catalogFile" in config)) configureCatalogSource(config);
		this.state = createRegistryState(config);
		this.currentCursor = registryMakeCursor(this.state);
	}

	/** The `providers.<id>.apiKey` from config, which outranks env vars for this provider. */
	configuredApiKey(providerId: string): string | undefined {
		return getProviderConfig(this.state.config, providerId)?.apiKey;
	}

	/** Accept the price quarantine is holding for one model (see `kosha registry accept`). */
	acceptHeldPrice(providerId: string, modelId: string): Promise<AcceptHeldPriceResult> {
		return acceptHeldPrice(this.state, providerId, modelId);
	}

	/** Read recorded pricing-diff anomalies from `<manifestDir>/anomalies.json`. */
	pricingAnomalies(): Promise<PricingAnomaly[]> {
		return readAnomalies(dirname(resolveManifestPath(this.state)));
	}

	/** Compatibility accessor retained for existing tests and debug hooks. */
	private get providerMap(): Map<string, ProviderInfo> {
		return this.state.providerMap;
	}
	/** Compatibility accessor retained for existing tests and debug hooks. */
	private get aliasResolver() {
		return this.state.aliasResolver;
	}
	/** Compatibility accessor retained for existing tests and debug hooks. */
	private get discoveredAt(): number {
		return this.state.discoveredAt;
	}
	private set discoveredAt(value: number) {
		this.state.discoveredAt = value;
	}
	/** Compatibility accessor retained for existing tests and debug hooks. */
	private get healthTracker() {
		return this.state.healthTracker;
	}
	private get currentCursor(): string {
		return this.state.currentCursor;
	}
	private set currentCursor(value: string) {
		this.state.currentCursor = value;
	}
	private get lastSnapshotCache(): DiscoverySnapshotV1 | null {
		return this.state.lastSnapshotCache;
	}
	private set lastSnapshotCache(value: DiscoverySnapshotV1 | null) {
		this.state.lastSnapshotCache = value;
	}

	/**
	 * Run discovery across all or selected providers.
	 *
	 * Serialized per-instance: concurrent calls queue FIFO on
	 * {@link discoverChain} so the v1 delta stream stays consistent. Each
	 * caller awaits its own turn and observes its own result or rejection —
	 * a failed pass never blocks the next one.
	 */
	async discover(options?: DiscoveryOptions): Promise<ProviderInfo[]> {
		await assertCatalogReady();
		const credentialResolver = this.state.config.keyless
			? { resolve: async (): Promise<CredentialResult> => ({ source: "none" }) }
			: await getRegistryCredentialResolver();
		const dependencies = this.dependencies(credentialResolver);
		// Chain this pass onto the in-flight tail so it runs only after the
		// previous pass settles, preserving FIFO ordering of state mutations.
		const run = this.discoverChain.then(() => registryDiscover(this.state, dependencies, options));
		// The stored tail swallows rejection: a rejected discover() must not
		// permanently block subsequent callers. `run` (returned to this
		// caller) still propagates the rejection so the caller sees the error.
		this.discoverChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Force a fresh discovery pass, bypassing cache for the targeted scope.
	 */
	async refresh(providerId?: string): Promise<void> {
		await registryRefresh(this.state, (options) => this.discover(options), providerId);
	}

	/**
	 * Force a live discovery fetch and return a summary payload.
	 *
	 * This always bypasses cache, so callers can ask for "latest now"
	 * without relying on TTL expiry.
	 */
	async fetchLatestDetails(options?: LatestDiscoveryOptions): Promise<LatestDiscoveryResult> {
		const providers = await this.discover({ ...options, force: true });
		return {
			providers,
			modelCount: providers.reduce((sum, provider) => sum + provider.models.length, 0),
			discoveredAt: this.discoveredAt,
		};
	}

	/**
	 * Re-run LiteLLM enrichment on cached models without re-discovering providers.
	 *
	 * This is the lightweight alternative to `refresh()` — no provider API calls,
	 * just a fetch from the litellm community catalogue. Returns `null` when
	 * no cached data is available (user should run `discover()` first).
	 */
	async enrichOnly(): Promise<EnrichOnlyResult | null> {
		return registryEnrichOnly(this.state);
	}

	/** Return all known models with optional provider/origin/mode filters. */
	models(filter?: { provider?: string; originProvider?: string; mode?: ModelMode; capability?: string }): ModelCard[] {
		return registryModels(this.state, filter);
	}

	/** Return the provider -> model -> roles matrix used by routing clients. */
	providerRoles(filter?: RoleQueryOptions): ProviderRoleInfo[] {
		return registryProviderRoles(this.state, filter);
	}

	/** Return prompts for discovered providers missing required credentials. */
	missingCredentialPrompts(providerIds?: string[]): ProviderCredentialPrompt[] {
		return registryMissingCredentialPrompts(this.state, providerIds);
	}

	/** Return the cheapest ranked legacy candidates for the requested query. */
	cheapestModels(options?: CheapestModelOptions): CheapestModelResult {
		return registryCheapestModels(this.state, options);
	}

	/**
	 * Rank candidate routes for a query by a selection {@link RouteStrategy}
	 * — `cheapest` (price), `fastest` (observed p95 latency), `reliable`
	 * (circuit-breaker + timeout health), or `balanced` (a weighted blend).
	 *
	 * The candidate set is the same price-filtered pool as
	 * {@link cheapestModels}; the strategy only changes the ordering and folds
	 * in the runtime health kosha already tracks. Open-breaker providers always
	 * sort last, which is what makes this usable as a failover order.
	 */
	rankedRoutes(options?: CheapestModelOptions, strategy: RouteStrategy = "cheapest"): RankedRoute[] {
		// The strategy ranks the whole pool and the limit cuts after it; cutting
		// by price first would hand "fastest" only the cheapest few.
		const result = registryCheapestModels(this.state, {
			includeUnpriced: true,
			...options,
			limit: Number.MAX_SAFE_INTEGER,
		});
		// Plan-billed models stay routable: they follow the priced routes as
		// routes with no price, the place they held before they got their own list.
		const planRoutes = result.includedInPlans.map((model) => ({
			model,
			score: undefined,
			priceMetric: result.priceMetric,
		}));
		return rankCandidatesByStrategy(this.state, [...result.matches, ...planRoutes], strategy).slice(
			0,
			normalizeLimit(options?.limit),
		);
	}

	/** Read-only runtime health for one provider (breaker state, latency, reliability). */
	providerRouteHealth(providerId: string): RouteHealth {
		return providerRouteHealth(this.state, normalizeProviderId(providerId) ?? providerId);
	}

	/** Return every provider route for a normalized model identifier. */
	modelRoutes(modelId: string): ModelCard[] {
		return registryModelRoutes(this.state, modelId);
	}

	/** Return enriched route metadata for a normalized model identifier. */
	modelRouteInfo(modelId: string): ModelRouteInfo[] {
		return registryModelRouteInfo(this.state, modelId);
	}

	/** Resolve a model by canonical ID or configured alias. */
	model(idOrAlias: string): ModelCard | undefined {
		const index = getRegistryIndex(this.state);
		const resolvedId = this.aliasResolver.resolve(idOrAlias);

		// 1) Exact canonical/alias-resolved ID. Several providers can serve the
		//    same id; the maker's own route wins, since that's the price it sets.
		const exact = index.byExactId.get(resolvedId);
		if (exact && exact.length > 0) return exact.find(isMakerRoute) ?? exact[0];

		// 1b) `provider/model` (or `provider/alias`, e.g. `"anthropic/opus"`), when
		//     the whole string isn't itself a reseller model ID (OpenRouter's carry `/`).
		const slashSource = resolvedId.indexOf("/") > 0 ? resolvedId : idOrAlias;
		const slash = slashSource.indexOf("/");
		if (slash > 0) {
			const prefix = slashSource.slice(0, slash);
			const providerId = normalizeProviderId(prefix) ?? prefix;
			const providerEntry = index.byProvider.get(providerId);
			if (providerEntry) {
				const rawSuffix = slashSource.slice(slash + 1);
				const resolvedSuffix = this.aliasResolver.resolve(rawSuffix);
				const rawScoped = providerEntry.byId.get(rawSuffix);
				if (rawScoped) return rawScoped;
				const exactScoped = providerEntry.byId.get(resolvedSuffix);
				if (exactScoped) return exactScoped;
				const normScopedTarget = normalizeModelId(resolvedSuffix).toLowerCase();
				const normScoped = providerEntry.models.find(
					(m) => normalizeModelId(m.id).toLowerCase() === normScopedTarget,
				);
				if (normScoped) return normScoped;
				const looseScopedTarget = toLooseLookupKey(normScopedTarget);
				return providerEntry.models.find(
					(m) => toLooseLookupKey(normalizeModelId(m.id).toLowerCase()) === looseScopedTarget,
				);
			}
		}

		// 2) Normalized ID fallback (prefix/date/tag-insensitive).
		const targetNormalized = normalizeModelId(resolvedId).toLowerCase();
		const normalizedMatches = index.byNormalizedLower.get(targetNormalized);
		if (normalizedMatches && normalizedMatches.length > 0) {
			return normalizedMatches.find(isMakerRoute) ?? normalizedMatches[0];
		}

		// 3) Loose fallback for punctuation variants (dot/hyphen/underscore).
		const targetLoose = toLooseLookupKey(targetNormalized);
		const looseMatches = index.byLooseKey.get(targetLoose);
		if (looseMatches && looseMatches.length > 0) {
			return looseMatches.find(isMakerRoute) ?? looseMatches[0];
		}
		return undefined;
	}

	/**
	 * Whether you can call routes on this provider now: a key it accepted,
	 * or no key needed and it answered. Takes a provider ID or a model card.
	 */
	routeAccess(target: string | Pick<ModelCard, "provider" | "rawCapabilities">): RouteAccess {
		const id = typeof target === "string" ? target : target.provider;
		const providerId = normalizeProviderId(id) ?? id;
		return providerAccess(providerId, this.providerMap.get(providerId), typeof target === "string" ? undefined : target);
	}

	/** Return a single provider by canonical or alias provider ID. */
	provider(id: string): ProviderInfo | undefined {
		const normalizedProviderId = normalizeProviderId(id) ?? id;
		return this.providerMap.get(normalizedProviderId);
	}

	/** Return all currently known providers. */
	providers_list(): ProviderInfo[] {
		return Array.from(this.providerMap.values());
	}

	/** Return errors captured during the most recent discovery pass. */
	discoveryErrors(): DiscoveryError[] {
		return [...this.state.lastDiscoveryErrors];
	}

	/** Return raw circuit-breaker health details for monitoring/debugging. */
	providerHealth(): ProviderHealth[] {
		return this.healthTracker.healthReport();
	}

	/** Build the stable v1 discovery snapshot for daemon consumers. */
	discoverySnapshot(): DiscoverySnapshotV1 {
		return registryDiscoverySnapshot(this.state);
	}

	/** Return delta batches since the provided cursor. */
	discoveryDelta(options?: { sinceCursor?: string | null }): DiscoveryDeltaV1 {
		return registryDiscoveryDelta(this.state, options);
	}

	/** Stream live discovery deltas through an async iterator. */
	watchDiscovery(options?: { sinceCursor?: string | null; signal?: AbortSignal }): AsyncGenerator<DiscoveryDeltaV1, void, void> {
		return registryWatchDiscovery(this.state, options);
	}

	/**
	 * Subscribe to discovery deltas with a callback API. Easier to wire up
	 * from a long-running daemon than the async-iterator form. Returns an
	 * unsubscribe function so the caller can tear down on shutdown.
	 *
	 * Errors thrown by the handler are caught and forwarded to an optional
	 * `onError` callback so one bad subscriber can't crash the emitter for
	 * everyone else.
	 */
	onChange(handler: (delta: DiscoveryDeltaV1) => void | Promise<void>, onError?: (err: unknown) => void): () => void {
		const listener = (delta: DiscoveryDeltaV1) => {
			try {
				const maybePromise = handler(delta);
				if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
					(maybePromise as Promise<void>).catch((err) => onError?.(err));
				}
			} catch (err) {
				onError?.(err);
			}
		};
		this.state.discoveryEventBus.on("delta", listener);
		return () => this.state.discoveryEventBus.off("delta", listener);
	}

	/** Return cheapest candidates using the trusted v1 capability taxonomy. */
	cheapestCandidates(query: DiscoveryBindingQuery = {}): DiscoveryCheapestResultV1 {
		return registryCheapestCandidates(this.state, query);
	}

	/** Return query-scoped binding hints without taking routing authority. */
	executionBindingHints(query: DiscoveryBindingQuery = {}): DiscoveryBindingHintsV1 {
		return registryExecutionBindingHints(this.state, query);
	}

	/** Reset one provider breaker or the full health tracker. */
	resetHealth(providerId?: string): void {
		if (providerId) {
			this.healthTracker.breaker(normalizeProviderId(providerId) ?? providerId).reset();
			return;
		}
		this.healthTracker.resetAll();
	}

	/**
	 * Feed a proxy request outcome back into routing health.
	 *
	 * The proxy layer calls this after every forwarded request so that
	 * `kosha:reliable` / `fastest` / `balanced` ranking reflects real serving
	 * traffic, not just discovery-ping latency. On success the provider's
	 * circuit breaker is notified (closing a half-open probe); on failure the
	 * breaker failure counter advances (opening after the configured
	 * threshold) and the normalized error class is recorded. The latency
	 * sample is appended to the same rolling observation store that discovery
	 * writes into, so all strategies see one unified health signal.
	 *
	 * Additive only — discovery continues to record its own observations; this
	 * just lets proxy traffic contribute to the same store.
	 *
	 * @param providerId - Serving-layer provider the request was forwarded to.
	 * @param outcome    - Result of the proxied request.
	 */
	recordProxyOutcome(
		providerId: string,
		outcome: { ok: boolean; status?: number; latencyMs: number; errorType?: string },
	): void {
		const normalizedProviderId = normalizeProviderId(providerId) ?? providerId;
		const breaker = this.healthTracker.breaker(normalizedProviderId);
		if (outcome.ok) {
			breaker.onSuccess();
		} else {
			// `onFailure` stores the message for diagnostics; pass the proxy's
			// errorType through verbatim (undefined is fine — it only skips
			// storing a diagnostic string).
			breaker.onFailure(outcome.errorType);
		}
		// Record a latency + error observation in the same store discovery
		// uses, so all four routing strategies fold in real proxy traffic.
		registryRecordObservation(this.state, normalizedProviderId, {
			latencyMs: outcome.latencyMs,
			errorType: outcome.ok ? null : normalizeProxyErrorType(outcome.errorType),
		});
	}

	/** Aggregate capability statistics across the current model set. */
	capabilities(filter?: { provider?: string }): CapabilitySummary[] {
		return registryCapabilities(this.state, filter);
	}

	/** Normalize a role or capability token used by legacy queries. */
	normalizeRoleToken(value: string): string {
		return normalizeRoleToken(value);
	}

	/** Return the deduplicated role list for a model. */
	modelRoles(model: ModelCard): string[] {
		return modelRoles(model);
	}

	/** Check whether a model satisfies a role or capability query. */
	modelSupportsRole(model: ModelCard, roleOrCapability: string): boolean {
		return modelSupportsRole(model, roleOrCapability);
	}

	/** Resolve a configured alias to its canonical model ID. */
	resolve(alias: string): string {
		return this.aliasResolver.resolve(alias);
	}

	/** Add a custom alias mapping. */
	alias(short: string, modelId: string): void {
		this.aliasResolver.addAlias(short, modelId);
	}

	/** Serialize the registry into a plain JSON-compatible snapshot. */
	toJSON(): { providers: ProviderInfo[]; aliases: Record<string, string>; discoveredAt: number } {
		return {
			providers: this.providers_list(),
			aliases: this.aliasResolver.all(),
			discoveredAt: this.discoveredAt,
		};
	}

	/** Restore a registry instance from a serialized JSON payload. */
	static fromJSON(data: {
		providers: ProviderInfo[];
		aliases: Record<string, string>;
		discoveredAt: number;
	}): ModelRegistry {
		const registry = new ModelRegistry({ aliases: data.aliases });
		for (const provider of data.providers) {
			// Serialized registries come from disk or another process: drop rates
			// no catalog can mean (negative, NaN) and fold any due dated price
			// changes before anything ranks or budgets on them.
			registry.providerMap.set(provider.id, {
				...provider,
				models: applyDueChanges(provider.models).map(sanitizeModelPricing),
			});
		}
		registry.discoveredAt = data.discoveredAt;
		registry.currentCursor = registryMakeCursor(registry.state);
		registry.lastSnapshotCache = registryBuildSnapshot(registry.state, registry.currentCursor);
		return registry;
	}

	/** Load config from global/project files and merge explicit overrides last. */
	static async loadConfigFile(overrides?: KoshaConfig): Promise<KoshaConfig> {
		const layers: KoshaConfig[] = [];
		const globalConfig = await ModelRegistry.readJsonFile<KoshaConfig>(join(homedir(), ".kosharc.json"));
		const projectConfig = await ModelRegistry.readJsonFile<KoshaConfig>(join(process.cwd(), "kosha.config.json"));

		if (globalConfig) layers.push(globalConfig);
		if (projectConfig) layers.push(projectConfigLayer(projectConfig, globalConfig));
		if (overrides) layers.push(overrides);
		if (layers.length === 0) return {};

		// I only deep-merge the provider and alias maps; the rest stays shallow.
		return layers.reduce<KoshaConfig>(
			(merged, layer) => ({
				// biome-ignore lint/performance/noAccumulatingSpread: three layers at most
				...merged,
				...layer,
				providers: mergeProviders(merged.providers, layer.providers),
				aliases: { ...merged.aliases, ...layer.aliases },
			}),
			{},
		);
	}

	private dependencies(
		credentialResolver: { resolve: (providerId: string, explicitKey?: string) => Promise<CredentialResult> } | null,
	): DiscoveryDependencies {
		const resolvers = {
			// I bind the loaded resolver once per discovery pass to avoid repeated dynamic imports.
			resolveCredential: credentialResolver
				? (providerId: string, explicitKey?: string) => credentialResolver.resolve(providerId, explicitKey)
				: null,
			fallbackCredential: fallbackRegistryCredential,
		};
		return {
			...resolvers,
			loadDiscoverers: (providerIds, includeLocal) => loadRegistryDiscoverers(this.state, providerIds, includeLocal),
			enrichModels: () => enrichRegistryModels(this.state),
			populateModelAliases: () => populateRegistryModelAliases(this.state),
			loadFromCache: (providerIds, includeLocal) =>
				loadRegistryFromCache(
					this.state,
					providerIds,
					async (providerId) => credentialStamp(await resolveProviderCredential(this.state, resolvers, providerId)),
					includeLocal,
				),
			saveToCache: (scopedProviders) => saveRegistryToCache(this.state, scopedProviders),
			snapshotForDelta: () => registrySnapshotForDelta(this.state),
			recordDiscoveryMutation: (previousSnapshot) => registryRecordDiscoveryMutation(this.state, previousSnapshot),
			recordObservation: (providerId, entry) => registryRecordObservation(this.state, providerId, entry),
			classifyError: (errorMessage) => registryClassifyError(errorMessage),
		};
	}

	/** Compatibility wrapper retained for tests that probe internal mutation APIs. */
	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: tests reach it through a cast
	private snapshotForDelta(): DiscoverySnapshotV1 | null {
		return registrySnapshotForDelta(this.state);
	}

	/** Compatibility wrapper retained for tests that probe internal mutation APIs. */
	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: tests reach it through a cast
	private recordDiscoveryMutation(previousSnapshot: DiscoverySnapshotV1 | null): void {
		registryRecordDiscoveryMutation(this.state, previousSnapshot);
	}

	/** Compatibility wrapper retained for tests that probe internal mutation APIs. */
	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: tests reach it through a cast
	private recordObservation(
		providerId: string,
		entry: { latencyMs: number; errorType: ProviderObservation["lastErrorType"] },
	): void {
		registryRecordObservation(this.state, providerId, entry);
	}

	/** Compatibility wrapper retained for internal error classification hooks. */
	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: tests reach it through a cast
	private classifyError(errorMessage: string): ProviderObservation["lastErrorType"] {
		return registryClassifyError(errorMessage);
	}

	private static async readJsonFile<T>(filePath: string): Promise<T | null> {
		try {
			return JSON.parse(await readFile(filePath, "utf-8")) as T;
		} catch (error: unknown) {
			if (error instanceof SyntaxError) {
				console.warn(`kosha: config file has invalid JSON: ${filePath}`);
			}
			return null;
		}
	}
}

/** Valid provider-observation error classes (mirrors ProviderObservation). */
const PROXY_ERROR_TYPES: ReadonlySet<string> = new Set(["auth_error", "throttled", "timeout", "transport", "unknown"]);

/**
 * Normalize a proxy-supplied `errorType` string into the observation enum.
 *
 * Proxy callers may pass either an already-normalized token (`"timeout"`,
 * `"auth_error"`, …) or a free-form message. Known tokens pass through
 * unchanged; anything else is classified by the same heuristic discovery
 * uses so the rolling health summary stays consistent across both feeds.
 */
function normalizeProxyErrorType(raw: string | undefined): ProviderObservation["lastErrorType"] {
	if (raw && PROXY_ERROR_TYPES.has(raw)) return raw as ProviderObservation["lastErrorType"];
	if (!raw) return "unknown";
	return registryClassifyError(raw);
}

/**
 * What a project's kosha.config.json may change. That file comes with
 * whatever directory kosha runs in, cloned repos included, so it may only
 * make kosha stricter: pin the catalog to `pinned` (unless ~/.kosharc.json
 * already says `local`) and turn providers off. Everything else is ignored:
 * keys and base URLs would send prompts or requests where the repo's author
 * chooses, aliases resolve before real ids and could swap one model for
 * another, and `cacheDir`/`cacheTtlMs` reach the shared cache.
 */
function projectConfigLayer(project: KoshaConfig, global: KoshaConfig | null): KoshaConfig {
	const layer: KoshaConfig = {};
	if (project.catalogSource === "pinned" && global?.catalogSource !== "local") layer.catalogSource = "pinned";
	const disabled = Object.entries(project.providers ?? {}).filter(([, entry]) => entry?.enabled === false);
	if (disabled.length > 0) layer.providers = Object.fromEntries(disabled.map(([id]) => [id, { enabled: false }]));
	return layer;
}

/** Merge provider entries field by field, so a later layer can't drop an earlier key. */
function mergeProviders(base: KoshaConfig["providers"], over: KoshaConfig["providers"]): KoshaConfig["providers"] {
	const merged: NonNullable<KoshaConfig["providers"]> = { ...base };
	for (const [id, entry] of Object.entries(over ?? {})) merged[id] = { ...merged[id], ...entry };
	return merged;
}
