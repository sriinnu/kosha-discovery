/**
 * kosha-discovery (कोश) — AI Model & Provider Discovery Registry
 *
 * Core type definitions for the model registry system.
 * All interfaces here are provider-agnostic; concrete discoverers
 * map provider-specific API responses into these shapes.
 * @module
 */

import type { PriceEvidence } from "./discovery/price-evidence.js";

/**
 * Supported model operational modes.
 *
 * `judgment` covers models that return typed decisions rather than generated
 * text — TypeSafe's System One family (Jev) answers a question with a choice,
 * a probability, or a score, so it is neither `chat` nor `moderation`.
 */
export type ModelMode = "chat" | "embedding" | "image" | "video" | "audio" | "moderation" | "rerank" | "judgment";

/** Normalized transport families used by discovery consumers. */
export type ProviderTransport = "native-http" | "openai-compatible-http" | "cloud-sdk";

/** High-level provider origin classifications. */
export type ProviderOrigin = "direct" | "proxy" | "local";

/** Broad execution target for local runtimes. */
export type ComputeTarget = "cpu" | "gpu" | "hybrid" | "unknown";

/** Price scoring metric for cheapest-model selection. */
export type PricingMetric = "input" | "output" | "blended";

/**
 * How a provider handles prompt-cache TTL.
 *
 * - `explicit`: the caller chooses TTL per request (Anthropic cache_control,
 *   Gemini cachedContent). `ttlTiers` lists discrete options when they exist;
 *   `defaultTtlSeconds` / `maxTtlSeconds` describe continuous configuration.
 * - `automatic`: provider manages cache lifetime; `approximateTtlSeconds`
 *   captures the observed/published rough TTL.
 * - `passthrough`: a gateway/aggregator that forwards `cache_control` to the
 *   underlying provider — actual TTL inherits from the routed model.
 * - `none`: no documented prompt cache.
 */
export type ProviderCacheMode = "explicit" | "automatic" | "passthrough" | "none";

/** Provider-level prompt-cache behavior. */
export interface ProviderCacheBehavior {
	mode: ProviderCacheMode;
	/** Discrete TTL options the caller can pick (e.g. ["5m", "1h"] on Anthropic). */
	ttlTiers?: readonly string[];
	/** Default TTL applied when the caller does not specify one. */
	defaultTtlSeconds?: number;
	/** Maximum TTL allowed by the provider (explicit-mode only). */
	maxTtlSeconds?: number;
	/** Approximate eviction window when `mode === "automatic"`. */
	approximateTtlSeconds?: number;
	/** True when TTL is provider-documented; false when only empirically observed. */
	documented: boolean;
	/** Short prose for nuances that don't fit the structured fields. */
	notes?: string;
}

/** A UTC time window when standard peak rates or quota burn apply. */
export interface ScheduleWindow {
	/** UTC weekdays, as `Date.getUTCDay()` numbers them (0 is Sunday). */
	days: number[];
	/** Inclusive UTC start hour (0..23). */
	startHourUtc: number;
	/** Exclusive UTC end hour (0..24; wraps past midnight when start > end). */
	endHourUtc: number;
}

/**
 * A price that depends on when the request ran. The card's own rates are the
 * peak rates; `offPeak` replaces them at any time outside `peakWindows`.
 */
export interface PricingSchedule {
	/** Rates outside the peak windows, in USD per million tokens. */
	offPeak: {
		inputPerMillion: number;
		outputPerMillion: number;
		cacheReadPerMillion?: number;
	};
	/** When the card's own rates apply. A window's end hour is exclusive. */
	peakWindows: ScheduleWindow[];
	/** Where these rates are published. */
	source: string;
}

/**
 * Time-based quota/credit discount schedule for a subscription plan model.
 * The model carries no per-token USD price; outside `peakWindows`, requests
 * consume `offPeakMultiplier` of the standard quota (e.g. `0.4` = 60% off).
 */
export interface PlanDiscountSchedule {
	/** Quota/credit burn multiplier outside peak windows in (0, 1). */
	offPeakMultiplier: number;
	/** When standard 1.0x quota burn applies. End hour is exclusive. */
	peakWindows: ScheduleWindow[];
	/** Human-readable tier label (e.g. `"Night Discount (22:00-08:00 UTC+8)"`). */
	label?: string;
	/** Optional caveat for unmodelled rules (e.g. public holidays). */
	notes?: string;
	/** Official documentation URL where the schedule is published. */
	source: string;
}

