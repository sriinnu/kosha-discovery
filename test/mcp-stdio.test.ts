/**
 * kosha-mcp over real stdio: entry-point detection, newline-delimited
 * JSON-RPC, and answering before exiting on stdin EOF. Uses the compiled
 * dist/ (built by `pnpm run check` ahead of the test step); skipped when it
 * is absent so `vitest` alone still passes.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";

const entry = new URL("../dist/mcp-server.js", import.meta.url).pathname;

async function exchange(messages: object[], slowReader = false) {
	const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
	const closed = once(child, "close");
	let stderr = "";
	child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdin.end(`${messages.map((message) => JSON.stringify(message)).join("\n")}\n`);
	let stdout = "";
	for await (const chunk of child.stdout.setEncoding("utf-8")) {
		if (slowReader && !stdout) await delay(100);
		stdout += chunk;
	}
	const [code] = await closed;
	expect(code).toBe(0);
	expect(stderr).toBe("");
	expect(stdout.endsWith("\n")).toBe(true);
	return stdout
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
}

describe.skipIf(!existsSync(entry))("kosha-mcp stdio", () => {
	it("answers initialize, ping and tools/list from a piped one-shot client, then exits 0", async () => {
		const lines = await exchange([
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			{ jsonrpc: "2.0", id: 2, method: "ping" },
			{ jsonrpc: "2.0", id: 3, method: "tools/list" },
		]);
		expect(lines.map((l) => l.id)).toEqual([1, 2, 3]);
		expect((lines[0].result.serverInfo as { name: string }).name).toBe("kosha");
		expect(lines[1].result).toEqual({});
		expect((lines[2].result.tools as unknown[]).length).toBeGreaterThan(5);
	}, 20_000);

	it("drains every large reply after EOF even when the client reads slowly", async () => {
		const requests = Array.from({ length: 64 }, (_, id) => ({ jsonrpc: "2.0", id, method: "tools/list" }));
		const replies = await exchange(requests, true);
		expect(replies.map((reply) => reply.id)).toEqual(requests.map((request) => request.id));
		for (const { result } of replies) expect((result.tools as unknown[]).length).toBeGreaterThan(5);
	}, 20_000);
});
