/**
 * cli-cmd-query.ts — Role, capability, and pricing query commands.
 *
 * Contains `cmdRoles`, `cmdCheapest`, `cmdRanked`, `cmdOffpeak`,
 * `cmdCapabilities`, and `cmdCapable` — commands that query and filter
 * models by roles, capabilities, pricing, and off-peak discount schedules.
 *
 * Extracted from `cli-commands.ts` to keep each module under 450 LOC.
 *
 * @module cli-cmd-query
 */

import type { Column } from "./cli-format.js";
import {
	BOLD,
	CYAN,
	c,
	DIM,
	formatPrice,
	formatPricingTier,
	GREEN,
	line,
	RED,
	renderTable,
	YELLOW,
} from "./cli-format.js";
import { formatDurationCompact } from "./cli-pricing-detail.js";
import { listUnauthenticatedPlanSchedules } from "./discovery/price-schedules.js";
import { isRetired } from "./lifecycle.js";
import { resolvePaygScheduleDiscount, resolvePlanDiscount } from "./pricing-resolve.js";
import type { ModelRegistry } from "./registry.js";
import { parseRouteStrategy, ROUTE_STRATEGIES } from "./registry-routing.js";
import type { CheapestModelMatch, ModelCard, ModelMode, RouteAccess } from "./types.js";

async function ensureDiscovered(registry: ModelRegistry): Promise<void> {
	const candidate = registry as unknown as {
		providers_list?: () => unknown[];
		discover?: () => Promise<unknown>;
		ensureDiscovered?: () => Promise<unknown>;
		isDiscovered?: () => boolean;
	};

	if (typeof candidate.providers_list === "function" && candidate.providers_list().length > 0) {
		return;
	}

	if (typeof candidate.ensureDiscovered === "function") {
		await candidate.ensureDiscovered();
		return;
	}

	if (typeof candidate.isDiscovered === "function" && candidate.isDiscovered()) {
		return;
	}

	if (typeof candidate.discover === "function") {
		await candidate.discover();
	}
}

function parseNumberFlag(flags: Record<string, string | boolean>, name: string, fallback?: number): number | undefined {
	const raw = flags[name];
	if (typeof raw !== "string" || raw.trim() === "") {
		return fallback;
	}

	const value = Number(raw);
	return Number.isFinite(value) ? value : fallback;
}

const MODEL_TABLE_COLUMNS: Column[] = [
	{ header: "Provider", width: 12 },
	{ header: "Model", width: 40 },
	{ header: "Mode", width: 10 },
	{ header: "Input", width: 12 },
	{ header: "Output", width: 12 },
];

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

function modelRow(model: {
	providerId?: string;
	provider?: string;
	id?: string;
	mode?: string;
	inputPrice?: number | null;
	outputPrice?: number | null;
}): string[] {
	return [
		c(CYAN, model.providerId ?? model.provider ?? ""),
		model.id ?? "",
		model.mode ?? "",
		formatPrice(model.inputPrice ?? undefined),
		formatPrice(model.outputPrice ?? undefined),
	];
}

function pricingRow(model: {
	provider?: string;
	id?: string;
	mode?: string;
	pricing?: {
		inputPerMillion: number;
		outputPerMillion: number;
		cacheReadPerMillion?: number;
		cacheWritePerMillion?: number;
		batchInputPerMillion?: number;
		batchOutputPerMillion?: number;
	};
}): string[] {
	return [
		c(CYAN, model.provider ?? ""),
		model.id ?? "",
		model.mode ?? "",
		formatPricingTier(model.pricing as Parameters<typeof formatPricingTier>[0]),
		formatPrice(model.pricing?.inputPerMillion),
		formatPrice(model.pricing?.outputPerMillion),
		formatPrice(model.pricing?.cacheReadPerMillion),
		formatPrice(model.pricing?.cacheWritePerMillion),
		formatPrice(model.pricing?.batchInputPerMillion),
		formatPrice(model.pricing?.batchOutputPerMillion),
	];
}

// ── roles ────────────────────────────────────────────────────────────────

/**
 * Show a provider -> model -> roles matrix.
 *
 * Useful for assistants that need to answer: "which providers/models can do X?"
 */