/** Token pricing in USD per million tokens. */
export interface ModelPricing {
	/** Time-of-day rates, for providers that charge differently by the hour. */
	schedule?: PricingSchedule;
	/** USD cost per 1 million input tokens. */
	inputPerMillion: number;
	/** USD cost per 1 million output tokens. */
	outputPerMillion: number;
	/** USD cost per 1 million reasoning-input tokens (optional). */
	reasoningInputPerMillion?: number;
	/** USD cost per 1 million reasoning-output tokens (optional). */
	reasoningOutputPerMillion?: number;
	/** USD cost per 1 million cache-read tokens (optional). */
	cacheReadPerMillion?: number;
	/** USD cost per 1 million cache-write tokens (optional). */
	cacheWritePerMillion?: number;
	/**
	 * USD cost per 1 million cache-write tokens written with a 1-hour TTL
	 * (optional). Providers that offer more than one cache lifetime charge more
	 * for the longer one — Anthropic bills a 5-minute write at 1.25× input and a
	 * 1-hour write at 2× — while every upstream catalog we ingest publishes only
	 * a single `cache_write` rate, which is the short-TTL one. Populated from a
	 * source or an operator override; when absent, consumers fall back to the
	 * provider's published ratio rather than silently pricing a 1-hour write as
	 * if it were a 5-minute one.
	 */
	cacheWrite1hPerMillion?: number;
	/** USD cost per 1 million input tokens via the Batch API (optional). */
	batchInputPerMillion?: number;
	/** USD cost per 1 million output tokens via the Batch API (optional). */
	batchOutputPerMillion?: number;
	/**
	 * USD cost per input image for vision-capable models that bill per image
	 * (OpenAI GPT-4o, Anthropic Claude vision) rather than per pixel-token.
	 */
	imageInputPerImage?: number;
	/**
	 * USD cost per output image for image-generation models (DALL-E, Imagen,
	 * Stable Diffusion-style endpoints) that bill per rendered image.
	 */
	imageOutputPerImage?: number;
	/**
	 * USD cost per 1 million audio-input tokens for models that tokenize audio
	 * (GPT-4o Realtime, Gemini 2.x native audio).
	 */
	audioInputPerMillion?: number;
	/**
	 * USD cost per 1 million audio-output tokens for speech-generation models
	 * that emit audio as tokens.
	 */
	audioOutputPerMillion?: number;
	/**
	 * USD cost per second of audio input for providers that bill by duration
	 * instead of token count (Whisper, AssemblyAI, Gemini audio-per-second).
	 */
	audioInputPerSecond?: number;
	/**
	 * USD cost per second of audio output for TTS providers that bill by
	 * synthesised duration (ElevenLabs, Cartesia, OpenAI TTS per-second tier).
	 */
	audioOutputPerSecond?: number;
	/**
	 * USD cost per second of video input for multimodal models that bill
	 * by video duration (Gemini 2.x video).
	 */
	videoInputPerSecond?: number;
	/**
	 * USD cost per second of generated video output for text/image-to-video
	 * providers that bill by rendered duration.
	 */
	videoOutputPerSecond?: number;
	/**
	 * USD cost per 1 million video-input tokens for models that tokenize
	 * video frames (newer Gemini long-video variants).
	 */
	videoInputPerMillion?: number;
	/** USD cost per 1,000 web-search/tool-grounding requests. */
	webSearchPerThousandRequests?: number;
	/** USD cost per 1,000 maps/search-grounding requests. */
	mapsSearchPerThousandRequests?: number;
	/** USD cost per 1,000 generic requests when a provider bills per query. */
	requestPerThousand?: number;
	/**
	 * USD cost per 1 million characters for providers that bill by character
	 * rather than token (Vertex AI text models, some Azure endpoints).
	 */
	inputPerMillionCharacters?: number;
	/**
	 * USD cost per 1 million output characters for character-billed providers.
	 */
	outputPerMillionCharacters?: number;
	/**
	 * USD cost per 1 million input tokens when the prompt exceeds the
	 * long-context tier threshold (e.g. Gemini > 128k tokens tier).
	 */
	longContextInputPerMillion?: number;
	/**
	 * USD cost per 1 million output tokens when operating in the long-context
	 * pricing tier.
	 */
	longContextOutputPerMillion?: number;
	/**
	 * Token-count threshold above which long-context pricing applies
	 * (e.g. 128_000 for Gemini 1.5/2.5 tiered pricing).
	 */
	longContextThresholdTokens?: number;
	/**
	 * Every cache-write lifetime the provider sells, shortest first: Anthropic
	 * 5m and 1h, OpenAI 30m and 12h, Kimi 5m and 1h. `cacheWritePerMillion`
	 * mirrors the shortest and `cacheWrite1hPerMillion` the 3600 s tier, so
	 * readers that only know those keep working.
	 */
	cacheWrites?: CacheWriteTier[];
	/**
	 * How a cache write bills. `as-input`: there's no write premium, a written
	 * token bills as ordinary input, and `cacheWritePerMillion` equals
	 * `inputPerMillion` (never 0, which reads as free). `premium`: writes cost
	 * their own listed rate. Absent: unknown.
	 */
	cacheWriteBilling?: "premium" | "as-input";
	/** USD per 1M cached tokens per hour of storage (Gemini explicit caching). */
	cacheStoragePerMillionPerHour?: number;
	/**
	 * Higher rates for long prompts, ascending. A request whose prompt (uncached
	 * input plus cache reads and writes) is over `aboveInputTokens` bills every
	 * token at that band's rates. The first band is mirrored in `longContext*`.
	 */
	bands?: PricingBand[];
	/**
	 * Announced future prices. Each carries absolute rates, and the flat fields
	 * hold the ones in effect when this card was built. `resolvePricing` applies
	 * every change whose `effectiveAt` has passed, so a baked snapshot still
	 * bills right after the date.
	 */
	changes?: PricingChange[];
	/** The earliest pending `changes[].effectiveAt`: after it, the flat fields are stale. */
	pricingValidUntil?: string;
	/** ISO-4217 currency code for published rates (defaults to `"USD"` when omitted). */
	currency?: string;
	/** Optional named upstream service tiers (e.g. OpenAI `"flex"` / `"priority"`). */
	serviceTiers?: Record<
		string,
		{
			inputPerMillion: number;
			outputPerMillion: number;
			cacheReadPerMillion?: number;
		}
	>;
	/** Where the cited rates on this card came from (kosha's own table only). */
	citation?: PricingCitation;
}

