/**
 * Tests for the snapshot catalog: kosha's own published snapshot as the
 * last-resort keyless seed when models.dev and LiteLLM are both unreachable.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getSnapshotSeed,
	loadSnapshotCatalog,
	resetSnapshotCatalogCache,
	SNAPSHOT_CATALOG_URL,
	SNAPSHOT_CATALOG_URL_ENV,
	snapshotCatalogUrl,
} from "../../src/discovery/snapshot-catalog.js";
import { forgetTestKey, snapshotResponse, trustTestKey } from "../helpers/signed-snapshot.js";

const card = (provider: string, id: string, extra: Record<string, unknown> = {}) => ({
	id,
	name: id,
	provider,
	originProvider: provider,
	mode: "chat",
	capabilities: ["chat"],
	contextWindow: 1_000_000,
	maxOutputTokens: 128_000,
	pricing: { inputPerMillion: 4, outputPerMillion: 20 },
	aliases: [],
	discoveredAt: 1,
	source: "litellm",
	catalogSource: "models.dev",
	...extra,
});

const SNAPSHOT = {
	fetchedAt: "2026-10-05T06:37:44.378Z",
	providerCount: 3,
	modelCount: 4,
	providers: [
		{ id: "anthropic", models: [card("anthropic", "claude-opus-5-5"), card("anthropic", "claude-sonnet-5-5")] },
		// A row filed under the wrong provider, and one missing required fields.
		{ id: "openai", models: [card("openai", "gpt-6-sol"), card("anthropic", "stray"), { id: "half-a-card" }] },
		{ id: "ollama", models: [] },
	],
};

function mockFetch(body: unknown, init: ResponseInit = { status: 200 }) {
	const text = JSON.stringify(body);
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => snapshotResponse(String(url), text, init));
}

/** Calls for the snapshot itself, not its signature. */
const snapshotCalls = (spy: ReturnType<typeof mockFetch>) =>
	spy.mock.calls.filter(([url]) => !String(url).endsWith(".sig"));

beforeEach(() => {
	resetSnapshotCatalogCache();
	trustTestKey();
});
afterEach(() => {
	forgetTestKey();
	vi.restoreAllMocks();
	delete process.env[SNAPSHOT_CATALOG_URL_ENV];
});

describe("snapshot catalog", () => {
	it("fetches the snapshot-latest asset once and serves providers from it", async () => {
		const fetchSpy = mockFetch(SNAPSHOT);
		const anthropic = await getSnapshotSeed("anthropic");
		const openai = await getSnapshotSeed("openai");
		expect(snapshotCalls(fetchSpy)).toHaveLength(1);
		expect(fetchSpy.mock.calls[0][0]).toBe(SNAPSHOT_CATALOG_URL);
		expect(anthropic.map((c) => c.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
		// The stray row and the half card are dropped; the real one survives.
		expect(openai.map((c) => c.id)).toEqual(["gpt-6-sol"]);
	});

	it("stamps provenance and a fresh discovery time, keeping the price", async () => {
		mockFetch(SNAPSHOT);
		const [opus] = await getSnapshotSeed("anthropic");
		expect(opus.catalogSource).toBe("snapshot");
		expect(opus.source).toBe("litellm");
		expect(opus.discoveredAt).toBeGreaterThan(1);
		expect(opus.pricing).toEqual({ inputPerMillion: 4, outputPerMillion: 20 });
	});

	it("returns nothing for a provider the snapshot does not carry", async () => {
		mockFetch(SNAPSHOT);
		expect(await getSnapshotSeed("ollama")).toEqual([]);
		expect(await getSnapshotSeed("nope")).toEqual([]);
	});

	it("follows GitHub Release 302 redirects to release-assets.githubusercontent.com for json and sig", async () => {
		const text = JSON.stringify(SNAPSHOT);
		const assetUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/1/kosha-latest.json";
		const sigAssetUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/1/kosha-latest.json.sig";
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			expect(init?.redirect).toBe("manual");
			const u = String(url);
			if (u === SNAPSHOT_CATALOG_URL) return new Response(null, { status: 302, headers: { location: assetUrl } });
			if (u === `${SNAPSHOT_CATALOG_URL}.sig`) return new Response(null, { status: 302, headers: { location: sigAssetUrl } });
			return snapshotResponse(u, text, { status: 200 });
		});
		const anthropic = await getSnapshotSeed("anthropic");
		expect(anthropic.map((c) => c.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
	});

	it("rejects redirects to untrusted hosts or non-HTTPS protocols", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			new Response(null, { status: 302, headers: { location: "https://evil.example.com/kosha-latest.json" } }),
		);
		await expect(loadSnapshotCatalog()).rejects.toThrow(/untrusted host/i);

		vi.restoreAllMocks();
		resetSnapshotCatalogCache();
		trustTestKey();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			new Response(null, { status: 302, headers: { location: "http://release-assets.githubusercontent.com/a" } }),
		);
		await expect(loadSnapshotCatalog()).rejects.toThrow(/non-HTTPS/i);
	});

	it("rejects a payload that is not a snapshot, and retries on the next call", async () => {
		const fetchSpy = mockFetch({ not: "a snapshot" });
		await expect(loadSnapshotCatalog()).rejects.toThrow(/providers array/);
		fetchSpy.mockImplementation(async (url) => snapshotResponse(String(url), JSON.stringify(SNAPSHOT)));
		expect((await getSnapshotSeed("anthropic")).length).toBe(2);
	});

	it("rejects an HTTP error", async () => {
		mockFetch("", { status: 404, statusText: "Not Found" });
		await expect(loadSnapshotCatalog()).rejects.toThrow(/404/);
	});

	it("honours an https env override and ignores anything else", () => {
		process.env[SNAPSHOT_CATALOG_URL_ENV] = "https://mirror.example/kosha-latest.json";
		expect(snapshotCatalogUrl()).toBe("https://mirror.example/kosha-latest.json");
		process.env[SNAPSHOT_CATALOG_URL_ENV] = "http://mirror.example/kosha-latest.json";
		expect(snapshotCatalogUrl()).toBe(SNAPSHOT_CATALOG_URL);
		process.env[SNAPSHOT_CATALOG_URL_ENV] = "file:///etc/passwd";
		expect(snapshotCatalogUrl()).toBe(SNAPSHOT_CATALOG_URL);
	});
});
