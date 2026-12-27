#!/usr/bin/env node
/**
 * Generate a deterministic CycloneDX 1.5 SBOM (zero external dependencies)
 * for @sriinnu/kosha-discovery and its exact locked runtime dependencies.
 *
 * Usage: node scripts/generate-sbom.mjs [output-path]
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const outPath = resolve(process.argv[2] ?? "sbom.cdx.json");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = readFileSync("pnpm-lock.yaml", "utf8");

function readLockedVersion(name) {
	// Match pnpm-lock.yaml v9 importers['.'].dependencies entry
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`^\\s+(?:'${escaped}'|"${escaped}"|${escaped}):\\s*\\n\\s+specifier:[^\\n]+\\n\\s+version:\\s*([^\\s(]+)`, "m");
	const match = re.exec(lock);
	if (match?.[1]) return match[1].trim();
	// Fallback to package.json range stripped of ^/~
	const raw = pkg.dependencies?.[name];
	return raw ? String(raw).replace(/^[\^~>=<]+/, "") : "0.0.0";
}

function purlFor(name, version) {
	if (name.startsWith("@")) {
		const [scope, pkgName] = name.split("/");
		return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(pkgName)}@${version}`;
	}
	return `pkg:npm/${encodeURIComponent(name)}@${version}`;
}

const rootPurl = purlFor(pkg.name, pkg.version);
const depNames = Object.keys(pkg.dependencies ?? {}).sort();

const components = depNames.map((name) => {
	const version = readLockedVersion(name);
	const purl = purlFor(name, version);
	return {
		type: "library",
		"bom-ref": purl,
		name,
		version,
		purl,
		scope: "required",
	};
});

const sbom = {
	bomFormat: "CycloneDX",
	specVersion: "1.5",
	version: 1,
	metadata: {
		tools: [
			{
				vendor: "sriinnu",
				name: "kosha-generate-sbom",
				version: pkg.version,
			},
		],
		component: {
			type: "library",
			"bom-ref": rootPurl,
			name: pkg.name,
			version: pkg.version,
			purl: rootPurl,
			licenses: pkg.license ? [{ license: { id: pkg.license } }] : [],
			externalReferences: [
				{
					type: "vcs",
					url: "https://github.com/sriinnu/kosha-discovery",
				},
			],
		},
	},
	components,
	dependencies: [
		{
			ref: rootPurl,
			dependsOn: components.map((c) => c["bom-ref"]),
		},
		...components.map((c) => ({ ref: c["bom-ref"], dependsOn: [] })),
	],
};

writeFileSync(outPath, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");
console.log(`Generated CycloneDX 1.5 SBOM: ${outPath} (${components.length} runtime components)`);