/** One cache-write lifetime and its price. */
export interface CacheWriteTier {
	/** Lifetime in seconds: 300, 1800, 3600, 43200. */
	ttlSeconds: number;
	/** USD per 1M tokens written with this lifetime. */
	perMillion: number;
}

/** Rates that apply to a whole request once its prompt passes a threshold. */
export interface PricingBand {
	/** The band applies when the prompt is over this many tokens (or at it, if `inclusive`). */
	aboveInputTokens: number;
	/** xAI's tier starts at 200K exactly, not above it. */
	inclusive?: boolean;
	inputPerMillion: number;
	outputPerMillion: number;
	cacheReadPerMillion?: number;
	/** A flat cache-write rate when no lifetime-specific tiers are available. */
	cacheWritePerMillion?: number;
	cacheWrites?: CacheWriteTier[];
}

/** Rates a provider has announced from a date onward. */
export interface PricingChange {
	/** ISO-8601 instant with an offset, e.g. `2026-12-01T00:00:00-08:00`. */
	effectiveAt: string;
	/** Absolute rates from that instant. Fields left out don't change. */
	rates: PricingChangeRates;
	source: string;
}

/** The fields a {@link PricingChange} may set. */
export type PricingChangeRates = Partial<
	Pick<
		ModelPricing,
		| "inputPerMillion"
		| "outputPerMillion"
		| "cacheReadPerMillion"
		| "cacheWritePerMillion"
		| "cacheWrite1hPerMillion"
		| "cacheWrites"
		| "cacheStoragePerMillionPerHour"
		| "batchInputPerMillion"
		| "batchOutputPerMillion"
		| "bands"
	>
>;

/** The provider page a cited price was read from. */
export interface PricingCitation {
	source: string;
	/** `YYYY-MM-DD` the page was last read by hand. */
	checkedAt: string;
	/** The pricing fields the citation set. */
	fields: string[];
}

/**
 * Tool / function-calling dialect families.
 *
 * A dialect captures the JSON shape of the tool definition, the field names
 * the API expects (`tools` vs. `functions`, `tool_choice` vs. `function_call`),
 * and the runtime event stream used to deliver tool calls. Consumers build
 * adapters per dialect; the model card surfaces which dialect to target.
 */
export type ToolDialect =
	/** Classic OpenAI function/tool calling (`tools` array, `tool_choice`). */
	| "openai-tools"
	/** OpenAI Responses API tools (`input` events, `response.output_item.*`). */
	| "openai-responses"
	/** Anthropic Messages API `tool_use` / `tool_result` content blocks. */
	| "anthropic-tools"
	/** Google Gemini `function_declarations` + `functionCall` parts. */
	| "gemini-functions"
	/** Cohere `tools` parameter with `tool_calls` in the response body. */
	| "cohere-tools"
	/** Mistral `tools` array — OpenAI-compatible but with Mistral quirks. */
	| "mistral-tools"
	/** Meta Llama 3.x JSON tool-call format (`<|python_tag|>` style). */
	| "llama3-tools"
	/** Model does not expose first-class tool calling. */
	| "none";

