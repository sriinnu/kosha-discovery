import { describe, expect, it, vi } from "vitest";
import { getModelsDevSeed } from "../../src/discovery/modelsdev-seed.js";
import { sanitizePricing } from "../../src/price-trust.js";
import { resolvePricing } from "../../src/pricing-resolve.js";

vi.mock("../../src/discovery/modelsdev-catalog.js", () => {
	const tier = (size: number, input: number) => ({
		tier: { type: "context", size },
		input, output: 3 * input, cache_read: input / 10,
	});
	const base = { input: 1, output: 3 };
	const legacy = { context_over_200k: { input: 2, output: 6, cache_read: 0.2 } };
	const models = {
		write: { id: "write", cost: { ...base, cache_write: 1, tiers: [{ ...tier(272_000, 2), cache_write: 2.5 }] } },
		legacyWrite: { id: "legacyWrite", cost: { ...base, context_over_200k: { input: 2, output: 6, cache_write: 3 } } },
		unsafe: { id: "unsafe", cost: { ...base, cache_write: 1, tiers: [
			{ ...tier(100, 2), cache_write: 1 }, { ...tier(200, 3), cache_write: 8 },
		] } },
		both: { id: "both", cost: { ...base, ...legacy, tiers: [tier(272_000, 2)] } },
		multi: { id: "multi", cost: { ...base, tiers: [tier(200_000, 4), tier(100_000, 2)] } },
		old: { id: "old", cost: { ...base, ...legacy } },
		bad: {
			id: "bad",
			cost: {
				...base,
				...legacy,
				tiers: [null, tier(0, 2), tier(30, -1), { ...tier(10, 1), output: null },
					{ ...tier(20, 5), tier: { type: "volume", size: 20 } }],
			},
		},
	};
	return { loadModelsDevCatalog: async () => ({ openai: { id: "openai", models } }) };
});

async function price(id: string) {
	const cards = await getModelsDevSeed("openai");
	return cards.find((card) => card.id === id)!.pricing!;
}

describe("models.dev context prices", () => {
	it("uses an explicit cache write instead of scaling it, with no invented lifetime", async () => {
		const rates = await price("write");
		expect(resolvePricing(rates, { promptTokens: 272_000 }).cacheWritePerMillion).toBe(1);
		const long = resolvePricing(rates, { promptTokens: 272_001 });
		expect(long.cacheWritePerMillion).toBe(2.5);
		expect(long.cacheWrites).toBeUndefined();
		expect(resolvePricing(await price("legacyWrite"), { promptTokens: 200_001 }).cacheWritePerMillion).toBe(3);
	});

	it("treats empty lifetime lists as absent", async () => {
		const rates = await price("write");
		const bands = [{ ...rates.bands![0], cacheWrites: [] }];
		const request = { promptTokens: 272_001 };
		expect(resolvePricing({ ...rates, bands, cacheWrites: [] }, request).cacheWritePerMillion).toBe(2.5);
		const cacheWrites = [{ ttlSeconds: 300, perMillion: 1.5 }];
		expect(resolvePricing({ ...rates, bands, cacheWrites }, request).cacheWritePerMillion).toBe(3);
	});

	it("keeps explicit lifetimes ahead of an untimed write rate", async () => {
		const rates = await price("write");
		const writes = [{ ttlSeconds: 300, perMillion: 3 }, { ttlSeconds: 3600, perMillion: 4 }];
		const bands = [{ ...rates.bands![0], cacheWrites: writes }];
		expect(resolvePricing({ ...rates, bands }, { promptTokens: 272_001 })).toMatchObject({
			cacheWritePerMillion: 3, cacheWrite1hPerMillion: 4, cacheWrites: writes,
		});
	});

	it("rejects implausible catalog write rates without losing the input band", async () => {
		const rates = await price("unsafe");
		expect(rates.bands?.map((b) => b.cacheWritePerMillion)).toEqual([undefined, undefined]);
		expect(resolvePricing(rates, { promptTokens: 201 })).toMatchObject({ inputPerMillion: 3, cacheWritePerMillion: 3 });
		const bad = { ...rates.bands![0], cacheWritePerMillion: -1 };
		expect(sanitizePricing({ ...rates, bands: [bad] })?.bands).toBeUndefined();
	});

	it("prefers the explicit size to a legacy 200K mirror", async () => {
		const rates = await price("both");
		expect(rates.bands).toHaveLength(1);
		expect(resolvePricing(rates, { promptTokens: 272_000 }).inputPerMillion).toBe(1);
		expect(resolvePricing(rates, { promptTokens: 272_001 })).toMatchObject({
			inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.2,
		});
	});

	it("keeps multiple bands and mirrors the first threshold for older consumers", async () => {
		const rates = await price("multi");
		expect(rates.bands?.map((band) => band.aboveInputTokens)).toEqual([100_000, 200_000]);
		expect(rates).toMatchObject({
			longContextThresholdTokens: 100_000, longContextInputPerMillion: 2, longContextOutputPerMillion: 6,
		});
		expect([100_000, 100_001, 200_000, 200_001].map((n) =>
			resolvePricing(rates, { promptTokens: n }).inputPerMillion)).toEqual([1, 2, 2, 4]);
	});

	it.each(["old", "bad"])("uses the legacy band when %s has no usable context tiers", async (id) => {
		expect((await price(id)).bands).toEqual([{
			aboveInputTokens: 200_000, inputPerMillion: 2, outputPerMillion: 6, cacheReadPerMillion: 0.2,
		}]);
	});
});
