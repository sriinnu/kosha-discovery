/**
 * cli-commands.ts — Command implementations for the kosha CLI.
 *
 * Each exported `cmd*` function corresponds to a top-level CLI sub-command.
 * Formatting utilities are imported from `./cli-format.js` to keep
 * presentation logic separate from command orchestration.
 *
 * This module also serves as the barrel re-export for commands that were
 * split into dedicated files (`cli-cmd-model.ts`, `cli-cmd-query.ts`,
 * `cli-help.ts`) to keep each file under 450 LOC.
 *
 * @module cli-commands
 */

import type { Column } from "./cli-format.js";
import {
	BOLD,
	CYAN,
	c,
	DIM,
	formatContextWindow,
	formatPrice,
	formatPricingTier,
	formatRelativeTime,
	formatTimestamp,
	GREEN,
	line,
	RED,
	renderTable,
	YELLOW,
} from "./cli-format.js";
import { hasUnitPricing } from "./discovery-contract.js";
import { isLocalProvider } from "./provider-catalog.js";
import type { ModelRegistry } from "./registry.js";
import type { ModelMode, ModelPricing, ProviderInfo } from "./types.js";

// ---------------------------------------------------------------------------
//  Shared helpers — exported so split modules can import them
// ---------------------------------------------------------------------------

/**
 * Standard column layout reused by both `cmdList` and `cmdSearch`.
 * Extracted to avoid duplicating the same six-column definition.
 */
export const MODEL_TABLE_COLUMNS: Column[] = [
	{ header: "Provider", width: 12 },
	{ header: "Model", width: 38 },
	{ header: "Mode", width: 10 },
	{ header: "Context", width: 10 },
	{ header: "$/M in", width: 8, align: "right" },
	{ header: "$/M out", width: 8, align: "right" },
];

/**
 * Extended pricing column layout used when `--pricing` flag is passed.
 * Replaces context-window with tier, cache, and batch columns.
 */
const PRICING_TABLE_COLUMNS: Column[] = [
	{ header: "Provider", width: 12 },
	{ header: "Model", width: 34 },
	{ header: "Mode", width: 10 },
	{ header: "Tier", width: 6 },
	{ header: "$/M in", width: 8, align: "right" },
	{ header: "$/M out", width: 8, align: "right" },
	{ header: "Cache R", width: 8, align: "right" },
	{ header: "Cache W", width: 8, align: "right" },
	{ header: "Batch in", width: 8, align: "right" },
	{ header: "Batch out", width: 9, align: "right" },
];

/**
 * Return a human-readable label for a provider's credential source.
 * Providers that need no remote auth (e.g. local Ollama) show `"none (local)"`.
 *
 * @param provider  The provider info object.
 * @returns         A short label suitable for table display.
 */
export function formatCredentialSource(provider: ProviderInfo): string {
	if (!provider.credentialSource || provider.credentialSource === "none") {
		return isLocalProvider(provider.id) ? c(DIM, "none (local)") : c(DIM, "none (public catalog)");
	}
	return `${provider.credentialSource}`;
}

/**
 * Ensure the registry has at least one provider loaded.
 *
 * The registry's `discover()` transparently hydrates from the on-disk cache
 * at `~/.kosha/cache` when that cache is still within TTL, and only hits
 * provider APIs on a cold start or a stale cache. I look at the resulting
 * `discoveredAt` timestamp to tell the user which path actually ran — the
 * old "No cached data. Running discovery..." message was misleading because
 * it fired on every invocation regardless of whether the cache was used.
 *
 * Honesty here matters: users need to trust that `kosha list` is fast
 * because the cache exists, and that `kosha update` is the way to refresh.
 *
 * @param registry  The shared model registry instance.
 */