/**
 * Structured-output production modes a model can enforce.
 *
 * The enum describes how the caller can constrain the model's output shape.
 * Multiple modes can apply to a single model (e.g. OpenAI GPT-4o supports
 * both `json-mode` and `json-schema`). The registry surfaces the set so
 * downstream consumers can pick the most precise mode they can use.
 */
export type StructuredOutputMode =
	/** OpenAI `response_format: { type: "json_object" }`. */
	| "json-mode"
	/** OpenAI `response_format: { type: "json_schema" }` with strict validation. */
	| "json-schema"
	/** Gemini `response_schema` + `response_mime_type: "application/json"`. */
	| "response-schema"
	/** Generic `response_format` envelope (OpenRouter, Together, Fireworks). */
	| "response-format"
	/** llama.cpp / exllama grammar-constrained decoding (GBNF or JSON schema). */
	| "grammar"
	/** Anthropic tool-use coerced as structured-output trick. */
	| "tool-choice"
	/** Anthropic-style XML-tag guidance (prompt-level, not enforced). */
	| "xml";

/**
 * Model lifecycle status used for routing and deprecation warnings.
 *
 * - `active` — fully supported, safe to bind long-term.
 * - `preview` — usable but API/pricing may change without notice.
 * - `deprecated` — still served, but replaced; plan migration.
 * - `retired` — no longer served; kept in catalog for backfill / historical.
 */
export type ModelStatus = "active" | "preview" | "deprecated" | "retired";

/**
 * Provenance of a model's pricing block, used to signal how trustworthy or
 * fresh the rates are.
 *
 * - `provider-live` — priced by the serving provider's live API response.
 * - `litellm` — filled by the LiteLLM community-catalogue enrichment pass.
 * - `static-seed` — came from a keyless static seed (models.dev / litellm
 *   seed) or a hand-curated (`manual`) entry.
 * - `missing` — a routable model that ended up with no usable pricing.
 */
export type PricingSource = "provider-live" | "litellm" | "static-seed" | "missing";

/**
 * Local-runtime metadata surfaced for first-class local providers.
 *
 * Values are optional because local runtimes vary widely in what they expose.
 * The versioned discovery schema will serialize unknown values as `null`.
 */
export interface LocalRuntimeMetadata {
	/** Canonical runtime family, e.g. `"ollama"` or `"llama.cpp"`. */
	runtimeFamily: string;
	/** Normalized transport family used by this runtime. */
	transport: ProviderTransport;
	/** Best-effort tokenizer family, when exposed by the runtime. */
	tokenizerFamily?: string;
	/** Quantization level / format, e.g. `"Q4_K_M"` or `"F16"`. */
	quantization?: string;
	/** Best-effort memory footprint estimate in bytes. */
	memoryFootprintBytes?: number;
	/** Best-effort target device class. */
	computeTarget?: ComputeTarget;
	/** Whether the runtime is known to support structured outputs / grammars. */
	supportsStructuredOutput?: boolean;
	/** Whether the runtime is known to support token streaming. */
	supportsStreaming?: boolean;
}

/**
 * A normalized descriptor for a single AI model.
 *
 * Every discoverer produces `ModelCard` instances so that consumers
 * get a uniform shape regardless of the upstream provider API.
 * The `provider` field reflects the serving layer (e.g. "openrouter",
 * "bedrock", "vertex"), while `originProvider` holds the original
 * model creator (e.g. "anthropic", "openai", "google").
 */
