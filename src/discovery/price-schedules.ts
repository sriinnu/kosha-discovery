/**
 * kosha-discovery — Time-of-day pricing.
 *
 * DeepSeek charges half price outside its peak hours, and no catalog carries
 * that: they publish one rate, and which one has changed over time. So the
 * rates live here, cited, with both sides of the schedule, and they replace
 * whatever a catalog said.
 *
 * Known gap: DeepSeek also treats Chinese public holidays as off-peak. That
 * calendar isn't modelled, so a weekday holiday is billed at the peak rate
 * during peak hours.
 * @module
 */

import { normalizeProviderId } from "../provider-catalog.js";
import type {
	ModelCard,
	ModelMode,
	ModelPricing,
	PlanDiscountSchedule,
	PricingSchedule,
	ScheduleWindow,
} from "../types.js";
import { isPlanBilled } from "./free-tier.js";

const DEEPSEEK_PRICING_URL = "https://api-docs.deepseek.com/quick_start/pricing";
const ALIBABA_TOKEN_PLAN_URL = "https://www.alibabacloud.com/help/en/model-studio/token-plan-overview";
const ZAI_CODING_PLAN_URL = "https://docs.z.ai/devpack/overview";
const ZHIPUAI_CODING_PLAN_URL = "https://docs.bigmodel.cn/cn/coding-plan/overview";
const MINIMAX_M_PLAN_URL = "https://platform.minimax.io/docs/m-plan/intro";
const MINIMAX_CN_M_PLAN_URL = "https://platform.minimax.cn/docs/m-plan/intro";

/** Monday to Friday, 01:00–04:00 and 06:00–10:00 UTC (09:00–12:00 & 14:00–18:00 UTC+8). Checked 2026-11-03. */
const DEEPSEEK_PEAK_WINDOWS: ScheduleWindow[] = [
	{ days: [1, 2, 3, 4, 5], startHourUtc: 1, endHourUtc: 4 },
	{ days: [1, 2, 3, 4, 5], startHourUtc: 6, endHourUtc: 10 },
];

/** Daily 00:00–14:00 UTC (08:00–22:00 UTC+8) peak; 14:00–00:00 UTC (22:00–08:00 UTC+8) night discount. */
const ALIBABA_NIGHT_PEAK_WINDOWS: ScheduleWindow[] = [
	{ days: [0, 1, 2, 3, 4, 5, 6], startHourUtc: 0, endHourUtc: 14 },
];

/** Monday to Friday, 06:00–10:00 UTC (14:00–18:00 UTC+8) peak; weekends off-peak all day. */
const ZAI_PEAK_WINDOWS: ScheduleWindow[] = [{ days: [1, 2, 3, 4, 5], startHourUtc: 6, endHourUtc: 10 }];

/** Daily 01:00–15:00 UTC (09:00–23:00 UTC+8) peak; 15:00–01:00 UTC (23:00–09:00 UTC+8) off-peak. */
const MINIMAX_PEAK_WINDOWS: ScheduleWindow[] = [{ days: [0, 1, 2, 3, 4, 5, 6], startHourUtc: 1, endHourUtc: 15 }];

const ALIBABA_TOKEN_PLAN_PROVIDERS = ["alibaba-token-plan", "alibaba-token-plan-cn"] as const;

const ALIBABA_NIGHT_DISCOUNT_MODELS = ["auto", "qwen3.8-max", "qwen3.8-flash"] as const;

const ALIBABA_DEEPSEEK_OFFPEAK_MODELS = [
	"deepseek-v4.1-flash-1214",
	"deepseek-v4.1-flash-1017",
	"deepseek-v4.1-flash",
	"deepseek-v4-pro-0813",
	"deepseek-v4-pro",
	"deepseek-v4-flash-0731",
] as const;

/** A curated time-based quota/credit discount schedule for a subscription plan model or provider. */
export interface ScheduledPlanDiscount extends PlanDiscountSchedule {
	providerId: string;
	/** Exact model ID; omit to match all plan models on `providerId` (optionally scoped by `mode` / `modelPrefix`). */
	modelId?: string;
	/** Optional mode filter when matching provider-wide schedules. */
	mode?: ModelMode;
	/** Optional case-insensitive model ID prefix filter when matching provider-wide schedules. */
	modelPrefix?: string;
}

