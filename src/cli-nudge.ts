/**
 * cli-nudge.ts — Polite, strictly opt-out community support reminder for interactive CLI runs.
 *
 * Rules:
 * - Never prints in non-TTY, CI, `--json`, `--quiet`, `--raw`, `--ci`, or long-running commands (`serve`).
 * - Never prints when `KOSHA_NO_NUDGE=1`, `DO_NOT_TRACK=1`, or `~/.kosharc.json` has `"nudge": false`.
 * - Waits until at least 5 interactive runs, then prints at most once every 30 days on `stderr`.
 * - Permanently silenced with `kosha nudge off` (writes `disabled: true` to `~/.kosha/nudge.json`).
 *
 * @module cli-nudge
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { c, DIM } from "./cli-format.js";

/** Minimum interactive runs before the reminder may appear once. */
export const NUDGE_MIN_RUNS = 5;

/** Minimum delay between reminders (30 days). */
export const NUDGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

/** Commands that never emit a reminder. */
export const SUPPRESSED_COMMANDS = new Set(["serve", "mcp", "kosha-mcp", "help", "version", "nudge", "registry"]);

const CI_ENV_VARS = ["CI", "GITHUB_ACTIONS", "BUILDKITE", "CIRCLECI", "GITLAB_CI", "TF_BUILD", "JENKINS_URL"] as const;

export interface NudgeState {
	runs: number;
	lastShownAt?: number;
	disabled?: boolean;
}

export interface MaybeNudgeOptions {
	command: string;
	flags: Record<string, string | boolean>;
	configNudge?: boolean;
	isTTY?: boolean;
	env?: NodeJS.ProcessEnv;
	now?: number;
	statePath?: string;
	write?: (line: string) => void;
}

/** Default path for the local nudge state file. */
export function defaultNudgeStatePath(): string {
	return join(homedir(), ".kosha", "nudge.json");
}

function isTruthyFlag(value: string | undefined): boolean {
	if (!value) return false;
	const lower = value.trim().toLowerCase();
	return lower === "1" || lower === "true" || lower === "yes";
}

/** True when environment variables ask Kosha to stay quiet (opt-out or CI). */
export function isNudgeSuppressedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	if (isTruthyFlag(env.KOSHA_NO_NUDGE) || isTruthyFlag(env.DO_NOT_TRACK)) return true;
	for (const key of CI_ENV_VARS) {
		const raw = env[key];
		if (raw && raw !== "0" && raw.toLowerCase() !== "false") return true;
	}
	return false;
}

/** Read nudge state safely; returns a fresh state if missing or malformed. */
export function readNudgeState(statePath = defaultNudgeStatePath()): NudgeState {
	try {
		const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<NudgeState>;
		return {
			runs: typeof parsed.runs === "number" && Number.isFinite(parsed.runs) && parsed.runs >= 0 ? parsed.runs : 0,
			...(typeof parsed.lastShownAt === "number" && Number.isFinite(parsed.lastShownAt)
				? { lastShownAt: parsed.lastShownAt }
				: {}),
			...(parsed.disabled === true ? { disabled: true } : {}),
		};
	} catch {
		return { runs: 0 };
	}
}

/** Write nudge state atomically best-effort (never fails a CLI command on read-only filesystems). */
export function writeNudgeState(state: NudgeState, statePath = defaultNudgeStatePath()): boolean {
	const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
		renameSync(tmpPath, statePath);
		return true;
	} catch {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failure when the temp file was never created.
		}
		return false;
	}
}

/**
 * Optionally print a polite, two-line community support note to `stderr`
 * after a successful interactive command. Returns `true` when printed.
 */
