/**
 * kosha-discovery — models.dev public-catalog seed.
 *
 * Translates the keyless models.dev catalog into normalized {@link ModelCard}
 * arrays per kosha provider. Same defensive posture as the LiteLLM seed:
 * strict ID charset, length cap, model-count cap, no spreading of arbitrary
 * fields into ModelCard.
 *
 * models.dev publishes pricing already in per-million-tokens, so the
 * conversion done by the LiteLLM seed is unnecessary here.
 * @module
 */

import { isPlausibleBandWrite } from "../price-trust.js";
import { isSubscriptionPlanProvider, SUBSCRIPTION_PLANS } from "../subscription-plans.js";
import type { ModelCard, ModelMode, ModelPricing, ModelStatus, PricingBand } from "../types.js";
import {
	applyFreeTierFlag,
	CATALOG_ONLY_CAPABILITY,
	FREE_TIER_CAPABILITY,
	SUBSCRIPTION_PLAN_CAPABILITY,
} from "./free-tier.js";
import { loadModelsDevCatalog, type ModelsDevCost, type ModelsDevModel, type ModelsDevProvider } from "./modelsdev-catalog.js";

/** Maximum models seeded for a single provider. */
const MAX_MODELS_PER_SEED = 1_000;

/** Strict charset for model IDs. */
const SAFE_ID_PATTERN = /^[A-Za-z0-9._:/-]+$/;

/** Maximum length we accept for a model ID. */
const MAX_ID_LENGTH = 256;

/**
 * Map kosha provider IDs to models.dev provider slugs.
 *
 * Several models.dev slugs differ from kosha's canonical ones (`togetherai`,
 * `fireworks-ai`, `moonshotai`, etc.); aliasing here avoids polluting each
 * discoverer with the same translation logic.
 */
const PROVIDER_SLUG_ALIASES: Record<string, readonly string[]> = {
	anthropic: ["anthropic"],
	openai: ["openai"],
	opencode: ["opencode"],
	google: ["google"],
	deepseek: ["deepseek"],
	zai: ["zai"],
	minimax: ["minimax"],
	"minimax-cn": ["minimax-cn"],
	// One slug per region: models.dev prices them separately and merging the
	// two would make a model's price depend on iteration order.
	moonshot: ["moonshotai"],
	"moonshot-cn": ["moonshotai-cn"],
	mistral: ["mistral"],
	cohere: ["cohere"],
	groq: ["groq"],
	together: ["togetherai"],
	fireworks: ["fireworks-ai"],
	perplexity: ["perplexity"],
	cerebras: ["cerebras"],
	deepinfra: ["deepinfra"],
	kunavo: ["kunavo"],
	xai: ["xai"],
	nvidia: ["nvidia"],
	// GLM is published under the `zhipuai` slug; without this the keyless
	// fallback for GLM returned nothing at all.
	glm: ["zhipuai"],
	alibaba: ["alibaba"],
	"alibaba-cn": ["alibaba-cn"],
	volcengine: ["volcengine"],
	inception: ["inception"],
	ai21: ["ai21"],
	upstage: ["upstage"],
	meta: ["meta"],
	baseten: ["baseten"],
	nebius: ["nebius"],
	novita: ["novita-ai"],
	siliconflow: ["siliconflow"],
	"siliconflow-cn": ["siliconflow-cn"],
	stepfun: ["stepfun-ai"],
	"stepfun-cn": ["stepfun"],
	huggingface: ["huggingface"],
	"ollama-cloud": ["ollama-cloud"],
	thinkingmachines: ["thinkingmachines"],
	vertex: ["google-vertex", "google-vertex-anthropic"],
	bedrock: ["amazon-bedrock"],
	// Every plan's provider ID is its models.dev slug.
	...Object.fromEntries(SUBSCRIPTION_PLANS.map((plan) => [plan.providerId, [plan.providerId]])),
};

/** Every models.dev slug already served through a mapped kosha provider. */
export function mappedModelsDevSlugs(): Set<string> {
	return new Set([...Object.keys(PROVIDER_SLUG_ALIASES), ...Object.values(PROVIDER_SLUG_ALIASES).flat()]);
}

/**
 * A plan's catalog entry lists $0 because the subscription pays for the
 * tokens, so the $0 says nothing about what the model costs.
 */
export function isSubscriptionPlanSlug(slug: string): boolean {
	return (
		isSubscriptionPlanProvider(slug) ||
		/(^|-)(coding|code|token|step)-plan(-|$)/.test(slug) ||
		SUBSCRIPTION_BILLED_SLUGS.has(slug)
	);
}

/**
 * Plans whose slug doesn't say so. GitLab lists 31 Duo models at $0, among them
 * `duo-chat-fable-5`, a paid vendor's model no one gives away, and its docs entry
 * is the Duo Agent Platform: the seat pays for those tokens.
 */
const SUBSCRIPTION_BILLED_SLUGS = new Set(["gitlab"]);

/**
 * Cards for a catalog slug with no kosha provider of its own. Same validation
 * as a mapped provider's seed. A plan's $0 is dropped, not kept as a price.
 */
