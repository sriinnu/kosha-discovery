#!/usr/bin/env node

/**
 * cli.ts — Entry point for the kosha CLI.
 *
 * This module is intentionally minimal: it parses raw `process.argv`,
 * routes to the appropriate command handler in `./cli-commands.js`, and
 * handles top-level errors.
 *
 * TypeScript 5.7+ preserves the shebang comment in compiled output, so
 * the built `.js` file can be executed directly as `./cli.js` on Unix.
 *
 * @module cli
 */

import { cmdDoctor } from "./cli-cmd-doctor.js";
import { cmdNewest } from "./cli-cmd-newest.js";
import { cmdRegistry } from "./cli-cmd-registry.js";
import { cmdSpend } from "./cli-cmd-spend.js";
import {
	cmdCapabilities,
	cmdCapable,
	cmdCheapest,
	cmdDiscover,
	cmdEnrich,
	cmdLatest,
	cmdList,
	cmdModel,
	cmdOffpeak,
	cmdProviders,
	cmdRanked,
	cmdRefresh,
	cmdResolve,
	cmdRoles,
	cmdRoutes,
	cmdSearch,
	cmdServe,
	showHelp,
	showSplash,
	showVersion,
} from "./cli-commands.js";
import { c, DIM, RED } from "./cli-format.js";
import { cmdNudge, maybePrintSupportNudge } from "./cli-nudge.js";
import { isMainModule } from "./entry.js";
import { ModelRegistry } from "./registry.js";

// ---------------------------------------------------------------------------
//  Argument parsing
// ---------------------------------------------------------------------------

/**
 * The result of parsing raw CLI arguments.
 *
 * `positional` holds bare tokens (sub-command name, query strings, etc.)
 * while `flags` holds `--key` / `--key value` pairs.
 */
interface ParsedArgs {
	/** Non-flag tokens in the order they appeared (e.g. `["search", "gpt"]`). */
	positional: string[];
	/** Flag map — boolean for bare flags, string when a value follows. */
	flags: Record<string, string | boolean>;
}

/**
 * Parse a raw argv slice into positional tokens and named flags.
 *
 * Flags are identified by the `--` prefix.  If the token immediately
 * following a flag does **not** start with `--`, it is consumed as the
 * flag's value; otherwise the flag is treated as a boolean `true`.
 *
 * @param argv  The argument array, typically `process.argv.slice(2)`.
 * @returns     A {@link ParsedArgs} object.
 */
const BOOLEAN_FLAGS = new Set([
	"help",
	"version",
	"json",
	"pricing",
	"refresh",
	"force",
	"all",
	"local",
	"remote",
	"free",
	"authenticated",
	"verbose",
	"quiet",
	"no-color",
	"watch",
	"strict",
	"yes",
	"dry-run",
	"cached",
	"live",
	"all-providers",
	"include-deprecated",
	"include-retired",
	"show-all",
	"summary",
	"breakdown",
	"by-model",
	"by-provider",
	"by-tenant",
	"compact",
	"pretty",
	"raw",
	"open",
	"unpriced",
	"active",
	"mine",
	"include-unpriced",
	"ci",
	"fail-on-warning",
	"verify-trust",
	"deprecated",
	"retired",
	"check",
	"no-cache",
	"no-proxy",
	"allow-unauthenticated",
]);

export function parseArgs(argv: string[]): ParsedArgs {
	const positional: string[] = [];
	const flags: Record<string, string | boolean> = {};

	let i = 0;
	let stopFlags = false;
	while (i < argv.length) {
		const arg = argv[i];
		if (!stopFlags && arg === "--") {
			stopFlags = true;
			i += 1;
			continue;
		}
		if (!stopFlags && (arg === "-h" || arg === "-?")) {
			flags.help = true;
			i += 1;
			continue;
		}
		if (!stopFlags && (arg === "-v" || arg === "-V")) {
			flags.version = true;
			i += 1;
			continue;
		}
		if (!stopFlags && arg.startsWith("--")) {
			const body = arg.slice(2);
			const eqIdx = body.indexOf("=");
			if (eqIdx > 0) {
				flags[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
				i += 1;
				continue;
			}
			const key = body;
			const next = argv[i + 1];
			// Boolean flags must never swallow a following subcommand or positional argument.
			if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith("-")) {
				flags[key] = next;
				i += 2;
			} else {
				flags[key] = true;
				i += 1;
			}
		} else {
			positional.push(arg);
			i += 1;
		}
	}

	return { positional, flags };
}