export interface ModelCard {
	/** What each source said this model costs, when more than one listed it. */
	priceEvidence?: PriceEvidence[];
	/** Provider's canonical model ID (e.g. "claude-opus-4-8"). */
	id: string;
	/** Human-readable display name (e.g. "Claude Opus 4"). */
	name: string;
	/**
	 * Serving-layer provider identifier.
	 * Examples: "anthropic", "openai", "openrouter", "bedrock", "vertex".
	 */
	provider: string;
	/**
	 * Original model creator, distinct from the serving layer when a model
	 * is accessed through a proxy or managed service.
	 * Examples: "anthropic" when served via "openrouter" or "bedrock";
	 *           "google" when served via "vertex".
	 */
	originProvider?: string;
	/** Primary operational mode of the model. */
	mode: ModelMode;
	/** Feature flags: "chat", "vision", "function_calling", "nlu", "code", "embedding", etc. */
	capabilities: string[];
	/** Original free-form capability tags retained for compatibility/debugging. */
	rawCapabilities?: string[];
	/** Maximum context window size in tokens. */
	contextWindow: number;
	/** Maximum number of output tokens the model can generate. */
	maxOutputTokens: number;
	/** Token pricing information (filled by enrichment or API). */
	pricing?: ModelPricing;
	/** Reference direct-provider pricing for proxied routes (optional). */
	originPricing?: ModelPricing;
	/** Output vector dimensionality (only for embedding models). */
	dimensions?: number;
	/** Maximum input chunk size in tokens (only for embedding models). */
	maxInputTokens?: number;
	/** Short alias names that resolve to this model (e.g. ["opus", "opus-4"]). */
	aliases: string[];
	/** Unix timestamp (ms) when this model was discovered. */
	discoveredAt: number;
	/** How this model entry was obtained. */
	source: "api" | "litellm" | "local" | "manual";
	/** AWS region for Bedrock-served models (e.g. "us-east-1"). */
	region?: string;
	/** GCP project ID for Vertex AI-served models (e.g. "my-gcp-project"). */
	projectId?: string;
	/** Local-runtime metadata for Ollama / llama.cpp style providers. */
	localRuntime?: LocalRuntimeMetadata;
	/**
	 * Best-effort tokenizer family identifier.
	 *
	 * Normalized string such as `"o200k_base"`, `"cl100k_base"`, `"claude"`,
	 * `"gemini"`, `"llama3"`, `"mistral"`, `"cohere"`, `"deepseek"`. For local
	 * runtimes this is copied from {@link LocalRuntimeMetadata.tokenizerFamily}
	 * when present; for API-served models it is derived via
	 * {@link inferTokenizerFamily}. Consumers use it for tokenizer-aware
	 * compression and routing decisions.
	 */
	tokenizerFamily?: string;
	/**
	 * Tool-calling dialect the model speaks natively.
	 *
	 * Consumers use this to pick the correct adapter when binding a tool
	 * registry to a model (OpenAI `tools` vs. Anthropic `tool_use` blocks
	 * vs. Gemini `function_declarations` vs. Cohere/Mistral/Llama shapes).
	 * Inferred via {@link inferToolDialect} when not provided by the API.
	 */
	toolDialect?: ToolDialect;
	/**
	 * Structured-output production modes the model supports.
	 *
	 * A model can advertise multiple modes (e.g. OpenAI GPT-4o supports both
	 * `json-mode` and `json-schema`). Consumers should pick the most
	 * precise mode available to them. Inferred via
	 * {@link inferStructuredOutputModes} when not provided by the API.
	 */
	structuredOutputModes?: StructuredOutputMode[];
	/**
	 * Whether the model supports multiple tool calls in a single turn.
	 *
	 * Relevant for agent loops and parallel tool-use optimizations.
	 * OpenAI GPT-4o and newer, Anthropic Claude 3.5+, and most modern
	 * frontier models return true; legacy models return false.
	 */
	supportsParallelToolCalls?: boolean;
	/**
	 * Lifecycle status of the model.
	 *
	 * Used by routing policies to warn callers binding to deprecated models
	 * and to filter retired entries out of active selection queries.
	 * Defaults to `"active"` when unspecified.
	 */
	status?: ModelStatus;
	/**
	 * Provenance of the {@link pricing} block, when attributable.
	 *
	 * Set during the enrich/merge pass: `"provider-live"` when the serving
	 * API returned rates, `"static-seed"` for keyless seed/manual entries,
	 * `"litellm"` when the community-catalogue enrichment filled it, and
	 * `"missing"` for a routable model that ended up unpriced. Consumers use
	 * this to decide how much to trust a quoted rate.
	 */
	pricingSource?: PricingSource;
	/**
	 * ISO-8601 deprecation date (e.g. `"2026-06-03"`).
	 *
	 * When set, the provider has announced an end-of-service date after
	 * which the model will be retired. Consumers can surface warnings
	 * or auto-migrate bindings ahead of the date.
	 */
	deprecationDate?: string;
	/**
	 * Canonical model ID suggested by the provider as a replacement.
	 *
	 * Only set for deprecated models when the provider publishes a
	 * successor (e.g. `gpt-4` → `gpt-4o`). Consumers use it to build
	 * automatic-migration suggestions.
	 */
	replacedBy?: string;
	/**
	 * Date the model was first released, as published by the public catalog:
	 * `YYYY-MM-DD`, or `YYYY-MM` when only the month is known.
	 *
	 * Lets consumers order a family by recency instead of parsing version
	 * numbers out of IDs. Absent for models no catalog dates.
	 */
	releaseDate?: string;
	/**
	 * Which catalog a keyless card was built from: models.dev, LiteLLM, kosha's
	 * published snapshot, or a `local` catalog file. `source` reports these as
	 * `"litellm"` for contract stability; this tells them apart when they
	 * disagree on a price or a limit. Absent on live-API cards.
	 */
	catalogSource?: "models.dev" | "litellm" | "snapshot" | "local";
	/**
	 * When kosha first saw this model (epoch ms), for models that arrived after
	 * an earlier discovery. `kosha newest` falls back to it when no catalog has
	 * a `releaseDate`. Never copied into `releaseDate`.
	 */
	firstSeenAt?: number;
	/**
	 * Optional time-based quota/credit discount schedule for subscription plan
	 * models. Never sets `pricing` — plan models remain subscription-billed.
	 */
	planSchedule?: PlanDiscountSchedule;
}

