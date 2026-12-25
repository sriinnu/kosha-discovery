/**
 * kosha-discovery — The rates a request actually pays.
 *
 * A card's flat fields hold the short-prompt rates in effect when it was
 * built. Three things can change that per request: an announced price change
 * whose date has passed (`changes`), a long prompt that moves the whole
 * request into a higher band (`bands`), and the cache-write lifetime used
 * (`cacheWrites`). This folds all three into flat rates, so cost code reads
 * one shape. Pure: no clock unless the caller passes none.
 * @module
 */

import type {
	CacheWriteTier,
	ModelCard,
	ModelPricing,
	PlanDiscountSchedule,
	PricingBand,
	PricingChange,
	PricingSchedule,
} from "./types.js";

/** One hour, the lifetime `cacheWrite1hPerMillion` mirrors. */
export const ONE_HOUR_TTL_SECONDS = 3600;

export interface ResolveOptions {
	/** When the request runs. Defaults to now. */
	at?: Date | number;
	/** Total prompt tokens: uncached input plus cache reads and writes. */
	promptTokens?: number;
	/** Named upstream service tier (e.g. `"flex"` or `"priority"`), if present on `pricing.serviceTiers`. */
	serviceTier?: string;
}

/** Flat rates for one request, plus which band (if any) it landed in. */
export interface ResolvedPricing extends ModelPricing {
	/** The band the prompt fell into, or null for the base rates. */
	band: PricingBand | null;
}

function timeOf(at: Date | number | undefined): number {
	if (at === undefined) return Date.now();
	return typeof at === "number" ? at : at.getTime();
}

/** Changes whose `effectiveAt` is at or before `at`, oldest first. */
export function changesInEffect(changes: readonly PricingChange[] | undefined, at: number): PricingChange[] {
	return (changes ?? [])
		.filter((change) => {
			const t = Date.parse(change.effectiveAt);
			return Number.isFinite(t) && t <= at;
		})
		.sort((a, b) => Date.parse(a.effectiveAt) - Date.parse(b.effectiveAt));
}

/** The earliest change still to come, or undefined. */
export function nextChange(changes: readonly PricingChange[] | undefined, at: number): PricingChange | undefined {
	return (changes ?? [])
		.filter((change) => Date.parse(change.effectiveAt) > at)
		.sort((a, b) => Date.parse(a.effectiveAt) - Date.parse(b.effectiveAt))[0];
}

/**
 * The card's pricing as of `at`: every change that has taken effect is folded
 * into the flat fields (absolute rates, so folding twice changes nothing),
 * the applied changes are dropped from `changes`, and `pricingValidUntil`
 * points at the next one.
 */
export function pricingAsOf<P extends ModelPricing>(pricing: P, at: Date | number = Date.now()): P {
	const t = timeOf(at);
	const due = changesInEffect(pricing.changes, t);
	if (due.length === 0) return pricing;
	let out: P = { ...pricing };
	let syncedDueWrites = false;
	for (const change of due) {
		out = { ...out, ...change.rates };
		if (change.rates.cacheWrites && change.rates.cacheWrites.length > 0) {
			syncedDueWrites = true;
		} else if (
			out.cacheWrites &&
			(change.rates.cacheWritePerMillion !== undefined || change.rates.cacheWrite1hPerMillion !== undefined)
		) {
			const updatedTiers = out.cacheWrites.map((tier) => {
				if (tier.ttlSeconds === ONE_HOUR_TTL_SECONDS && change.rates.cacheWrite1hPerMillion !== undefined) {
					return { ...tier, perMillion: change.rates.cacheWrite1hPerMillion };
				}
				if (tier.ttlSeconds < ONE_HOUR_TTL_SECONDS && change.rates.cacheWritePerMillion !== undefined) {
					return { ...tier, perMillion: change.rates.cacheWritePerMillion };
				}
				return tier;
			});
			out.cacheWrites = updatedTiers;
			syncedDueWrites = true;
		}
		if (change.rates.bands && change.rates.bands.length > 0) {
			const first = change.rates.bands[0];
			out.longContextThresholdTokens = first.aboveInputTokens;
			out.longContextInputPerMillion = first.inputPerMillion;
			out.longContextOutputPerMillion = first.outputPerMillion;
		}
	}
	if (syncedDueWrites) out = syncWriteMirrors(out);
	const pending = (pricing.changes ?? []).filter((change) => !due.includes(change));
	if (pending.length > 0) {
		out.changes = pending;
		out.pricingValidUntil = nextChange(pending, t)?.effectiveAt;
	} else {
		delete out.changes;
		delete out.pricingValidUntil;
	}
	return out;
}

