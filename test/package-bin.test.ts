/**
 * Regression tests for pre-HN P0/P1 fixes:
 * - package.json bin/engines/dependencies/repository + server.json packageArguments
 * - dist/cli.js `mcp` / `kosha-mcp` stdio launch + 15/15 MCP annotations
 * - security.ts digest exemption vs arbitrary hex_payload rejection
 * - redactRequestSecrets opaque key redaction
 * - registryModels `tool_use` normalization + `~` alias tie-break
 * - OpenRouter supported_parameters + `~` origin stripping
 * - server.ts requireOperatorToken before bodyLimit
 * - registryWatchDiscovery AbortSignal listener cleanup
 * - showSplash() aligned right borders
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogCacheKey } from "../src/catalog-source.js";
import { showSplash } from "../src/cli-help.js";
import { readNudgeState, writeNudgeState } from "../src/cli-nudge.js";
import { OpenRouterDiscoverer } from "../src/discovery/openrouter.js";
import { TOOLS } from "../src/mcp-server.js";
import { ModelRegistry } from "../src/registry.js";
import { credentialStamp, loadRegistryFromCache } from "../src/registry-cache.js";
import { registryWatchDiscovery } from "../src/registry-discovery.js";
import { createRegistryState } from "../src/registry-state.js";
import { assertCleanPayload, redactRequestSecrets } from "../src/security.js";
import { createServer } from "../src/server.js";
import type { ModelCard, ProviderInfo } from "../src/types.js";

const ROOT = resolve(import.meta.dirname, "..");

function makeCard(overrides: Partial<ModelCard> = {}): ModelCard {
	return {
		id: "test-model",
		name: "Test Model",
		provider: "openrouter",
		originProvider: "openai",
		mode: "chat",
		capabilities: ["chat", "function_calling"],
		contextWindow: 128_000,
		maxOutputTokens: 8_192,
		aliases: [],
		discoveredAt: Date.now(),
		source: "api",
		...overrides,
	};
}

function makeProvider(id: string, models: ModelCard[]): ProviderInfo {
	return {
		id,
		name: id,
		authenticated: true,
		credentialSource: "env",
		baseUrl: "https://openrouter.ai/api/v1",
		models,
		lastRefreshed: Date.now(),
	};
}

afterEach(() => {
	delete process.env.KOSHA_PROXY_TOKEN;
	vi.restoreAllMocks();
});

describe("package & MCP registry contract", () => {
	it("exposes unscoped package name in bin, node >=22.12.0, @hono/node-server >=2.1.13, git+ URL, and server.json mcp arg", () => {
		const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
		const unscoped = String(pkg.name).replace(/^@[^/]+\//, "");
		expect(pkg.bin[unscoped]).toBe("dist/cli.js");
		expect(pkg.bin.kosha).toBe("dist/cli.js");
		expect(pkg.bin["kosha-mcp"]).toBe("dist/mcp-server.js");
		expect(pkg.engines.node).toBe(">=22.12.0");
		expect(pkg.dependencies["@hono/node-server"]).toBe("^2.2.0");
		expect(pkg.repository.url).toMatch(/^git\+https:\/\//);

		const srv = JSON.parse(readFileSync(resolve(ROOT, "server.json"), "utf8"));
		expect(srv.packages[0].runtimeHint).toBe("npx");
		expect(srv.packages[0].packageArguments?.[0]?.value).toBe("mcp");
	});

	it("declares MCP annotations and additionalProperties: false on all 15 tools", () => {
		expect(TOOLS).toHaveLength(15);
		for (const tool of TOOLS) {
			expect(tool.annotations?.title).toBeTruthy();
			expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
			expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
			expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
			expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
			expect(tool.inputSchema.additionalProperties).toBe(false);
		}
		const refresh = TOOLS.find((t) => t.name === "kosha_refresh_registry");
		expect(refresh?.annotations?.readOnlyHint).toBe(false);
	});

	it.skipIf(!existsSync(resolve(ROOT, "dist/cli.js")))("launches MCP stdio via `node dist/cli.js mcp` and `kosha-mcp`", () => {
		const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
		for (const subcmd of ["mcp", "kosha-mcp"]) {
			const res = spawnSync(
				process.execPath,
				[resolve(ROOT, "dist/cli.js"), subcmd],
				{
					input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
					encoding: "utf8",
					timeout: 5000,
				},
			);
			expect(res.status).toBe(0);
			const reply = JSON.parse(res.stdout.trim());
			expect(reply.result?.serverInfo?.version).toBe(pkg.version);
		}
	});
});

describe("security regressions", () => {
	it("allows SHA-256 digest fields while rejecting arbitrary 64-hex blobs", () => {
		expect(() =>
			assertCleanPayload({ models: [{ name: "llama3", digest: "d63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911" }] }, "ollama"),
		).not.toThrow();
		expect(() =>
			assertCleanPayload({ models: [{ name: "llama3", notes: "d63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911" }] }, "evil"),
		).toThrow(/hex_payload/);
	});

	it("redacts opaque per-request secrets and Bearer tokens containing base64 chars", () => {
		const opaque = "opaque_key_with_no_known_prefix_98765";
		expect(redactRequestSecrets(`echoed ${opaque} and ${encodeURIComponent("tok+/=12345")}`, [opaque, "tok+/=12345"])).toBe(
			"echoed [REDACTED] and [REDACTED]",
		);
		expect(redactRequestSecrets("bearer abc+def/ghi=012345678901234567890123456789012345")).toBe(
			"[REDACTED]",
		);
	});
});

describe("discovery & routing regressions", () => {
	it("normalizes capability alias `tool_use` in registryModels and demotes `~` aliases in tie-breaks", () => {
		const reg = new ModelRegistry({ cacheEnabled: false });
		const aliasCard = makeCard({ id: "~z-ai/glm-latest:free", pricing: { inputPerMillion: 0, outputPerMillion: 0 } });
		const pinnedCard = makeCard({ id: "z-ai/glm-5.3:free", pricing: { inputPerMillion: 0, outputPerMillion: 0 } });
		const state = (reg as unknown as { state: { providerMap: Map<string, ProviderInfo> } }).state;
		state.providerMap.set("openrouter", makeProvider("openrouter", [aliasCard, pinnedCard]));

		expect(reg.models({ capability: "tool_use" })).toHaveLength(2);
		const cheapest = reg.cheapestModels({ capability: "tool_use", limit: 2 });
		expect(cheapest.matches.map((m) => m.model.id)).toEqual(["z-ai/glm-5.3:free", "~z-ai/glm-latest:free"]);
	});

	it("reads OpenRouter supported_parameters and strips leading `~` from originProvider", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					data: [
						{
							id: "~acme/flint-latest:free",
							name: "Flint",
							description: "",
							pricing: { prompt: "0", completion: "0" },
							context_length: 128000,
							top_provider: { max_completion_tokens: 8192, is_moderated: false },
							architecture: { modality: "text->text", tokenizer: "other", instruct_type: null },
							supported_parameters: ["tools", "reasoning"],
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const discoverer = new OpenRouterDiscoverer();
		const cards = await discoverer.discover({ source: "none" });
		expect(cards[0].originProvider).toBe("acme");
		expect(cards[0].capabilities).toEqual(expect.arrayContaining(["chat", "function_calling", "reasoning"]));
	});
});

describe("server auth ordering, SSE cleanup & splash alignment", () => {
	it("checks operator token before buffering bodyLimit on /proxy/*", async () => {
		process.env.KOSHA_PROXY_TOKEN = randomBytes(16).toString("hex");
		const reg = new ModelRegistry({ cacheEnabled: false });
		const app = createServer(reg);
		const res = await app.request("/proxy/v1/chat/completions", {
			method: "POST",
			headers: { "content-type": "application/json", "content-length": String(40 * 1024 * 1024) },
			body: "{}",
		});
		expect(res.status).toBe(401);
	});

	it("removes discoveryEventBus listener immediately when AbortSignal fires", async () => {
		const state = createRegistryState({ cacheEnabled: false });
		state.currentCursor = "discovery-1-1";
		const ac = new AbortController();
		const it = registryWatchDiscovery(state, { sinceCursor: state.currentCursor, signal: ac.signal });
		const nextPromise = it.next();
		expect(state.discoveryEventBus.listenerCount("delta")).toBe(1);
		ac.abort();
		const done = await nextPromise;
		expect(done.done).toBe(true);
		expect(state.discoveryEventBus.listenerCount("delta")).toBe(0);
	});

	it("renders showSplash() box with identical visible row widths", () => {
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.join(" "));
		});
		showSplash();
		const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
		const boxLines = lines
			.join("\n")
			.split("\n")
			.map((l) => l.replace(ansi, "").replace(/\p{M}/gu, ""))
			.filter((l) => l.trim().startsWith("╔") || l.trim().startsWith("║") || l.trim().startsWith("╚"));
		expect(boxLines.length).toBeGreaterThanOrEqual(8);
		const widths = new Set(boxLines.map((l) => [...l].length));
		expect(widths.size).toBe(1);
	});
});

describe("pre-HN hardening regressions", () => {
	it("fingerprints credentialStamp by secret hash without exposing raw values", () => {
		const keyA = `synthetic_${randomBytes(12).toString("hex")}`;
		const keyB = `synthetic_${randomBytes(12).toString("hex")}`;
		const stampA = credentialStamp({ apiKey: keyA, source: "env", envVar: "TEST_API_KEY" });
		const stampB = credentialStamp({ apiKey: keyB, source: "env", envVar: "TEST_API_KEY" });
		expect(stampA).not.toBe(stampB);
		expect(stampA).not.toContain(keyA);
		expect(stampB).not.toContain(keyB);
		expect(stampA).toMatch(/^env:TEST_API_KEY:[0-9a-f]{12}$/);
		expect(credentialStamp({ source: "none" })).toBe("none");
	});

	it("filters disabled and local providers on cache hydration", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kosha-cache-filter-"));
		try {
			const state = createRegistryState({
				cacheDir: dir,
				providers: { anthropic: { enabled: false } },
			});
			await state.cache.set(catalogCacheKey("providers_all"), [
				makeProvider("anthropic", [makeCard({ provider: "anthropic" })]),
				makeProvider("ollama", [makeCard({ provider: "ollama", source: "local" })]),
				makeProvider("openai", [makeCard({ provider: "openai" })]),
			]);
			const loaded = await loadRegistryFromCache(state, undefined, undefined, false);
			expect(loaded).toBe(true);
			expect([...state.providerMap.keys()]).toEqual(["openai"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes nudge state atomically without leaving temp files", () => {
		const dir = mkdtempSync(join(tmpdir(), "kosha-nudge-atomic-"));
		try {
			const statePath = join(dir, "nudge.json");
			expect(writeNudgeState({ runs: 7, disabled: true }, statePath)).toBe(true);
			expect(readNudgeState(statePath)).toEqual({ runs: 7, disabled: true });
			expect(readdirSync(dir)).toEqual(["nudge.json"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("documents all 5 discovery routes and originProvider in openapi.yaml and all 15 tools in SKILL.md", () => {
		const openapi = readFileSync(resolve(ROOT, "docs/openapi.yaml"), "utf8");
		for (const route of [
			"/api/discovery:",
			"/api/discovery/delta:",
			"/api/discovery/cheapest:",
			"/api/discovery/binding:",
			"/api/discovery/watch:",
		]) {
			expect(openapi).toContain(route);
		}
		expect(openapi).toContain("name: originProvider");
		expect(openapi).not.toMatch(/name:\s*origin\b/);

		const skill = readFileSync(resolve(ROOT, "SKILL.md"), "utf8");
		for (const tool of TOOLS) {
			expect(skill).toContain(`\`${tool.name}\``);
		}
	});
});