export function maybePrintSupportNudge(opts: MaybeNudgeOptions): boolean {
	const env = opts.env ?? process.env;
	if (isNudgeSuppressedByEnv(env)) return false;
	if (opts.configNudge === false) return false;
	if (SUPPRESSED_COMMANDS.has(opts.command)) return false;
	if (opts.flags.json || opts.flags.quiet || opts.flags.raw || opts.flags.ci || opts.flags["fail-on-warning"]) {
		return false;
	}
	const isTTY = opts.isTTY ?? (Boolean(process.stdout.isTTY) && Boolean(process.stderr.isTTY));
	if (!isTTY) return false;

	const statePath = opts.statePath ?? defaultNudgeStatePath();
	const state = readNudgeState(statePath);
	if (state.disabled) return false;

	const now = opts.now ?? Date.now();
	const next: NudgeState = { ...state, runs: state.runs + 1 };
	const due =
		next.runs >= NUDGE_MIN_RUNS &&
		(next.lastShownAt === undefined || now - next.lastShownAt >= NUDGE_COOLDOWN_MS);

	if (!due) {
		writeNudgeState(next, statePath);
		return false;
	}

	next.lastShownAt = now;
	writeNudgeState(next, statePath);

	const write = opts.write ?? ((line: string) => console.error(line));
	write("");
	write(c(DIM, "Enjoying kosha? Star, fork, or sponsor: https://github.com/sriinnu/kosha-discovery"));
	write(c(DIM, "Hide forever: kosha nudge off  (or KOSHA_NO_NUDGE=1)"));
	return true;
}

/** Handle `kosha nudge off | on | status`. */
export function cmdNudge(
	action: string | undefined,
	flags: Record<string, string | boolean>,
	options?: { statePath?: string; configNudge?: boolean; env?: NodeJS.ProcessEnv },
): void {
	const statePath = options?.statePath ?? defaultNudgeStatePath();
	const normalized = (action ?? "status").toLowerCase();

	if (normalized === "off" || normalized === "disable") {
		const prev = readNudgeState(statePath);
		const ok = writeNudgeState({ ...prev, disabled: true }, statePath);
		if (flags.json) {
			console.log(JSON.stringify({ enabled: false, disabled: true, persisted: ok, statePath }, null, 2));
			return;
		}
		console.log(
			ok
				? "Nudge disabled permanently. You will never see this reminder again."
				: "Could not write state file; set KOSHA_NO_NUDGE=1 or add \"nudge\": false to ~/.kosharc.json.",
		);
		return;
	}

	if (normalized === "on" || normalized === "enable") {
		const prev = readNudgeState(statePath);
		const { disabled: _removed, ...rest } = prev;
		const ok = writeNudgeState(rest, statePath);
		if (flags.json) {
			console.log(JSON.stringify({ enabled: true, disabled: false, persisted: ok, statePath }, null, 2));
			return;
		}
		console.log(ok ? "Nudge re-enabled (at most once every 30 days after 5 interactive runs)." : "Could not write state file.");
		return;
	}

	const state = readNudgeState(statePath);
	const envSuppressed = isNudgeSuppressedByEnv(options?.env ?? process.env);
	const configDisabled = options?.configNudge === false;
	const enabled = !state.disabled && !envSuppressed && !configDisabled;
	if (flags.json) {
		console.log(
			JSON.stringify(
				{
					enabled,
					disabled: Boolean(state.disabled),
					envSuppressed,
					configDisabled,
					runs: state.runs,
					lastShownAt: state.lastShownAt ? new Date(state.lastShownAt).toISOString() : null,
					statePath,
				},
				null,
				2,
			),
		);
		return;
	}
	console.log(`Nudge: ${enabled ? "enabled (polite, max once every 30 days)" : "disabled"}`);
	if (state.disabled) console.log("Reason: disabled via `kosha nudge off`");
	else if (configDisabled) console.log("Reason: disabled in ~/.kosharc.json (`\"nudge\": false`)");
	else if (envSuppressed) console.log("Reason: suppressed by environment variable (KOSHA_NO_NUDGE / DO_NOT_TRACK / CI)");
	console.log(`Interactive runs tracked: ${state.runs}`);
	if (state.lastShownAt) console.log(`Last shown: ${new Date(state.lastShownAt).toISOString()}`);
}
