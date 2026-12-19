/**
 * kosha-discovery — Canonical provider catalog.
 *
 * I keep provider identity, aliases, transport, credential requirements,
 * and default base URLs in one place so discovery, credentials, and the
 * versioned schema do not drift apart.
 * @module
 */

import {
	getSubscriptionPlan,
	planKeyPrefixesForFamily,
	SUBSCRIPTION_PLANS,
	type SubscriptionPlan,
} from "./subscription-plans.js";
import type { KoshaConfig, ProviderCacheBehavior, ProviderOrigin, ProviderTransport } from "./types.js";

/**
 * Stable provider descriptor used by normalization and v1 schema emission.
 */
export interface ProviderDescriptor {
	/** Canonical provider ID exposed to discovery consumers. */
	providerId: string;
	/** Stable canonical ID; repeated for clarity in external schemas. */
	canonicalProviderId: string;
	/** Provider aliases accepted in config and queries. */
	aliases: string[];
	/** Human-friendly display name. */
	name: string;
	/** High-level origin classification. */
	origin: ProviderOrigin;
	/** True when the runtime is local to the machine. */
	isLocal: boolean;
	/** Transport family exposed by the provider. */
	transport: ProviderTransport;
	/** Default base URL used by the built-in discoverer. */
	defaultBaseUrl: string;
	/** Whether model discovery normally requires credentials. */
	credentialRequired: boolean;
	/** Whether execution/model requests require credentials; defaults to `credentialRequired`. */
	executionCredentialRequired?: boolean;
	/** Environment variables that satisfy the provider credential requirement. */
	credentialEnvVars: string[];
	/** The single env var that `fallbackRegistryCredential` reads for this provider. */
	primaryCredentialEnvVar?: string;
	/**
	 * Key-shape rules for env vars this provider shares with another one. Alibaba
	 * issues pay-as-you-go keys and Token Plan keys (`sk-sp-…`) that users keep
	 * in the same `QWEN_API_KEY`, and each kind is rejected by the other's host.
	 * A key that fails these rules is skipped, not sent somewhere it can only 401.
	 */
	/**
	 * Request wire this provider speaks when it isn't OpenAI chat-completions.
	 * `anthropic` routes through the Messages translator (MiniMax's plan host).
	 */
	wire?: "anthropic";
	/** Path of the Messages endpoint for an `anthropic` wire; default `/v1/messages`. */
	anthropicMessagesPath?: string;
	/**
	 * Path of the OpenAI chat-completions endpoint under `defaultBaseUrl`;
	 * default `/chat/completions`. Roots that serve it under `/v1` say so here,
	 * so the proxy doesn't 404 on them (a 404 is returned as-is, no failover).
	 */
	chatCompletionsPath?: string;
	/**
	 * Billed by a flat subscription: the plan pays for tokens, so its models
	 * carry no per-token price, and a request costs nothing extra.
	 */
	subscriptionPlan?: boolean;
	credentialKeyPrefix?: {
		/** Only keys starting with this prefix belong to this provider. */
		require?: string;
		/** Keys starting with any of these belong to another provider. */
		reject?: readonly string[];
	};
	/**
	 * Minimum prompt-prefix size (in tokens) required for the provider's prompt
	 * cache to engage. Only set when the provider publishes a documented floor.
	 * Undefined means either "no cache support" or "no documented floor"; the
	 * consumer should fall back to its own conservative default in that case.
	 */
	minCachePrefixTokens?: number;
	/**
	 * Prompt-cache TTL semantics for the provider. Undefined means the policy
	 * has not been curated yet — distinct from `{ mode: "none" }` which asserts
	 * the provider documents no prompt cache.
	 */
	cacheBehavior?: ProviderCacheBehavior;
}

/**
 * True when a key has the shape this provider accepts. Providers without
 * {@link ProviderDescriptor.credentialKeyPrefix} accept any key.
 */
export function keyFitsProvider(descriptor: ProviderDescriptor | undefined, key: string): boolean {
	const rule = descriptor?.credentialKeyPrefix;
	if (!rule) return true;
	if (rule.require && !key.startsWith(rule.require)) return false;
	return !(rule.reject ?? []).some((prefix) => key.startsWith(prefix));
}