/**
 * A model projection used for role/capability matrix views.
 *
 * `roles` is a union of the model's primary mode plus all declared capability
 * flags, deduplicated and normalized for routing use-cases.
 */
export interface ModelRoleCard {
	/** Provider's canonical model ID. */
	id: string;
	/** Human-readable display name. */
	name: string;
	/** Serving-layer provider slug. */
	provider: string;
	/** Original model creator (if different from serving provider). */
	originProvider?: string;
	/** Primary model mode. */
	mode: ModelMode;
	/** Deduplicated role/capability list (e.g. ["chat", "vision", "function_calling"]). */
	roles: string[];
	/** Optional pricing copied from the base model card. */
	pricing?: ModelPricing;
}

/** Provider-level role matrix view used by assistants and routing clients. */
export interface ProviderRoleInfo {
	/** Unique provider slug. */
	id: string;
	/** Human-readable provider name. */
	name: string;
	/** Whether an auth credential was resolved for this provider. */
	authenticated: boolean;
	/** How credential was sourced, if available. */
	credentialSource?: "env" | "cli" | "config" | "oauth" | "none";
	/** Role-augmented model projections for this provider. */
	models: ModelRoleCard[];
}

/** Query options for role-based model/provider views. */
export interface RoleQueryOptions {
	/** Restrict to one serving-layer provider. */
	provider?: string;
	/** Restrict by model creator/provider. */
	originProvider?: string;
	/** Restrict by primary mode. */
	mode?: ModelMode;
	/** Restrict by normalized capability tag (e.g. "vision", "embedding"). */
	capability?: string;
	/** Flexible role query alias (e.g. "embeddings", "image", "tool_use"). */
	role?: string;
}

/** Prompt metadata for providers missing required credentials. */
export interface ProviderCredentialPrompt {
	/** Provider slug. */
	providerId: string;
	/** Provider display name. */
	providerName: string;
	/** Whether this provider requires credentials to discover or execute models. */
	required: boolean;
	/** Environment variable names that satisfy the credential requirement. */
	envVars: string[];
	/** Human-readable prompt text suitable for assistant UX. */
	message: string;
}

/** Query options for cheapest-model selection. */
export interface CheapestModelOptions extends RoleQueryOptions {
	/** Maximum number of ranked matches to return (default: 5). */
	limit?: number;
	/** Pricing comparator metric (default inferred from role/mode). */
	priceMetric?: PricingMetric;
	/** Weight applied to input-token price when using `blended` metric (default: 1). */
	inputWeight?: number;
	/** Weight applied to output-token price when using `blended` metric (default: 1). */
	outputWeight?: number;
	/** Include unpriced models at the end of results with undefined score. */
	includeUnpriced?: boolean;
	/**
	 * Only models with at least this context window. Applied before `limit`,
	 * so asking for 400k context returns the cheapest 400k models, not the
	 * 400k models among the cheapest few.
	 */
	minContextWindow?: number;
	/** Extra candidate filter, also applied before `limit` (e.g. "has a key"). */
	where?: (model: ModelCard) => boolean;
	/**
	 * Only routes you can call now (see {@link RouteAccess}). Applied before
	 * `limit`. Default false: every route is listed, each marked `callable`.
	 */
	callableOnly?: boolean;
	/** Timestamp used for time-of-day pricing and plan discount ranking (defaults to now). */
	at?: Date | number;
}

/** Why a route can't be called now. */
export type UncallableReason =
	| "unsupported-wire"
	/** The provider needs a key and none was found. */
	| "no-key"
	/** A key was found, and the provider refused it on the last discovery. */
	| "key-refused"
	/** Only a Claude subscription OAuth token was found: it is for Claude's own apps, not API calls. */
	| "subscription-oauth"
	/** The provider didn't answer on the last discovery (a local runtime that isn't up, a timeout). */
	| "unreachable";

/**
 * Whether a route can be called with what this machine holds. kosha lists
 * every route whether or not you hold a key; this says which you can use.
 */
export interface RouteAccess {
	/** True when kosha found what this provider needs, and the provider didn't refuse it. */
	callable: boolean;
	/** Where the provider's credential came from ("none" when there is none). */
	credentialSource: "env" | "cli" | "config" | "oauth" | "none";
	/**
	 * True when the key was checked: the provider's live list answered with it.
	 * A key can be callable but unverified (a seed-only provider, or a list
	 * served from the catalog). Always false for providers that need no key.
	 */
	keyVerified: boolean;
	/** Set when `callable` is false. */
	uncallableReason?: UncallableReason;
}

