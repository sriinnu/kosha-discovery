/**
 * `kosha doctor` — surface deprecation warnings and provider health at a
 * glance. Pure projection over the registry: it reports what kosha already
 * knows (deprecationDate, replacedBy, breaker state, routing reliability)
 * without making any extra network calls.
 *
 * Pair with `kosha refresh` if you want the freshest deprecation metadata
 * from each provider.
 * @module
 */

import { createRequire } from "node:module";
import { type CatalogReport, describeCatalog } from "./catalog-source.js";
import { degradedHint, truncateReason } from "./cli-commands.js";
import { CYAN, c, DIM, GREEN, RED, YELLOW } from "./cli-format.js";
import { extractOriginProvider, matchableModelId } from "./normalize.js";
import { normalizeProviderId } from "./provider-catalog.js";
import { redactSecrets } from "./security.js";
import type { PricingAnomaly } from "./pricing-anomalies.js";
import type { ModelRegistry } from "./registry.js";
import type { ModelCard } from "./types.js";

const _require = createRequire(import.meta.url);

interface TrustReport {
	package: string;
	version: string;
	license: string;
	mcpName: string | null;
	runtimeDependencies: string[];
	runtimeDependencyCount: number;
	catalogMode: string | null;
	anomalyCount: number;
	telemetry: false;
	releaseIntegrity: {
		signedTags: true;
		trustedPublishing: "github-oidc-stage-only";
		provenance: "slsa-v1";
		sbomAsset: string;
		releaseUrl: string;
		verifyCommands: string[];
	};
}

/** Build a deterministic, zero-network trust report for the installed Kosha package. */
export function buildTrustReport(catalog: CatalogReport, anomalyCount: number): TrustReport {
	const pkg = _require("../package.json") as {
		name: string;
		version: string;
		license?: string;
		mcpName?: string;
		dependencies?: Record<string, string>;
	};
	const deps = Object.keys(pkg.dependencies ?? {}).sort();
	return {
		package: pkg.name,
		version: pkg.version,
		license: pkg.license ?? "unknown",
		mcpName: pkg.mcpName ?? null,
		runtimeDependencies: deps,
		runtimeDependencyCount: deps.length,
		catalogMode: catalog.mode ?? null,
		anomalyCount,
		telemetry: false,
		releaseIntegrity: {
			signedTags: true,
			trustedPublishing: "github-oidc-stage-only",
			provenance: "slsa-v1",
			sbomAsset: `https://github.com/sriinnu/kosha-discovery/releases/download/v${pkg.version}/sbom.cdx.json`,
			releaseUrl: `https://github.com/sriinnu/kosha-discovery/releases/tag/v${pkg.version}`,
			verifyCommands: [
				`npm audit signatures`,
				`npm view ${pkg.name}@${pkg.version} dist.attestations --json`,
				`git tag -v v${pkg.version}`,
			],
		},
	};
}

function renderTrustReport(report: TrustReport): void {
	console.log(c(CYAN, "Trust & supply-chain verification"));
	console.log(`  Package:      ${report.package}@${report.version} (${report.license})`);
	console.log(
		`  Runtime deps: ${report.runtimeDependencyCount} (${report.runtimeDependencies.join(", ") || "none"})`,
	);
	console.log(`  Telemetry:    none (zero analytics)`);
	console.log(`  Catalog mode: ${report.catalogMode ?? "unknown"}`);
	console.log(`  Quarantined:  ${report.anomalyCount} pricing anomaly record(s)`);
	console.log(`  Release:      ${report.releaseIntegrity.releaseUrl}`);
	console.log(`  SBOM:         ${report.releaseIntegrity.sbomAsset}`);
	console.log(c(DIM, "  Verify independently:"));
	for (const cmd of report.releaseIntegrity.verifyCommands) {
		console.log(c(DIM, `    $ ${cmd}`));
	}
}

interface DoctorFlags {
	json?: string | boolean;
	/** Print supply-chain trust & verification report for this installation. */
	"verify-trust"?: string | boolean;
	/** CI gate: exit non-zero when any lifecycle finding trips the gate. */
	ci?: string | boolean;
	/** Long-form alias for {@link DoctorFlags.ci}. */
	"fail-on-warning"?: string | boolean;
	/** Days lookahead for the deprecation window (default 30). */
	"deprecation-window"?: string | boolean;
	/**
	 * Scope to these model IDs or aliases (comma-separated). Every provider
	 * route for each model is checked, and a model no provider lists at all
	 * is itself a finding. Without this, `doctor` reports the whole registry.
	 */
	model?: string | boolean;
}