export async function cmdRoles(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	const originProvider = typeof flags.origin === "string" ? flags.origin : undefined;
	const mode = typeof flags.mode === "string" ? (flags.mode as ModelMode) : undefined;
	const capability = typeof flags.capability === "string" ? flags.capability : undefined;
	const role = typeof flags.role === "string" ? flags.role : undefined;

	await ensureDiscovered(registry);
	const providers = registry.providerRoles({ provider, originProvider, mode, capability, role });

	if (flags.json) {
		console.log(
			JSON.stringify(
				{
					providers,
					count: providers.length,
					modelCount: providers.reduce((sum, p) => sum + p.models.length, 0),
					missingCredentials: registry.missingCredentialPrompts(providers.map((p) => p.id)),
				},
				null,
				2,
			),
		);
		return;
	}

	if (providers.length === 0) {
		console.log(c(YELLOW, "No provider/model roles found for the given filters."));
		return;
	}

	const columns: Column[] = [
		{ header: "Provider", width: 12 },
		{ header: "Model", width: 40 },
		{ header: "Mode", width: 10 },
		{ header: "Roles", width: 56 },
	];

	const rows = providers.flatMap((providerInfo) =>
		providerInfo.models.map((model) => [c(CYAN, providerInfo.id), model.id, model.mode, model.roles.join(", ")]),
	);

	console.log(renderTable(columns, rows));

	const missing = registry.missingCredentialPrompts(providers.map((p) => p.id));
	if (missing.length > 0) {
		console.log(c(DIM, "\nMissing provider credentials:"));
		for (const prompt of missing) {
			console.log(`  ${c(YELLOW, prompt.providerId)}: ${prompt.message}`);
		}
	}
}

// ── cheapest ─────────────────────────────────────────────────────────────

/**
 * Return cheapest model candidates for a requested role/capability.
 */