export async function ensureDiscovered(registry: ModelRegistry): Promise<void> {
	if (registry.providers_list().length > 0) return;

	const beforeMs = Date.now();
	await registry.discover();
	const { discoveredAt } = registry.toJSON();
	const providers = registry.providers_list();
	const totalModels = providers.reduce((sum, p) => sum + p.models.length, 0);

	// If the timestamp on the hydrated registry is older than "basically now",
	// we know the disk cache was loaded rather than a live discovery running.
	const usedCache = discoveredAt > 0 && beforeMs - discoveredAt > 2_000;

	if (usedCache) {
		const age = formatRelativeTime(discoveredAt, beforeMs);
		console.error(c(DIM, `Loaded ${totalModels} models from cache (${age}). Run "kosha update" to refresh.`));
	} else {
		console.error(c(DIM, `Discovered ${totalModels} models from ${providers.length} providers.`));
		console.error(c(DIM, `Saved to ~/.kosha/cache and exported manifest to ~/.kosha/registry.json`));
	}
}

/**
 * Build a model-table row from a model card (shared by list/search).
 * @param m  A model card object.
 * @returns  An array of formatted cell strings.
 */
export function modelRow(m: {
	provider: string;
	id: string;
	mode: string;
	contextWindow: number;
	pricing?: ModelPricing;
}): string[] {
	const unitOnly =
		m.pricing && m.pricing.inputPerMillion === 0 && m.pricing.outputPerMillion === 0 && hasUnitPricing(m.pricing);
	return [
		c(CYAN, m.provider),
		m.id,
		m.mode,
		formatContextWindow(m.contextWindow),
		unitOnly ? c(YELLOW, "unit") : formatPrice(m.pricing?.inputPerMillion),
		unitOnly ? c(YELLOW, "unit") : formatPrice(m.pricing?.outputPerMillion),
	];
}

/**
 * Build an extended pricing-table row from a model card.
 * Includes tier label, cache read/write, and batch pricing columns.
 * @param m  A model card with full pricing detail.
 * @returns  An array of formatted cell strings for the pricing column layout.
 */
function pricingRow(m: {
	provider: string;
	id: string;
	mode: string;
	pricing?: ModelPricing;
}): string[] {
	const unitOnly =
		m.pricing && m.pricing.inputPerMillion === 0 && m.pricing.outputPerMillion === 0 && hasUnitPricing(m.pricing);
	return [
		c(CYAN, m.provider),
		m.id,
		m.mode,
		formatPricingTier(m.pricing),
		unitOnly ? c(YELLOW, "unit") : formatPrice(m.pricing?.inputPerMillion),
		unitOnly ? c(YELLOW, "unit") : formatPrice(m.pricing?.outputPerMillion),
		formatPrice(m.pricing?.cacheReadPerMillion),
		formatPrice(m.pricing?.cacheWritePerMillion),
		formatPrice(m.pricing?.batchInputPerMillion),
		formatPrice(m.pricing?.batchOutputPerMillion),
	];
}

/** Print a provider summary line (used by discover & refresh). */
function printProviderSummary(providers: ProviderInfo[]): void {
	let totalModels = 0;
	let degradedCount = 0;
	for (const p of providers) {
		totalModels += p.models.length;
		if (p.degradedReason) {
			// A rejected key used to print the same green tick as a working one.
			degradedCount += 1;
			console.log(
				`  ${c(YELLOW, "!")} ${c(CYAN, p.name)}: ${p.models.length} models${c(DIM, ` (${degradedHint(p.degradedReason, p.degradedSource)})`)}`,
			);
			console.log(c(DIM, `      ${truncateReason(p.degradedReason)}`));
			continue;
		}
		// Three-state indicator: green ✓ if models found, yellow ○ if no creds but
		// provider is optional (e.g. Ollama not running), red ✗ if auth required but missing
		const status =
			p.models.length > 0 ? c(GREEN, "\u2713") : p.credentialSource === "none" ? c(YELLOW, "\u25CB") : c(RED, "\u2717");
		const hint =
			p.models.length === 0 && p.credentialSource !== "none" && !p.authenticated
				? c(DIM, " (no credentials)")
				: p.models.length === 0 && p.credentialSource === "none"
					? c(DIM, " (not running)")
					: "";
		console.log(`  ${status} ${c(CYAN, p.name)}: ${p.models.length} models${hint}`);
	}
	console.log(c(DIM, `\n${line("\u2500", 50)}`));
	console.log(`${c(BOLD, String(totalModels))} models from ${c(BOLD, String(providers.length))} providers`);
	if (degradedCount > 0) {
		console.log(
			c(
				YELLOW,
				`${degradedCount} provider${degradedCount === 1 ? "" : "s"} listed without a working live call — see \`kosha doctor\``,
			),
		);
	}
}