/**
 * Canonical provider catalog.
 *
 * I keep this intentionally compact. When a provider alias is accepted,
 * it must resolve here first before discovery or config lookup proceeds.
 */
export const PROVIDER_CATALOG: readonly ProviderDescriptor[] = [
	{
		providerId: "anthropic",
		canonicalProviderId: "anthropic",
		aliases: [],
		name: "Anthropic",
		origin: "direct",
		isLocal: false,
		transport: "native-http",
		defaultBaseUrl: "https://api.anthropic.com",
		credentialRequired: true,
		credentialEnvVars: ["ANTHROPIC_API_KEY"],
		primaryCredentialEnvVar: "ANTHROPIC_API_KEY",
		// Anthropic prompt cache requires ≥1024 tokens for most Claude models.
		minCachePrefixTokens: 1024,
		cacheBehavior: {
			mode: "explicit",
			ttlTiers: ["5m", "1h"],
			defaultTtlSeconds: 300,
			maxTtlSeconds: 3600,
			documented: true,
			notes: "Set per cache_control block; 1h tier requires extended-cache beta header.",
		},
	},
	{
		providerId: "openai",
		canonicalProviderId: "openai",
		aliases: [],
		name: "OpenAI",
		origin: "direct",
		isLocal: false,
		transport: "native-http",
		defaultBaseUrl: "https://api.openai.com",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: true,
		credentialEnvVars: ["OPENAI_API_KEY"],
		primaryCredentialEnvVar: "OPENAI_API_KEY",
		// OpenAI prompt cache engages for prefixes ≥1024 tokens.
		minCachePrefixTokens: 1024,
		cacheBehavior: {
			mode: "automatic",
			approximateTtlSeconds: 600,
			documented: true,
			notes: "Provider-managed; typically 5–10 minutes, may extend up to an hour under load.",
		},
	},
	{
		providerId: "google",
		canonicalProviderId: "google",
		aliases: ["gemini"],
		name: "Google",
		origin: "direct",
		isLocal: false,
		transport: "native-http",
		defaultBaseUrl: "https://generativelanguage.googleapis.com",
		credentialRequired: true,
		credentialEnvVars: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
		primaryCredentialEnvVar: "GOOGLE_API_KEY",
		cacheBehavior: {
			mode: "explicit",
			defaultTtlSeconds: 3600,
			maxTtlSeconds: 604_800,
			documented: true,
			notes: "Gemini Context Caching: create a CachedContent with TTL up to 7 days; billed for storage + reads.",
		},
	},
	{
		providerId: "opencode",
		canonicalProviderId: "opencode",
		aliases: ["opencode-zen"],
		name: "OpenCode Zen",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://opencode.ai/inference/openai/v1",
		credentialRequired: false,
		executionCredentialRequired: true,
		credentialEnvVars: ["OPENCODE_API_KEY"],
		primaryCredentialEnvVar: "OPENCODE_API_KEY",
	},
	{
		providerId: "openrouter",
		canonicalProviderId: "openrouter",
		aliases: [],
		name: "OpenRouter",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://openrouter.ai/api/v1",
		credentialRequired: false,
		executionCredentialRequired: true,
		credentialEnvVars: ["OPENROUTER_API_KEY"],
		primaryCredentialEnvVar: "OPENROUTER_API_KEY",
		cacheBehavior: {
			mode: "passthrough",
			documented: true,
			notes: "Forwards cache_control to the underlying provider; TTL inherits from the routed model.",
		},
	},
	{
		providerId: "vercel",
		canonicalProviderId: "vercel",
		aliases: ["ai-gateway", "ai_gateway", "vercel-ai", "vercel-ai-gateway"],
		name: "Vercel AI Gateway",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://ai-gateway.vercel.sh/v1",
		credentialRequired: false,
		executionCredentialRequired: true,
		credentialEnvVars: ["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"],
		primaryCredentialEnvVar: "AI_GATEWAY_API_KEY",
		cacheBehavior: {
			mode: "passthrough",
			documented: true,
			notes: "Gateway forwards cache_control to the underlying provider; TTL inherits from the routed model.",
		},
	},
	{
		providerId: "ollama",
		canonicalProviderId: "ollama",
		aliases: [],
		name: "Ollama",
		origin: "local",
		isLocal: true,
		transport: "native-http",
		defaultBaseUrl: "http://localhost:11434",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: false,
		credentialEnvVars: [],
		cacheBehavior: {
			mode: "none",
			documented: true,
			notes: "Local runtime — KV-cache is in-process, not a billable prompt cache.",
		},
	},
	{
		providerId: "llama.cpp",
		canonicalProviderId: "llama.cpp",
		aliases: ["llama-cpp", "llamacpp"],
		name: "llama.cpp",
		origin: "local",
		isLocal: true,
		transport: "openai-compatible-http",
		defaultBaseUrl: "http://127.0.0.1:8080",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: false,
		credentialEnvVars: [],
		cacheBehavior: {
			mode: "none",
			documented: true,
			notes: "Local runtime — KV-cache is in-process, not a billable prompt cache.",
		},
	},
	{
		providerId: "lmstudio",
		canonicalProviderId: "lmstudio",
		aliases: ["lm-studio", "lm_studio"],
		name: "LM Studio",
		origin: "local",
		isLocal: true,
		transport: "openai-compatible-http",
		defaultBaseUrl: "http://127.0.0.1:1234",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: false,
		credentialEnvVars: [],
		cacheBehavior: {
			mode: "none",
			documented: true,
			notes: "Local runtime — KV-cache is in-process, not a billable prompt cache.",
		},
	},
	{
		providerId: "vllm",
		canonicalProviderId: "vllm",
		aliases: [],
		name: "vLLM",
		origin: "local",
		isLocal: true,
		transport: "openai-compatible-http",
		defaultBaseUrl: "http://127.0.0.1:8000",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: false,
		credentialEnvVars: [],
		cacheBehavior: {
			mode: "none",
			documented: true,
			notes: "Local runtime — KV-cache is in-process, not a billable prompt cache.",
		},
	},
	{
		providerId: "bedrock",
		canonicalProviderId: "bedrock",
		aliases: ["aws-bedrock"],
		name: "AWS Bedrock",
		origin: "proxy",
		isLocal: false,
		transport: "cloud-sdk",
		defaultBaseUrl: "https://bedrock-runtime.amazonaws.com",
		credentialRequired: true,
		credentialEnvVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
		cacheBehavior: {
			mode: "passthrough",
			documented: true,
			notes: "Inherits underlying model: Anthropic-on-Bedrock supports cache_control with the same 5m/1h tiers.",
		},
	},
	{
		providerId: "vertex",
		canonicalProviderId: "vertex",
		aliases: ["vertex-ai"],
		name: "Vertex AI",
		origin: "proxy",
		isLocal: false,
		transport: "cloud-sdk",
		defaultBaseUrl: "https://aiplatform.googleapis.com",
		credentialRequired: true,
		credentialEnvVars: ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT"],
		cacheBehavior: {
			mode: "passthrough",
			documented: true,
			notes: "Inherits Gemini Context Caching when routing to Gemini models.",
		},
	},
	{
		providerId: "nvidia",
		canonicalProviderId: "nvidia",
		aliases: [],
		name: "NVIDIA NIM",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
		credentialRequired: true,
		credentialEnvVars: ["NVIDIA_API_KEY"],
		primaryCredentialEnvVar: "NVIDIA_API_KEY",
	},
	{
		providerId: "together",
		canonicalProviderId: "together",
		aliases: ["together-ai"],
		name: "Together AI",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.together.xyz/v1",
		credentialRequired: true,
		credentialEnvVars: ["TOGETHER_API_KEY"],
		primaryCredentialEnvVar: "TOGETHER_API_KEY",
	},
	{
		providerId: "fireworks",
		canonicalProviderId: "fireworks",
		aliases: ["fireworks-ai"],
		name: "Fireworks AI",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
		credentialRequired: true,
		credentialEnvVars: ["FIREWORKS_API_KEY"],
		primaryCredentialEnvVar: "FIREWORKS_API_KEY",
	},
	{
		providerId: "groq",
		canonicalProviderId: "groq",
		aliases: [],
		name: "Groq",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.groq.com/openai/v1",
		credentialRequired: true,
		credentialEnvVars: ["GROQ_API_KEY"],
		primaryCredentialEnvVar: "GROQ_API_KEY",
		cacheBehavior: { mode: "none", documented: true },
	},
	{
		providerId: "mistral",
		canonicalProviderId: "mistral",
		aliases: ["mistral-ai"],
		name: "Mistral",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.mistral.ai/v1",
		credentialRequired: true,
		credentialEnvVars: ["MISTRAL_API_KEY"],
		primaryCredentialEnvVar: "MISTRAL_API_KEY",
		cacheBehavior: { mode: "none", documented: true },
	},
	{
		providerId: "deepinfra",
		canonicalProviderId: "deepinfra",
		aliases: ["deep-infra"],
		name: "DeepInfra",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.deepinfra.com/v1/openai",
		credentialRequired: true,
		credentialEnvVars: ["DEEPINFRA_API_KEY"],
		primaryCredentialEnvVar: "DEEPINFRA_API_KEY",
	},
	{
		providerId: "kunavo",
		canonicalProviderId: "kunavo",
		aliases: [],
		name: "Kunavo",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.kunavo.com/v1",
		credentialRequired: true,
		credentialEnvVars: ["KUNAVO_API_KEY"],
		primaryCredentialEnvVar: "KUNAVO_API_KEY",
	},
	{
		providerId: "cohere",
		canonicalProviderId: "cohere",
		aliases: [],
		name: "Cohere",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.cohere.com/compatibility",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: true,
		credentialEnvVars: ["CO_API_KEY"],
		primaryCredentialEnvVar: "CO_API_KEY",
		cacheBehavior: { mode: "none", documented: true },
	},
	{
		providerId: "cerebras",
		canonicalProviderId: "cerebras",
		aliases: [],
		name: "Cerebras",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.cerebras.ai/v1",
		credentialRequired: true,
		credentialEnvVars: ["CEREBRAS_API_KEY"],
		primaryCredentialEnvVar: "CEREBRAS_API_KEY",
		cacheBehavior: { mode: "none", documented: true },
	},
	{
		providerId: "perplexity",
		canonicalProviderId: "perplexity",
		aliases: [],
		name: "Perplexity",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.perplexity.ai",
		credentialRequired: true,
		credentialEnvVars: ["PERPLEXITY_API_KEY"],
		primaryCredentialEnvVar: "PERPLEXITY_API_KEY",
		cacheBehavior: { mode: "none", documented: true },
	},
	{
		providerId: "deepseek",
		canonicalProviderId: "deepseek",
		aliases: [],
		name: "DeepSeek",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.deepseek.com",
		credentialRequired: true,
		credentialEnvVars: ["DEEPSEEK_API_KEY"],
		primaryCredentialEnvVar: "DEEPSEEK_API_KEY",
		cacheBehavior: {
			mode: "automatic",
			approximateTtlSeconds: 3600,
			documented: true,
			notes: "Automatic context caching; provider reports ~hours of retention but no strict guarantee.",
		},
	},
	{
		providerId: "moonshot",
		canonicalProviderId: "moonshot",
		aliases: ["kimi"],
		name: "Moonshot (Kimi)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		// International host. kosha previously pointed the sole `moonshot`
		// provider at `api.moonshot.cn`, the mainland-China endpoint, which an
		// international key cannot authenticate against; `moonshot-cn` now
		// carries that host explicitly.
		defaultBaseUrl: "https://api.moonshot.ai",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: true,
		credentialEnvVars: ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
		primaryCredentialEnvVar: "MOONSHOT_API_KEY",
		credentialKeyPrefix: { reject: planKeyPrefixesForFamily("moonshot") },
		cacheBehavior: {
			mode: "automatic",
			approximateTtlSeconds: 3600,
			documented: true,
			notes:
				"Kimi prompt cache is automatic on repeat prefixes; documented as long-lived but TTL not formally specified.",
		},
	},
	{
		providerId: "glm",
		canonicalProviderId: "glm",
		aliases: ["zhipu", "bigmodel"],
		name: "GLM (Zhipu)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
		credentialRequired: true,
		credentialEnvVars: ["GLM_API_KEY", "ZHIPUAI_API_KEY", "ZHIPU_API_KEY"],
		primaryCredentialEnvVar: "GLM_API_KEY",
	},
	{
		providerId: "zai",
		canonicalProviderId: "zai",
		aliases: ["z-ai", "z.ai"],
		name: "Z.AI",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.z.ai/api/paas/v4",
		credentialRequired: true,
		credentialEnvVars: ["ZAI_API_KEY"],
		primaryCredentialEnvVar: "ZAI_API_KEY",
	},
	{
		providerId: "moonshot-cn",
		canonicalProviderId: "moonshot-cn",
		aliases: ["kimi-cn", "moonshot_cn"],
		name: "Moonshot (Kimi, China)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.moonshot.cn",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: true,
		credentialEnvVars: ["MOONSHOT_CN_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY"],
		primaryCredentialEnvVar: "MOONSHOT_CN_API_KEY",
		credentialKeyPrefix: { reject: planKeyPrefixesForFamily("moonshot") },
		cacheBehavior: {
			mode: "automatic",
			approximateTtlSeconds: 3600,
			documented: true,
			notes: "Same automatic prefix cache as the international host; prices are quoted separately.",
		},
	},
	{
		providerId: "minimax-cn",
		canonicalProviderId: "minimax-cn",
		aliases: ["minimaxi", "minimax_cn"],
		name: "MiniMax (China)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.minimaxi.com",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: true,
		credentialEnvVars: ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"],
		primaryCredentialEnvVar: "MINIMAX_CN_API_KEY",
	},
	{
		providerId: "alibaba-cn",
		canonicalProviderId: "alibaba-cn",
		aliases: ["dashscope-cn", "qwen-cn"],
		name: "Alibaba Model Studio (Qwen, China)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		credentialRequired: true,
		credentialEnvVars: ["DASHSCOPE_CN_API_KEY", "DASHSCOPE_API_KEY"],
		primaryCredentialEnvVar: "DASHSCOPE_CN_API_KEY",
		credentialKeyPrefix: { reject: planKeyPrefixesForFamily("alibaba") },
		cacheBehavior: {
			mode: "automatic",
			documented: true,
			notes: "Qwen context cache; the China region publishes its own (generally lower) rates.",
		},
	},
	{
		providerId: "siliconflow-cn",
		canonicalProviderId: "siliconflow-cn",
		aliases: ["silicon-flow-cn"],
		name: "SiliconFlow (China)",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.siliconflow.cn/v1",
		credentialRequired: true,
		credentialEnvVars: ["SILICONFLOW_CN_API_KEY", "SILICONFLOW_API_KEY"],
		primaryCredentialEnvVar: "SILICONFLOW_CN_API_KEY",
	},
	{
		providerId: "stepfun",
		canonicalProviderId: "stepfun",
		aliases: ["step"],
		name: "StepFun",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.stepfun.ai/v1",
		credentialRequired: true,
		credentialEnvVars: ["STEPFUN_API_KEY"],
		primaryCredentialEnvVar: "STEPFUN_API_KEY",
	},
	{
		providerId: "stepfun-cn",
		canonicalProviderId: "stepfun-cn",
		aliases: ["step-cn"],
		name: "StepFun (China)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.stepfun.com/v1",
		credentialRequired: true,
		credentialEnvVars: ["STEPFUN_CN_API_KEY", "STEPFUN_API_KEY"],
		primaryCredentialEnvVar: "STEPFUN_CN_API_KEY",
	},
	{
		providerId: "xai",
		canonicalProviderId: "xai",
		aliases: ["x-ai", "grok"],
		name: "xAI",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.x.ai/v1",
		credentialRequired: true,
		credentialEnvVars: ["XAI_API_KEY", "GROK_API_KEY"],
		primaryCredentialEnvVar: "XAI_API_KEY",
		cacheBehavior: {
			mode: "automatic",
			documented: true,
			notes: "Grok caches repeated prompt prefixes automatically and bills them at a reduced rate; no TTL published.",
		},
	},
	{
		providerId: "typesafe",
		canonicalProviderId: "typesafe",
		aliases: ["jev", "system-one", "systemone"],
		name: "TypeSafe",
		origin: "direct",
		isLocal: false,
		transport: "native-http",
		defaultBaseUrl: "https://api.typesafe.ai/v1",
		credentialRequired: true,
		credentialEnvVars: ["TYPESAFE_API_KEY", "JEV_API_KEY"],
		primaryCredentialEnvVar: "TYPESAFE_API_KEY",
		cacheBehavior: { mode: "none", documented: true, notes: "System One evaluation is single-shot; no prompt cache." },
	},
	{
		providerId: "thinkingmachines",
		canonicalProviderId: "thinkingmachines",
		aliases: ["thinking-machines", "tinker"],
		name: "Thinking Machines",
		origin: "direct",
		isLocal: false,
		transport: "native-http",
		wire: "anthropic",
		defaultBaseUrl: "https://tinker.thinkingmachines.dev/services/tinker-prod/anthropic/api/v1",
		anthropicMessagesPath: "/services/tinker-prod/anthropic/api/v1/messages",
		credentialRequired: true,
		credentialEnvVars: ["TINKER_API_KEY", "THINKINGMACHINES_API_KEY"],
		primaryCredentialEnvVar: "TINKER_API_KEY",
		cacheBehavior: {
			mode: "passthrough",
			documented: false,
			notes: "Anthropic-wire endpoint; accepts cache_control but the cache policy is not documented.",
		},
	},
	{
		providerId: "alibaba",
		canonicalProviderId: "alibaba",
		aliases: ["dashscope", "qwen", "modelstudio"],
		name: "Alibaba Model Studio (Qwen)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
		credentialRequired: true,
		credentialEnvVars: ["DASHSCOPE_API_KEY", "ALIBABA_API_KEY", "QWEN_API_KEY"],
		primaryCredentialEnvVar: "DASHSCOPE_API_KEY",
		credentialKeyPrefix: { reject: planKeyPrefixesForFamily("alibaba") },
		cacheBehavior: {
			mode: "automatic",
			documented: true,
			notes: "Qwen context cache engages automatically on repeated prefixes; billed at a cache-hit rate.",
		},
	},
	{
		providerId: "volcengine",
		canonicalProviderId: "volcengine",
		aliases: ["ark", "doubao"],
		name: "Volcengine Ark (Doubao)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
		credentialRequired: true,
		credentialEnvVars: ["ARK_API_KEY", "VOLCENGINE_API_KEY"],
		primaryCredentialEnvVar: "ARK_API_KEY",
	},
	{
		providerId: "inception",
		canonicalProviderId: "inception",
		aliases: ["inceptionlabs", "mercury"],
		name: "Inception Labs (Mercury)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.inceptionlabs.ai/v1",
		credentialRequired: true,
		credentialEnvVars: ["INCEPTION_API_KEY"],
		primaryCredentialEnvVar: "INCEPTION_API_KEY",
	},
	{
		providerId: "ai21",
		canonicalProviderId: "ai21",
		aliases: ["jamba"],
		name: "AI21 Labs",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.ai21.com/studio/v1",
		credentialRequired: true,
		credentialEnvVars: ["AI21_API_KEY"],
		primaryCredentialEnvVar: "AI21_API_KEY",
	},
	{
		providerId: "upstage",
		canonicalProviderId: "upstage",
		aliases: ["solar"],
		name: "Upstage (Solar)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.upstage.ai/v1/solar",
		credentialRequired: true,
		credentialEnvVars: ["UPSTAGE_API_KEY"],
		primaryCredentialEnvVar: "UPSTAGE_API_KEY",
	},
	{
		providerId: "meta",
		canonicalProviderId: "meta",
		aliases: ["meta-ai", "muse"],
		name: "Meta (Muse Spark)",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.meta.ai/v1",
		credentialRequired: true,
		// Meta's own docs call the variable `MODEL_API_KEY`; that name is too
		// generic to claim, so only the namespaced forms are read.
		credentialEnvVars: ["META_MODEL_API_KEY", "META_API_KEY"],
		primaryCredentialEnvVar: "META_MODEL_API_KEY",
	},
	{
		providerId: "baseten",
		canonicalProviderId: "baseten",
		aliases: [],
		name: "Baseten",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://inference.baseten.co/v1",
		credentialRequired: true,
		credentialEnvVars: ["BASETEN_API_KEY"],
		primaryCredentialEnvVar: "BASETEN_API_KEY",
	},
	{
		providerId: "nebius",
		canonicalProviderId: "nebius",
		aliases: ["nebius-token-factory", "tokenfactory"],
		name: "Nebius Token Factory",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.tokenfactory.nebius.com/v1",
		credentialRequired: true,
		credentialEnvVars: ["NEBIUS_API_KEY"],
		primaryCredentialEnvVar: "NEBIUS_API_KEY",
	},
	{
		providerId: "novita",
		canonicalProviderId: "novita",
		aliases: ["novita-ai"],
		name: "Novita AI",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.novita.ai/openai",
		credentialRequired: true,
		credentialEnvVars: ["NOVITA_API_KEY"],
		primaryCredentialEnvVar: "NOVITA_API_KEY",
	},
	{
		providerId: "siliconflow",
		canonicalProviderId: "siliconflow",
		aliases: ["silicon-flow"],
		name: "SiliconFlow",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.siliconflow.com/v1",
		credentialRequired: true,
		credentialEnvVars: ["SILICONFLOW_API_KEY"],
		primaryCredentialEnvVar: "SILICONFLOW_API_KEY",
	},
	{
		providerId: "huggingface",
		canonicalProviderId: "huggingface",
		aliases: ["hf", "hugging-face"],
		name: "Hugging Face Inference Providers",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://router.huggingface.co/v1",
		credentialRequired: true,
		credentialEnvVars: ["HF_TOKEN", "HUGGINGFACE_API_KEY", "HUGGING_FACE_HUB_TOKEN"],
		primaryCredentialEnvVar: "HF_TOKEN",
		cacheBehavior: {
			mode: "passthrough",
			documented: false,
			notes:
				"Router forwards to a third-party inference provider; cache behaviour follows whichever one serves the request.",
		},
	},
	{
		providerId: "ollama-cloud",
		canonicalProviderId: "ollama-cloud",
		aliases: ["ollama_cloud", "ollamacloud"],
		name: "Ollama Cloud",
		origin: "proxy",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://ollama.com/v1",
		credentialRequired: true,
		credentialEnvVars: ["OLLAMA_API_KEY"],
		primaryCredentialEnvVar: "OLLAMA_API_KEY",
	},
	{
		providerId: "minimax",
		canonicalProviderId: "minimax",
		aliases: [],
		name: "MiniMax",
		origin: "direct",
		isLocal: false,
		transport: "openai-compatible-http",
		defaultBaseUrl: "https://api.minimax.io",
		chatCompletionsPath: "/v1/chat/completions",
		credentialRequired: true,
		credentialEnvVars: ["MINIMAX_API_KEY"],
		primaryCredentialEnvVar: "MINIMAX_API_KEY",
	},
	...SUBSCRIPTION_PLANS.map(planDescriptor),
] as const;

