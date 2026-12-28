/**
 * kosha-discovery — Cost primitives shared by the proxy and the CLI.
 *
 * Three pieces, all pure synthesis over the model + provider catalog:
 *   - Pre-flight cost estimation (input + expected-output tokens × rates).
 *   - JSONL spend ledger persisted under `~/.kosha/`, partitioned one file
 *     per calendar month (`ledger-YYYY-MM.jsonl`) so the budget gate only
 *     ever scans the month it cares about — not the full history. The legacy
 *     append-only `ledger.jsonl` is still read for backward compat so
 *     existing installs keep working until it stops growing.
 *   - Monthly budget gate driven by `KOSHA_MONTHLY_BUDGET_USD`.
 *
 * No tokenizer dependency — request bodies travel through the proxy
 * untouched, so we approximate input tokens with a coarse char→token ratio.
 * @module
 */

import { randomBytes } from "crypto";
import { appendFile, mkdir, readdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { ONE_HOUR_TTL_SECONDS, resolvePricing, writeRateFor } from "./pricing-resolve.js";
import { normalizeTokenUsage } from "./tally.js";
import type { ModelCard } from "./types.js";

/** A single completion record written to the ledger. */
export interface LedgerEntry {
	ts: number;
	provider: string;
	modelId: string;
	requested: string;
	tenant: string | null;
	/** Estimated total cost in USD. */
	estimatedUsd: number;
	/** Input tokens estimated from the forwarded request body. */
	estimatedInputTokens: number;
	/** Output tokens the caller asked for (or our fallback). */
	estimatedOutputTokens: number;
	upstreamStatus: number;
	/** Reconciled cost from the provider's `usage` block, when it returned one. */
	actualUsd?: number;
	/** Uncached input tokens the provider billed. */
	actualInputTokens?: number;
	/** Output tokens the provider billed. */
	actualOutputTokens?: number;
	/** Cache-read (hit) input tokens the provider reported. */
	cacheReadTokens?: number;
	/** Cache-write (creation) input tokens the provider reported. */
	cacheWriteTokens?: number;
	/** `upstream` when the actual* fields came from the provider; `estimate` when only the pre-flight numbers exist. */
	usageSource?: "upstream" | "estimate";
	/**
	 * `request` (default) for the row written when a request completes;
	 * `adjustment` for a follow-up row that corrects an earlier estimate once
	 * the upstream usage arrived (streaming responses). Adjustment rows carry
	 * deltas, so summing every row's {@link ledgerRowUsd} yields actual spend.
	 */
	kind?: "request" | "adjustment";
	/** Correlates an adjustment with the request row it amends. */
	requestId?: string;
	/** Adjustment rows only: actual − estimated, in USD (may be negative). */
	adjustmentUsd?: number;
	/** Adjustment rows only: actual − estimated input tokens. */
	adjustmentInputTokens?: number;
	/** Adjustment rows only: actual − estimated output tokens. */
	adjustmentOutputTokens?: number;
}

/**
 * The USD figure a ledger row contributes to spend: an adjustment row's
 * delta; otherwise the reconciled upstream cost when the row has one, the
 * pre-flight estimate if not. Every reader (budget gate, `kosha spend`,
 * /metrics) goes through this so they agree.
 */
export function ledgerRowUsd(row: Pick<LedgerEntry, "estimatedUsd" | "actualUsd" | "kind" | "adjustmentUsd">): number {
	if (row.kind === "adjustment") {
		return typeof row.adjustmentUsd === "number" && Number.isFinite(row.adjustmentUsd) ? row.adjustmentUsd : 0;
	}
	// A request never pays kosha back. Only an adjustment row (a reconciliation
	// of an earlier estimate) may be negative; a negative request row means a
	// bad price got through, and counting it would erase the month's budget.
	if (typeof row.actualUsd === "number" && Number.isFinite(row.actualUsd)) return Math.max(0, row.actualUsd);
	return typeof row.estimatedUsd === "number" && Number.isFinite(row.estimatedUsd) ? Math.max(0, row.estimatedUsd) : 0;
}

/** True for rows that represent a completed request (not a later correction). */
export function isRequestRow(row: Pick<LedgerEntry, "kind">): boolean {
	return row.kind !== "adjustment";
}

/** Reconciled cost derived from a provider's `usage` block. */
export interface ActualUsageCost {
	usd: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

/**
 * Which accounting convention the usage block follows:
 *   - `openai`    — `prompt_tokens` already includes cached tokens
 *                   (`prompt_tokens_details.cached_tokens` is a subset).
 *   - `anthropic` — `input_tokens` excludes cache reads / writes, which are
 *                   reported separately and billed at their own rates.
 */
export type UsageShape = "openai" | "anthropic";

/**
 * Turn a provider `usage` block into a reconciled USD cost against the
 * model's pricing. Returns null when the model has no usable pricing or the
 * block carries no token counts. Cache rates fall back to the provider's
 * published ratios (Anthropic: reads 0.1×, writes 1.25× input; OpenAI: reads
 * 0.5× input) when the catalog entry lacks explicit cache pricing, so a
 * cached request is never priced as if it were fully uncached.
 */
export function actualCostFromUsage(
	model: ModelCard,
	rawUsage: unknown,
	shape: UsageShape,
	at: Date | number = Date.now(),
): ActualUsageCost | null {
	const listed = model.pricing;
	if (!listed || typeof listed.inputPerMillion !== "number" || typeof listed.outputPerMillion !== "number") return null;
	if (!(listed.inputPerMillion >= 0 && listed.outputPerMillion >= 0)) return null;
	if (!rawUsage || typeof rawUsage !== "object") return null;
	const rawObj = rawUsage as Record<string, unknown>;
	const hasNested = (parentKey: string, childKey: string): boolean => {
		const parent = rawObj[parentKey];
		return (
			!!parent &&
			typeof parent === "object" &&
			!Array.isArray(parent) &&
			typeof (parent as Record<string, unknown>)[childKey] === "number"
		);
	};
	const rawOpenAiInputInclusive =
		"prompt_tokens" in rawObj || "promptTokens" in rawObj || hasNested("input_tokens_details", "cached_tokens");
	const rawOpenAiOutputInclusive =
		"completion_tokens" in rawObj ||
		"completionTokens" in rawObj ||
		hasNested("output_tokens_details", "reasoning_tokens");
	const alreadyNormalized = "inputTokens" in rawObj || "cachedInputTokens" in rawObj || "reasoningTokens" in rawObj;
	const usage = normalizeTokenUsage(rawObj);
	if (!usage) return null;

	const cacheRead = usage.cachedInputTokens ?? 0;
	const cacheWrite = usage.cacheWriteTokens ?? 0;
	const reasoning = usage.reasoningTokens ?? 0;
	// normalizeTokenUsage already subtracts cached/write/reasoning tokens for raw OpenAI
	// inclusive payloads. Never double-subtract an already-disjoint canonical TokenUsage;
	// only subtract when a caller explicitly passed unnormalized camelCase inclusive counts.
	const uncachedInput =
		rawOpenAiInputInclusive || alreadyNormalized
			? usage.inputTokens
			: shape === "openai"
				? Math.max(0, usage.inputTokens - cacheRead - cacheWrite)
				: usage.inputTokens;
	const billableOutput =
		rawOpenAiOutputInclusive || alreadyNormalized
			? usage.outputTokens
			: shape === "openai"
				? Math.max(0, usage.outputTokens - reasoning)
				: usage.outputTokens;
	const promptTokens = uncachedInput + cacheRead + cacheWrite;
	const pricing = resolvePricing(listed, { at, promptTokens });
	// Catalogs write 0 for a cache rate they don't know, so a $0 cache read on
	// paid input is treated as unknown, not free. Billing it at 0 would let
	// cache-heavy traffic, most of an agent's input, through the budget unpriced.
	const listedRead = pricing.cacheReadPerMillion;
	const readRate =
		typeof listedRead === "number" && (listedRead > 0 || pricing.inputPerMillion === 0)
			? listedRead
			: pricing.inputPerMillion * (shape === "anthropic" ? 0.1 : 0.5);
	const writeRate =
		pricing.cacheWritePerMillion ??
		(pricing.cacheWriteBilling === "as-input"
			? pricing.inputPerMillion
			: shape === "anthropic"
				? pricing.inputPerMillion * 1.25
				: 0);
	const cacheWrite1h = Math.max(0, Math.min(usage.cacheWrite1hTokens ?? 0, cacheWrite));
	const write1hRate =
		writeRateFor(pricing, ONE_HOUR_TTL_SECONDS) ?? (shape === "anthropic" ? pricing.inputPerMillion * 2 : writeRate);

	const usd =
		tokensTimesRate(uncachedInput, pricing.inputPerMillion) +
		tokensTimesRate(billableOutput, pricing.outputPerMillion) +
		tokensTimesRate(reasoning, pricing.reasoningOutputPerMillion ?? pricing.outputPerMillion) +
		tokensTimesRate(cacheRead, readRate) +
		tokensTimesRate(cacheWrite - cacheWrite1h, writeRate) +
		tokensTimesRate(cacheWrite1h, write1hRate);
	if (!Number.isFinite(usd) || usd < 0) return null;

	return {
		usd,
		inputTokens: uncachedInput,
		outputTokens: billableOutput + reasoning,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
	};
}

export const DEFAULT_LEDGER_PATH: string = join(homedir(), ".kosha", "ledger.jsonl");

/** Env override for the ledger location: tests, live checks, or a second instance. */
export const LEDGER_PATH_ENV = "KOSHA_LEDGER_PATH";

/** The ledger kosha reads and writes now: `KOSHA_LEDGER_PATH`, else ~/.kosha. Read per call. */
export function currentLedgerPath(): string {
	const override = process.env[LEDGER_PATH_ENV]?.trim();
	return override ? resolve(override) : DEFAULT_LEDGER_PATH;
}

/**
 * How many monthly partitions to retain on disk. Older partitions are
 * trimmed opportunistically on append. Tunable via
 * `KOSHA_LEDGER_RETENTION_MONTHS`; non-positive / unparseable values fall
 * back to the default. The legacy `ledger.jsonl` is never trimmed by the
 * partition sweeper — only `ledger-YYYY-MM.jsonl` siblings are.
 */
const DEFAULT_RETENTION_MONTHS = 12;

/**
 * Conservative chars-per-token used when we don't have a tokenizer wired up.
 * This is intentionally lower than the OpenAI rule of thumb (~4) so the
 * estimate skews high; underestimating spend is the dangerous direction.
 */
const CHARS_PER_TOKEN = 3.5;

/** Output tokens to assume when the caller doesn't request `max_tokens`. */
const DEFAULT_EXPECTED_OUTPUT_TOKENS = 512;

/** Per-MTok rates are stored in USD; price = (tokens/1_000_000) * rate. */
function tokensTimesRate(tokens: number, perMillion: number): number {
	return (tokens / 1_000_000) * perMillion;
}

export interface CostEstimate {
	estimatedUsd: number;
	inputTokens: number;
	expectedOutputTokens: number;
}

/**
 * Estimate the USD cost of forwarding `requestBody` to `model`. Returns null
 * when the model has no usable pricing — the caller should treat that as
 * "cost unknown" rather than free.
 */
export function estimateRequestCost(
	model: ModelCard,
	requestBody: Record<string, unknown>,
	at: Date | number = Date.now(),
): CostEstimate | null {
	const pricing = model.pricing;
	if (!pricing) return null;
	if (typeof pricing.inputPerMillion !== "number" || typeof pricing.outputPerMillion !== "number") return null;
	if (!(pricing.inputPerMillion >= 0 && pricing.outputPerMillion >= 0)) return null;

	const inputTokens = approximateInputTokens(requestBody);
	// `max_completion_tokens` is OpenAI's current spelling; `max_tokens` the legacy one.
	const requestedOutput =
		typeof requestBody.max_completion_tokens === "number" &&
		Number.isFinite(requestBody.max_completion_tokens) &&
		requestBody.max_completion_tokens > 0
			? requestBody.max_completion_tokens
			: typeof requestBody.max_tokens === "number" &&
					Number.isFinite(requestBody.max_tokens) &&
					requestBody.max_tokens > 0
				? requestBody.max_tokens
				: undefined;
	// OpenAI bills every choice but shares the prompt.
	const perChoice = requestedOutput !== undefined ? Math.floor(requestedOutput) : DEFAULT_EXPECTED_OUTPUT_TOKENS;
	const n = requestBody.n;
	const choices = typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 1;
	const expectedOutputTokens = perChoice * choices;
	if (!Number.isSafeInteger(expectedOutputTokens)) return null;

	const resolved = resolvePricing(pricing, { at, promptTokens: inputTokens });
	const estimatedUsd =
		tokensTimesRate(inputTokens, resolved.inputPerMillion) +
		tokensTimesRate(expectedOutputTokens, resolved.outputPerMillion);

	return { estimatedUsd, inputTokens, expectedOutputTokens };
}

/**
 * Approximate input token count by walking the OpenAI-style `messages`
 * array, falling back to total stringified body length. Intentionally
 * conservative (small CHARS_PER_TOKEN) so the estimate doesn't undershoot.
 */
/** A rough per-image token charge: OpenAI bills a 1024px high-detail image at
 *  about 765 tokens, and other providers land in the same range. */
const TOKENS_PER_IMAGE = 800;

function approximateInputTokens(body: Record<string, unknown>): number {
	const messages = body.messages;
	if (Array.isArray(messages)) {
		let chars = 0;
		let images = 0;
		const countContent = (content: unknown) => {
			// Walk nested Anthropic tool results without charging base64 as text.
			const pending: unknown[] = [content];
			while (pending.length) {
				const part = pending.pop();
				if (typeof part === "string") chars += part.length;
				else if (Array.isArray(part)) {
					for (const item of part) pending.push(item);
				} else if (part && typeof part === "object") {
					const block = part as Record<string, unknown>;
					if (block.type === "tool_use" && block.input != null) chars += JSON.stringify(block.input).length;
					else if (block.type === "tool_result") pending.push(block.content);
					else if (block.type === "thinking" && typeof block.thinking === "string") chars += block.thinking.length;
					else if (block.type === "document") {
						const src = block.source as { data?: unknown; url?: unknown } | undefined;
						if (typeof src?.data === "string") chars += src.data.length;
						else if (typeof src?.url === "string") chars += src.url.length;
						else chars += JSON.stringify(block).length;
					} else if (typeof block.text === "string") chars += block.text.length;
					else if (block.type === "image_url" || block.type === "input_image" || block.type === "image") images += 1;
				}
			}
		};
		for (const msg of messages) {
			if (!msg || typeof msg !== "object") continue;
			countContent((msg as { content?: unknown }).content);
			// Agent traffic: the arguments of earlier tool calls are input too.
			const toolCalls = (msg as { tool_calls?: unknown }).tool_calls;
			if (Array.isArray(toolCalls)) {
				for (const call of toolCalls) {
					const args = (call as { function?: { arguments?: unknown } } | null)?.function?.arguments;
					if (typeof args === "string") chars += args.length;
				}
			}
		}
		countContent(body.system);
		// Tool definitions are sent (and billed) on every request.
		if (Array.isArray(body.tools)) chars += JSON.stringify(body.tools).length;
		if (chars > 0 || images > 0) return Math.ceil(chars / CHARS_PER_TOKEN) + images * TOKENS_PER_IMAGE;
	}
	const fallback = JSON.stringify(body).length;
	return Math.ceil(fallback / CHARS_PER_TOKEN);
}

/** A budget env var whose value kosha can't read as a plain dollar amount. */
export class BudgetConfigError extends Error {
	constructor(
		readonly envVar: string,
		readonly value: string,
	) {
		super(`${envVar}=${JSON.stringify(value)} is not a dollar amount (use digits, e.g. 50 or 12.5)`);
		this.name = "BudgetConfigError";
	}
}

/**
 * Read `KOSHA_MONTHLY_BUDGET_USD` (if any). Returns null when no budget is
 * configured — the proxy's budget gate then becomes a no-op. This cap is
 * global: it is always compared against total spend, never a tenant's slice,
 * so a caller cannot escape it by inventing a fresh tenant tag.
 *
 * `0` is a real budget: nothing paid goes through ($0 routes, like local
 * runtimes and plans you hold, still do). A value that isn't plain digits
 * (`$50`, `1,000`, `50usd`, `-3`) throws {@link BudgetConfigError} rather than
 * quietly becoming "no budget" or the wrong one.
 */
export function readMonthlyBudgetUsd(): number | null {
	return readBudgetUsd("KOSHA_MONTHLY_BUDGET_USD");
}

/**
 * Read `KOSHA_TENANT_BUDGET_USD` (if any): an additional per-tenant monthly
 * cap applied on top of the global one. Requests without a tenant tag count
 * as the {@link UNTAGGED_TENANT} tenant, so leaving the tag off doesn't skip
 * the cap. Parsed like {@link readMonthlyBudgetUsd}.
 */
export function readTenantBudgetUsd(): number | null {
	return readBudgetUsd("KOSHA_TENANT_BUDGET_USD");
}

/** The tenant an untagged request is billed to while a tenant cap is set. */
export const UNTAGGED_TENANT = "untagged";

function readBudgetUsd(envVar: string): number | null {
	const raw = process.env[envVar];
	if (raw === undefined || raw.trim() === "") return null;
	const value = raw.trim();
	if (!/^\d+(\.\d+)?$/.test(value)) throw new BudgetConfigError(envVar, raw);
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) throw new BudgetConfigError(envVar, raw);
	return parsed;
}

/**
 * Sum estimated USD spend for entries falling in the calendar month that
 * contains `nowMs`. Tenant scopes the sum when given.
 *
 * Reads only the month's partition (`ledger-YYYY-MM.jsonl` next to
 * `ledgerPath`) plus, for backward compat, the legacy append-only
 * `ledgerPath` itself — so existing installs whose history still lives in
 * the un-partitioned file keep counting until that file stops growing. At
 * most two files are read, never the full history.
 */
export async function readSpendForMonth(
	nowMs: number,
	tenant?: string | null,
	ledgerPath = currentLedgerPath(),
): Promise<number> {
	const cutoffStart = startOfMonth(nowMs);
	const cutoffEnd = startOfNextMonth(nowMs);
	// The month partition is the hot path; the legacy file is the fallback
	// for pre-partitioning history. Order matters only for readability —
	// both are filtered by the same ts window below.
	const partitionPath = partitionPathFor(ledgerPath, nowMs);
	const sources = resolve(partitionPath) === resolve(ledgerPath) ? [partitionPath] : [partitionPath, ledgerPath];
	let total = 0;
	for (const file of sources) {
		let raw: string;
		try {
			raw = await readFile(file, "utf-8");
		} catch (err: unknown) {
			// Missing file (partition not yet created, or legacy absent) is
			// a clean "nothing here" — try the next source.
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			throw err;
		}
		let corruptLines = 0;
		for (const line of raw.split("\n")) {
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				corruptLines += 1;
				continue;
			}
			if (
				!parsed ||
				typeof parsed !== "object" ||
				Array.isArray(parsed) ||
				typeof (parsed as { ts?: unknown }).ts !== "number" ||
				!Number.isFinite((parsed as { ts: number }).ts)
			) {
				corruptLines += 1;
				continue;
			}
			const row = parsed as LedgerEntry;
			if (row.ts < cutoffStart || row.ts >= cutoffEnd) continue;
			if (tenant && row.tenant !== tenant) continue;
			total += ledgerRowUsd(row);
		}
		if (corruptLines > 0) {
			console.warn(`[kosha] skipped ${corruptLines} malformed ledger line(s) in ${file}`);
		}
	}
	return Math.max(0, total);
}

