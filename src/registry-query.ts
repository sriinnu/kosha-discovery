/**
 * kosha-discovery — Core query helpers for ModelRegistry.
 *
 * I keep model lookup, role filtering, capability aggregation, and cheapest
 * route selection here so the registry façade can stay under the file-size
 * policy while preserving the public API.
 * @module
 */

import { isFreeTier, isPlanBilled } from "./discovery/free-tier.js";
import { isRetired } from "./lifecycle.js";
import { extractModelVersion, extractOriginProvider, matchableModelId } from "./normalize.js";
import { isUnverifiedZeroPrice } from "./price-trust.js";
import { activePlanMultiplier, resolvePricing } from "./pricing-resolve.js";
import {
	getProviderDescriptor,
	isLocalProvider,
	normalizeProviderId,
	providerExecutionCredentialRequired,
} from "./provider-catalog.js";
import type { RegistryState } from "./registry-state.js";
import { getRegistryIndex } from "./registry-index.js";
import { registryRouteAccess } from "./route-access.js";
import type {
	CapabilitySummary,
	CheapestModelMatch,
	CheapestModelOptions,
	CheapestModelResult,
	ModelCard,
	ModelMode,
	ModelRouteInfo,
	PricingMetric,
	ProviderCredentialPrompt,
	ProviderInfo,
	ProviderRoleInfo,
	RoleQueryOptions,
} from "./types.js";

const ROLE_ALIASES: Record<string, string> = {
	embeddings: "embedding",
	vector: "embedding",
	vectors: "embedding",
	images: "image_generation",
	imagegen: "image_generation",
	image_generation: "image_generation",
	image_generation_model: "image_generation",
	videos: "video_generation",
	videogen: "video_generation",
	video_generation: "video_generation",
	video_generation_model: "video_generation",
	stt: "speech_to_text",
	transcription: "speech_to_text",
	tts: "text_to_speech",
	speech: "audio",
	tool_use: "function_calling",
	tools: "function_calling",
	functions: "function_calling",
	functioncalling: "function_calling",
	web: "web_search",
	search: "web_search",
	websearch: "web_search",
	maps: "maps_search",
	map_search: "maps_search",
	prompt_cache: "prompt_caching",
};

const MODE_ALIASES: Record<string, ModelMode> = {
	chat: "chat",
	completion: "chat",
	completions: "chat",
	embedding: "embedding",
	image: "image",
	image_generation: "image",
	video: "video",
	video_generation: "video",
	audio: "audio",
	speech_to_text: "audio",
	text_to_speech: "audio",
	moderation: "moderation",
	safety: "moderation",
	rerank: "rerank",
};

/**
 * Return a stable provider descriptor, even for synthetic test providers.
 */
export function registryProviderDescriptor(_state: RegistryState, providerId: string, providerInfo?: ProviderInfo) {
	return (
		getProviderDescriptor(providerId) ?? {
			providerId,
			canonicalProviderId: providerId,
			aliases: [],
			name: providerInfo?.name ?? providerId,
			origin: isLocalProvider(providerId) ? "local" : "direct",
			isLocal: isLocalProvider(providerId),
			transport: "native-http" as const,
			defaultBaseUrl: providerInfo?.baseUrl ?? "",
			credentialRequired: false,
			executionCredentialRequired: false,
			credentialEnvVars: [],
		}
	);
}

/**
 * Normalize a role or capability token for routing and filtering.
 */
export function normalizeRoleToken(value: string): string {
	const token = value
		.trim()
		.toLowerCase()
		.replace(/[\s-]+/g, "_");
	return ROLE_ALIASES[token] ?? token;
}

/**
 * Return the deduplicated role list for a single model.
 */
export function modelRoles(model: ModelCard): string[] {
	return Array.from(new Set([model.mode, ...model.capabilities.map((capability) => normalizeRoleToken(capability))]));
}

/**
 * Check whether a model satisfies a role or capability query.
 */
export function modelSupportsRole(model: ModelCard, roleOrCapability: string): boolean {
	const token = normalizeRoleToken(roleOrCapability);
	if (modelRoles(model).includes(token)) return true;

	const mode = MODE_ALIASES[token];
	if (mode && model.mode === mode) return true;
	return token === "image_generation" && model.mode === "image";
}

/**
 * List models with provider-aware deduplication and optional filters.
 */