/** Exit code `doctor` uses to fail a CI run without looking like a crash. */
export const DOCTOR_CI_EXIT_CODE = 2;

/** Default deprecation window in days when `--deprecation-window` is absent. */
export const DOCTOR_DEFAULT_DEPRECATION_WINDOW = 30;

/** A model whose lifecycle metadata signals it needs operator attention. */
interface DeprecationFinding {
	modelId: string;
	provider: string;
	status: string | null;
	deprecationDate: string | null;
	daysUntilSunset: number | null;
	replacedBy: string | null;
}

/** Provider health entry surfaced to the operator. */
/** A provider whose last live listing failed, so its models came from elsewhere. */
interface CredentialFinding {
	providerId: string;
	name: string;
	reason: string;
	source?: "catalog" | "cache";
}

interface HealthFinding {
	providerId: string;
	breakerState: string;
	available: boolean;
	reliabilityScore: number;
	p95LatencyMs: number | null;
	timeoutRate: number;
	/** Calls observed; 0 means kosha has never called this provider. */
	samples: number;
}

export async function cmdDoctor(registry: ModelRegistry, flags: Record<string, string | boolean>): Promise<void> {
	const f: DoctorFlags = flags;

	// Hydrate from the disk cache without refetching from provider APIs:
	// `doctor` is observational, never a write.
	try {
		await registry.discover();
	} catch {
		// Even if discovery fails, we can still report on whatever the cached
		// registry holds — that's the point of `doctor`.
	}

	const catalog = await describeCatalog();
	if (f["verify-trust"]) {
		const anomalies = await registry.pricingAnomalies();
		const report = buildTrustReport(catalog, anomalies.length);
		if (f.json) {
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		} else {
			renderTrustReport(report);
		}
		return;
	}

	const scope = parseModelScope(f.model);
	const scoped = scope ? resolveScope(registry, scope) : undefined;
	const models = scoped ? scopeModels(registry, scoped) : registry.models();
	const deprecations = scoped
		? [...collectDeprecations(models), ...collectMissing(scoped, models)]
		: collectDeprecations(models);
	// In scoped mode a reseller retiring one of its routes is advisory; the
	// gate is about whether the model itself is going away.
	const gated = scoped ? gatedFindings(deprecations, models) : deprecations;
	const providers = uniqueProviderIds(models);
	const healthFindings = providers
		.map((providerId) => projectHealth(registry, providerId))
		.filter((row): row is HealthFinding => row !== null);

	const credentials = collectCredentialFindings(registry);
	const anomalies = await registry.pricingAnomalies();

	if (f.json) {
		process.stdout.write(
			`${JSON.stringify({ catalog, credentials, deprecations, health: healthFindings, anomalies }, null, 2)}\n`,
		);
	} else {
		renderCatalog(catalog);
		renderCredentials(credentials);
		renderDeprecations(deprecations);
		renderHealth(healthFindings);
		renderAnomalies(anomalies);
	}

	// CI gate: when `--ci` (or its `--fail-on-warning` alias) is set, fail the
	// process if any finding trips the gate. Off by default so `doctor` stays
	// advisory for interactive use. The decision reuses the same deprecation
	// data rendered above — no second source of truth.
	const ciFailures = collectCiFailures(f, gated);
	if (ciFailures.length > 0) {
		const windowDays = parseDeprecationWindow(f["deprecation-window"]);
		console.error(
			c(RED, `kosha doctor: ${ciFailures.length} lifecycle finding(s) fail the --ci gate (window=${windowDays}d).`),
		);
		process.exit(DOCTOR_CI_EXIT_CODE);
	}
}

/** One line on where keyless catalog data comes from, and how old it is. */
function renderCatalog(report: CatalogReport): void {
	if (report.error) {
		console.log(`${c(RED, "Catalog source:")} ${report.mode ?? "invalid"} — ${report.error}`);
		return;
	}
	const detail =
		report.mode === "community"
			? "models.dev + LiteLLM, fetched live"
			: [
					report.file,
					report.fetchedAt ? `built ${report.fetchedAt.slice(0, 10)}, ${report.ageDays}d old` : "build date unknown",
				]
					.filter(Boolean)
					.join(", ");
	const mode = report.mode === "community" ? report.mode : c(GREEN, report.mode ?? "");
	console.log(`${c(CYAN, "Catalog source:")} ${mode} ${c(DIM, `(${detail}; set by ${report.origin})`)}`);
}