// ---------------------------------------------------------------------------
//  Main entry point
// ---------------------------------------------------------------------------

/**
 * Top-level CLI dispatcher.
 *
 * Parses arguments, checks for global flags (`--help`, `--version`),
 * then routes to the matching command handler.  Commands that need the
 * registry create a shared {@link ModelRegistry} instance.
 */
async function main(): Promise<void> {
	const { positional, flags } = parseArgs(process.argv.slice(2));
	const command = positional[0];

	// Global flags — handled before any command
	if (flags.help || command === "help") {
		showHelp();
		return;
	}

	if (flags.version) {
		showVersion();
		return;
	}

	if (!command) {
		showSplash();
		return;
	}

	if (command === "opencode") {
		const { listOpenCodeModels } = await import("./opencode-cli.js");
		const rows = await listOpenCodeModels();
		console.log(flags.json ? JSON.stringify(rows, null, 2) : rows.map(row => `${row.providerId}/${row.modelId}`).join("\n"));
		return;
	}

	// MCP stdio server does not need the registry pre-loaded or any stdout banner
	if (command === "mcp" || command === "kosha-mcp") {
		const { runStdioServer } = await import("./mcp-server.js");
		runStdioServer();
		return;
	}

	// The serve command does not need the registry pre-loaded
	if (command === "serve") {
		await cmdServe(flags);
		return;
	}

	// All remaining commands operate on a shared registry instance
	const config = await ModelRegistry.loadConfigFile();

	if (command === "nudge") {
		cmdNudge(positional[1], flags, { configNudge: config.nudge });
		return;
	}

	const registry = new ModelRegistry(config);

	switch (command) {
		case "enrich":
			await cmdEnrich(registry, flags);
			break;

		case "discover":
			await cmdDiscover(registry, flags);
			break;

		case "latest":
			await cmdLatest(registry, flags);
			break;

		case "newest":
		case "new":
			await cmdNewest(registry, flags);
			break;

		case "list":
		case "ls":
			await cmdList(registry, flags);
			break;

		case "search":
		case "find":
			await cmdSearch(registry, positional[1] ?? "", flags);
			break;

		case "roles":
			await cmdRoles(registry, flags);
			break;

		case "capabilities":
		case "caps":
			await cmdCapabilities(registry, flags);
			break;

		case "capable":
			await cmdCapable(registry, positional[1] ?? "", flags);
			break;

		case "cheapest":
			await cmdCheapest(registry, flags);
			break;

		case "ranked":
			await cmdRanked(registry, flags);
			break;

		case "offpeak":
			await cmdOffpeak(registry, flags);
			break;

		case "model":
		case "info":
		case "show":
			await cmdModel(registry, positional[1] ?? "", flags);
			break;

		case "providers":
			await cmdProviders(registry, flags);
			break;

		case "routes":
			await cmdRoutes(registry, positional[1] ?? "", flags);
			break;

		case "resolve":
			await cmdResolve(registry, positional[1] ?? "", flags);
			break;

		case "refresh":
		case "update":
			await cmdRefresh(registry, flags);
			break;

		case "doctor":
		case "health":
			await cmdDoctor(registry, flags);
			break;

		case "spend":
		case "usage":
			await cmdSpend(registry, flags);
			break;

		case "registry":
			await cmdRegistry(registry, positional[1], flags, positional[2]);
			break;

		default:
			console.error(c(RED, `Unknown command: "${command}"`));
			console.error(c(DIM, 'Run "kosha --help" for usage information.'));
			process.exit(1);
	}

	maybePrintSupportNudge({
		command,
		flags,
		configNudge: config.nudge,
	});
}

// Kick off and handle unhandled rejections with a clean error message when invoked directly
if (isMainModule(import.meta.url)) {
	main().catch((err) => {
		console.error(c(RED, `Error: ${err.message}`));
		process.exit(1);
	});
}
