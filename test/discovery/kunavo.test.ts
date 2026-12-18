import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registryClassifyError, registryRecordObservation } from "../../src/registry-discovery.js";
import { registryDiscover } from "../../src/registry-runtime.js";
import { createRegistryState, type DiscoveryDependencies } from "../../src/registry-state.js";
import { inferTokenizerFamily } from "../../src/tokenizer-family.js";
import type { ProviderDiscoverer } from "../../src/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialResolver } from "../../src/credentials/resolver.js";
import { getDiscoverer } from "../../src/discovery/index.js";
import { getProviderDescriptor } from "../../src/provider-catalog.js";

vi.mock("../../src/discovery/modelsdev-catalog.js", () => ({
	loadModelsDevCatalog: async () => ({
		kunavo: {
			id: "kunavo",
			models: {
				small: { id: "small", cost: { input: 1, output: 3 }, limit: { context: 100 } },
				stale: { id: "stale" },
			},
		},
	}),
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("Kunavo discovery", () => {
	it("resolves an inference key and requests the versioned model list with Bearer auth", async () => {
		vi.stubEnv("KUNAVO_API_KEY", "fixture-key");
		const credential = await new CredentialResolver().resolve("kunavo");
		expect(credential.apiKey).toBe("fixture-key");
		const fetch = vi.fn(async () => Response.json({ data: [] }));
		vi.stubGlobal("fetch", fetch);
		expect(await getDiscoverer("kunavo")!.discover(credential)).toEqual([]);
		const base = getProviderDescriptor("kunavo")?.defaultBaseUrl;
		expect(base).toBe("https://api.kunavo.com/v1");
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			base + "/models",
			expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer fixture-key" }) }),
		);
	});

	it("keeps live chat IDs and limits while enriching prices without reviving excluded IDs", async () => {
		const data = [
			{ id: "small", owned_by: "anthropic", context_length: 2048, kunavo: {
				endpoint: "chat", capabilities: ["vision", "function", "thinking"], max_output_tokens: 512,
			} },
			{ id: "text", kunavo: { endpoint: "chat", context_window: 8192, max_output_tokens: null } },
			{ id: "stale", kunavo: { endpoint: "image" } },
			...["video", "image_edit", "audio_music", "unknown"].map((endpoint) => ({ id: endpoint, kunavo: { endpoint } })),
			{ id: "unclassified" },
			{ id: " ", kunavo: { endpoint: "chat" } },
		];
		vi.stubGlobal("fetch", async () => Response.json({ data }));
		const cards = await getDiscoverer("kunavo")!.discover({ apiKey: "fixture-key", source: "env" });
		expect(cards).toMatchObject([
			{
				id: "small", provider: "kunavo", originProvider: "anthropic", mode: "chat", source: "api",
				contextWindow: 2048, maxOutputTokens: 512, capabilities: ["chat", "vision", "function_calling", "reasoning"],
				pricing: { inputPerMillion: 1, outputPerMillion: 3 },
			},
			{ id: "text", capabilities: ["chat"], contextWindow: 8192, maxOutputTokens: 0 },
		]);
	});

	it("does not hide authentication failures behind the public catalog", async () => {
		vi.stubGlobal("fetch", async () => Response.json({ error: "invalid key" }, { status: 401 }));
		await expect(getDiscoverer("kunavo")!.discover({ apiKey: "invalid", source: "env" })).rejects.toThrow();
	});

	it("does not treat a missing authenticated list as a successful live discovery", async () => {
		vi.stubGlobal("fetch", async () => Response.json({ error: "not found" }, { status: 404 }));
		await expect(getDiscoverer("kunavo")!.discover({ apiKey: "fixture", source: "env" })).rejects.toThrow(/model list/i);
	});

	it("can list the public catalog without contacting Kunavo when no key is configured", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const cards = await getDiscoverer("kunavo")!.discover({ source: "none" });
		expect(cards.map((card) => card.id)).toEqual(["small", "stale"]);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("Kunavo response validation", () => {
	function dependenciesFor(
		state: ReturnType<typeof createRegistryState>,
		discoverer: ProviderDiscoverer,
		credential: { source: "env" | "none"; apiKey?: string },
	): DiscoveryDependencies {
		return {
			resolveCredential: null,
			loadDiscoverers: async () => [discoverer],
			enrichModels: async () => undefined,
			populateModelAliases: () => undefined,
			loadFromCache: async () => false,
			saveToCache: async () => undefined,
			fallbackCredential: () => credential,
			snapshotForDelta: () => null,
			recordDiscoveryMutation: () => undefined,
			recordObservation: (providerId, entry) => registryRecordObservation(state, providerId, entry),
			classifyError: (message) => registryClassifyError(message),
		};
	}

	const key = () => ["sk", "kn", "fixture", crypto.randomUUID()].join("-");

	it.each([401, 404])("marks fallback unauthenticated and redacts an echoed key on %i", async (status) => {
		const apiKey = key();
		vi.stubEnv("KUNAVO_API_KEY", apiKey);
		const credential = await new CredentialResolver().resolve("kunavo");
		expect(credential.apiKey).toBe(apiKey);
		const fetch = vi.fn(async () => Response.json({ error: "rejected " + apiKey }, { status }));
		vi.stubGlobal("fetch", fetch);
		const dir = mkdtempSync(join(tmpdir(), "kunavo-test-"));
		try {
			const state = createRegistryState({ cacheDir: dir });
			const deps = dependenciesFor(state, getDiscoverer("kunavo")!, { source: "env", apiKey });
			const [provider] = await registryDiscover(state, deps, { force: true });
			expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.kunavo.com/v1/models",
				expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer " + apiKey }) }));
			expect(provider).toMatchObject({ authenticated: false, credentialSource: "none", degradedSource: "catalog" });
			expect(provider.models.map(m => m.id)).toContain("small");
			expect(provider.models.every(m => m.source !== "api")).toBe(true);
			expect(state.lastDiscoveryErrors).toHaveLength(1);
			expect(JSON.stringify([provider, state.lastDiscoveryErrors]).includes(apiKey)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps malformed owners and limits out of chat cards", async () => {
		vi.stubGlobal("fetch", async () => Response.json({ data: [{
			id: "bad-meta", owned_by: {}, context_length: -5,
			kunavo: { endpoint: "chat", max_output_tokens: "abc" },
		}] }));
		const [card] = await getDiscoverer("kunavo")!.discover({ source: "env", apiKey: key() });
		expect.soft(card.originProvider).toBe("kunavo");
		expect.soft(card.contextWindow).toBe(0);
		expect.soft(card.maxOutputTokens).toBe(0);
		expect(() => inferTokenizerFamily(card.originProvider, card.id)).not.toThrow();
	});
});