/** Keep `cacheWritePerMillion` / `cacheWrite1hPerMillion` in step with `cacheWrites`. */
export function syncWriteMirrors<P extends ModelPricing>(pricing: P): P {
	const tiers = pricing.cacheWrites;
	if (!tiers || tiers.length === 0) return pricing;
	const sorted = [...tiers].sort((a, b) => a.ttlSeconds - b.ttlSeconds);
	const hour = sorted.find((tier) => tier.ttlSeconds === ONE_HOUR_TTL_SECONDS);
	const out: P = { ...pricing, cacheWrites: sorted, cacheWritePerMillion: sorted[0].perMillion };
	if (hour) out.cacheWrite1hPerMillion = hour.perMillion;
	else delete out.cacheWrite1hPerMillion;
	return out;
}

/** Status of a UTC time-of-day schedule at a specific instant. */
export interface ScheduleWindowStatus {
	/** True when `at` falls outside all `peakWindows`. */
	isOffPeak: boolean;
	/** ISO-8601 UTC timestamp of the next peak↔off-peak boundary, or null if constant all week. */
	nextTransitionAt: string | null;
	/** Milliseconds until `nextTransitionAt`, or null if constant all week. */
	msUntilTransition: number | null;
}

/** Resolved quota/credit discount state for a subscription plan model. */
export interface PlanDiscountStatus extends ScheduleWindowStatus {
	/** Active quota/credit burn multiplier (`offPeakMultiplier` off-peak, `1` during peak). */
	multiplier: number;
	/** Active percentage reduction vs peak quota burn (e.g. `60` off-peak, `0` peak). */
	discountPercent: number;
	/** Effective quota stretch factor (`1 / multiplier`, rounded to 2 decimal places). */
	quotaStretch: number;
	/** Configured off-peak multiplier (sanitized to `1` if invalid). */
	offPeakMultiplier: number;
	/** Configured off-peak percentage reduction (e.g. `60` for `0.4`). */
	offPeakDiscountPercent: number;
	label?: string;
	notes?: string;
	source: string;
}

/** Resolved off-peak schedule discount info for a pay-as-you-go model. */
export interface PaygScheduleStatus extends ScheduleWindowStatus {
	/** Active input-rate (or output-rate fallback) multiplier in `(0, 1]`. */
	multiplier: number;
	/** Active percentage discount vs peak rate (e.g. `50` off-peak, `0` peak). */
	discountPercent: number;
	/** Off-peak multiplier in `(0, 1]` derived from non-negative finite rates. */
	offPeakMultiplier: number;
	/** Off-peak percentage discount vs peak rate (e.g. `50` for `0.5`). */
	offPeakDiscountPercent: number;
	peakPricing: {
		inputPerMillion: number;
		outputPerMillion: number;
	};
	offPeakPricing: PricingSchedule["offPeak"];
	source: string;
}

const ONE_HOUR_MS = 3_600_000;
const HOURS_PER_WEEK = 168;
const MAX_DATE_MS = 8_640_000_000_000_000;

function isValidScheduleWindow(w: unknown): w is PricingSchedule["peakWindows"][number] {
	if (!w || typeof w !== "object") return false;
	const candidate = w as PricingSchedule["peakWindows"][number];
	return (
		Array.isArray(candidate.days) &&
		Number.isInteger(candidate.startHourUtc) &&
		Number.isInteger(candidate.endHourUtc) &&
		candidate.startHourUtc >= 0 &&
		candidate.startHourUtc <= 23 &&
		candidate.endHourUtc >= 0 &&
		candidate.endHourUtc <= 24
	);
}

function sanitizeOffPeakMultiplier(raw: unknown): number {
	return typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw < 1 && Number.isFinite(1 / raw) ? raw : 1;
}