export const PLAN_DISCOUNT_SCHEDULES: readonly ScheduledPlanDiscount[] = [
	...ALIBABA_TOKEN_PLAN_PROVIDERS.flatMap((providerId): ScheduledPlanDiscount[] => [
		...ALIBABA_NIGHT_DISCOUNT_MODELS.map(
			(modelId): ScheduledPlanDiscount => ({
				providerId,
				modelId,
				offPeakMultiplier: 0.4,
				peakWindows: ALIBABA_NIGHT_PEAK_WINDOWS,
				label: "Night Discount (22:00-08:00 UTC+8)",
				source: ALIBABA_TOKEN_PLAN_URL,
			}),
		),
		...ALIBABA_DEEPSEEK_OFFPEAK_MODELS.map(
			(modelId): ScheduledPlanDiscount => ({
				providerId,
				modelId,
				offPeakMultiplier: 0.5,
				peakWindows: DEEPSEEK_PEAK_WINDOWS,
				label: "Off-Peak Hours (outside Mon-Fri 09:00-12:00, 14:00-18:00 UTC+8)",
				notes: "Weekends are off-peak all day. Chinese public holidays are also off-peak but not modelled in UTC windows.",
				source: ALIBABA_TOKEN_PLAN_URL,
			}),
		),
	]),
	{
		providerId: "zai-coding-plan",
		offPeakMultiplier: 0.5,
		peakWindows: ZAI_PEAK_WINDOWS,
		label: "Off-Peak Hours (outside Mon-Fri 14:00-18:00 UTC+8)",
		notes: "Weekends are off-peak all day (0.5x credit rate).",
		source: ZAI_CODING_PLAN_URL,
	},
	{
		providerId: "zhipuai-coding-plan",
		offPeakMultiplier: 0.5,
		peakWindows: ZAI_PEAK_WINDOWS,
		label: "Off-Peak Hours (outside Mon-Fri 14:00-18:00 UTC+8)",
		notes: "Weekends are off-peak all day (0.5x credit rate).",
		source: ZHIPUAI_CODING_PLAN_URL,
	},
	{
		providerId: "minimax-coding-plan",
		mode: "chat",
		modelPrefix: "minimax-",
		offPeakMultiplier: 0.5,
		peakWindows: MINIMAX_PEAK_WINDOWS,
		label: "Off-Peak Hours (23:00-09:00 UTC+8)",
		notes: "Applies to MiniMax language models on M Plan / Token Plan within MiniMax Code; excludes standalone purchased Credits.",
		source: MINIMAX_M_PLAN_URL,
	},
	{
		providerId: "minimax-cn-coding-plan",
		mode: "chat",
		modelPrefix: "minimax-",
		offPeakMultiplier: 0.5,
		peakWindows: MINIMAX_PEAK_WINDOWS,
		label: "Off-Peak Hours (23:00-09:00 UTC+8)",
		notes: "Applies to MiniMax language models on M Plan / Token Plan within MiniMax Code; excludes standalone purchased Credits.",
		source: MINIMAX_CN_M_PLAN_URL,
	},
];

function clonePeakWindows(windows: readonly ScheduleWindow[]): ScheduleWindow[] {
	return windows.map((w) => ({ ...w, days: [...w.days] }));
}

interface ScheduledPrice {
	providerId: string;
	modelId: string;
	peak: Pick<ModelPricing, "inputPerMillion" | "outputPerMillion" | "cacheReadPerMillion">;
	offPeak: PricingSchedule["offPeak"];
	peakWindows: PricingSchedule["peakWindows"];
	source: string;
}