/**
 * The subset of deprecation findings that trip the CI gate, or an empty array
 * when CI mode is off (no `--ci` / `--fail-on-warning`) so {@link cmdDoctor}
 * stays advisory by default.
 */
function collectCiFailures(f: DoctorFlags, findings: DeprecationFinding[]): DeprecationFinding[] {
	if (!ciEnabled(f)) return [];
	const windowDays = parseDeprecationWindow(f["deprecation-window"]);
	return findings.filter((finding) => tripsCiGate(finding, windowDays));
}

/** `--ci` and `--fail-on-warning` are aliases; either form opts into CI mode. */
function ciEnabled(f: DoctorFlags): boolean {
	return Boolean(f.ci ?? f["fail-on-warning"]);
}

/**
 * A finding trips the gate when the model is already deprecated/retired, or
 * when its sunset falls inside the configured window. A far-future sunset on
 * an otherwise healthy model stays advisory.
 */
function tripsCiGate(finding: DeprecationFinding, windowDays: number): boolean {
	if (finding.status === "deprecated" || finding.status === "retired" || finding.status === "missing") return true;
	if (finding.daysUntilSunset !== null && finding.daysUntilSunset <= windowDays) return true;
	return false;
}

/**
 * Parse `--deprecation-window <days>`. Falls back to the default on a missing
 * or malformed value (bare flag, non-numeric, negative) so `doctor` never
 * crashes inside a CI run over a bad argument.
 */
function parseDeprecationWindow(raw: string | boolean | undefined): number {
	if (raw === undefined || raw === true || raw === false) {
		return DOCTOR_DEFAULT_DEPRECATION_WINDOW;
	}
	const parsed = Number.parseInt(String(raw), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return DOCTOR_DEFAULT_DEPRECATION_WINDOW;
	return parsed;
}

/** One requested model, as typed and as the registry resolves it. */
interface ScopedModel {
	requested: string;
	resolved: string;
}

/** `--model a,b` → the trimmed, de-duplicated list; `undefined` when unset. */
function parseModelScope(raw: string | boolean | undefined): string[] | undefined {
	if (typeof raw !== "string") return undefined;
	const ids = Array.from(
		new Set(
			raw
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean),
		),
	);
	return ids.length > 0 ? ids : undefined;
}

/**
 * Every provider route for each requested model. Aliases resolve first, then
 * routes match on the loose cross-provider form, so `--model opus` covers
 * `claude-opus-5-5` at Anthropic, `anthropic/claude-opus-5.5` at OpenRouter
 * and `us.anthropic.claude-opus-5-5` at Bedrock alike.
 */
function scopeModels(registry: ModelRegistry, scoped: ScopedModel[]): ModelCard[] {
	const seen = new Set<ModelCard>();
	for (const { resolved } of scoped) {
		for (const route of registry.modelRoutes(resolved)) seen.add(route);
	}
	return Array.from(seen);
}

function resolveScope(registry: ModelRegistry, scope: string[]): ScopedModel[] {
	return scope.map((requested) => ({ requested, resolved: registry.resolve(requested) }));
}

/**
 * A requested model that no provider lists is the strongest lifecycle signal
 * there is — it has gone past deprecated — so it is reported as `missing`
 * and trips the CI gate.
 */
function collectMissing(scoped: ScopedModel[], models: ModelCard[]): DeprecationFinding[] {
	const present = new Set(models.map((model) => matchableModelId(model.id).toLowerCase()));
	return scoped
		.filter(({ resolved }) => !present.has(matchableModelId(resolved).toLowerCase()))
		.map(({ requested, resolved }) => ({
			modelId: requested === resolved ? requested : `${requested} (${resolved})`,
			provider: "-",
			status: "missing",
			deprecationDate: null,
			daysUntilSunset: null,
			replacedBy: null,
		}));
}

/**
 * The findings that may fail a scoped run: a model listed nowhere, a finding
 * on the model's direct route (served by its own creator), or a model whose
 * every route has a finding. A reseller sunsetting one regional copy while the
 * origin still serves the model is reported but does not fail the build.
 */