/** A ranked cheapest-model match with its computed score. */
export interface CheapestModelMatch extends Partial<RouteAccess> {
	/** Ranked model candidate. */
	model: ModelCard;
	/** Computed cost score (undefined when model has no usable pricing). */
	score?: number;
	/**
	 * True when the catalog lists the model at $0/$0 but nothing confirms it.
	 * Such a match has no score and ranks after every priced one.
	 */
	priceUnverified?: boolean;
	/** Metric used for scoring this result set. */
	priceMetric: PricingMetric;
}

/** Full cheapest-model query response with diagnostics for callers. */
export interface CheapestModelResult {
	/** Ranked matches sorted by ascending score. */
	matches: CheapestModelMatch[];
	/** Total models matching non-price filters before pricing checks. */
	candidates: number;
	/** Models with usable pricing for the selected metric. */
	pricedCandidates: number;
	/** Matching models excluded due to missing/invalid pricing. */
	skippedNoPricing: number;
	/** Metric actually used to compute scores. */
	priceMetric: PricingMetric;
	/** Providers that are likely missing required API keys. */
	missingCredentials: ProviderCredentialPrompt[];
	/**
	 * Models a subscription plan pays for, matching the same filters. They have
	 * no per-token price, so they are never in `matches` and never ranked as
	 * free; sorted by active quota multiplier, then provider, then id, cut to
	 * the same `limit`.
	 */
	includedInPlans: ModelCard[];
}

/** Aggregated capability summary returned by {@link ModelRegistry.capabilities}. */
export interface CapabilitySummary {
	/** Normalized capability/role string (e.g. "vision", "embedding", "function_calling"). */
	capability: string;
	/** Number of distinct models that declare this capability. */
	modelCount: number;
	/** Number of unique serving-layer providers that offer this capability. */
	providerCount: number;
	/** List of unique provider slugs that serve models with this capability. */
	providers: string[];
	/** Unique model modes seen among models with this capability. */
	modes: ModelMode[];
	/** An example model ID for quick reference (first encountered). */
	exampleModelId?: string;
}

/** Error captured when a provider's discovery fails during {@link ModelRegistry.discover}. */
export interface DiscoveryError {
	/** Provider slug that failed discovery. */
	providerId: string;
	/** Human-readable provider name. */
	providerName: string;
	/** Error message from the failed discovery attempt. */
	error: string;
	/** Unix timestamp (ms) when the error occurred. */
	timestamp: number;
}

/** Detailed provider route info for a model across serving layers. */
export interface ModelRouteInfo {
	/** Original model card for this route. */
	model: ModelCard;
	/** Serving provider ID (same as `model.provider`). */
	provider: string;
	/** Resolved model creator/provider (origin). */
	originProvider: string;
	/** Base URL of the serving provider API, when known. */
	baseUrl?: string;
	/** Parsed model version hint (date, semantic version, or provider suffix). */
	version?: string;
	/** True when the model is served directly by its origin provider. */
	isDirect: boolean;
	/** True when this route is recommended for invocation. */
	isPreferred: boolean;
}

/**
 * Aggregated info about a single AI provider and the models it serves.
 */
export interface ProviderInfo {
	/** Unique provider slug (e.g. "anthropic"). */
	id: string;
	/** Human-readable provider name (e.g. "Anthropic"). */
	name: string;
	/** Base URL for the provider's API. */
	baseUrl: string;
	/** Whether a valid credential was found for this provider. */
	authenticated: boolean;
	/** How the credential was obtained, if any. */
	credentialSource?: "env" | "cli" | "config" | "oauth" | "none";
	/** All models discovered from this provider. */
	models: ModelCard[];
	/** Unix timestamp (ms) of the last successful refresh. */
	lastRefreshed: number;
	/**
	 * Set when the live listing failed (most often a rejected key) and these
	 * models came from the public catalog or an older cache instead. Holds the
	 * provider's error, so `update` and `doctor` can say why.
	 */
	degradedReason?: string;
	/** Where the models came from instead: the public catalog or the last good cache. */
	degradedSource?: "catalog" | "cache";
	/**
	 * Set when a provider that needs no key (a local runtime) didn't answer and
	 * its models came from the last good cache. Holds the error. Its routes
	 * aren't callable until it answers again.
	 */
	unreachableReason?: string;
}

/**
 * Options passed to {@link ModelRegistry.discover} to control
 * which providers are queried and how.
 */