/** Strip control characters and bound length on a ledger string field. The
 *  ledger records caller-supplied values (modelId, tenant tag, the original
 *  requested model string), so we sanitize them before writing to disk: each
 *  line stays a single, well-formed JSON record. Without this, a crafted
 *  model id with embedded CR/LF could split one row into two. */
function sanitizeLedgerString(value: string): string {
	return value.replace(/[\r\n\t]/g, "").slice(0, 256);
}

/** Apply sanitizeLedgerString to every string field of the entry. Numeric
 *  fields are pass-through. */
function sanitizeEntry(entry: LedgerEntry): LedgerEntry {
	return {
		ts: entry.ts,
		provider: sanitizeLedgerString(entry.provider),
		modelId: sanitizeLedgerString(entry.modelId),
		requested: sanitizeLedgerString(entry.requested),
		tenant: entry.tenant === null ? null : sanitizeLedgerString(entry.tenant),
		estimatedUsd: entry.estimatedUsd,
		estimatedInputTokens: entry.estimatedInputTokens,
		estimatedOutputTokens: entry.estimatedOutputTokens,
		upstreamStatus: entry.upstreamStatus,
		...(entry.actualUsd !== undefined ? { actualUsd: entry.actualUsd } : {}),
		...(entry.actualInputTokens !== undefined ? { actualInputTokens: entry.actualInputTokens } : {}),
		...(entry.actualOutputTokens !== undefined ? { actualOutputTokens: entry.actualOutputTokens } : {}),
		...(entry.cacheReadTokens !== undefined ? { cacheReadTokens: entry.cacheReadTokens } : {}),
		...(entry.cacheWriteTokens !== undefined ? { cacheWriteTokens: entry.cacheWriteTokens } : {}),
		...(entry.usageSource !== undefined ? { usageSource: entry.usageSource } : {}),
		...(entry.kind !== undefined ? { kind: entry.kind } : {}),
		...(entry.requestId !== undefined ? { requestId: sanitizeLedgerString(entry.requestId) } : {}),
		...(entry.adjustmentUsd !== undefined ? { adjustmentUsd: entry.adjustmentUsd } : {}),
		...(entry.adjustmentInputTokens !== undefined ? { adjustmentInputTokens: entry.adjustmentInputTokens } : {}),
		...(entry.adjustmentOutputTokens !== undefined ? { adjustmentOutputTokens: entry.adjustmentOutputTokens } : {}),
	};
}

