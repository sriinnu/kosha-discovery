import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { readSpendForMonth } from "../src/cost.js";
import { drainPendingLedgerWrites, registerProxyRoutes } from "../src/proxy.js";
import { ModelRegistry } from "../src/registry.js";
import type { ModelMode } from "../src/types.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

function fixture(provider: string, id: string, mode: ModelMode) {
	vi.stubEnv(`${provider.toUpperCase()}_API_KEY`, "fake");
	const registry = ModelRegistry.fromJSON({
		aliases: {},
		discoveredAt: Date.now(),
		providers: [
			{
				id: provider,
				name: provider,
				authenticated: true,
				credentialSource: "env",
				baseUrl: `https://api.${provider}.com`,
				lastRefreshed: Date.now(),
				models: [
					{
						id,
						provider,
						mode,
						name: id,
						originProvider: provider,
						capabilities: [mode],
						contextWindow: 128000,
						maxOutputTokens: 8192,
						aliases: [],
						discoveredAt: Date.now(),
						source: "api",
						pricing: { inputPerMillion: 3, outputPerMillion: 15 },
					},
				],
			},
		],
	});
	const app = new Hono();
	registerProxyRoutes(app, registry);
	return { app, outcome: vi.spyOn(registry, "recordProxyOutcome") };
}

it.each([
	["messages", "anthropic", "claude-sonnet-4-6", "chat"],
	["embeddings", "openai", "text-embedding-3-small", "embedding"],
] as const)("returns 502 and retains estimated spend on interrupted %s bodies", async (path, provider, model, mode) => {
	const { app, outcome } = fixture(provider, model, mode);
	const before = await readSpendForMonth(Date.now());
	const fetchMock = vi.fn(
		async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new Error("private diagnostic"));
					},
				}),
				{ headers: { "content-type": "application/json" } },
			),
	);
	vi.stubGlobal("fetch", fetchMock);
	const response = await app.request(`/proxy/v1/${path}`, {
		method: "POST",
		body: JSON.stringify({ model, input: "test", messages: [{ role: "user", content: "test" }], max_tokens: 10 }),
	});
	await drainPendingLedgerWrites();
	expect(response.status).toBe(502);
	expect(await response.text()).not.toContain("private diagnostic");
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(outcome).toHaveBeenCalledExactlyOnceWith(provider, expect.objectContaining({ ok: false, status: 502 }));
	expect(await readSpendForMonth(Date.now())).toBeGreaterThan(before);
});

it("keeps the embedding timeout armed while reading a stalled body", async () => {
	const model = "text-embedding-3-small";
	const { app } = fixture("openai", model, "embedding");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const started = Promise.withResolvers<AbortSignal>();
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const signal = init.signal as AbortSignal;
		const response = new Response(
			new ReadableStream({
				start(controller) {
					signal.addEventListener("abort", () => controller.error(signal.reason));
				},
			}),
		);
		started.resolve(signal);
		return response;
	});
	const pending = app.request("/proxy/v1/embeddings", {
		method: "POST",
		body: JSON.stringify({ model, input: "test" }),
	});
	const signal = await started.promise;
	await vi.advanceTimersByTimeAsync(30_001);
	expect(signal.aborted).toBe(true);
	expect((await pending).status).toBe(502);
	await drainPendingLedgerWrites();
});

it("checks all requested completions against the budget before sending", async () => {
	const model = "gpt-4o";
	const { app } = fixture("openai", model, "chat");
	vi.stubEnv("KOSHA_MONTHLY_BUDGET_USD", "0.02");
	const fetchMock = vi.fn(async () => Response.json({}));
	vi.stubGlobal("fetch", fetchMock);
	const response = await app.request("/proxy/v1/chat/completions", {
		method: "POST",
		body: JSON.stringify({ model, messages: [{ role: "user", content: "test" }], n: 4, max_tokens: 1000 }),
	});
	await drainPendingLedgerWrites();
	expect(response.status).toBe(429);
	expect(fetchMock).not.toHaveBeenCalled();
});
