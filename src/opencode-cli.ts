import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizeProviderId } from "./provider-catalog.js";
import { redactSecrets, scanPayload } from "./security.js";

export function parseOpenCodeModels(output: string) {
	const seen = new Set<string>();
	const rows: { providerId: string; modelId: string }[] = [];
	for (const line of output.split(/\r?\n/)) {
		const match = /^([\w.-]{1,100})\/([\w.@~-][\w.@~:+/-]{0,255})$/.exec(line);
		if (!match || scanPayload(line) || redactSecrets(line) !== line) continue;
		const providerId = normalizeProviderId(match[1]) ?? match[1];
		const modelId = match[2];
		const key = `${providerId}/${modelId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		rows.push({ providerId, modelId });
	}
	return rows;
}

/** Explicit inventory only. A CLI listing cannot establish credentials or a trusted upstream. */
export async function listOpenCodeModels() {
	try {
		const { stdout } = await promisify(execFile)("opencode", ["models"], {
			timeout: 15_000,
			maxBuffer: 2 * 1024 * 1024,
			encoding: "utf8",
		});
		return parseOpenCodeModels(stdout);
	} catch {
		throw new Error("Cannot list OpenCode models. Check that 'opencode models' runs on this machine.");
	}
}
