import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialResolver } from "../../src/credentials/resolver.js";
import { getDiscoverer } from "../../src/discovery/index.js";
import { isFreeTier, isPlanBilled } from "../../src/discovery/free-tier.js";
import { parseOpenCodeModels } from "../../src/opencode-cli.js";
import { ModelRegistry } from "../../src/registry.js";
import { createServer } from "../../src/server.js";

vi.mock("../../src/discovery/public-seed.js", () => ({
	getPublicSeed: async () =>
		["listed", "missing"].map((id) => ({
			id,
			contextWindow: 0,
			maxOutputTokens: 0,
			provider: "opencode",
			source: "litellm",
			pricing: { inputPerMillion: 1, outputPerMillion: 2 },
		})),
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("OpenCode", () => {
	it("keeps local namespaced models separate and collapses aliases", () => {
		expect(
			parseOpenCodeModels(
				"opencode-zen/x\nopencode/x\r\ncustom/team/m\ncustom/@cf/team/m\ncustom/~team/m:free\nnoise\nhttp://bad\n",
			),
		).toEqual([
			{ providerId: "opencode", modelId: "x" },
			{ providerId: "custom", modelId: "team/m" },
			{ providerId: "custom", modelId: "@cf/team/m" },
			{ providerId: "custom", modelId: "~team/m:free" },
		]);
	});

	it("keeps keyless discovery offline from OpenCode and doesn't infer Go from Zen", async () => {
		vi.stubEnv("OPENCODE_API_KEY", "zen-fixture");
		vi.stubEnv("OPENCODE_GO_API_KEY", undefined);
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		expect((await new CredentialResolver().resolve("opencode-go")).apiKey).toBeFalsy();
		expect(await getDiscoverer("opencode-go")!.discover({ source: "none" })).toEqual([]);
		expect(await getDiscoverer("opencode-zen")!.discover({ source: "none" })).toHaveLength(2);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		["opencode", "OPENCODE_API_KEY", "https://opencode.ai/inference/openai/v1"],
		["opencode-go", "OPENCODE_GO_API_KEY", "https://opencode.ai/inference/go/openai/v1"],
	])("checks membership, billing and proxy destination for %s", async (id, env, base) => {
		vi.stubEnv("OPENCODE_API_KEY", "zen-fixture");
		vi.stubEnv("OPENCODE_GO_API_KEY", "go-fixture");
		const key = process.env[env];
		const credential = await new CredentialResolver().resolve(id);
		expect(credential.apiKey).toBe(key);
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ choices: [] }));
		fetch.mockResolvedValueOnce(
			Response.json({
				data: [
					{
						id: "listed",
						type: "chat",
						limit: { context: 16384, output: -5 },
						capabilities: { tools: { supported: true } },
						modalities: { input: ["image/png"] },
						api: { "chat-completions": { base_url: base } },
					},
					{ id: "other", type: "chat", api: { responses: {} } },
					{ id: "bad", type: "chat", api: { "chat-completions": { base_url: "https://example.invalid" } } },
					{ id: "listed", type: "chat" },
					{ id: "media", type: "images" },
					null,
				],
			}),
		);
		vi.stubGlobal("fetch", fetch);
		const models = await getDiscoverer(id)!.discover(credential);
		expect(fetch.mock.calls[0][0]).toBe(base + "/models");
		expect(new Headers(fetch.mock.calls[0][1]?.headers).has("authorization")).toBe(false);
		expect(models.map((m) => m.id)).toEqual(["listed", "other", "bad"]);
		const [card] = models;
		expect(card).toMatchObject({ contextWindow: 16384, maxOutputTokens: 0 });
		expect(card.capabilities).toEqual(["chat", "function_calling", "vision"]);
		expect(isPlanBilled(card)).toBe(id === "opencode-go");
		expect(isFreeTier(card)).toBe(false);
		expect(card.pricing?.inputPerMillion).toBe(id === "opencode" ? 1 : undefined);
		const registry = ModelRegistry.fromJSON({
			providers: [
				{
					id,
					name: id,
					baseUrl: "https://example.invalid",
					authenticated: true,
					credentialSource: "env",
					models,
					lastRefreshed: Date.now(),
				},
			],
			aliases: {},
			discoveredAt: Date.now(),
		});
		expect(registry.routeAccess(card)).toMatchObject({ callable: true, keyVerified: false });
		const app = createServer(registry);
		for (const model of ["other", "bad", "listed"]) {
			const res = await app.request("/proxy/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
			});
			expect(res.ok).toBe(model === "listed");
		}
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch.mock.calls[1][0]).toBe(base + "/chat/completions");
		expect(new Headers(fetch.mock.calls[1][1]?.headers).get("authorization")).toBe("Bearer " + key);
	});
});