export async function cmdCheapest(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	const originProvider = typeof flags.origin === "string" ? flags.origin : undefined;
	const mode = typeof flags.mode === "string" ? (flags.mode as ModelMode) : undefined;
	const capability = typeof flags.capability === "string" ? flags.capability : undefined;
	const role = typeof flags.role === "string" ? flags.role : undefined;
	const showPricing = flags.pricing === true;

	await ensureDiscovered(registry);
	const now = Date.now();

	const result = registry.cheapestModels({
		provider,
		originProvider,
		mode,
		capability,
		role,
		limit: parseNumberFlag(flags, "limit"),
		priceMetric:
			typeof flags["price-metric"] === "string" ? (flags["price-metric"] as "input" | "output" | "blended") : undefined,
		inputWeight: parseNumberFlag(flags, "input-weight"),
		outputWeight: parseNumberFlag(flags, "output-weight"),
		includeUnpriced: flags["include-unpriced"] === true,
		minContextWindow: parseMinContextFlag(flags),
		callableOnly: flags.mine === true,
		at: now,
	});

	if (flags.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	if (result.matches.length === 0) {
		console.log(
			c(
				YELLOW,
				flags.mine === true
					? "No priced route you can call matches. Drop --mine to see what a key would add."
					: "No priced models found for the requested filters.",
			),
		);
		printIncludedInPlans(result.includedInPlans, now);
		if (result.missingCredentials.length > 0) {
			console.log(c(DIM, "\nMissing provider credentials:"));
			for (const prompt of result.missingCredentials) {
				console.log(`  ${c(YELLOW, prompt.providerId)}: ${prompt.message}`);
			}
		}
		return;
	}

	if (showPricing) {
		const columns: Column[] = [
			{ header: "Provider", width: 12 },
			{ header: "Model", width: 30 },
			{ header: "Key", width: 11 },
			{ header: "Metric", width: 8 },
			{ header: "Tier", width: 6 },
			{ header: "Score", width: 8, align: "right" },
			{ header: "$/M in", width: 8, align: "right" },
			{ header: "$/M out", width: 8, align: "right" },
			{ header: "Cache R", width: 8, align: "right" },
			{ header: "Cache W", width: 8, align: "right" },
			{ header: "Batch in", width: 8, align: "right" },
			{ header: "Batch out", width: 9, align: "right" },
		];
		const rows = result.matches.map((match) => [
			c(CYAN, match.model.provider),
			match.model.id,
			keyLabel(match),
			match.priceMetric,
			formatPricingTier(match.model.pricing),
			scoreLabel(match),
			formatPrice(match.model.pricing?.inputPerMillion),
			formatPrice(match.model.pricing?.outputPerMillion),
			formatPrice(match.model.pricing?.cacheReadPerMillion),
			formatPrice(match.model.pricing?.cacheWritePerMillion),
			formatPrice(match.model.pricing?.batchInputPerMillion),
			formatPrice(match.model.pricing?.batchOutputPerMillion),
		]);
		console.log(renderTable(columns, rows));
	} else {
		const columns: Column[] = [
			{ header: "Provider", width: 12 },
			{ header: "Model", width: 38 },
			{ header: "Key", width: 11 },
			{ header: "Mode", width: 10 },
			{ header: "Metric", width: 8 },
			{ header: "Score", width: 10, align: "right" },
			{ header: "$/M in", width: 8, align: "right" },
			{ header: "$/M out", width: 8, align: "right" },
		];
		const rows = result.matches.map((match) => [
			c(CYAN, match.model.provider),
			match.model.id,
			keyLabel(match),
			match.model.mode,
			match.priceMetric,
			scoreLabel(match),
			formatPrice(match.model.pricing?.inputPerMillion),
			formatPrice(match.model.pricing?.outputPerMillion),
		]);
		console.log(renderTable(columns, rows));
	}

	console.log(c(DIM, `\n${result.pricedCandidates}/${result.candidates} candidates had usable pricing.`));
	printCallableFooter(result.matches, flags.mine === true);
	printIncludedInPlans(result.includedInPlans, now);

	if (result.missingCredentials.length > 0) {
		console.log(c(DIM, "\nMissing provider credentials:"));
		for (const prompt of result.missingCredentials) {
			console.log(`  ${c(YELLOW, prompt.providerId)}: ${prompt.message}`);
		}
	}
}

// ── capabilities ─────────────────────────────────────────────────────────

/**
 * Show an aggregated capability overview across all discovered models.
 * Each row shows a capability, how many models/providers support it,
 * and an example model ID for quick reference.
 *
 * @param registry  The model registry to query.
 * @param flags     CLI flags (supports `--provider`, `--json`).
 */
export async function cmdCapabilities(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;

	await ensureDiscovered(registry);
	const caps = registry.capabilities({ provider });

	if (flags.json) {
		console.log(JSON.stringify(caps, null, 2));
		return;
	}
	if (caps.length === 0) {
		console.log(c(YELLOW, "No capabilities found."));
		return;
	}

	const columns: Column[] = [
		{ header: "Capability", width: 20 },
		{ header: "Models", width: 8, align: "right" },
		{ header: "Providers", width: 10, align: "right" },
		{ header: "Example Model", width: 38 },
	];

	const rows = caps.map((cap) => [
		c(CYAN, cap.capability),
		String(cap.modelCount),
		String(cap.providerCount),
		cap.exampleModelId ?? c(DIM, "\u2014"),
	]);

	const totalModels = registry.models({ provider }).length;
	console.log(renderTable(columns, rows));
	console.log(c(DIM, `\n${caps.length} capabilities across ${totalModels} models`));
}

// ── capable ──────────────────────────────────────────────────────────────

/**
 * Show models that support a given capability/role.
 * Normalizes the query so aliases work: "embeddings", "stt", "tools", "vision".
 *
 * @param registry  The model registry to query.
 * @param query     The capability query (e.g. "vision", "embeddings", "tools").
 * @param flags     CLI flags (supports `--provider`, `--origin`, `--pricing`, `--json`, `--limit`).
 */
export async function cmdCapable(
	registry: ModelRegistry,
	query: string,
	flags: Record<string, string | boolean>,
): Promise<void> {
	if (!query) {
		console.error(c(RED, "Usage: kosha capable <capability>"));
		process.exit(1);
	}

	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	const originProvider = typeof flags.origin === "string" ? flags.origin : undefined;
	const mode = typeof flags.mode === "string" ? (flags.mode as ModelMode) : undefined;
	const limit = parseNumberFlag(flags, "limit");
	const showPricing = flags.pricing === true;

	await ensureDiscovered(registry);

	const normalized = registry.normalizeRoleToken(query);
	const allModels = registry.models({ provider, originProvider, mode });
	let models = allModels.filter((m) => registry.modelSupportsRole(m, normalized));

	if (limit !== undefined && limit > 0) {
		models = models.slice(0, limit);
	}

	if (flags.json) {
		console.log(JSON.stringify(models, null, 2));
		return;
	}

	if (models.length === 0) {
		console.log(
			c(
				YELLOW,
				`No models found with capability "${query}"${normalized !== query ? ` (normalized: "${normalized}")` : ""}`,
			),
		);
		return;
	}

	const header =
		normalized !== query
			? `Models with capability ${c(CYAN, normalized)} ${c(DIM, `(from "${query}")`)}`
			: `Models with capability ${c(CYAN, normalized)}`;

	console.log(`\n${c(BOLD, header)}\n`);

	const capableColumns = showPricing ? PRICING_TABLE_COLUMNS : MODEL_TABLE_COLUMNS;
	const capableRowFn = showPricing ? pricingRow : modelRow;
	console.log(renderTable(capableColumns, models.map(capableRowFn)));

	const providerCount = new Set(models.map((m) => m.provider)).size;
	console.log(c(DIM, line("\u2500", showPricing ? 110 : 90)));
	console.log(`${c(BOLD, String(models.length))} models from ${c(BOLD, String(providerCount))} providers`);
}

/** `--min-context 400` means 400k tokens, like the `[400k]` selector and MCP's min_context_k. */
function parseMinContextFlag(flags: Record<string, string | boolean>): number | undefined {
	const k = parseNumberFlag(flags, "min-context");
	return k === undefined ? undefined : k * 1_000;
}

/**
 * Plan-billed models, apart from the price ranking: the subscription already
 * pays for them, which is neither a price nor "free".
 */
/** The Key column: can you call this route, and was the key checked. */
function keyLabel(access: Partial<RouteAccess>): string {
	if (access.callable) {
		if (access.keyVerified) return c(GREEN, "\u2713 key");
		return access.credentialSource && access.credentialSource !== "none"
			? c(YELLOW, "\u2713 unchecked")
			: c(GREEN, "\u2713 no key");
	}
	switch (access.uncallableReason) {
		case "key-refused":
			return c(RED, "refused");
		case "subscription-oauth":
			return c(YELLOW, "oauth only");
		case "unreachable":
			return c(RED, "down");
		default:
			return c(DIM, "needs key");
	}
}

/** How many listed routes you can call, and how to see only those. */
function printCallableFooter(routes: Partial<RouteAccess>[], mine: boolean): void {
	if (mine || routes.length === 0) return;
	const callable = routes.filter((route) => route.callable).length;
	if (callable === routes.length) return;
	console.log(
		c(DIM, `${callable}/${routes.length} listed routes are callable with your keys; --mine shows only those.`),
	);
}

function planQuotaLabel(model: ModelCard, now: number): string {
	if (!model.planSchedule) return c(DIM, "1.0x");
	const s = resolvePlanDiscount(model.planSchedule, now);
	if (s.offPeakMultiplier >= 1 || s.offPeakDiscountPercent <= 0) return c(DIM, "1.0x");
	const dur = s.msUntilTransition !== null ? ` \u00b7 ${formatDurationCompact(s.msUntilTransition)}` : "";
	if (s.isOffPeak) return c(GREEN, `${s.discountPercent}% off now (${s.multiplier}x${dur} left)`);
	return c(
		DIM,
		`1.0x (${s.offPeakDiscountPercent}% off in ${s.msUntilTransition !== null ? formatDurationCompact(s.msUntilTransition) : "n/a"})`,
	);
}

function printIncludedInPlans(models: ModelCard[], now: number = Date.now()): void {
	if (models.length === 0) return;
	console.log(`\n${c(BOLD, "Included in your plans")} ${c(DIM, "(paid by subscription, no per-token price)")}`);
	const columns: Column[] = [
		{ header: "Provider", width: 24 },
		{ header: "Model", width: 32 },
		{ header: "Mode", width: 10 },
		{ header: "Quota", width: 34 },
	];
	console.log(
		renderTable(
			columns,
			models.map((model) => [c(CYAN, model.provider), model.id, model.mode, planQuotaLabel(model, now)]),
		),
	);
}

/**
 * `kosha offpeak` — show active and upcoming off-peak discounts across
 * subscription plans and pay-as-you-go time-of-day schedules.
 */
export async function cmdOffpeak(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	await ensureDiscovered(registry);
	const provider = typeof flags.provider === "string" ? flags.provider : undefined;
	const mineOnly = flags.mine === true;
	const activeOnly = flags.active === true;
	const now = Date.now();

	type OffpeakCliEntry =
		| {
				provider: string;
				id: string;
				type: "plan";
				isOffPeak: boolean;
				multiplier: number;
				discountPercent: number;
				offPeakDiscountPercent: number;
				quotaStretch: number;
				nextTransitionAt: string | null;
				msUntilTransition: number | null;
				label: string | null;
				notes: string | null;
				source: string;
				callable: boolean;
		  }
		| {
				provider: string;
				id: string;
				type: "payg";
				isOffPeak: boolean;
				multiplier: number;
				discountPercent: number;
				offPeakDiscountPercent: number;
				nextTransitionAt: string | null;
				msUntilTransition: number | null;
				label: null;
				notes: null;
				source: string;
				callable: boolean;
		  };

	const registryModels = registry.models({ provider });
	const presentProviderIds = new Set(registry.providers_list().map((p) => p.id));
	const fromRegistry = registryModels
		.filter((model) => !isRetired(model, now) && (model.planSchedule || model.pricing?.schedule))
		.filter((model) => !mineOnly || registry.routeAccess(model).callable)
		.flatMap((model): OffpeakCliEntry[] => {
			if (model.planSchedule) {
				const status = resolvePlanDiscount(model.planSchedule, now);
				return [
					{
						provider: model.provider,
						id: model.id,
						type: "plan" as const,
						isOffPeak: status.isOffPeak,
						multiplier: status.multiplier,
						discountPercent: status.discountPercent,
						offPeakDiscountPercent: status.offPeakDiscountPercent,
						quotaStretch: status.quotaStretch,
						nextTransitionAt: status.nextTransitionAt,
						msUntilTransition: status.msUntilTransition,
						label: status.label ?? null,
						notes: status.notes ?? null,
						source: status.source,
						callable: registry.routeAccess(model).callable,
					},
				];
			}
			const payg = model.pricing ? resolvePaygScheduleDiscount(model.pricing, now) : null;
			if (!payg) return [];
			return [
				{
					provider: model.provider,
					id: model.id,
					type: "payg" as const,
					isOffPeak: payg.isOffPeak,
					multiplier: payg.multiplier,
					discountPercent: payg.discountPercent,
					offPeakDiscountPercent: payg.offPeakDiscountPercent,
					nextTransitionAt: payg.nextTransitionAt,
					msUntilTransition: payg.msUntilTransition,
					label: null,
					notes: null,
					source: payg.source,
					callable: registry.routeAccess(model).callable,
				},
			];
		});
	const fromPublicPlans: OffpeakCliEntry[] = mineOnly
		? []
		: listUnauthenticatedPlanSchedules(presentProviderIds, provider).map((entry) => {
				const status = resolvePlanDiscount(entry.planSchedule, now);
				return {
					provider: entry.providerId,
					id: entry.id,
					type: "plan" as const,
					isOffPeak: status.isOffPeak,
					multiplier: status.multiplier,
					discountPercent: status.discountPercent,
					offPeakDiscountPercent: status.offPeakDiscountPercent,
					quotaStretch: status.quotaStretch,
					nextTransitionAt: status.nextTransitionAt,
					msUntilTransition: status.msUntilTransition,
					label: status.label ?? null,
					notes: status.notes ?? null,
					source: status.source,
					callable: false,
				};
			});
	const entries = [...fromRegistry, ...fromPublicPlans]
		.filter((entry) => !activeOnly || (entry.isOffPeak && entry.multiplier < 1))
		.sort((a, b) => {
			if (a.isOffPeak !== b.isOffPeak) return a.isOffPeak ? -1 : 1;
			if (a.isOffPeak) {
				return a.multiplier - b.multiplier || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
			}
			return (
				(a.msUntilTransition ?? Number.POSITIVE_INFINITY) - (b.msUntilTransition ?? Number.POSITIVE_INFINITY) ||
				a.provider.localeCompare(b.provider) ||
				a.id.localeCompare(b.id)
			);
		});

	if (flags.json) {
		console.log(JSON.stringify({ asOf: new Date(now).toISOString(), count: entries.length, entries }, null, 2));
		return;
	}

	if (entries.length === 0) {
		console.log(
			c(
				YELLOW,
				activeOnly
					? "No models are currently in an off-peak discount window."
					: "No scheduled off-peak models found for the requested filters.",
			),
		);
		return;
	}

	const columns: Column[] = [
		{ header: "Provider", width: 24 },
		{ header: "Model", width: 26 },
		{ header: "Type", width: 5 },
		{ header: "Key", width: 4 },
		{ header: "Status", width: 9 },
		{ header: "Active", width: 22 },
		{ header: "Next Flip", width: 22 },
	];
	const rows = entries.map((e) => {
		const statusStr = e.isOffPeak ? c(GREEN, "off-peak") : c(DIM, "peak");
		const keyStr = e.callable ? c(GREEN, "yes") : c(DIM, "no");
		const activeStr = e.isOffPeak
			? c(GREEN, `${e.discountPercent}% off (${e.multiplier}x)`)
			: c(DIM, `1.0x (${e.offPeakDiscountPercent}% off-peak)`);
		const nextStr =
			e.msUntilTransition !== null && e.nextTransitionAt !== null
				? `${e.isOffPeak ? "ends" : "starts"} in ${formatDurationCompact(e.msUntilTransition)}`
				: "\u2014";
		return [c(CYAN, e.provider), e.id, e.type, keyStr, statusStr, activeStr, nextStr];
	});
	console.log(renderTable(columns, rows));
	const activeCount = entries.filter((e) => e.isOffPeak && e.multiplier < 1).length;
	const hasPlan = entries.some((e) => e.type === "plan");
	console.log(
		c(
			DIM,
			`\n${activeCount}/${entries.length} scheduled model(s) currently off-peak.${hasPlan ? " Keep plan burn low with kosha:plan[offpeak]." : ""}`,
		),
	);
}

/** A catalog-only $0 says "unverified" rather than looking free. */
function scoreLabel(match: CheapestModelMatch): string {
	if (match.priceUnverified) return c(YELLOW, "unverified");
	return match.score === undefined ? "\u2014" : formatPrice(match.score);
}

/**
 * `kosha ranked` — the routes `kosha:<strategy>` would try, in order. Same
 * ranking as the proxy and MCP's kosha_ranked_routes.
 */
export async function cmdRanked(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const strategyRaw = typeof flags.strategy === "string" ? flags.strategy : "cheapest";
	const strategy = parseRouteStrategy(strategyRaw);
	if (!strategy) {
		console.error(c(RED, `Unknown strategy "${strategyRaw}". Use one of: ${ROUTE_STRATEGIES.join(", ")}`));
		process.exit(1);
	}
	await ensureDiscovered(registry);
	const routes = registry.rankedRoutes(
		{
			mode: "chat",
			provider: typeof flags.provider === "string" ? flags.provider : undefined,
			capability: typeof flags.capability === "string" ? flags.capability : undefined,
			minContextWindow: parseMinContextFlag(flags),
			limit: parseNumberFlag(flags, "limit", 10),
			callableOnly: flags.mine === true,
		},
		strategy,
	);
	if (flags.json) {
		console.log(JSON.stringify({ strategy, routes }, null, 2));
		return;
	}
	if (routes.length === 0) {
		console.log(c(YELLOW, "No routes match the requested filters."));
		return;
	}
	const columns: Column[] = [
		{ header: "#", width: 3, align: "right" },
		{ header: "Provider", width: 12 },
		{ header: "Model", width: 38 },
		{ header: "Key", width: 11 },
		{ header: "Context", width: 9, align: "right" },
		{ header: "Price", width: 10, align: "right" },
		{ header: "Health", width: 9 },
	];
	const rows = routes.map((route, index) => [
		String(index + 1),
		c(CYAN, route.providerId),
		route.model.id,
		keyLabel(route),
		`${Math.round(route.model.contextWindow / 1_000)}k`,
		route.priceUnverified ? c(YELLOW, "unverified") : route.price === null ? "\u2014" : formatPrice(route.price),
		route.health.available ? c(GREEN, route.health.breakerState) : c(RED, route.health.breakerState),
	]);
	console.log(renderTable(columns, rows));
	console.log(
		c(
			DIM,
			`\nStrategy: ${strategy}. The proxy tries the routes you can call first, in this order, for kosha:${strategy}.`,
		),
	);
	printCallableFooter(routes, flags.mine === true);
}