export const SCHEDULED_PRICES: readonly ScheduledPrice[] = [
	{
		providerId: "deepseek",
		modelId: "deepseek-flash",
		peak: { inputPerMillion: 0.3, outputPerMillion: 1.2, cacheReadPerMillion: 0.006 },
		offPeak: { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.003 },
		peakWindows: DEEPSEEK_PEAK_WINDOWS,
		source: DEEPSEEK_PRICING_URL,
	},
	{
		providerId: "deepseek",
		modelId: "deepseek-v4-pro",
		peak: { inputPerMillion: 1.32, outputPerMillion: 3.96, cacheReadPerMillion: 0.044 },
		offPeak: { inputPerMillion: 0.66, outputPerMillion: 1.98, cacheReadPerMillion: 0.022 },
		peakWindows: DEEPSEEK_PEAK_WINDOWS,
		source: DEEPSEEK_PRICING_URL,
	},
];

/** Give each listed model its peak rates and its schedule. Others are untouched. */
export function applyPriceSchedules(
	cards: ModelCard[],
	schedules: readonly ScheduledPrice[] = SCHEDULED_PRICES,
): ModelCard[] {
	return cards.map((card) => {
		const match = schedules.find((s) => s.providerId === card.provider && s.modelId === card.id);
		if (!match) return card;
		return {
			...card,
			pricing: {
				...card.pricing,
				...match.peak,
				schedule: {
					offPeak: { ...match.offPeak },
					peakWindows: clonePeakWindows(match.peakWindows),
					source: match.source,
				},
			},
		};
	});
}

/**
 * Attach curated time-based quota discount schedules to matching plan-billed models.
 * Exact `(providerId, modelId)` rules take precedence over provider-wide rules.
 * Never sets or mutates `card.pricing` — plan models remain subscription-billed.
 */
export function applyPlanSchedules(
	cards: ModelCard[],
	schedules: readonly ScheduledPlanDiscount[] = PLAN_DISCOUNT_SCHEDULES,
): ModelCard[] {
	return cards.map((card) => {
		if (!isPlanBilled(card)) return card;
		const exact = schedules.find((s) => s.providerId === card.provider && s.modelId === card.id);
		const lowerId = card.id.toLowerCase();
		const match =
			exact ??
			schedules.find(
				(s) =>
					s.providerId === card.provider &&
					s.modelId === undefined &&
					(s.mode === undefined || s.mode === card.mode) &&
					(s.modelPrefix === undefined || lowerId.startsWith(s.modelPrefix.toLowerCase())),
			);
		if (!match) return card;
		return {
			...card,
			planSchedule: {
				offPeakMultiplier: match.offPeakMultiplier,
				peakWindows: clonePeakWindows(match.peakWindows),
				...(match.label !== undefined ? { label: match.label } : {}),
				...(match.notes !== undefined ? { notes: match.notes } : {}),
				source: match.source,
			},
		};
	});
}

export interface PublicPlanScheduleEntry {
	providerId: string;
	id: string;
	planSchedule: PlanDiscountSchedule;
}

/**
 * Representative public off-peak plan schedules for providers that are not
 * currently present in `presentProviderIds` (for example, unauthenticated
 * subscription plans on a cold zero-key machine). Does not mutate registry state.
 */
export function listUnauthenticatedPlanSchedules(
	presentProviderIds: ReadonlySet<string>,
	providerFilter?: string,
	schedules: readonly ScheduledPlanDiscount[] = PLAN_DISCOUNT_SCHEDULES,
): PublicPlanScheduleEntry[] {
	const normalizedFilter = providerFilter ? normalizeProviderId(providerFilter) : undefined;
	const out: PublicPlanScheduleEntry[] = [];
	const seen = new Set<string>();
	for (const s of schedules) {
		if (presentProviderIds.has(s.providerId)) continue;
		if (normalizedFilter && normalizeProviderId(s.providerId) !== normalizedFilter) continue;
		const id = s.modelId ?? (s.modelPrefix ? `${s.modelPrefix}*` : "*");
		const key = `${s.providerId}:${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			providerId: s.providerId,
			id,
			planSchedule: {
				offPeakMultiplier: s.offPeakMultiplier,
				peakWindows: clonePeakWindows(s.peakWindows),
				...(s.label !== undefined ? { label: s.label } : {}),
				...(s.notes !== undefined ? { notes: s.notes } : {}),
				source: s.source,
			},
		});
	}
	return out;
}