export async function getCatalogOnlySeed(slug: string): Promise<ModelCard[]> {
	const catalog = await loadModelsDevCatalog();
	const models = catalog[slug]?.models;
	if (!models || typeof models !== "object") return [];

	const plan = isSubscriptionPlanSlug(slug);
	const seeds = new Map<string, ModelCard>();
	for (const [rawId, entry] of Object.entries(models)) {
		if (seeds.size >= MAX_MODELS_PER_SEED) break;
		if (!entry || typeof entry !== "object") continue;
		const id = sanitiseId(rawId);
		if (!id || seeds.has(id)) continue;
		const card = buildSeedCard(id, slug, entry);
		if (card) seeds.set(id, markCatalogOnly(card, plan));
	}
	return [...seeds.values()];
}

function markCatalogOnly(card: ModelCard, plan: boolean): ModelCard {
	const raw = card.rawCapabilities ?? card.capabilities;
	if (!plan) return { ...card, rawCapabilities: [...raw, CATALOG_ONLY_CAPABILITY] };
	return stripPlanPrice(card, [CATALOG_ONLY_CAPABILITY]);
}

/**
 * A plan's catalog price is not a price anyone pays per token: $0 means the
 * subscription pays, and a nonzero figure may be an overage rate or a copied
 * pay-as-you-go rate, and nothing says which. Drop it and the free-tier tag,
 * and mark the card as plan-billed.
 */
function stripPlanPrice(card: ModelCard, extraRaw: readonly string[] = []): ModelCard {
	const raw = card.rawCapabilities ?? card.capabilities;
	const notFree = (capability: string) => capability !== FREE_TIER_CAPABILITY;
	const { pricing: _planPrice, ...rest } = card;
	return {
		...rest,
		capabilities: card.capabilities.filter(notFree),
		rawCapabilities: [...raw.filter(notFree), ...extraRaw, SUBSCRIPTION_PLAN_CAPABILITY],
	};
}

/**
 * Build seed {@link ModelCard}s for the given kosha provider, sourced from
 * models.dev. Returns `[]` if the provider has no entries.
 */
export async function getModelsDevSeed(providerId: string): Promise<ModelCard[]> {
	const slugs = PROVIDER_SLUG_ALIASES[providerId];
	if (!slugs || slugs.length === 0) return [];

	const catalog = await loadModelsDevCatalog();
	const seeds: ModelCard[] = [];
	const seenIds = new Set<string>();

	for (const slug of slugs) {
		const plan = isSubscriptionPlanSlug(slug);
		const provider: ModelsDevProvider | undefined = catalog[slug];
		if (!provider || typeof provider !== "object") continue;
		const models = provider.models;
		if (!models || typeof models !== "object") continue;

		for (const [rawId, entry] of Object.entries(models)) {
			if (seeds.length >= MAX_MODELS_PER_SEED) break;
			if (!entry || typeof entry !== "object") continue;

			const id = sanitiseId(rawId);
			if (!id || seenIds.has(id)) continue;
			seenIds.add(id);

			const card = buildSeedCard(id, providerId, entry);
			if (card) seeds.push(plan ? stripPlanPrice(card) : card);
		}
	}

	return seeds;
}

/**
 * Validate and clean an incoming model ID. Returns null if the ID violates
 * length or charset rules so a hostile catalog cannot smuggle injection
 * shapes through.
 */
function sanitiseId(rawId: string): string | null {
	if (typeof rawId !== "string" || rawId.length === 0 || rawId.length > MAX_ID_LENGTH) {
		return null;
	}
	// Drop deployment suffix (e.g. `claude-opus-4-7@default`).
	const at = rawId.indexOf("@");
	const id = at > 0 ? rawId.slice(0, at) : rawId;
	if (!SAFE_ID_PATTERN.test(id)) return null;
	return id;
}

/** Convert a single models.dev entry into a ModelCard. */
function buildSeedCard(id: string, providerId: string, entry: ModelsDevModel): ModelCard | null {
	const mode = inferMode(entry);
	const capabilities = inferCapabilities(entry, mode);
	const pricing = extractPricing(entry);

	const contextWindow = pickPositive(entry.limit?.context) ?? 0;
	const maxOutputTokens = pickPositive(entry.limit?.output) ?? 0;
	const maxInputTokens = pickPositive(entry.limit?.input);

	const card: ModelCard = {
		id,
		name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id,
		provider: providerId,
		originProvider: providerId,
		mode,
		capabilities,
		rawCapabilities: [...capabilities],
		contextWindow,
		maxOutputTokens,
		maxInputTokens,
		pricing,
		aliases: [],
		discoveredAt: Date.now(),
		// Tagged as litellm in the ModelCard.source union for downstream
		// stability — kosha consumers only need to know "came from a public
		// community catalog" vs "came from a live API".
		source: "litellm",
		catalogSource: "models.dev",
	};
	const status = mapStatus(entry.status);
	if (status) card.status = status;
	if (typeof entry.release_date === "string" && RELEASE_DATE_PATTERN.test(entry.release_date)) {
		card.releaseDate = entry.release_date;
	}
	return applyFreeTierFlag(card);
}