/** How many catalog providers read each env var. */
let envVarReaders: Map<string, number> | undefined;

/** True when more than one provider reads this env var. */
export function isSharedEnvVar(envVar: string): boolean {
	if (!envVarReaders) {
		envVarReaders = new Map();
		for (const descriptor of PROVIDER_CATALOG) {
			for (const name of new Set(descriptor.credentialEnvVars)) {
				envVarReaders.set(name, (envVarReaders.get(name) ?? 0) + 1);
			}
		}
	}
	return (envVarReaders.get(envVar) ?? 0) > 1;
}

/** `KOSHA_PLAN_KEY_PROBE=off`: plans read only their dedicated env vars. */
function planKeyProbeDisabled(): boolean {
	return /^(off|0|false|no)$/i.test(process.env.KOSHA_PLAN_KEY_PROBE ?? "");
}

/**
 * The first env-var key this provider accepts, in descriptor order. A key
 * whose shape belongs to a sibling (an Alibaba plan key in QWEN_API_KEY) is
 * skipped. The one lookup both the credential resolver and the fallback path
 * use, so the two can't disagree about which key a provider gets.
 */
export function resolveEnvCredential(
	descriptor: ProviderDescriptor | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { apiKey: string; envVar: string; shared: boolean } | null {
	if (!descriptor) return null;
	const dedicated =
		descriptor.subscriptionPlan && planKeyProbeDisabled()
			? getSubscriptionPlan(descriptor.providerId)?.dedicatedEnvVars
			: undefined;
	for (const envVar of descriptor.credentialEnvVars) {
		if (dedicated && !dedicated.includes(envVar)) continue;
		const apiKey = env[envVar];
		if (apiKey && keyFitsProvider(descriptor, apiKey)) {
			return { apiKey, envVar, shared: isSharedEnvVar(envVar) };
		}
	}
	return null;
}

/**
 * A plan's catalog entry, generated from {@link SUBSCRIPTION_PLANS}. The
 * dedicated vars come first, so a key meant for this plan wins over a shared
 * one; `KOSHA_PLAN_KEY_PROBE=off` keeps a plan to its dedicated vars.
 */
function planDescriptor(plan: SubscriptionPlan): ProviderDescriptor {
	const shared = plan.listing === "validates" ? plan.sharedEnvVars : [];
	return {
		providerId: plan.providerId,
		canonicalProviderId: plan.providerId,
		aliases: plan.aliases ?? [],
		name: plan.name,
		origin: "direct",
		isLocal: false,
		transport: plan.wire === "anthropic" ? "native-http" : "openai-compatible-http",
		defaultBaseUrl: plan.baseUrl,
		credentialRequired: true,
		credentialEnvVars: [...plan.dedicatedEnvVars, ...shared],
		primaryCredentialEnvVar: plan.dedicatedEnvVars[0],
		subscriptionPlan: true,
		...(plan.wire ? { wire: plan.wire } : {}),
		...(plan.anthropicMessagesPath ? { anthropicMessagesPath: plan.anthropicMessagesPath } : {}),
		...(plan.keyPrefix ? { credentialKeyPrefix: { require: plan.keyPrefix } } : {}),
	};
}

const PROVIDER_LOOKUP = new Map<string, ProviderDescriptor>();
for (const descriptor of PROVIDER_CATALOG) {
	PROVIDER_LOOKUP.set(descriptor.providerId.toLowerCase(), descriptor);
	PROVIDER_LOOKUP.set(descriptor.canonicalProviderId.toLowerCase(), descriptor);
	for (const alias of descriptor.aliases) {
		PROVIDER_LOOKUP.set(alias.toLowerCase(), descriptor);
	}
}

/**
 * Return the canonical provider ID for a possibly-aliased identifier.
 */
export function normalizeProviderId(providerId: string | undefined): string | undefined {
	if (!providerId) return undefined;
	const normalized = providerId.trim().toLowerCase();
	if (!normalized) return undefined;
	return PROVIDER_LOOKUP.get(normalized)?.canonicalProviderId ?? providerId;
}

/**
 * Resolve a provider descriptor from a canonical ID or alias.
 */
export function getProviderDescriptor(providerId: string | undefined): ProviderDescriptor | undefined {
	if (!providerId) return undefined;
	const normalized = providerId.trim().toLowerCase();
	if (!normalized) return undefined;
	return PROVIDER_LOOKUP.get(normalized);
}

/**
 * Return every known provider descriptor in catalog order.
 */
export function listProviderDescriptors(): ProviderDescriptor[] {
	return [...PROVIDER_CATALOG];
}

/**
 * Read provider config using canonical IDs and accepted aliases.
 */
export function getProviderConfig(
	config: KoshaConfig | undefined,
	providerId: string | undefined,
): NonNullable<KoshaConfig["providers"]>[string] | undefined {
	if (!config?.providers || !providerId) return undefined;

	const descriptor = getProviderDescriptor(providerId);
	if (!descriptor) {
		return config.providers[providerId];
	}

	return (
		config.providers[descriptor.providerId] ??
		config.providers[descriptor.canonicalProviderId] ??
		descriptor.aliases.map((alias) => config.providers?.[alias]).find(Boolean)
	);
}

/** Return true when model execution through this provider needs auth. */
export function providerExecutionCredentialRequired(
	descriptor: Pick<ProviderDescriptor, "credentialRequired" | "executionCredentialRequired">,
): boolean {
	return descriptor.executionCredentialRequired ?? descriptor.credentialRequired;
}

/**
 * Return the curated prompt-cache behavior for a provider, or `undefined`
 * if the policy has not been curated yet.
 */
export function getProviderCacheBehavior(providerId: string | undefined): ProviderCacheBehavior | undefined {
	return getProviderDescriptor(providerId)?.cacheBehavior;
}

/**
 * True when the provider is a local runtime.
 */
export function isLocalProvider(providerId: string | undefined): boolean {
	return getProviderDescriptor(providerId)?.isLocal ?? false;
}