/** `YYYY-MM` (zero-padded month) for the UTC calendar month containing ts.
 *  UTC matches startOfMonth/startOfNextMonth so the partition a row lands in
 *  is exactly the month the budget cutoffs bracket. */
function monthKeyFromTs(ts: number): string {
	const d = new Date(ts);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Parse a `YYYY-MM` key back to its UTC month-start epoch ms, or null when
 *  the shape is wrong. Used by trim to age partitions out deterministically. */
function monthStartFromKey(key: string): number | null {
	const m = /^(\d{4})-(\d{2})$/.exec(key);
	if (!m) return null;
	const year = Number(m[1]);
	const month = Number(m[2]) - 1; // JS months are 0-indexed
	if (month < 0 || month > 11) return null;
	return Date.UTC(year, month, 1);
}

/** Path of the monthly partition file a given ts belongs in. Partitions are
 *  siblings of the legacy ledger file so they share its directory and perms. */
function partitionPathFor(ledgerPath: string, ts: number): string {
	return join(dirname(ledgerPath), `ledger-${monthKeyFromTs(ts)}.jsonl`);
}

/** Read the retention window from `KOSHA_LEDGER_RETENTION_MONTHS`, falling
 *  back to the default for missing/non-positive/unparseable values. */
function readRetentionMonths(): number {
	const raw = process.env.KOSHA_LEDGER_RETENTION_MONTHS;
	if (!raw) return DEFAULT_RETENTION_MONTHS;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RETENTION_MONTHS;
}

/**
 * Drop monthly partition files older than the retention window. Best-effort:
 * errors are swallowed because retention is housekeeping, not correctness.
 * The legacy `ledgerPath` file itself is never touched — only
 * `ledger-YYYY-MM.jsonl` siblings are eligible. Returns the count of
 * partitions removed (handy for tests / a future `kosha ledger trim`).
 *
 * The window is "current month plus `retentionMonths - 1` prior months", so
 * the default of 12 keeps a rolling year. Exported so the CLI can run an
 * explicit sweep without waiting for an append.
 */
export async function trimLedgerPartitions(
	ledgerPath: string,
	nowMs: number,
	retentionMonths: number = readRetentionMonths(),
): Promise<number> {
	const dir = dirname(ledgerPath);
	const d = new Date(nowMs);
	// First month we keep: current month shifted back (N-1). Date.UTC wraps
	// negative months into prior years correctly (month -5 of 2026 → Aug 2025).
	const cutoffStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (retentionMonths - 1), 1);
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		// No directory yet (ENOENT) or unreadable — nothing to trim.
		return 0;
	}
	let removed = 0;
	for (const name of entries) {
		const m = /^ledger-(\d{4})-(\d{2})\.jsonl$/.exec(name);
		if (!m) continue;
		const start = monthStartFromKey(`${m[1]}-${m[2]}`);
		if (start === null || start >= cutoffStart) continue;
		await unlink(join(dir, name)).catch(() => {
			// raced with another sweeper or permission issue — fine, best-effort
		});
		removed += 1;
	}
	return removed;
}