export interface DiscoveryOptions {
	/** Limit discovery to these provider IDs (default: all). */
	providers?: string[];
	/** Whether to scan local runtimes like Ollama / LM Studio (default: true). */
	includeLocal?: boolean;
	/** Per-provider HTTP timeout in milliseconds (default: 10 000). */
	timeout?: number;
	/** Enrich models with litellm pricing/context data (default: true). */
	enrichWithPricing?: boolean;
	/** Bypass the disk cache and force fresh API calls. */
	force?: boolean;
}

/** Options for explicit cache-bypassing latest discovery fetches. */
export interface LatestDiscoveryOptions extends Omit<DiscoveryOptions, "force"> {}

/** Result payload returned by explicit latest discovery fetches. */
export interface LatestDiscoveryResult {
	/** Providers discovered during this latest fetch. */
	providers: ProviderInfo[];
	/** Total number of models across returned providers. */
	modelCount: number;
	/** Unix timestamp (ms) when discovery completed. */
	discoveredAt: number;
}

/**
 * Top-level configuration for the kosha registry.
 */
export interface KoshaConfig {
	/** Directory path for the disk cache (default: ~/.kosha). */
	cacheDir?: string;
	/** Cache time-to-live in milliseconds (default: 86 400 000 = 24 h). */
	cacheTtlMs?: number;
	/** Per-provider overrides: enable/disable, explicit API keys, custom base URLs. */
	providers?: Record<
		string,
		{
			/** Set to false to skip this provider during discovery. */
			enabled?: boolean;
			/** Explicit API key — takes precedence over env / CLI sources. */
			apiKey?: string;
			/** Override the default API base URL for this provider. */
			baseUrl?: string;
		}
	>;
	/** Custom user-defined alias mappings (merged on top of built-in defaults). */
	aliases?: Record<string, string>;
	/**
	 * Discover from public data only. Kosha reads no API key from the environment,
	 * config or a CLI's files, runs no cloud CLI, and sends no credential. For an
	 * app that wants prices and promises its users it touches no keys.
	 */
	keyless?: boolean;
	/**
	 * Where keyless catalog data comes from: `community` (models.dev +
	 * LiteLLM, the default), `pinned` (kosha's published snapshot only) or
	 * `local` (`catalogFile` only, no network). `KOSHA_CATALOG_SOURCE` wins.
	 * A project's kosha.config.json may only set `pinned`.
	 */
	catalogSource?: "community" | "pinned" | "local";
	/**
	 * The catalog file for `local` mode, e.g. one written by
	 * `kosha registry export`. Ignored in kosha.config.json.
	 */
	catalogFile?: string;
	/**
	 * Set to `false` to permanently silence the polite interactive CLI support
	 * reminder (equivalent to `kosha nudge off` or `KOSHA_NO_NUDGE=1`).
	 */
	nudge?: boolean;
}

/**
 * The result of a credential lookup for a single provider.
 */
export interface CredentialResult {
	/** Raw API key string, if found. */
	apiKey?: string;
	/** OAuth / bearer access token, if found. */
	accessToken?: string;
	/** How the credential was discovered. */
	source: "env" | "cli" | "config" | "oauth" | "none";
	/** Filesystem path the credential was read from, if applicable. */
	path?: string;
	/** Env var the key came from, when `source` is `env`. */
	envVar?: string;
	/**
	 * True when that env var is read by more than one provider (a vendor's
	 * regions and plans). Such a key is tentative: a provider that rejects it
	 * drops it quietly, and only a key every reader rejects is reported.
	 */
	shared?: boolean;
	/**
	 * Provider-specific metadata bag.
	 * For AWS Bedrock: `{ region: "us-east-1" }`.
	 * For GCP Vertex: `{ projectId: "my-project", region: "us-central1" }`.
	 */
	metadata?: Record<string, string>;
}

/**
 * Contract that every provider-specific discoverer must implement.
 */
export interface ProviderDiscoverer {
	/** Unique provider slug (e.g. "anthropic"). */
	readonly providerId: string;
	/** Human-readable provider name. */
	readonly providerName: string;
	/** Default API base URL. */
	readonly baseUrl: string;
	/**
	 * Query the provider API and return normalized {@link ModelCard} instances.
	 * @param credential - Resolved credential for authentication.
	 * @param options    - Optional timeout configuration.
	 */
	discover(credential: CredentialResult, options?: { timeout?: number }): Promise<ModelCard[]>;
	/** For a discoverer that would otherwise reach for ambient credentials. */
	discoverKeyless?(): Promise<ModelCard[]>;
}

/**
 * Contract for post-discovery enrichment passes (e.g. litellm pricing).
 */
export interface Enricher {
	/**
	 * Augment model cards with additional data (pricing, context windows, etc.).
	 * Must return new objects — never mutate the originals.
	 */
	enrich(models: ModelCard[]): Promise<ModelCard[]>;
}