export function registryModels(
	state: RegistryState,
	filter?: { provider?: string; originProvider?: string; mode?: ModelMode; capability?: string },
): ModelCard[] {
	const index = getRegistryIndex(state);
	const normalizedProvider = normalizeProviderId(filter?.provider);
	const normalizedOriginProvider = normalizeProviderId(filter?.originProvider);
	const source = normalizedProvider ? (index.byProvider.get(normalizedProvider)?.models ?? []) : index.allModels;

	if (!normalizedOriginProvider && !filter?.mode && !filter?.capability) {
		return [...source];
	}

	return source.filter((model) => {
		if (normalizedOriginProvider && normalizeProviderId(model.originProvider) !== normalizedOriginProvider) return false;
		if (filter?.mode && model.mode !== filter.mode) return false;
		if (filter?.capability && !modelSupportsRole(model, filter.capability)) return false;
		return true;
	});
}

/**
 * Build the provider -> model -> roles matrix used by the legacy API.
 */
export function registryProviderRoles(state: RegistryState, filter?: RoleQueryOptions): ProviderRoleInfo[] {
	const normalizedProvider = normalizeProviderId(filter?.provider);
	const normalizedOriginProvider = normalizeProviderId(filter?.originProvider);
	const normalizedCapability = filter?.capability ? normalizeRoleToken(filter.capability) : undefined;
	const providers: ProviderRoleInfo[] = [];

	for (const providerInfo of state.providerMap.values()) {
		if (normalizedProvider && providerInfo.id !== normalizedProvider) continue;

		const models = providerInfo.models
			.filter((model) => {
				if (normalizedOriginProvider && normalizeProviderId(model.originProvider) !== normalizedOriginProvider)
					return false;
				if (filter?.mode && model.mode !== filter.mode) return false;
				if (normalizedCapability && !modelSupportsRole(model, normalizedCapability)) return false;
				if (filter?.role && !modelSupportsRole(model, filter.role)) return false;
				return true;
			})
			.map((model) => ({
				id: model.id,
				name: model.name,
				provider: model.provider,
				originProvider: model.originProvider,
				mode: model.mode,
				roles: modelRoles(model),
				pricing: model.pricing,
			}));

		if (models.length === 0) continue;
		providers.push({
			id: providerInfo.id,
			name: providerInfo.name,
			authenticated: providerInfo.authenticated,
			credentialSource: providerInfo.credentialSource,
			models: models.sort((a, b) => a.id.localeCompare(b.id)),
		});
	}

	return providers.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Return prompts for currently discovered providers missing required credentials.
 */
export function registryMissingCredentialPrompts(
	state: RegistryState,
	providerIds?: string[],
): ProviderCredentialPrompt[] {
	const normalizedIds = providerIds?.map((providerId) => normalizeProviderId(providerId) ?? providerId);
	const providers =
		providerIds && providerIds.length > 0
			? (normalizedIds?.flatMap((providerId) => {
					const provider = state.providerMap.get(providerId ?? "");
					return provider ? [provider] : [];
				}) ?? [])
			: Array.from(state.providerMap.values());
	const prompts: ProviderCredentialPrompt[] = [];

	for (const provider of providers) {
		const descriptor = registryProviderDescriptor(state, provider.id, provider);
		if (!providerExecutionCredentialRequired(descriptor) || provider.authenticated) continue;
		const envHint =
			descriptor.credentialEnvVars.length > 0
				? `Set ${descriptor.credentialEnvVars.join(" or ")}`
				: "Configure credentials";
		const action = descriptor.credentialRequired ? "model discovery and requests" : "model requests";
		prompts.push({
			providerId: descriptor.providerId,
			providerName: descriptor.name,
			required: true,
			envVars: descriptor.credentialEnvVars,
			message: `${envHint} to enable ${descriptor.name} ${action}.`,
		});
	}

	return prompts.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

/**
 * Rank the cheapest models for a normalized role/mode query.
 */
export function registryCheapestModels(state: RegistryState, options?: CheapestModelOptions): CheapestModelResult {
	const at =
		typeof options?.at === "number"
			? options.at
			: options?.at instanceof Date
				? options.at.getTime()
				: Date.now();
	const capability = options?.capability ? normalizeRoleToken(options.capability) : undefined;
	const effectiveRole = capability ?? (options?.role ? normalizeRoleToken(options.role) : undefined);
	const candidates = registryModels(state, {
		provider: options?.provider,
		originProvider: options?.originProvider,
		mode: options?.mode,
	}).filter(
		(model) =>
			!isRetired(model, at) &&
			(!capability || modelSupportsRole(model, capability)) &&
			(!options?.role || modelSupportsRole(model, options.role)) &&
			// Every filter runs here, before the cut to `limit`; filtering the
			// cut list instead returned "nothing" whenever the cheapest few failed it.
			(options?.minContextWindow === undefined || model.contextWindow >= options.minContextWindow) &&
			(!options?.callableOnly || registryRouteAccess(state, model).callable) &&
			(!options?.where || options.where(model)),
	);
	const priceMetric = options?.priceMetric ?? defaultPricingMetric(options);
	const ranked: CheapestModelMatch[] = [];
	const unverified: CheapestModelMatch[] = [];
	const unpriced: CheapestModelMatch[] = [];
	// A plan's models have no token price: the subscription is already paid.
	// Ranking them at $0 would call a paid plan "free", so they get their own list.
	const includedInPlans: ModelCard[] = [];

	const allowUnitOnlyNonChat = Boolean(options?.mode || effectiveRole);
	for (const model of candidates) {
		if (isPlanBilled(model)) {
			includedInPlans.push(model);
			continue;
		}
		if (
			!allowUnitOnlyNonChat &&
			model.mode !== "chat" &&
			model.pricing?.inputPerMillion === 0 &&
			model.pricing?.outputPerMillion === 0 &&
			!isFreeTier(model)
		) {
			if (options?.includeUnpriced) unpriced.push({ model, score: undefined, priceMetric });
			continue;
		}
		const score = computeModelScore(
			model,
			priceMetric,
			options?.inputWeight ?? 1,
			options?.outputWeight ?? 1,
			effectiveRole,
			at,
		);
		if (score === undefined) {
			if (options?.includeUnpriced) unpriced.push({ model, score: undefined, priceMetric });
			continue;
		}
		// A $0 score built on a catalog-only $0 token price is an unknown
		// price, not the cheapest one. A per-image or per-second rate that
		// scores above $0 for this query is a real price and ranks as one.
		if (score === 0 && isUnverifiedZeroPrice(model)) {
			if (options?.includeUnpriced) unverified.push({ model, score: undefined, priceMetric, priceUnverified: true });
			continue;
		}
		ranked.push({ model, score, priceMetric });
	}

	ranked.sort(
		(a, b) =>
			(a.score ?? Number.POSITIVE_INFINITY) - (b.score ?? Number.POSITIVE_INFINITY) ||
			a.model.provider.localeCompare(b.model.provider) ||
			(a.model.id.startsWith("~") ? 1 : 0) - (b.model.id.startsWith("~") ? 1 : 0) ||
			a.model.id.localeCompare(b.model.id),
	);
	const byName = (a: CheapestModelMatch, b: CheapestModelMatch) =>
		a.model.provider.localeCompare(b.model.provider) || a.model.id.localeCompare(b.model.id);
	unverified.sort(byName);
	unpriced.sort(byName);
	includedInPlans.sort(
		(a, b) =>
			activePlanMultiplier(a, at) - activePlanMultiplier(b, at) ||
			a.provider.localeCompare(b.provider) ||
			a.id.localeCompare(b.id),
	);
	const scopedProviderIds = options?.provider
		? [options.provider]
		: Array.from(state.providerMap.values()).map((provider) => provider.id);

	return {
		// Every row says whether you can call it, so a caller never has to
		// look the provider up to learn that the cheapest route needs a key.
		matches: [...ranked, ...unverified, ...unpriced]
			.slice(0, normalizeLimit(options?.limit))
			.map((match) => ({ ...match, ...registryRouteAccess(state, match.model) })),
		candidates: candidates.length,
		pricedCandidates: ranked.length,
		skippedNoPricing: candidates.length - ranked.length - includedInPlans.length,
		priceMetric,
		missingCredentials: registryMissingCredentialPrompts(state, scopedProviderIds),
		includedInPlans: includedInPlans.slice(0, normalizeLimit(options?.limit)),
	};
}

/**
 * Find every provider route for a normalized model identifier.
 */
export function registryModelRoutes(state: RegistryState, modelId: string): ModelCard[] {
	// I match on the looser form so providers that format the same model
	// with dots vs dashes (e.g. `claude-sonnet-5.0` vs `claude-sonnet-5`)
	// still cluster together as a single logical model.
	const targetNorm = matchableModelId(modelId).toLowerCase();
	const routes = getRegistryIndex(state).byMatchableLower.get(targetNorm) ?? [];
	return [...routes].sort((a, b) => a.provider.localeCompare(b.provider));
}

/**
 * Enrich raw routes with preferred/direct metadata for legacy consumers.
 */
export function registryModelRouteInfo(state: RegistryState, modelId: string): ModelRouteInfo[] {
	const info = registryModelRoutes(state, modelId).map((model) => {
		const resolvedOrigin = model.originProvider ?? extractOriginProvider(model.id) ?? model.provider;
		return {
			model,
			provider: model.provider,
			originProvider: resolvedOrigin,
			baseUrl: state.providerMap.get(model.provider)?.baseUrl,
			version: extractModelVersion(model.id),
			isDirect:
				(normalizeProviderId(model.provider) ?? model.provider) ===
				(normalizeProviderId(resolvedOrigin) ?? resolvedOrigin),
			isPreferred: false,
		};
	});

	// Only a route that's still served can be the preferred one; when every
	// route is past its sunset, none is.
	const live = info.filter((route) => !isRetired(route.model));
	const directRoutes = live.filter((route) => route.isDirect);
	if (directRoutes.length > 0) {
		// I prefer direct-origin routes first because they are usually the clearest default for operators.
		for (const route of directRoutes) route.isPreferred = true;
	} else if (live.length > 0) {
		const priced = live.filter(
			(route) =>
				route.model.pricing &&
				Number.isFinite(route.model.pricing.inputPerMillion) &&
				Number.isFinite(route.model.pricing.outputPerMillion),
		);
		(priced.length > 0
			? priced.sort(
					(a, b) =>
						(a.model.pricing?.inputPerMillion ?? 0) +
							(a.model.pricing?.outputPerMillion ?? 0) -
							((b.model.pricing?.inputPerMillion ?? 0) + (b.model.pricing?.outputPerMillion ?? 0)) ||
						a.provider.localeCompare(b.provider),
				)
			: live)[0].isPreferred = true;
	}

	return info.sort(
		(a, b) =>
			Number(b.isPreferred) - Number(a.isPreferred) ||
			Number(b.isDirect) - Number(a.isDirect) ||
			a.provider.localeCompare(b.provider),
	);
}

/**
 * Aggregate capability statistics across all discovered models.
 */
export function registryCapabilities(state: RegistryState, filter?: { provider?: string }): CapabilitySummary[] {
	const capabilityMap = new Map<
		string,
		{ models: Set<string>; providers: Set<string>; modes: Set<ModelMode>; exampleModelId?: string }
	>();

	for (const model of registryModels(state, { provider: filter?.provider })) {
		for (const role of modelRoles(model)) {
			const entry = capabilityMap.get(role) ?? {
				models: new Set(),
				providers: new Set(),
				modes: new Set(),
				exampleModelId: model.id,
			};
			entry.models.add(`${model.provider}:${model.id}`);
			entry.providers.add(model.provider);
			entry.modes.add(model.mode);
			capabilityMap.set(role, entry);
		}
	}

	return Array.from(capabilityMap.entries())
		.map(([capability, entry]) => ({
			capability,
			modelCount: entry.models.size,
			providerCount: entry.providers.size,
			providers: Array.from(entry.providers).sort(),
			modes: Array.from(entry.modes).sort() as ModelMode[],
			exampleModelId: entry.exampleModelId,
		}))
		.sort((a, b) => b.modelCount - a.modelCount || a.capability.localeCompare(b.capability));
}

/**
 * Pick the default pricing metric for a cheapest-model query.
 */
export function defaultPricingMetric(options?: CheapestModelOptions): PricingMetric {
	const effective =
		(options?.role ? normalizeRoleToken(options.role) : undefined) ??
		(options?.capability ? normalizeRoleToken(options.capability) : undefined);
	if (options?.mode === "embedding" || effective === "embedding") return "input";
	if (
		options?.mode === "image" ||
		options?.mode === "video" ||
		effective === "image_generation" ||
		effective === "video_generation"
	)
		return "output";
	if (effective === "web_search" || effective === "maps_search") return "output";
	if (options?.mode === "audio" && (effective === "speech_to_text" || effective === "text_to_speech")) return "input";
	return "blended";
}

/**
 * Compute a comparable score for a model/pricing metric combination.
 */
export function computeModelScore(
	model: ModelCard,
	metric: PricingMetric,
	inputWeight: number,
	outputWeight: number,
	roleOrCapability?: string,
	at: Date | number = Date.now(),
): number | undefined {
	if (!model.pricing) return undefined;
	const resolved = resolvePricing(model.pricing, { at });
	if (metric === "input") {
		// A speech or TTS model can carry $0 tokens beside its real per-second
		// or per-character rate; that rate is its price for the query.
		const unitInput = inputUnitScore(model, roleOrCapability);
		if (unitInput !== undefined && resolved.inputPerMillion === 0 && resolved.outputPerMillion === 0) {
			return unitInput;
		}
		return Number.isFinite(resolved.inputPerMillion) ? resolved.inputPerMillion : undefined;
	}
	const unitOutput = outputUnitScore(model, roleOrCapability);
	if (metric === "output") {
		// A unit-priced rate (USD per image / per second / per 1000 requests / per million chars) is
		// not commensurable with a per-million-tokens rate. When the role or modality picks a
		// unit-priced score, return that rate alone; otherwise fall through to token output.
		if (unitOutput !== undefined) return unitOutput;
		return Number.isFinite(resolved.outputPerMillion) ? resolved.outputPerMillion : undefined;
	}
	if (unitOutput !== undefined && resolved.inputPerMillion === 0 && resolved.outputPerMillion === 0) {
		return unitOutput;
	}
	return Number.isFinite(resolved.inputPerMillion) && Number.isFinite(resolved.outputPerMillion)
		? resolved.inputPerMillion * inputWeight + resolved.outputPerMillion * outputWeight
		: undefined;
}

function inputUnitScore(model: ModelCard, roleOrCapability?: string): number | undefined {
	const pricing = model.pricing;
	if (!pricing) return undefined;
	const role = roleOrCapability ? normalizeRoleToken(roleOrCapability) : undefined;
	if (role === "speech_to_text") return pricing.audioInputPerSecond;
	if (role === "text_to_speech")
		return pricing.inputPerMillionCharacters ?? pricing.audioOutputPerSecond ?? pricing.outputPerMillionCharacters;
	if (!role && model.mode === "audio") {
		return pricing.audioInputPerSecond ?? pricing.inputPerMillionCharacters ?? pricing.audioOutputPerSecond;
	}
	return undefined;
}

function outputUnitScore(model: ModelCard, roleOrCapability?: string): number | undefined {
	const pricing = model.pricing;
	if (!pricing) return undefined;
	const effectiveRole = roleOrCapability ? normalizeRoleToken(roleOrCapability) : undefined;
	// Explicit role always wins, so a multimodal chat model carrying both image_generation and
	// video_generation caps does not silently return image pricing for a video query.
	if (effectiveRole === "web_search") return pricing.webSearchPerThousandRequests ?? pricing.requestPerThousand;
	if (effectiveRole === "maps_search") return pricing.mapsSearchPerThousandRequests ?? pricing.requestPerThousand;
	if (effectiveRole === "video_generation") return pricing.videoOutputPerSecond;
	if (effectiveRole === "image_generation") return pricing.imageOutputPerImage;
	if (effectiveRole === "speech_to_text") return pricing.audioInputPerSecond;
	if (effectiveRole === "text_to_speech") return pricing.audioOutputPerSecond ?? pricing.outputPerMillionCharacters;
	if (model.mode === "image" || (!effectiveRole && model.capabilities.includes("image_generation")))
		return pricing.imageOutputPerImage;
	if (model.mode === "video" || (!effectiveRole && model.capabilities.includes("video_generation")))
		return pricing.videoOutputPerSecond;
	if (model.mode === "audio")
		return pricing.audioOutputPerSecond ?? pricing.audioInputPerSecond ?? pricing.outputPerMillionCharacters;
	return undefined;
}

/**
 * Normalize a user-supplied result limit into a safe positive integer.
 */
export function normalizeLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return 5;
	return Math.max(1, Math.floor(limit));
}