/** True when `at` falls inside one of `schedule.peakWindows` (UTC). Fails closed to peak on invalid dates. */
export function isInPeakWindow(
	schedule: Pick<PricingSchedule, "peakWindows">,
	at: Date | number = Date.now(),
): boolean {
	if (!Array.isArray(schedule.peakWindows)) return false;
	const d = typeof at === "number" ? new Date(at) : at;
	const ms = d.getTime();
	if (!Number.isFinite(ms)) return schedule.peakWindows.length > 0;
	const day = d.getUTCDay();
	const hour = d.getUTCHours();
	for (const w of schedule.peakWindows) {
		if (!isValidScheduleWindow(w)) continue;
		if (w.startHourUtc <= w.endHourUtc) {
			if (w.days.includes(day) && hour >= w.startHourUtc && hour < w.endHourUtc) return true;
		} else {
			// Overnight wrap: pre-midnight belongs to `day`, post-midnight belongs to the previous UTC weekday.
			const prevDay = (day + 6) % 7;
			if ((w.days.includes(day) && hour >= w.startHourUtc) || (w.days.includes(prevDay) && hour < w.endHourUtc)) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Find the next UTC hour boundary where peak↔off-peak state flips.
 * Walks at most one full UTC week (168 hours); returns null if constant or invalid.
 */
export function nextScheduleTransition(
	schedule: Pick<PricingSchedule, "peakWindows">,
	at: Date | number = Date.now(),
): Date | null {
	const t = timeOf(at);
	if (!Number.isFinite(t) || Math.abs(t) > MAX_DATE_MS || !Array.isArray(schedule.peakWindows)) return null;
	const currentPeak = isInPeakWindow(schedule, t);
	const firstBoundary = Math.floor(t / ONE_HOUR_MS) * ONE_HOUR_MS + ONE_HOUR_MS;
	for (let step = 0; step < HOURS_PER_WEEK; step++) {
		const probe = firstBoundary + step * ONE_HOUR_MS;
		if (Math.abs(probe) > MAX_DATE_MS) return null;
		if (isInPeakWindow(schedule, probe) !== currentPeak) return new Date(probe);
	}
	return null;
}

/** Compute whether a UTC schedule is currently off-peak and when it next flips. */
export function resolveScheduleStatus(
	schedule: Pick<PricingSchedule, "peakWindows">,
	at: Date | number = Date.now(),
): ScheduleWindowStatus {
	const t = timeOf(at);
	const isOffPeak = !isInPeakWindow(schedule, t);
	const next = nextScheduleTransition(schedule, t);
	return {
		isOffPeak,
		nextTransitionAt: next ? next.toISOString() : null,
		msUntilTransition: next ? Math.max(0, next.getTime() - t) : null,
	};
}

/**
 * Resolve a plan model's active quota discount multiplier and transition time.
 * Invalid multipliers outside `(0, 1)` (or sub-normal values yielding `Infinity` stretch) clamp safely to `1`.
 */
export function resolvePlanDiscount(
	schedule: PlanDiscountSchedule,
	at: Date | number = Date.now(),
): PlanDiscountStatus {
	const status = resolveScheduleStatus(schedule, at);
	const validOffPeak = sanitizeOffPeakMultiplier(schedule.offPeakMultiplier);
	const multiplier = validOffPeak < 1 && status.isOffPeak ? validOffPeak : 1;
	return {
		...status,
		isOffPeak: validOffPeak < 1 ? status.isOffPeak : false,
		multiplier,
		discountPercent: Math.round((1 - multiplier) * 100),
		quotaStretch: Number((1 / multiplier).toFixed(2)),
		offPeakMultiplier: validOffPeak,
		offPeakDiscountPercent: Math.round((1 - validOffPeak) * 100),
		...(schedule.label !== undefined ? { label: schedule.label } : {}),
		...(schedule.notes !== undefined ? { notes: schedule.notes } : {}),
		source: schedule.source,
	};
}

/**
 * Active quota/credit burn multiplier for a model (`1` when unscheduled, invalid, or peak).
 * O(1) — does not scan upcoming schedule transitions.
 */
export function activePlanMultiplier(
	model: Pick<ModelCard, "planSchedule">,
	at: Date | number = Date.now(),
): number {
	const schedule = model.planSchedule;
	if (!schedule) return 1;
	const validOffPeak = sanitizeOffPeakMultiplier(schedule.offPeakMultiplier);
	if (validOffPeak >= 1) return 1;
	return isInPeakWindow(schedule, at) ? 1 : validOffPeak;
}

/**
 * Resolve a pay-as-you-go model's active off-peak pricing status after folding
 * due dated changes (`pricingAsOf`). Returns null if the model has no schedule.
 */
export function resolvePaygScheduleDiscount(
	pricing: ModelPricing,
	at: Date | number = Date.now(),
): PaygScheduleStatus | null {
	const base = pricingAsOf(pricing, at);
	const schedule = base.schedule;
	if (!schedule) return null;
	const status = resolveScheduleStatus(schedule, at);
	const offPeak = schedule.offPeak;
	let rawRatio = 1;
	if (base.inputPerMillion > 0) {
		if (Number.isFinite(offPeak.inputPerMillion) && offPeak.inputPerMillion >= 0) {
			rawRatio = offPeak.inputPerMillion / base.inputPerMillion;
		}
	} else if (base.outputPerMillion > 0 && Number.isFinite(offPeak.outputPerMillion) && offPeak.outputPerMillion >= 0) {
		rawRatio = offPeak.outputPerMillion / base.outputPerMillion;
	}
	const clampedOffPeak = Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio < 1 ? rawRatio : 1;
	const multiplier = clampedOffPeak < 1 && status.isOffPeak ? clampedOffPeak : 1;
	return {
		...status,
		isOffPeak: clampedOffPeak < 1 ? status.isOffPeak : false,
		multiplier: Number(multiplier.toFixed(2)),
		discountPercent: Math.round((1 - multiplier) * 100),
		offPeakMultiplier: Number(clampedOffPeak.toFixed(2)),
		offPeakDiscountPercent: Math.round((1 - clampedOffPeak) * 100),
		peakPricing: {
			inputPerMillion: base.inputPerMillion,
			outputPerMillion: base.outputPerMillion,
		},
		offPeakPricing: offPeak,
		source: schedule.source,
	};
}

/** Apply `schedule.offPeak` rates when `at` falls outside peak windows. */
export function pricingForSchedule<P extends ModelPricing>(pricing: P, at: Date | number = Date.now()): P {
	if (!pricing.schedule || isInPeakWindow(pricing.schedule, at)) return pricing;
	const { offPeak } = pricing.schedule;
	const out: P = {
		...pricing,
		inputPerMillion: offPeak.inputPerMillion,
		outputPerMillion: offPeak.outputPerMillion,
		...(offPeak.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: offPeak.cacheReadPerMillion } : {}),
	};
	if (out.cacheWriteBilling === "as-input") {
		out.cacheWritePerMillion = offPeak.inputPerMillion;
	}
	return out;
}

/** The band a prompt of `promptTokens` falls into, or null. */
export function bandFor(
	bands: readonly PricingBand[] | undefined,
	promptTokens: number | undefined,
): PricingBand | null {
	if (!bands || bands.length === 0 || promptTokens === undefined || !(promptTokens > 0)) return null;
	let hit: PricingBand | null = null;
	for (const band of [...bands].sort((a, b) => a.aboveInputTokens - b.aboveInputTokens)) {
		const over = band.inclusive ? promptTokens >= band.aboveInputTokens : promptTokens > band.aboveInputTokens;
		if (over) hit = band;
	}
	return hit;
}

/**
 * The bands a card has: its `bands`, or one built from the legacy
 * `longContext*` fields when only those are set.
 */
export function effectiveBands(pricing: ModelPricing): PricingBand[] {
	if (pricing.bands && pricing.bands.length > 0) return pricing.bands;
	const threshold = pricing.longContextThresholdTokens;
	const input = pricing.longContextInputPerMillion;
	if (!(typeof threshold === "number" && threshold > 0) || typeof input !== "number") return [];
	return [
		{
			aboveInputTokens: threshold,
			inputPerMillion: input,
			outputPerMillion: pricing.longContextOutputPerMillion ?? pricing.outputPerMillion,
		},
	];
}

/**
 * Flat rates for one request: changes in effect at `at`, then the band its
 * prompt falls into. A band that leaves out a cache rate scales the base
 * cache rate by the band's input multiple, which is how every provider
 * listed so far prices it (OpenAI, xAI, Gemini, MiniMax, Haiku 5.5).
 */
export function resolvePricing(pricing: ModelPricing, options: ResolveOptions = {}): ResolvedPricing {
	const at = timeOf(options.at);
	const baseStandard = pricingForSchedule(pricingAsOf(pricing, at), at);
	const tier =
		options.serviceTier && baseStandard.serviceTiers?.[options.serviceTier]
			? baseStandard.serviceTiers[options.serviceTier]
			: undefined;

	const band = bandFor(effectiveBands(baseStandard), options.promptTokens);
	if (!band) {
		if (!tier) return { ...baseStandard, band: null };
		return {
			...baseStandard,
			inputPerMillion: tier.inputPerMillion,
			outputPerMillion: tier.outputPerMillion,
			...(tier.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: tier.cacheReadPerMillion } : {}),
			band: null,
		};
	}

	const scale =
		baseStandard.inputPerMillion > 0
			? band.inputPerMillion / baseStandard.inputPerMillion
			: baseStandard.outputPerMillion > 0
				? band.outputPerMillion / baseStandard.outputPerMillion
				: 1;
	const scaleRate = (rate: number | undefined) => (typeof rate === "number" ? rate * scale : undefined);
	const tierInput =
		tier && baseStandard.inputPerMillion > 0
			? band.inputPerMillion * (tier.inputPerMillion / baseStandard.inputPerMillion)
			: (tier?.inputPerMillion ?? band.inputPerMillion);
	const tierOutput =
		tier && baseStandard.outputPerMillion > 0
			? band.outputPerMillion * (tier.outputPerMillion / baseStandard.outputPerMillion)
			: (tier?.outputPerMillion ?? band.outputPerMillion);

	const writes: CacheWriteTier[] | undefined = band.cacheWrites?.length
		? band.cacheWrites
		: baseStandard.cacheWrites?.map((t) => ({ ...t, perMillion: t.perMillion * scale }));
	const resolved: ResolvedPricing = {
		...baseStandard,
		inputPerMillion: tierInput,
		outputPerMillion: tierOutput,
		band,
	};
	const read = tier?.cacheReadPerMillion !== undefined
		? tier.cacheReadPerMillion * scale
		: (band.cacheReadPerMillion ?? scaleRate(baseStandard.cacheReadPerMillion));
	if (read !== undefined) resolved.cacheReadPerMillion = read;
	if (writes?.length) {
		resolved.cacheWrites = writes;
		const synced = syncWriteMirrors({ ...resolved, cacheWrites: writes });
		resolved.cacheWrites = synced.cacheWrites;
		resolved.cacheWritePerMillion = synced.cacheWritePerMillion;
		if (synced.cacheWrite1hPerMillion !== undefined) resolved.cacheWrite1hPerMillion = synced.cacheWrite1hPerMillion;
		else delete resolved.cacheWrite1hPerMillion;
	} else {
		const write = band.cacheWritePerMillion ?? scaleRate(baseStandard.cacheWritePerMillion);
		if (write !== undefined) resolved.cacheWritePerMillion = write;
		const write1h = scaleRate(baseStandard.cacheWrite1hPerMillion);
		if (write1h !== undefined) resolved.cacheWrite1hPerMillion = write1h;
	}
	return resolved;
}

/** The write rate for a lifetime: the exact tier, else the shortest tier at least that long. */
export function writeRateFor(pricing: ModelPricing, ttlSeconds: number): number | undefined {
	const tiers = [...(pricing.cacheWrites ?? [])].sort((a, b) => a.ttlSeconds - b.ttlSeconds);
	const exact = tiers.find((tier) => tier.ttlSeconds === ttlSeconds);
	if (exact) return exact.perMillion;
	if (ttlSeconds === ONE_HOUR_TTL_SECONDS && pricing.cacheWrite1hPerMillion !== undefined)
		return pricing.cacheWrite1hPerMillion;
	return tiers.find((tier) => tier.ttlSeconds >= ttlSeconds)?.perMillion;
}
