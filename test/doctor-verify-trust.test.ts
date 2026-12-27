import { describe, expect, it } from "vitest";
import { buildTrustReport } from "../src/cli-cmd-doctor.js";

describe("doctor --verify-trust", () => {
	it("reports exact runtime dependency list, zero telemetry, SBOM URL, and verification commands", () => {
		const report = buildTrustReport({ mode: "community", origin: "default" }, 3);
		expect(report.package).toBe("@sriinnu/kosha-discovery");
		expect(report.runtimeDependencies).toEqual(["@hono/node-server", "hono"]);
		expect(report.runtimeDependencyCount).toBe(2);
		expect(report.telemetry).toBe(false);
		expect(report.catalogMode).toBe("community");
		expect(report.anomalyCount).toBe(3);
		expect(report.releaseIntegrity.sbomAsset).toContain(`v${report.version}/sbom.cdx.json`);
		expect(report.releaseIntegrity.verifyCommands).toContain("npm audit signatures");
	});
});