function gatedFindings(findings: DeprecationFinding[], models: ModelCard[]): DeprecationFinding[] {
	const family = (id: string): string => matchableModelId(id).toLowerCase();
	const routesByFamily = new Map<string, ModelCard[]>();
	for (const model of models) {
		const key = family(model.id);
		routesByFamily.set(key, [...(routesByFamily.get(key) ?? []), model]);
	}
	const isDirect = (model: ModelCard): boolean => {
		const origin = model.originProvider ?? extractOriginProvider(model.id) ?? model.provider;
		return (normalizeProviderId(model.provider) ?? model.provider) === (normalizeProviderId(origin) ?? origin);
	};
	const flagged = new Set(findings.map((finding) => `${finding.provider}\u0000${finding.modelId}`));

	return findings.filter((finding) => {
		if (finding.status === "missing") return true;
		const routes = routesByFamily.get(family(finding.modelId)) ?? [];
		const route = routes.find((model) => model.provider === finding.provider && model.id === finding.modelId);
		if (!route) return true;
		if (isDirect(route)) return true;
		return routes.every((model) => flagged.has(`${model.provider}\u0000${model.id}`));
	});
}

function collectDeprecations(models: ModelCard[]): DeprecationFinding[] {
	const today = todayMs();
	const findings: DeprecationFinding[] = [];
	for (const model of models) {
		const status = model.status ?? null;
		const deprecationDate = model.deprecationDate ?? null;
		const replacedBy = model.replacedBy ?? null;

		if (!status && !deprecationDate && !replacedBy) continue;
		if (status !== "deprecated" && status !== "retired" && !deprecationDate) continue;

		findings.push({
			modelId: model.id,
			provider: model.provider,
			status,
			deprecationDate,
			daysUntilSunset: deprecationDate ? daysBetween(today, deprecationDate) : null,
			replacedBy,
		});
	}
	findings.sort((a, b) => {
		// Soonest sunset first; retired models bubble to the top.
		const aKey = a.daysUntilSunset ?? Number.POSITIVE_INFINITY;
		const bKey = b.daysUntilSunset ?? Number.POSITIVE_INFINITY;
		if (aKey !== bKey) return aKey - bKey;
		return a.modelId.localeCompare(b.modelId);
	});
	return findings;
}

function uniqueProviderIds(models: ModelCard[]): string[] {
	return Array.from(new Set(models.map((m) => m.provider))).sort();
}

function projectHealth(registry: ModelRegistry, providerId: string): HealthFinding | null {
	try {
		const h = registry.providerRouteHealth(providerId);
		return {
			providerId: h.providerId,
			breakerState: h.breakerState,
			available: h.available,
			reliabilityScore: h.reliabilityScore,
			p95LatencyMs: h.p95LatencyMs,
			timeoutRate: h.timeoutRate,
			samples: h.samples,
		};
	} catch {
		return null;
	}
}

/**
 * Providers the last discovery listed without a working live call. Read from
 * the cached providers, so `doctor` reports it without calling anyone.
 */