const TRIM_INTERVAL_MS = 60 * 60 * 1000;
const lastTrimByTarget = new Map<string, number>();

export async function appendLedgerEntry(entry: LedgerEntry, ledgerPath = currentLedgerPath()): Promise<void> {
	await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
	const partPath = partitionPathFor(ledgerPath, entry.ts);
	const line = `${JSON.stringify(sanitizeEntry(entry))}\n`;
	try {
		await appendFile(partPath, line, { encoding: "utf-8", mode: 0o600 });
	} catch (err: unknown) {
		// The ledger is what budgets are enforced against, so a failed write
		// throws: the proxy then refuses budgeted requests instead of letting
		// spend go unrecorded. ENOENT on a fresh install gets one atomic
		// create-and-rename first.
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
		const tmp = `${partPath}.${randomBytes(4).toString("hex")}.tmp`;
		await writeFile(tmp, line, { encoding: "utf-8", mode: 0o600 });
		await rename(tmp, partPath);
	}
	// Opportunistic, best-effort retention sweep at most once per hour per ledger + retention config.
	const now = Date.now();
	const trimKey = `${ledgerPath}:${process.env.KOSHA_LEDGER_RETENTION_MONTHS ?? ""}`;
	const lastTrimAt = lastTrimByTarget.get(trimKey) ?? 0;
	if (now - lastTrimAt >= TRIM_INTERVAL_MS) {
		lastTrimByTarget.set(trimKey, now);
		try {
			await trimLedgerPartitions(ledgerPath, entry.ts);
		} catch {
			// swallowed
		}
	}
}

function startOfMonth(nowMs: number): number {
	const d = new Date(nowMs);
	// Important: pair `getUTCMonth()`/`getUTCFullYear()` with `Date.UTC()`.
	// The numeric `new Date(year, month, …)` constructor interprets its args
	// as LOCAL time, so the previous code drifted by up to ~24h around month
	// boundaries in any non-UTC timezone — breaking budget cutoffs.
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function startOfNextMonth(nowMs: number): number {
	const d = new Date(nowMs);
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
