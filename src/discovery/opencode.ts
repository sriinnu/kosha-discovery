import { getProviderDescriptor } from "../provider-catalog.js";
import type { CredentialResult, ModelCard } from "../types.js";
import { BaseDiscoverer } from "./base.js";
import { SUBSCRIPTION_PLAN_CAPABILITY } from "./free-tier.js";
import { getPublicSeed } from "./public-seed.js";

interface Listing {
	id?: unknown;
	type?: unknown;
	limit?: { context?: unknown; input?: unknown; output?: unknown };
	capabilities?: { tools?: { supported?: unknown }; reasoning?: { supported?: unknown } };
	modalities?: { input?: unknown };
	api?: { "chat-completions"?: { base_url?: unknown } };
}

function tokens(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export class OpenCodeDiscoverer extends BaseDiscoverer {
	readonly providerName: string;
	readonly baseUrl: string;

	constructor(readonly providerId: "opencode" | "opencode-go") {
		super();
		const descriptor = getProviderDescriptor(providerId)!;
		this.providerName = descriptor.name;
		this.baseUrl = descriptor.defaultBaseUrl!;
	}

	async discover(credential: CredentialResult, options?: { timeout?: number }): Promise<ModelCard[]> {
		const plan = this.providerId === "opencode-go";
		if (!credential.apiKey && !credential.accessToken) {
			return plan ? [] : getPublicSeed(this.providerId);
		}
		// Both listings are public. Keep keys for inference and never follow catalog URLs.
		const list = await this.fetchJSON<{ data?: Listing[] }>(
			`${this.baseUrl}/models`,
			{},
			this.validateTimeout(options?.timeout),
		);
		if (!Array.isArray(list?.data)) throw new Error("Invalid OpenCode model list");
		const seen = new Set<string>();
		const cards: ModelCard[] = [];
		for (const entry of list.data) {
			const id = entry?.id;
			if (typeof id !== "string" || !/^[\w.-][\w.:+/-]{0,255}$/.test(id) || seen.has(id)) continue;
			if (entry.type !== "chat" && entry.type !== "embedding") continue;
			seen.add(id);
			const capabilities: string[] = [entry.type];
			if (entry.capabilities?.tools?.supported === true) capabilities.push("function_calling");
			if (entry.capabilities?.reasoning?.supported === true) capabilities.push("reasoning");
			const inputs = entry.modalities?.input;
			if (Array.isArray(inputs) && inputs.some((x) => typeof x === "string" && x.startsWith("image/")))
				capabilities.push("vision");
			const rawCapabilities = [...capabilities];
			if (plan) rawCapabilities.push(SUBSCRIPTION_PLAN_CAPABILITY);
			if (entry.type === "chat" && entry.api?.["chat-completions"]?.base_url === this.baseUrl) {
				rawCapabilities.push("opencode:chat-completions");
			}
			cards.push(
				this.makeCard({
					id,
					provider: this.providerId,
					mode: entry.type,
					capabilities,
					rawCapabilities,
					contextWindow: tokens(entry.limit?.context) ?? 0,
					maxOutputTokens: tokens(entry.limit?.output) ?? 0,
					maxInputTokens: tokens(entry.limit?.input),
				}),
			);
		}
		if (plan) return cards;
		return (await this.mergeWithPublicSeed(cards)).filter((card) => seen.has(card.id));
	}
}