function collectCredentialFindings(registry: ModelRegistry): CredentialFinding[] {
	return registry
		.providers_list()
		.filter((p) => typeof p.degradedReason === "string" && p.degradedReason.length > 0)
		.map((p) => ({ providerId: p.id, name: p.name, reason: p.degradedReason as string, source: p.degradedSource }))
		.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

function renderCredentials(findings: CredentialFinding[]): void {
	process.stdout.write(`${c(CYAN, "Credentials")}\n`);
	if (findings.length === 0) {
		process.stdout.write(c(DIM, "  Every provider with a key answered its live call.\n\n"));
		return;
	}
	for (const f of findings) {
		process.stdout.write(`  ${c(YELLOW, degradedHint(f.reason, f.source))}  ${f.providerId}\n`);
		process.stdout.write(`${c(DIM, `      ${truncateReason(redactSecrets(f.reason))}`)}\n`);
	}
	process.stdout.write("\n");
}

/** Lifecycle rows shown before `doctor` summarises the rest. */
const LIFECYCLE_ROWS_SHOWN = 25;

function lifecycleTag(f: DeprecationFinding): { tag: string; rank: number; kind: string } {
	const days = f.daysUntilSunset;
	if (f.status === "missing") return { tag: c(RED, "missing"), rank: 0, kind: "missing" };
	if (days !== null && days < 0) return { tag: c(RED, `sunset ${-days}d ago`), rank: 1, kind: "past sunset" };
	if (f.status === "retired") return { tag: c(RED, "retired"), rank: 2, kind: "retired" };
	if (days !== null && days <= 14) return { tag: c(RED, `sunsets in ${days}d`), rank: 3, kind: "sunsetting" };
	if (days !== null && days <= 60) return { tag: c(YELLOW, `sunsets in ${days}d`), rank: 4, kind: "sunsetting" };
	if (f.status === "deprecated") return { tag: c(YELLOW, "deprecated"), rank: 5, kind: "deprecated" };
	if (days !== null) return { tag: c(DIM, `sunsets in ${days}d`), rank: 6, kind: "sunsetting" };
	return { tag: c(DIM, f.status ?? "unknown"), rank: 7, kind: f.status ?? "unknown" };
}

function renderDeprecations(findings: DeprecationFinding[]): void {
	process.stdout.write(`${c(CYAN, "Model lifecycle")}\n`);
	if (findings.length === 0) {
		process.stdout.write(c(DIM, "  No deprecation signals from any provider catalogue.\n\n"));
		return;
	}
	// Most urgent first, stable within a rank; a full catalog has hundreds of
	// rows, so show the top ones and count the rest.
	const rows = findings
		.map((f, i) => ({ f, i, ...lifecycleTag(f) }))
		.sort((a, b) => a.rank - b.rank || (a.f.daysUntilSunset ?? 0) - (b.f.daysUntilSunset ?? 0) || a.i - b.i);
	const counts = new Map<string, number>();
	for (const row of rows) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
	process.stdout.write(c(DIM, `  ${[...counts].map(([kind, n]) => `${n} ${kind}`).join(", ")}\n`));
	for (const { f, tag } of rows.slice(0, LIFECYCLE_ROWS_SHOWN)) {
		const replacement = f.replacedBy ? c(DIM, ` -> ${f.replacedBy}`) : "";
		process.stdout.write(`  ${tag}  ${f.provider}/${f.modelId}${replacement}\n`);
	}
	if (rows.length > LIFECYCLE_ROWS_SHOWN) {
		process.stdout.write(
			c(DIM, `  …and ${rows.length - LIFECYCLE_ROWS_SHOWN} more; \`kosha doctor --json\` lists every one.\n`),
		);
	}
	process.stdout.write("\n");
}

function renderHealth(findings: HealthFinding[]): void {
	process.stdout.write(`${c(CYAN, "Provider health")}\n`);
	if (findings.length === 0) {
		process.stdout.write(c(DIM, "  No providers in the registry yet — run `kosha discover`.\n"));
		return;
	}
	// A provider kosha has never called has no health to report; "ok, 100%"
	// would be a claim with no data behind it.
	const unused = findings.filter((h) => h.samples === 0 && h.available);
	for (const h of findings) {
		if (h.samples === 0 && h.available) continue;
		const tag = h.available ? (h.reliabilityScore >= 0.95 ? c(GREEN, "ok") : c(YELLOW, "degraded")) : c(RED, "open");
		const p95 = h.p95LatencyMs !== null ? `${h.p95LatencyMs}ms` : "no samples";
		const reliability = (h.reliabilityScore * 100).toFixed(0);
		process.stdout.write(
			`  ${tag}  ${h.providerId.padEnd(14)} ${c(DIM, `reliability=${reliability}%`)}  ${c(DIM, `p95=${p95}`)}\n`,
		);
	}
	if (unused.length > 0) {
		process.stdout.write(c(DIM, `  no calls yet (${unused.length}): ${unused.map((h) => h.providerId).join(", ")}\n`));
	}
	process.stdout.write("\n");
}

function renderAnomalies(anomalies: PricingAnomaly[]): void {
	process.stdout.write(`${c(CYAN, "Pricing anomalies")}\n`);
	if (anomalies.length === 0) {
		process.stdout.write(c(DIM, "  No >25% unexpected rate shifts recorded.\n"));
		return;
	}
	const recent = anomalies.slice(-10).reverse();
	for (const a of recent) {
		const sign = a.deltaPct >= 0 ? "+" : "";
		const pct = `${sign}${(a.deltaPct * 100).toFixed(0)}%`;
		const tag = Math.abs(a.deltaPct) >= 0.5 ? c(RED, pct) : c(YELLOW, pct);
		process.stdout.write(`  ${tag}  ${a.key} (${a.side}.${a.field}: ${a.previous} -> ${a.current})\n`);
	}
}

/**
 * Whole days from `nowMs` to `isoDate`, counted on the UTC calendar.
 * Sunset dates are UTC days (`Date.parse("2026-11-14")` is UTC midnight), so
 * "today" must be too: local midnight put machines west of UTC a day short,
 * which moved the `--ci` gate edge.
 */
export function daysBetween(nowMs: number, isoDate: string): number | null {
	const date = Date.parse(isoDate);
	if (!Number.isFinite(date)) return null;
	const now = new Date(nowMs);
	const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	return Math.floor((date - todayUtc) / 86_400_000);
}

function todayMs(): number {
	return Date.now();
}
