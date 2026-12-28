/**
 * Off-peak plan discount schedules, UTC window transitions, midnight-wrapping
 * windows, Alibaba/Z.AI/BigModel/MiniMax schedules, capability/ASR discovery
 * fixes, quota-aware ranking, `kosha:plan[...]` proxy routing (pinning,
 * failover, shared prefix-exclusive keys under budget), CLI flags/formatting,
 * DiscoveryModelV1 snapshot/delta round-trip, and MCP surfaces.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/discovery/modelsdev-catalog.js", () => ({
	loadModelsDevCatalog: vi.fn(async () => ({
		"alibaba-token-plan": {
			id: "alibaba-token-plan",
			models: {
				"qwen4-max": {
					id: "qwen4-max",
					name: "Qwen4 Max",
					reasoning: true,
					tool_call: true,
					structured_output: true,
					modalities: { input: ["text", "image", "video", "pdf"], output: ["text"] },
					cost: { input: 0, output: 0 },
					limit: { context: 1_000_000, output: 262_144 },
					release_date: "2026-11-16",
				},
				"qwen-legacy": {
					id: "qwen-legacy",
					name: "Qwen Legacy",
					status: "deprecated",
					modalities: { input: ["text"], output: ["text"] },
					cost: { input: 0, output: 0 },
					limit: { context: 64_000, output: 8_192 },
				},
				"qwen-stale-retired": {
					id: "qwen-stale-retired",
					name: "Qwen Stale",
					status: "deprecated",
					modalities: { input: ["text"], output: ["text"] },
					cost: { input: 0, output: 0 },
					limit: { context: 64_000, output: 8_192 },
				},
			},
		},
	})),
}));

import { parseArgs } from "../src/cli.js";
import { cmdModel } from "../src/cli-cmd-model.js";
import { cmdOffpeak } from "../src/cli-cmd-query.js";
import { formatDurationCompact, formatScheduleDays, planScheduleLine, scheduleLine } from "../src/cli-pricing-detail.js";
import { getDiscoverer } from "../src/discovery/index.js";
import {
	applyPlanSchedules,
	PLAN_DISCOUNT_SCHEDULES,
} from "../src/discovery/price-schedules.js";
import { handleJsonRpc, type McpDeps } from "../src/mcp-server.js";
import {
	activePlanMultiplier,
	isInPeakWindow,
	nextScheduleTransition,
	resolvePaygScheduleDiscount,
	resolvePlanDiscount,
	resolveScheduleStatus,
} from "../src/pricing-resolve.js";
import { ModelRegistry } from "../src/registry.js";
import { applyCuratedPricing } from "../src/registry-cache.js";
import { createServer } from "../src/server.js";
import type { ModelCard, PlanDiscountSchedule, ProviderInfo } from "../src/types.js";
import { mockFetch, restoreFetch } from "./discovery/mock-server.js";

const FAKE_PLAN_KEY = ["sk", "sp", "test", "plan", "key"].join("-");
const FAKE_CN_PLAN_KEY = ["sk", "sp", "test", "cn", "key"].join("-");
const FAKE_SHARED_PLAN_KEY = ["sk", "sp", "test", "shared", "key"].join("-");
const FAKE_GROQ_KEY = ["gsk", "test", "groq", "key"].join("-");

const NIGHT_SCHEDULE: PlanDiscountSchedule = {
	offPeakMultiplier: 0.4,
	peakWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], startHourUtc: 0, endHourUtc: 14 }],
	label: "Night Discount (22:00-08:00 UTC+8)",
	source: "https://example.test/token-plan",
};

const DEEPSEEK_PLAN_SCHEDULE: PlanDiscountSchedule = {
	offPeakMultiplier: 0.5,
	peakWindows: [
		{ days: [1, 2, 3, 4, 5], startHourUtc: 1, endHourUtc: 4 },
		{ days: [1, 2, 3, 4, 5], startHourUtc: 6, endHourUtc: 10 },
	],
	label: "Off-Peak Hours",
	source: "https://example.test/token-plan",
};

function makeCard(id: string, provider: string, extra: Partial<ModelCard> = {}): ModelCard {
	return {
		id,
		name: id,
		provider,
		mode: "chat",
		capabilities: ["chat"],
		rawCapabilities: ["chat", "subscription_plan"],
		contextWindow: 128_000,
		maxOutputTokens: 8_192,
		aliases: [],
		discoveredAt: Date.UTC(2026, 11, 25, 0, 0, 0),
		source: "api",
		...extra,
	};
}

function makeProvider(id: string, models: ModelCard[], baseUrl = `https://api.${id}.test`): ProviderInfo {
	return {
		id,
		name: id,
		baseUrl,
		authenticated: true,
		credentialSource: "env",
		models,
		lastRefreshed: Date.UTC(2026, 11, 25, 0, 0, 0),
	};
}

function makeRegistry(providers: ProviderInfo[]): ModelRegistry {
	const registry = new ModelRegistry();
	const state = (registry as unknown as { state: { providerMap: Map<string, ProviderInfo>; discovered: boolean } })
		.state;
	state.providerMap.clear();
	for (const p of providers) state.providerMap.set(p.id, p);
	state.discovered = true;
	return registry;
}

describe("UTC schedule transition engine", () => {
	it("computes exact Alibaba Night Discount boundary transitions", () => {
		const beforeOffPeak = Date.parse("2026-12-21T13:59:00Z");
		const atOffPeakStart = Date.parse("2026-12-21T14:00:00Z");
		const beforePeak = Date.parse("2026-12-21T23:59:00Z");
		const atPeakStart = Date.parse("2026-12-22T00:00:00Z");

		expect(nextScheduleTransition(NIGHT_SCHEDULE, beforeOffPeak)?.toISOString()).toBe("2026-12-21T14:00:00.000Z");
		expect(resolvePlanDiscount(NIGHT_SCHEDULE, beforeOffPeak)).toMatchObject({
			isOffPeak: false,
			multiplier: 1,
			discountPercent: 0,
			quotaStretch: 1,
			offPeakMultiplier: 0.4,
			offPeakDiscountPercent: 60,
			msUntilTransition: 60_000,
		});

		expect(nextScheduleTransition(NIGHT_SCHEDULE, atOffPeakStart)?.toISOString()).toBe("2026-12-22T00:00:00.000Z");
		expect(resolvePlanDiscount(NIGHT_SCHEDULE, atOffPeakStart)).toMatchObject({
			isOffPeak: true,
			multiplier: 0.4,
			discountPercent: 60,
			quotaStretch: 2.5,
			msUntilTransition: 10 * 3_600_000,
		});

		expect(nextScheduleTransition(NIGHT_SCHEDULE, beforePeak)?.toISOString()).toBe("2026-12-22T00:00:00.000Z");
		expect(resolvePlanDiscount(NIGHT_SCHEDULE, atPeakStart)).toMatchObject({
			isOffPeak: false,
			multiplier: 1,
			discountPercent: 0,
			nextTransitionAt: "2026-12-22T14:00:00.000Z",
		});
	});

	it("handles midnight-wrapping windows on the correct UTC weekday", () => {
		const overnight: PlanDiscountSchedule = {
			offPeakMultiplier: 0.5,
			peakWindows: [{ days: [1, 2, 3, 4, 5], startHourUtc: 22, endHourUtc: 6 }],
			source: "https://example.test/overnight",
		};
		// Monday 02:00 UTC -> Sunday is NOT in days -> off-peak
		expect(isInPeakWindow(overnight, Date.parse("2026-12-21T02:00:00Z"))).toBe(false);
		expect(nextScheduleTransition(overnight, Date.parse("2026-12-21T02:00:00Z"))?.toISOString()).toBe(
			"2026-12-21T22:00:00.000Z",
		);
		// Friday 23:00 UTC -> peak
		expect(isInPeakWindow(overnight, Date.parse("2026-12-25T23:00:00Z"))).toBe(true);
		// Saturday 02:00 UTC -> Friday IS in days -> still peak until Saturday 06:00 UTC
		expect(isInPeakWindow(overnight, Date.parse("2026-12-26T02:00:00Z"))).toBe(true);
		expect(nextScheduleTransition(overnight, Date.parse("2026-12-26T02:00:00Z"))?.toISOString()).toBe(
			"2026-12-26T06:00:00.000Z",
		);
	});

	it("handles DeepSeek weekday split peaks, midday gap, and weekend continuity", () => {
		expect(resolveScheduleStatus(DEEPSEEK_PLAN_SCHEDULE, Date.parse("2026-12-21T02:30:00Z"))).toMatchObject({
			isOffPeak: false,
			nextTransitionAt: "2026-12-21T04:00:00.000Z",
		});
		expect(resolveScheduleStatus(DEEPSEEK_PLAN_SCHEDULE, Date.parse("2026-12-21T04:00:00Z"))).toMatchObject({
			isOffPeak: true,
			nextTransitionAt: "2026-12-21T06:00:00.000Z",
		});
		expect(resolveScheduleStatus(DEEPSEEK_PLAN_SCHEDULE, Date.parse("2026-12-21T07:00:00Z"))).toMatchObject({
			isOffPeak: false,
			nextTransitionAt: "2026-12-21T10:00:00.000Z",
		});
		expect(resolveScheduleStatus(DEEPSEEK_PLAN_SCHEDULE, Date.parse("2026-12-26T02:00:00Z"))).toMatchObject({
			isOffPeak: true,
			nextTransitionAt: "2026-12-28T01:00:00.000Z",
		});
	});

	it("fails closed on invalid dates, avoids RangeError near max Date, and clamps invalid/subnormal multipliers", () => {
		expect(isInPeakWindow(NIGHT_SCHEDULE, Number.NaN)).toBe(true);
		expect(resolvePlanDiscount(NIGHT_SCHEDULE, new Date("invalid"))).toMatchObject({
			isOffPeak: false,
			multiplier: 1,
			discountPercent: 0,
			nextTransitionAt: null,
			msUntilTransition: null,
		});

		const nearMax = 8_640_000_000_000_000;
		expect(() => resolveScheduleStatus(NIGHT_SCHEDULE, nearMax)).not.toThrow();
		expect(nextScheduleTransition(NIGHT_SCHEDULE, nearMax)).toBeNull();

		const constant: PlanDiscountSchedule = { offPeakMultiplier: 0.5, peakWindows: [], source: "x" };
		expect(nextScheduleTransition(constant, Date.parse("2026-12-25T12:00:00Z"))).toBeNull();

		// Malformed peakWindows/days arrays don't throw.
		expect(isInPeakWindow({ peakWindows: null as unknown as PlanDiscountSchedule["peakWindows"] }, 0)).toBe(false);
		expect(isInPeakWindow({ peakWindows: [{ days: null as unknown as number[], startHourUtc: 0, endHourUtc: 14 }] }, 0)).toBe(false);
		// Invalid bounds (fractional hour / start=24) are ignored safely.
		expect(isInPeakWindow({ peakWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], startHourUtc: 13.5, endHourUtc: 14 }] }, Date.parse("2026-12-21T13:30:00Z"))).toBe(false);

		for (const bad of [0, -0.2, 1, 1.5, 1e-320, Number.NaN, Number.POSITIVE_INFINITY]) {
			const res = resolvePlanDiscount({ offPeakMultiplier: bad, peakWindows: [], source: "x" }, 0);
			expect(res.multiplier).toBe(1);
			expect(res.isOffPeak).toBe(false);
			expect(res.discountPercent).toBe(0);
			expect(res.quotaStretch).toBe(1);
			expect(activePlanMultiplier({ planSchedule: { offPeakMultiplier: bad, peakWindows: [], source: "x" } }, 0)).toBe(1);
		}
	});

	it("computes resolvePaygScheduleDiscount with pricingAsOf, output fallback, and negative-rate guard", () => {
		const outputOnly = resolvePaygScheduleDiscount(
			{
				inputPerMillion: 0,
				outputPerMillion: 4,
				schedule: {
					offPeak: { inputPerMillion: 0, outputPerMillion: 2 },
					peakWindows: DEEPSEEK_PLAN_SCHEDULE.peakWindows,
					source: "https://example.test/payg",
				},
			},
			Date.parse("2026-12-21T16:00:00Z"),
		);
		expect(outputOnly).toMatchObject({ isOffPeak: true, multiplier: 0.5, discountPercent: 50 });

		const negative = resolvePaygScheduleDiscount(
			{
				inputPerMillion: 2,
				outputPerMillion: 4,
				schedule: {
					offPeak: { inputPerMillion: -1, outputPerMillion: 2 },
					peakWindows: DEEPSEEK_PLAN_SCHEDULE.peakWindows,
					source: "https://example.test/payg",
				},
			},
			Date.parse("2026-12-21T16:00:00Z"),
		);
		expect(negative).toMatchObject({ isOffPeak: false, multiplier: 1, discountPercent: 0 });
	});
});

describe("Curated plan discount schedules (Alibaba, Z.AI, BigModel, MiniMax)", () => {
	const nightModels = ["auto", "qwen3.8-max", "qwen3.8-flash"];
	const deepseekModels = [
		"deepseek-v4.1-flash-1214",
		"deepseek-v4.1-flash-1017",
		"deepseek-v4.1-flash",
		"deepseek-v4-pro-0813",
		"deepseek-v4-pro",
		"deepseek-v4-flash-0731",
	];

	it("attaches verified schedules to Alibaba, Z.AI, BigModel, and MiniMax without affecting Kimi or non-plan cards", () => {
		expect(PLAN_DISCOUNT_SCHEDULES).toHaveLength(22);
		const cards: ModelCard[] = [];
		for (const provider of ["alibaba-token-plan", "alibaba-token-plan-cn"]) {
			for (const id of [...nightModels, ...deepseekModels, "qwen4-max"]) cards.push(makeCard(id, provider));
		}
		cards.push(
			makeCard("glm-5.4", "zai-coding-plan"),
			makeCard("glm-5.3", "zhipuai-coding-plan"),
			makeCard("MiniMax-M4", "minimax-coding-plan"),
			makeCard("MiniMax-M3.1-Flash", "minimax-cn-coding-plan"),
			makeCard("DeepSeek-Flash", "minimax-coding-plan"),
			makeCard("MiniMax-Image-01", "minimax-coding-plan", { mode: "image" }),
			makeCard("k3.1-pro", "kimi-code-plan-global"),
			makeCard("qwen3.8-max", "alibaba", { rawCapabilities: ["chat"] }),
			makeCard("glm-5.4", "zai-coding-plan", { rawCapabilities: ["chat"] }), // not plan-billed
		);

		const out = applyCuratedPricing(cards);
		const get = (provider: string, id: string, idx = 0) =>
			out.filter((c) => c.provider === provider && c.id === id)[idx];

		for (const provider of ["alibaba-token-plan", "alibaba-token-plan-cn"]) {
			for (const id of nightModels) {
				const found = get(provider, id);
				expect(found?.planSchedule?.offPeakMultiplier).toBe(0.4);
				expect(found?.pricing).toBeUndefined();
				expect(found?.capabilities).not.toContain("free_tier");
			}
			for (const id of deepseekModels) {
				const found = get(provider, id);
				expect(found?.planSchedule?.offPeakMultiplier).toBe(0.5);
				expect(found?.planSchedule?.notes).toContain("Chinese public holidays");
				expect(found?.pricing).toBeUndefined();
				expect(found?.capabilities).not.toContain("free_tier");
			}
			expect(get(provider, "qwen4-max")?.planSchedule).toBeUndefined();
		}

		expect(get("zai-coding-plan", "glm-5.4")?.planSchedule?.offPeakMultiplier).toBe(0.5);
		expect(get("zai-coding-plan", "glm-5.4")?.planSchedule?.peakWindows).toEqual([
			{ days: [1, 2, 3, 4, 5], startHourUtc: 6, endHourUtc: 10 },
		]);
		expect(get("zhipuai-coding-plan", "glm-5.3")?.planSchedule?.offPeakMultiplier).toBe(0.5);
		expect(get("minimax-coding-plan", "MiniMax-M4")?.planSchedule?.peakWindows).toEqual([
			{ days: [0, 1, 2, 3, 4, 5, 6], startHourUtc: 1, endHourUtc: 15 },
		]);
		expect(get("minimax-cn-coding-plan", "MiniMax-M3.1-Flash")?.planSchedule?.offPeakMultiplier).toBe(0.5);
		// Prefix & mode guards on MiniMax
		expect(get("minimax-coding-plan", "DeepSeek-Flash")?.planSchedule).toBeUndefined();
		expect(get("minimax-coding-plan", "MiniMax-Image-01")?.planSchedule).toBeUndefined();
		// Kimi has no time-of-day discount
		expect(get("kimi-code-plan-global", "k3.1-pro")?.planSchedule).toBeUndefined();
		// Non-plan cards never receive planSchedule
		expect(get("alibaba", "qwen3.8-max")?.planSchedule).toBeUndefined();
		expect(get("zai-coding-plan", "glm-5.4", 1)?.planSchedule).toBeUndefined();
	});

	it("deep-clones peakWindows so mutating a card does not corrupt the shared schedule table", () => {
		const [first] = applyPlanSchedules([makeCard("glm-5.4", "zai-coding-plan")]);
		first.planSchedule?.peakWindows[0].days.push(9);
		const [second] = applyPlanSchedules([makeCard("glm-5.4", "zai-coding-plan")]);
		expect(second.planSchedule?.peakWindows[0].days).toEqual([1, 2, 3, 4, 5]);
	});
});

describe("Alibaba Token Plan discovery fixes", () => {
	afterEach(() => restoreFetch());

	it("merges models.dev capabilities, strips free_tier, and uses token-bounded ASR classification", async () => {
		mockFetch({
			"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models": {
				status: 200,
				body: {
					object: "list",
					data: [
						{ id: "qwen4-max", object: "model", owned_by: "system" },
						{ id: "qwen-legacy", object: "model", owned_by: "system" },
						{ id: "qwen-audio-3.0-asr-flash", object: "model", owned_by: "system" },
						{ id: "lasr-tts", object: "model", owned_by: "system" },
					],
				},
			},
		});

		const apiKey = FAKE_PLAN_KEY;
		const cards = await getDiscoverer("alibaba-token-plan")?.discover({ apiKey, source: "env" });
		const qwen4 = cards?.find((c) => c.id === "qwen4-max");
		expect(qwen4?.capabilities).toEqual(
			expect.arrayContaining(["chat", "vision", "reasoning", "structured_output"]),
		);
		expect(qwen4?.capabilities).not.toContain("free_tier");
		expect(qwen4?.capabilities).not.toContain("subscription_plan");
		expect(qwen4?.rawCapabilities).toContain("subscription_plan");
		expect(qwen4?.rawCapabilities).not.toContain("free_tier");
		expect(qwen4?.pricing).toBeUndefined();
		expect(qwen4?.contextWindow).toBe(1_000_000);
		expect(qwen4?.maxOutputTokens).toBe(262_144);

		expect(cards?.find((c) => c.id === "qwen-legacy")?.status).toBe("deprecated");

		const asr = cards?.find((c) => c.id === "qwen-audio-3.0-asr-flash");
		expect(asr?.mode).toBe("audio");
		expect(asr?.capabilities).toEqual(["speech_to_text"]);

		const lasrTts = cards?.find((c) => c.id === "lasr-tts");
		expect(lasrTts?.mode).toBe("audio");
		expect(lasrTts?.capabilities).toEqual(["text_to_speech"]);
	});
});

describe("quota-aware ranking and kosha:plan proxy routing", () => {
	const saved = {
		KOSHA_LEDGER_PATH: process.env.KOSHA_LEDGER_PATH,
		KOSHA_PROXY_TOKEN: process.env.KOSHA_PROXY_TOKEN,
		KOSHA_MONTHLY_BUDGET_USD: process.env.KOSHA_MONTHLY_BUDGET_USD,
		ALIBABA_TOKEN_PLAN_API_KEY: process.env.ALIBABA_TOKEN_PLAN_API_KEY,
		ALIBABA_TOKEN_PLAN_CN_API_KEY: process.env.ALIBABA_TOKEN_PLAN_CN_API_KEY,
		QWEN_API_KEY: process.env.QWEN_API_KEY,
		GROQ_API_KEY: process.env.GROQ_API_KEY,
	};
	let ledgerDir = "";

	beforeEach(async () => {
		ledgerDir = await mkdtemp(join(tmpdir(), "kosha-plan-discount-"));
		process.env.KOSHA_LEDGER_PATH = join(ledgerDir, "ledger.jsonl");
		delete process.env.KOSHA_PROXY_TOKEN;
		delete process.env.KOSHA_MONTHLY_BUDGET_USD;
		delete process.env.QWEN_API_KEY;
		process.env.ALIBABA_TOKEN_PLAN_API_KEY = FAKE_PLAN_KEY;
		process.env.ALIBABA_TOKEN_PLAN_CN_API_KEY = FAKE_CN_PLAN_KEY;
		process.env.GROQ_API_KEY = FAKE_GROQ_KEY;
	});

	afterEach(async () => {
		vi.useRealTimers();
		restoreFetch();
		await rm(ledgerDir, { recursive: true, force: true });
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	it("sorts includedInPlans by active quota multiplier at `at` and falls back to alphabetical at peak", () => {
		const registry = makeRegistry([
			makeProvider("alibaba-token-plan", [
				makeCard("qwen4-max", "alibaba-token-plan"),
				makeCard("deepseek-v4.1-flash", "alibaba-token-plan", { planSchedule: DEEPSEEK_PLAN_SCHEDULE }),
				makeCard("qwen3.8-max", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE }),
			]),
		]);

		const offPeak = registry.cheapestModels({ at: Date.parse("2026-12-21T16:00:00Z") });
		expect(offPeak.includedInPlans.map((m) => m.id)).toEqual(["qwen3.8-max", "deepseek-v4.1-flash", "qwen4-max"]);

		const peak = registry.cheapestModels({ at: Date.parse("2026-12-21T02:00:00Z") });
		expect(peak.includedInPlans.map((m) => m.id)).toEqual(["deepseek-v4.1-flash", "qwen3.8-max", "qwen4-max"]);
	});

	it("routes kosha:plan, rejects malformed hints, demotes deprecated models, and handles case-insensitive PLAN", async () => {
		const registry = makeRegistry([
			makeProvider("alibaba-token-plan", [
				makeCard("qwen-deprecated", "alibaba-token-plan", {
					status: "deprecated",
					capabilities: ["chat", "reasoning"],
					rawCapabilities: ["chat", "reasoning", "subscription_plan"],
					contextWindow: 2_000_000,
					planSchedule: NIGHT_SCHEDULE,
				}),
				makeCard("qwen3.8-max", "alibaba-token-plan", {
					capabilities: ["chat", "reasoning"],
					rawCapabilities: ["chat", "reasoning", "subscription_plan"],
					contextWindow: 1_000_000,
					planSchedule: NIGHT_SCHEDULE,
				}),
				makeCard("deepseek-v4.1-flash", "alibaba-token-plan", {
					capabilities: ["chat"],
					rawCapabilities: ["chat", "subscription_plan"],
					contextWindow: 1_000_000,
					planSchedule: DEEPSEEK_PLAN_SCHEDULE,
				}),
			]),
		]);

		mockFetch({
			"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions": {
				status: 200,
				body: { id: "chatcmpl-1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "ok" } }] },
			},
		});

		const app = createServer(registry);
		const send = (model: string) =>
			app.request("/proxy/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
			});

		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-21T16:00:00Z"));
		const offPeakRes = await send("kosha:plan");
		expect(offPeakRes.status).toBe(200);
		expect(offPeakRes.headers.get("x-kosha-model")).toBe("qwen3.8-max"); // active beats deprecated

		const upperRes = await send("kosha:PLAN[off-peak,reasoning]");
		expect(upperRes.status).toBe(200);
		expect(upperRes.headers.get("x-kosha-model")).toBe("qwen3.8-max");

		// Malformed trailing bracket or empty provider: rejected cleanly (404)
		expect((await send("kosha:plan[offpeak][reasoning]")).status).toBe(404);
		expect((await send("kosha:plan[provider:]")).status).toBe(404);

		// Midday gap: deepseek is 0.5x, qwen3.8-max is 1.0x
		vi.setSystemTime(new Date("2026-12-21T04:30:00Z"));
		const middayRes = await send("kosha:plan");
		expect(middayRes.status).toBe(200);
		expect(middayRes.headers.get("x-kosha-model")).toBe("deepseek-v4.1-flash");
		expect((await send("kosha:plan[offpeak,reasoning]")).status).toBe(404);
	});

	it("preserves explicit provider/model pinning across regions on tied multipliers", async () => {
		const registry = makeRegistry([
			makeProvider(
				"alibaba-token-plan",
				[makeCard("qwen3.8-max", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE })],
				"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
			),
			makeProvider(
				"alibaba-token-plan-cn",
				[makeCard("qwen3.8-max", "alibaba-token-plan-cn", { planSchedule: NIGHT_SCHEDULE })],
				"https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
			),
		]);

		mockFetch({
			"https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions": {
				status: 200,
				body: { id: "cn-1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "ok" } }] },
			},
		});

		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-21T16:00:00Z"));
		const app = createServer(registry);
		const res = await app.request("/proxy/v1/chat/completions", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "alibaba-token-plan-cn/qwen3.8-max", messages: [{ role: "user", content: "hi" }] }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("x-kosha-provider")).toBe("alibaba-token-plan-cn");
	});

	it("skips a failing provider across models so kosha:plan fails over to a healthy second provider", async () => {
		const registry = makeRegistry([
			makeProvider(
				"alibaba-token-plan",
				[
					makeCard("auto", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE }),
					makeCard("qwen3.8-flash", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE }),
					makeCard("qwen3.8-max", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE }),
				],
				"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
			),
			makeProvider(
				"groq",
				[makeCard("glm-5.4", "groq", { rawCapabilities: ["chat", "subscription_plan"] })],
				"https://api.groq.com/openai/v1",
			),
		]);

		mockFetch({
			"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions": {
				status: 503,
				body: { error: "down" },
			},
			"https://api.groq.com/openai/v1/chat/completions": {
				status: 200,
				body: { id: "g1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "ok" } }] },
			},
		});

		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-21T16:00:00Z"));
		const app = createServer(registry);
		const res = await app.request("/proxy/v1/chat/completions", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "kosha:plan", messages: [{ role: "user", content: "hi" }] }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("x-kosha-provider")).toBe("groq");
		expect(res.headers.get("x-kosha-attempt-chain")).toBe("alibaba-token-plan:503,groq:200");
	});

	it("allows verified prefix-exclusive shared plan keys (QWEN_API_KEY=sk-sp-...) under a spend budget", async () => {
		delete process.env.ALIBABA_TOKEN_PLAN_API_KEY;
		process.env.QWEN_API_KEY = FAKE_SHARED_PLAN_KEY;
		process.env.KOSHA_MONTHLY_BUDGET_USD = "0";

		const registry = makeRegistry([
			makeProvider(
				"alibaba-token-plan",
				[makeCard("qwen3.8-max", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE })],
				"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
			),
		]);

		mockFetch({
			"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions": {
				status: 200,
				body: { id: "sp-1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "ok" } }] },
			},
		});

		const app = createServer(registry);
		const res = await app.request("/proxy/v1/chat/completions", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "kosha:plan", messages: [{ role: "user", content: "hi" }] }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("x-kosha-provider")).toBe("alibaba-token-plan");
	});
});

describe("CLI, Discovery snapshot round-trip, and MCP off-peak surfaces", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("parses --mine and --active as boolean flags before subcommands", () => {
		expect(parseArgs(["--mine", "offpeak"])).toEqual({ positional: ["offpeak"], flags: { mine: true } });
		expect(parseArgs(["--active", "offpeak"])).toEqual({ positional: ["offpeak"], flags: { active: true } });
		expect(parseArgs(["--include-unpriced", "cheapest"])).toEqual({
			positional: ["cheapest"],
			flags: { "include-unpriced": true },
		});
	});

	it("formats durations, days, heterogeneous windows, and scheduleLine cleanly", () => {
		expect(formatDurationCompact(Number.NaN)).toBe("n/a");
		expect(formatDurationCompact(30_000)).toBe("<1m");
		expect(formatDurationCompact(45 * 60_000)).toBe("45m");
		expect(formatDurationCompact((6 * 60 + 15) * 60_000)).toBe("6h 15m");
		expect(formatScheduleDays([0, 1, 2, 3, 4, 5, 6])).toBe("daily");
		expect(formatScheduleDays([1, 2, 3, 4, 5])).toBe("Mon-Fri");
		expect(formatScheduleDays([0, 6])).toBe("Sat-Sun");
		expect(formatScheduleDays([0, 1, 2, 3, 4, 5, 6, 99])).toBe("daily");

		const off = planScheduleLine(NIGHT_SCHEDULE, Date.parse("2026-12-21T17:45:00Z"));
		expect(off).toBe("60% off off-peak (0.4x quota, 2.5x stretch; off-peak now, 6h 15m left until 00:00 UTC; peak daily 00:00-14:00 UTC)");

		const hetero: PlanDiscountSchedule = {
			offPeakMultiplier: 0.5,
			peakWindows: [
				{ days: [1, 2, 3, 4, 5], startHourUtc: 1, endHourUtc: 4 },
				{ days: [6], startHourUtc: 2, endHourUtc: 5 },
			],
			source: "https://example.test",
		};
		expect(planScheduleLine(hetero, Date.parse("2026-12-21T02:00:00Z"))).toContain(
			"peak Mon-Fri 01:00-04:00 UTC, Sat 02:00-05:00 UTC",
		);
		expect(planScheduleLine({ offPeakMultiplier: 0, peakWindows: [], source: "x" }, 0)).toBe(
			"no off-peak discount (1x quota)",
		);
		expect(
			scheduleLine(
				{
					inputPerMillion: 1.32,
					outputPerMillion: 3.96,
					schedule: {
						offPeak: { inputPerMillion: 0.66, outputPerMillion: 1.98 },
						peakWindows: [{ days: [0, 6], startHourUtc: 0, endHourUtc: 12 }],
						source: "https://example.test",
					},
				},
				Date.parse("2026-12-21T12:00:00Z"),
			),
		).toContain("peak Sat-Sun 00:00-12:00 UTC");
	});

	it("preserves planSchedule in DiscoveryModelV1 snapshots and JSON round-trips", () => {
		const registry = makeRegistry([
			makeProvider("alibaba-token-plan", [
				makeCard("qwen3.8-max", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE }),
			]),
		]);
		const snap = registry.discoverySnapshot();
		expect(snap.models[0]?.planSchedule).toEqual(NIGHT_SCHEDULE);
		const restored = ModelRegistry.fromJSON(registry.toJSON());
		expect(restored.model("qwen3.8-max")?.planSchedule).toEqual(NIGHT_SCHEDULE);
	});

	it("serves kosha offpeak table/json, cmdModel Plan Discount lines, and MCP off-peak tools with validation", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-21T16:00:00Z"));

		const registry = makeRegistry([
			makeProvider("alibaba-token-plan", [
				makeCard("qwen3.8-max", "alibaba-token-plan", { planSchedule: NIGHT_SCHEDULE }),
			]),
			makeProvider("deepseek", [
				makeCard("deepseek-v4-pro", "deepseek", {
					rawCapabilities: ["chat"],
					pricing: {
						inputPerMillion: 1.32,
						outputPerMillion: 3.96,
						schedule: {
							offPeak: { inputPerMillion: 0.66, outputPerMillion: 1.98 },
							peakWindows: DEEPSEEK_PLAN_SCHEDULE.peakWindows,
							source: "https://api-docs.deepseek.com/quick_start/pricing",
						},
					},
				}),
			]),
		]);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		await cmdOffpeak(registry, { json: true, active: true });
		const cliPayload = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? "{}"));
		// Includes the 2 loaded models plus public unauthenticated plan schedules for absent plan providers.
		expect(cliPayload.count).toBeGreaterThanOrEqual(2);
		const loadedEntries = cliPayload.entries.filter((e: { callable: boolean }) => e.callable);
		expect(loadedEntries).toHaveLength(2);
		expect(cliPayload.entries[0]).toMatchObject({
			provider: "alibaba-token-plan",
			id: "qwen3.8-max",
			type: "plan",
			isOffPeak: true,
			multiplier: 0.4,
			discountPercent: 60,
			callable: true,
		});
		expect(
			cliPayload.entries.find((e: { provider: string; id: string }) => e.provider === "deepseek" && e.id === "deepseek-v4-pro"),
		).not.toHaveProperty("quotaStretch");
		expect(cliPayload.entries.some((e: { callable: boolean; type: string }) => !e.callable && e.type === "plan")).toBe(true);

		logSpy.mockClear();
		await cmdOffpeak(registry, { json: true, active: true, mine: true });
		const minePayload = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? "{}"));
		expect(minePayload.count).toBe(2);

		logSpy.mockClear();
		await cmdOffpeak(registry, { provider: "deepseek" });
		const paygOutput = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
		expect(paygOutput).not.toContain("kosha:plan[offpeak]");

		logSpy.mockClear();
		await cmdModel(registry, "qwen3.8-max", {});
		const modelOut = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
		expect(modelOut).toContain("Plan Discount:");
		expect(modelOut).toContain("Discount Source:");

		const deps: McpDeps = { registry: async () => registry };
		const rpc = async (name: string, args: Record<string, unknown> = {}) => {
			const res = await handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, deps);
			if (res?.error) return { error: res.error };
			const result = res?.result as { content: Array<{ text: string }> } | undefined;
			if (!result) throw new Error(`missing MCP result for ${name}`);
			return JSON.parse(result.content[0].text);
		};

		const offpeakMcp = await rpc("kosha_offpeak_status", { active_only: true, provider: "qwen-token-plan" });
		expect(offpeakMcp.activeCount).toBe(1);
		expect(offpeakMcp.entries[0]).toMatchObject({ callable: true, credentialSource: "env" });
		expect(offpeakMcp.entries[0].planDiscount).toMatchObject({ isOffPeak: true, multiplier: 0.4, quotaStretch: 2.5 });

		const badBool = await rpc("kosha_offpeak_status", { active_only: "true" });
		expect(badBool.error?.code).toBe(-32602);

		const cheapestMcp = await rpc("kosha_cheapest_model", {});
		expect(cheapestMcp.includedInPlans[0].planDiscount).toMatchObject({ isOffPeak: true, discountPercent: 60 });

		const detailPlan = await rpc("kosha_model_detail", { model: "qwen3.8-max" });
		expect(detailPlan.planDiscount).toMatchObject({ isOffPeak: true, multiplier: 0.4 });

		const detailPayg = await rpc("kosha_model_detail", { model: "deepseek-v4-pro" });
		expect(detailPayg.scheduleStatus).toMatchObject({ isOffPeak: true });

		const compare = await rpc("kosha_compare_models", { models: ["qwen3.8-max", "deepseek-v4-pro"] });
		expect(compare.models[0].planDiscount).toMatchObject({ isOffPeak: true, multiplier: 0.4 });
		expect(compare.models[1].scheduleStatus).toMatchObject({ isOffPeak: true });

		const routes = await rpc("kosha_model_routes", { model: "qwen3.8-max" });
		expect(routes[0].planDiscount).toMatchObject({ isOffPeak: true, multiplier: 0.4 });
	});
});
