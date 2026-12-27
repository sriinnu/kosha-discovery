import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	cmdNudge,
	isNudgeSuppressedByEnv,
	maybePrintSupportNudge,
	NUDGE_COOLDOWN_MS,
	NUDGE_MIN_RUNS,
	readNudgeState,
} from "../src/cli-nudge.js";

describe("cli-nudge", () => {
	let dir: string;
	let statePath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kosha-nudge-"));
		statePath = join(dir, "nudge.json");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("suppresses when KOSHA_NO_NUDGE, DO_NOT_TRACK, or CI env vars are set", () => {
		expect(isNudgeSuppressedByEnv({})).toBe(false);
		expect(isNudgeSuppressedByEnv({ KOSHA_NO_NUDGE: "1" })).toBe(true);
		expect(isNudgeSuppressedByEnv({ KOSHA_NO_NUDGE: "true" })).toBe(true);
		expect(isNudgeSuppressedByEnv({ DO_NOT_TRACK: "1" })).toBe(true);
		expect(isNudgeSuppressedByEnv({ CI: "true" })).toBe(true);
		expect(isNudgeSuppressedByEnv({ GITHUB_ACTIONS: "true" })).toBe(true);
		expect(isNudgeSuppressedByEnv({ CI: "false" })).toBe(false);
	});

	it("never prints in non-TTY, JSON, quiet, CI, serve, or config nudge=false", () => {
		const lines: string[] = [];
		const base = { command: "cheapest", flags: {}, isTTY: true, env: {}, statePath, write: (l: string) => lines.push(l) };

		expect(maybePrintSupportNudge({ ...base, isTTY: false })).toBe(false);
		expect(maybePrintSupportNudge({ ...base, flags: { json: true } })).toBe(false);
		expect(maybePrintSupportNudge({ ...base, flags: { quiet: true } })).toBe(false);
		expect(maybePrintSupportNudge({ ...base, flags: { ci: true } })).toBe(false);
		expect(maybePrintSupportNudge({ ...base, command: "serve" })).toBe(false);
		expect(maybePrintSupportNudge({ ...base, command: "nudge" })).toBe(false);
		expect(maybePrintSupportNudge({ ...base, configNudge: false })).toBe(false);
		expect(lines).toHaveLength(0);
	});

	it("waits for NUDGE_MIN_RUNS, prints once, and enforces 30-day cooldown", () => {
		const lines: string[] = [];
		const t0 = 1_800_000_000_000;
		const call = (now: number) =>
			maybePrintSupportNudge({
				command: "offpeak",
				flags: {},
				isTTY: true,
				env: {},
				now,
				statePath,
				write: (l) => lines.push(l),
			});

		for (let i = 1; i < NUDGE_MIN_RUNS; i++) {
			expect(call(t0 + i)).toBe(false);
		}
		expect(call(t0 + 10)).toBe(true);
		expect(lines.join("\n")).toContain("github.com/sriinnu/kosha-discovery");
		expect(lines.join("\n")).toContain("kosha nudge off");

		// Immediately after, and 29 days later: silent
		expect(call(t0 + 20)).toBe(false);
		expect(call(t0 + NUDGE_COOLDOWN_MS - 1_000)).toBe(false);

		// At 30 days: prints again
		expect(call(t0 + 10 + NUDGE_COOLDOWN_MS)).toBe(true);
	});

	it("permanently disables via cmdNudge('off') and re-enables via cmdNudge('on')", () => {
		cmdNudge("off", {}, { statePath, env: {} });
		expect(readNudgeState(statePath).disabled).toBe(true);

		const shown = maybePrintSupportNudge({
			command: "cheapest",
			flags: {},
			isTTY: true,
			env: {},
			now: 2_000_000_000_000,
			statePath,
			write: () => {
				throw new Error("should never print when disabled");
			},
		});
		expect(shown).toBe(false);

		cmdNudge("on", {}, { statePath, env: {} });
		const saved = JSON.parse(readFileSync(statePath, "utf8")) as { disabled?: boolean };
		expect(saved.disabled).toBeUndefined();
	});
});
