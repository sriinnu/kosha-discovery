import type { CredentialResult, ModelCard } from "../types.js";
import { OpenAICompatibleDiscoverer, type OpenAICompatibleModel, type ModelClassification } from "./openai-compatible.js";

function tokenLimit(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

interface KunavoModel extends OpenAICompatibleModel {
	context_length?: number;
	kunavo?: {
		endpoint?: string;
		capabilities?: string[];
		context_window?: number | null;
		max_output_tokens?: number | null;
	};
}

/** Kunavo lists chat and media together. The endpoint, not the model ID, determines the wire format. */
export class KunavoDiscoverer extends OpenAICompatibleDiscoverer {
	readonly providerId = "kunavo";
	readonly providerName = "Kunavo";
	readonly baseUrl = "https://api.kunavo.com";

	// Kunavo has an authenticated list. The shared transport's 404 fallback is
	// useful for providers without one, but cannot verify access to this route.
	override async discover(credential: CredentialResult, options?: { timeout?: number }): Promise<ModelCard[]> {
		const cards = await super.discover(credential, options);
		if ((credential.apiKey || credential.accessToken) && cards.some((card) => card.source !== "api")) {
			throw new Error("Kunavo model list unavailable");
		}
		return cards;
	}

	protected override isRelevantModel(model: KunavoModel): boolean {
		return model?.kunavo?.endpoint === "chat" && typeof model.id === "string" && model.id.trim().length > 0;
	}

	protected classifyModel(model: KunavoModel): ModelClassification {
		const meta = model.kunavo;
		const features = Array.isArray(meta?.capabilities) ? meta.capabilities : [];
		const capabilities = ["chat"];
		if (features.includes("vision")) capabilities.push("vision");
		if (features.includes("function")) capabilities.push("function_calling");
		if (features.includes("thinking")) capabilities.push("reasoning");
		return {
			originProvider: typeof model.owned_by === "string" && model.owned_by.trim() ? model.owned_by.trim() : this.providerId,
			mode: "chat",
			capabilities,
			contextWindow: tokenLimit(model.context_length) ?? tokenLimit(meta?.context_window) ?? tokenLimit(model.context_window) ?? 0,
			maxOutputTokens: tokenLimit(meta?.max_output_tokens) ?? tokenLimit(model.max_output_tokens) ?? 0,
		};
	}

	// A public catalog may still list an ID excluded by the live endpoint filter.
	// Keep matching price enrichment without reintroducing those IDs as chat.
	protected override async mergeWithPublicSeed(cards: ModelCard[]): Promise<ModelCard[]> {
		const listed = new Set(cards.map((card) => card.id));
		return (await super.mergeWithPublicSeed(cards)).filter((card) => listed.has(card.id));
	}
}