/** Short reason for a degraded provider line. */
export function degradedHint(reason: string, source?: "catalog" | "cache"): string {
	const from =
		source === "cache"
			? "the last good listing"
			: source === "catalog"
				? "the public catalog"
				: "the public catalog or cache";
	return /API error:\s*40[13]\b/.test(reason)
		? `key rejected, listed from ${from}`
		: `live listing failed, listed from ${from}`;
}

/** One line of the provider's error, trimmed for a terminal. */
export function truncateReason(reason: string, max = 160): string {
	const flat = reason.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ── discover ─────────────────────────────────────────────────────────────

/**
 * Discover all configured providers and print a summary.
 * With `--json` the entire registry snapshot is emitted as JSON.
 *
 * @param registry  The model registry to discover into.
 * @param flags     CLI flags (supports `--json`).
 */
export async function cmdDiscover(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const forceRefresh = flags.refresh === true || flags.force === true;
	const providerFilter = typeof flags.provider === "string" ? flags.provider : undefined;
	// stdout is the JSON under --json; progress would break `| jq`.
	if (!flags.json) {
		console.log(c(DIM, forceRefresh ? "Refreshing providers and models..." : "Discovering providers and models..."));
	}
	let providers: ProviderInfo[];
	if (forceRefresh) {
		await registry.refresh(providerFilter);
		providers = registry.providers_list();
	} else {
		providers = await registry.discover(providerFilter ? { providers: [providerFilter] } : undefined);
	}

	if (flags.json) {
		console.log(JSON.stringify(registry.toJSON(), null, 2));
		return;
	}
	printProviderSummary(providers);
	console.log(c(DIM, `\nCached to ~/.kosha/cache  ·  Manifest: ~/.kosha/registry.json`));
}

// ── latest ───────────────────────────────────────────────────────────────

/**
 * Fetch the latest provider/model details by forcing live discovery.
 *
 * Unlike regular list/search commands, this bypasses cache and always
 * performs a fresh discovery pass (plus LiteLLM enrichment).
 *
 * @param registry  The model registry to discover into.
 * @param flags     CLI flags (supports `--provider`, `--json`).
 */
export async function cmdLatest(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	if (!flags.json) {
		console.log(
			c(
				DIM,
				provider
					? `Fetching latest details for provider "${provider}"...`
					: "Fetching latest details for all providers...",
			),
		);
	}

	const result = await registry.fetchLatestDetails({
		providers: provider ? [provider] : undefined,
	});

	if (flags.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	printProviderSummary(result.providers);
	console.log(c(DIM, `\nFetched at: ${formatTimestamp(result.discoveredAt)}`));
}

// ── enrich ───────────────────────────────────────────────────────────────

/**
 * Re-run LiteLLM enrichment on cached models without re-discovering providers.
 *
 * This is the lightweight alternative to `kosha refresh` when you only need
 * updated pricing data — no provider API calls, just a single fetch from the
 * litellm community catalogue plus a cache + manifest update.
 *
 * @param registry  The model registry with cached data.
 * @param flags     CLI flags (supports `--json`).
 */
export async function cmdEnrich(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	if (!flags.json) console.log(c(DIM, "Re-enriching cached models with LiteLLM pricing data..."));
	const result = await registry.enrichOnly();

	if (result === null) {
		console.error(c(YELLOW, "No cached data found. Run `kosha discover` first."));
		process.exit(1);
	}

	if (flags.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	const totalModels = result.modelCount;
	const cacheUpdated = result.cachePricingUpdated;
	const batchUpdated = result.batchPricingUpdated;

	console.log(c(DIM, `\nEnriched ${c(BOLD, String(totalModels))} models:`));
	if (cacheUpdated > 0) {
		console.log(c(DIM, `  Cache pricing updated: ${cacheUpdated} models`));
	}
	if (batchUpdated > 0) {
		console.log(c(DIM, `  Batch pricing updated:  ${batchUpdated} models`));
	}
	if (cacheUpdated === 0 && batchUpdated === 0) {
		console.log(c(DIM, "  No new pricing data found."));
	}
	console.log(c(DIM, `\nCache and manifest updated at ~/.kosha/`));
}

// ── list ─────────────────────────────────────────────────────────────────

/**
 * List all known models in a formatted table.
 * Supports filtering by `--provider`, `--origin`, `--mode`, and `--capability`.
 *
 * @param registry  The model registry to query.
 * @param flags     CLI flags (supports `--provider`, `--origin`, `--mode`, `--capability`, `--pricing`, `--json`).
 */
export async function cmdList(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	const originProvider = typeof flags.origin === "string" ? flags.origin : undefined;
	const mode = typeof flags.mode === "string" ? (flags.mode as ModelMode) : undefined;
	const capability = typeof flags.capability === "string" ? flags.capability : undefined;
	const showPricing = flags.pricing === true;

	await ensureDiscovered(registry);
	const models = registry.models({ provider, originProvider, mode, capability });

	if (flags.json) {
		console.log(JSON.stringify(models, null, 2));
		return;
	}
	if (models.length === 0) {
		console.log(c(YELLOW, "No models found matching the given filters."));
		return;
	}

	const listColumns = showPricing ? PRICING_TABLE_COLUMNS : MODEL_TABLE_COLUMNS;
	const listRowFn = showPricing ? pricingRow : modelRow;
	console.log(renderTable(listColumns, models.map(listRowFn)));
	const providerCount = new Set(models.map((m) => m.provider)).size;
	console.log(c(DIM, line("\u2500", showPricing ? 110 : 90)));
	console.log(`${c(BOLD, String(models.length))} models from ${c(BOLD, String(providerCount))} providers`);
}

// ── search ───────────────────────────────────────────────────────────────

/**
 * Search for models whose id, name, or aliases contain the query string.
 * Case-insensitive substring matching. Optionally pre-filtered by `--origin`.
 *
 * @param registry  The model registry to search.
 * @param query     The search term (substring).
 * @param flags     CLI flags (supports `--origin`, `--pricing`, `--json`).
 */
export async function cmdSearch(
	registry: ModelRegistry,
	query: string,
	flags: Record<string, string | boolean>,
): Promise<void> {
	if (!query) {
		console.error(c(RED, "Usage: kosha search <query>"));
		process.exit(1);
	}

	await ensureDiscovered(registry);
	const needle = query.toLowerCase();
	const originProvider = typeof flags.origin === "string" ? flags.origin : undefined;
	const showPricing = flags.pricing === true;

	// Apply optional origin filter first, then substring-match across id, name, and aliases
	const matches = registry
		.models({ originProvider })
		.filter(
			(m) =>
				m.id.toLowerCase().includes(needle) ||
				m.name.toLowerCase().includes(needle) ||
				m.aliases.some((a) => a.toLowerCase().includes(needle)),
		);

	if (flags.json) {
		console.log(JSON.stringify(matches, null, 2));
		return;
	}
	if (matches.length === 0) {
		console.log(c(YELLOW, `No models matching "${query}"`));
		return;
	}

	const searchColumns = showPricing ? PRICING_TABLE_COLUMNS : MODEL_TABLE_COLUMNS;
	const searchRowFn = showPricing ? pricingRow : modelRow;
	console.log(renderTable(searchColumns, matches.map(searchRowFn)));
	console.log(c(DIM, `\n${matches.length} result${matches.length !== 1 ? "s" : ""} for "${query}"`));
}

// ── providers ────────────────────────────────────────────────────────────

/**
 * List all known providers with their authentication status and model counts.
 *
 * @param registry  The model registry to query.
 * @param flags     CLI flags (supports `--json`).
 */
export async function cmdProviders(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	await ensureDiscovered(registry);
	const allProviders = registry.providers_list();

	if (flags.json) {
		console.log(JSON.stringify(allProviders, null, 2));
		return;
	}
	if (allProviders.length === 0) {
		console.log(c(YELLOW, "No providers found."));
		return;
	}

	const columns: Column[] = [
		{ header: "Provider", width: 13 },
		{ header: "Status", width: 16 },
		{ header: "Models", width: 7, align: "right" },
		{ header: "Credential Source", width: 30 },
	];

	const rows = allProviders.map((p) => {
		// Authenticated, local runtime without auth, public catalog, or missing credentials
		const status = p.authenticated
			? c(GREEN, "\u2713 authenticated")
			: p.credentialSource === "none"
				? isLocalProvider(p.id)
					? c(GREEN, "\u2713 local")
					: c(YELLOW, "\u25cb public catalog")
				: c(RED, "\u2717 no credentials");
		return [c(CYAN, p.id), status, String(p.models.length), formatCredentialSource(p)];
	});

	console.log(renderTable(columns, rows));
}

// ── refresh ──────────────────────────────────────────────────────────────

/**
 * Force a full re-discovery of all providers, bypassing the cache.
 *
 * @param registry  The model registry to refresh.
 * @param flags     CLI flags (supports `--json`).
 */
export async function cmdRefresh(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	if (!flags.json) {
		console.log(c(DIM, provider ? `Refreshing provider "${provider}"...` : "Refreshing all providers..."));
	}
	await registry.refresh(provider);

	if (flags.json) {
		console.log(
			JSON.stringify(
				{
					...registry.toJSON(),
					modelCount: registry.models().length,
				},
				null,
				2,
			),
		);
		return;
	}

	const providers = registry.providers_list();
	printProviderSummary(providers);
	console.log(c(DIM, `\nManifest exported to ~/.kosha/registry.json`));
}

// ── serve ────────────────────────────────────────────────────────────────

/**
 * Start the HTTP API server on the given port.
 * The server module is loaded via dynamic import to avoid pulling in Hono
 * for purely CLI-based usage.
 *
 * @param flags  CLI flags: `--port <number>` (default `3000`) and
 *               `--host <address>` (default `127.0.0.1`, or `KOSHA_HOST`).
 *               Use `--host 0.0.0.0` to expose the server on the network —
 *               set `KOSHA_PROXY_TOKEN` first, the proxy spends your keys.
 */
export async function cmdServe(flags: Record<string, string | boolean>): Promise<void> {
	const port = typeof flags.port === "string" ? parseInt(flags.port, 10) : 3000;

	if (Number.isNaN(port) || port < 1 || port > 65535) {
		console.error(c(RED, `Invalid port: ${flags.port}`));
		process.exit(1);
	}

	if (flags.host !== undefined && typeof flags.host !== "string") {
		console.error(c(RED, "--host requires a value (e.g. --host 0.0.0.0)"));
		process.exit(1);
	}
	const host = typeof flags.host === "string" ? flags.host : undefined;

	// Dynamic import keeps Hono out of the critical path for non-serve commands
	const { startServer } = await import("./server.js");
	const { BudgetConfigError } = await import("./cost.js");
	try {
		await startServer(port, host);
	} catch (err) {
		if (!(err instanceof BudgetConfigError)) throw err;
		console.error(c(RED, err.message));
		process.exit(1);
	}
}

// ---------------------------------------------------------------------------
//  Re-exports from split modules
// ---------------------------------------------------------------------------

export { cmdModel, cmdResolve, cmdRoutes } from "./cli-cmd-model.js";
export { cmdCapabilities, cmdCapable, cmdCheapest, cmdOffpeak, cmdRanked, cmdRoles } from "./cli-cmd-query.js";
export { showHelp, showSplash, showVersion } from "./cli-help.js";