/** `YYYY-MM-DD`, or `YYYY-MM` for entries dated to the month. */
const RELEASE_DATE_PATTERN = /^\d{4}-\d{2}(?:-\d{2})?$/;

/**
 * Translate a models.dev lifecycle marker. A GA model carries no marker and
 * is left unset, so the LiteLLM pass can still date its deprecation.
 */
function mapStatus(status: string | undefined): ModelStatus | undefined {
	if (status === "deprecated") return "deprecated";
	if (status === "beta" || status === "alpha") return "preview";
	return undefined;
}

function pickPositive(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Map models.dev modality flags to a kosha ModelMode. */
function inferMode(entry: ModelsDevModel): ModelMode {
	const inputs = entry.modalities?.input ?? [];
	const outputs = entry.modalities?.output ?? [];

	if (outputs.includes("audio") && !outputs.includes("text")) return "audio";
	if (outputs.includes("video") && !outputs.includes("text")) return "video";
	if (outputs.includes("image") && !outputs.includes("text")) return "image";
	if (outputs.includes("embedding") || (Array.isArray(outputs) && outputs.length === 0 && inputs.includes("text"))) {
		// Heuristic: if there is no text *output* declared but text input,
		// treat as embedding (rare in models.dev). Default below covers chat.
		return "embedding";
	}
	if (entry.id.toLowerCase().includes("embed")) return "embedding";
	return "chat";
}

/** Build kosha capability flags from models.dev structured booleans. */
function inferCapabilities(entry: ModelsDevModel, mode: ModelMode): string[] {
	if (mode === "embedding") return ["embedding"];
	if (mode === "image") return ["image_generation"];
	if (mode === "video") return ["video_generation"];
	if (mode === "audio") return ["audio"];

	const caps = new Set<string>(["chat"]);
	const inputs = entry.modalities?.input ?? [];

	if (inputs.includes("image") || inputs.includes("pdf") || entry.attachment) caps.add("vision");
	if (entry.tool_call) caps.add("function_calling");
	if (entry.reasoning) caps.add("reasoning");
	if (entry.structured_output) caps.add("structured_output");
	if (entry.cost?.cache_read !== undefined || entry.cost?.cache_write !== undefined) {
		caps.add("prompt_caching");
	}
	caps.add("code");
	caps.add("nlu");
	return Array.from(caps);
}

/** Translate models.dev cost block into kosha ModelPricing. */
function extractPricing(entry: ModelsDevModel): ModelPricing | undefined {
	const cost = entry.cost;
	if (!cost) return undefined;

	const hasBaseRates = isFiniteNumber(cost.input) && isFiniteNumber(cost.output);
	if (!hasBaseRates) return undefined;

	const pricing: ModelPricing = {
		inputPerMillion: cost.input!,
		outputPerMillion: cost.output!,
	};
	if (isFiniteNumber(cost.cache_read)) pricing.cacheReadPerMillion = cost.cache_read;
	if (isFiniteNumber(cost.cache_write)) pricing.cacheWritePerMillion = cost.cache_write;
	if (isFiniteNumber(cost.batch?.input)) pricing.batchInputPerMillion = cost.batch.input;
	if (isFiniteNumber(cost.batch?.output)) pricing.batchOutputPerMillion = cost.batch.output;
	const bands = contextBands(cost);
	const first = bands[0];
	if (first) {
		pricing.bands = bands;
		pricing.longContextThresholdTokens = first.aboveInputTokens;
		pricing.longContextInputPerMillion = first.inputPerMillion;
		pricing.longContextOutputPerMillion = first.outputPerMillion;
	}
	return pricing;
}

// context_over_200k can be a mirror of a tier whose actual threshold is 272K.
// Adding both would start charging the long rate 72K tokens too soon.
function contextBands(cost: ModelsDevCost): PricingBand[] {
	const bands: PricingBand[] = [];
	function add(size: number, rates: NonNullable<ModelsDevCost["context_over_200k"]>) {
		const { input, output, cache_read, cache_write } = rates;
		if (!isFiniteNumber(input) || input < 0 || !isFiniteNumber(output) || output < 0) return;
		bands.push({
			aboveInputTokens: size,
			inputPerMillion: input,
			outputPerMillion: output,
			...(isFiniteNumber(cache_read) && cache_read >= 0 ? { cacheReadPerMillion: cache_read } : {}),
			...(isPlausibleBandWrite(input, cache_write) ? { cacheWritePerMillion: cache_write } : {}),
		});
	}
	if (Array.isArray(cost.tiers)) {
		for (const entry of cost.tiers) {
			const tier = entry?.tier;
			if (tier?.type !== "context" || !isFiniteNumber(tier.size) || !Number.isSafeInteger(tier.size) || tier.size <= 0) continue;
			add(tier.size, entry);
		}
	}
	if (!bands.length && cost.context_over_200k) add(200_000, cost.context_over_200k);
	return bands.sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
}

function isFiniteNumber(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
