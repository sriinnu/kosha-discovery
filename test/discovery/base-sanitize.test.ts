import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseDiscoverer, extractRequestSecrets, sanitizeErrorBody } from "../../src/discovery/base.js";
import type { CredentialResult, ModelCard } from "../../src/types.js";

// Build synthetic opaque credentials from segments so fixture values are never contiguous key literals.
const opaqueBearer = ["op", "qId98", ".", "secRetVal", "765432"].join("");
const opaqueHeaderVal = ["hdr", "Token", "_", "9x8y7z"].join("");
const opaqueQueryVal = ["qry", "Auth", "+", "a.b?c$d(e)"].join("");
const opaqueLongBoundary = ["long", "Edge", "_", "1234567890", "ABCDEF"].join("");

class TestDiscoverer extends BaseDiscoverer {
	readonly providerId = "test-opaque";
	readonly providerName = "TestOpaque";
	readonly baseUrl = "https://example.invalid";

	async discover(_credential: CredentialResult): Promise<ModelCard[]> {
		return [];
	}

	async callFetch(url: string, headers?: Record<string, string>, timeoutMs = 5_000): Promise<unknown> {
		return this.fetchJSON(url, headers, timeoutMs);
	}
}

describe("extractRequestSecrets", () => {
	it("extracts opaque bearer, api-key headers, and URL query secrets sorted longest-first", () => {
		const url = `https://example.invalid/v1/models?key=${encodeURIComponent(opaqueQueryVal)}&page=2&api_key=${opaqueHeaderVal}`;
		const secrets = extractRequestSecrets(url, {
			Authorization: `Bearer ${opaqueBearer}`,
			"x-api-key": opaqueHeaderVal,
			"x-goog-api-key": opaqueQueryVal,
			"user-agent": "kosha-test-agent",
			accept: "application/json",
			"x-short-token": "12345",
		});

		expect(secrets).toContain(`Bearer ${opaqueBearer}`);
		expect(secrets).toContain(opaqueBearer);
		expect(secrets).toContain(opaqueHeaderVal);
		expect(secrets).toContain(opaqueQueryVal);
		expect(secrets).toContain(encodeURIComponent(opaqueQueryVal));
		expect(secrets).not.toContain("kosha-test-agent");
		expect(secrets).not.toContain("application/json");
		expect(secrets).not.toContain("12345");
		for (let i = 1; i < secrets.length; i++) {
			expect(secrets[i - 1].length).toBeGreaterThanOrEqual(secrets[i].length);
		}
	});

	it("handles invalid URLs safely while still extracting header secrets", () => {
		const secrets = extractRequestSecrets("not a valid url", { "api-key": opaqueHeaderVal });
		expect(secrets).toEqual([opaqueHeaderVal]);
	});
});

describe("sanitizeErrorBody", () => {
	it("redacts opaque values, regex metacharacters, and URL-encoded forms", () => {
		const raw = `bad token ${opaqueQueryVal} encoded=${encodeURIComponent(opaqueQueryVal)} hdr=${opaqueHeaderVal}`;
		const result = sanitizeErrorBody(raw, 200, [opaqueQueryVal, opaqueHeaderVal]);
		expect(result).not.toContain(opaqueQueryVal);
		expect(result).not.toContain(encodeURIComponent(opaqueQueryVal));
		expect(result).not.toContain(opaqueHeaderVal);
		expect(result).toBe("bad token [REDACTED] encoded=[REDACTED] hdr=[REDACTED]");
	});

	it("redacts secrets straddling the truncation boundary before slicing", () => {
		const prefix = "a".repeat(194);
		const raw = `${prefix}${opaqueLongBoundary} trailing`;
		const result = sanitizeErrorBody(raw, 200, [opaqueLongBoundary]);
		expect(result).not.toContain(opaqueLongBoundary.slice(0, 6));
		expect(result).toContain("[REDAC");
		expect(result.endsWith("…[truncated]")).toBe(true);
	});
});

describe("BaseDiscoverer.fetchJSON credential redaction", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("redacts echoed opaque Authorization bearer token on HTTP 401", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				new Response(`Invalid bearer ${opaqueBearer}`, { status: 401, statusText: "Unauthorized" }),
			),
		);
		const d = new TestDiscoverer();
		await expect(
			d.callFetch("https://example.invalid/v1/models", { Authorization: `Bearer ${opaqueBearer}` }),
		).rejects.toThrow(/\[REDACTED\]/);
		await expect(
			d.callFetch("https://example.invalid/v1/models", { Authorization: `Bearer ${opaqueBearer}` }),
		).rejects.not.toThrow(opaqueBearer);
	});

	it("redacts echoed opaque x-api-key header on HTTP 403", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				new Response(`Rejected key=${opaqueHeaderVal}`, { status: 403, statusText: "Forbidden" }),
			),
		);
		const d = new TestDiscoverer();
		let message = "";
		try {
			await d.callFetch("https://example.invalid/v1/models", { "x-api-key": opaqueHeaderVal });
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toContain("[REDACTED]");
		expect(message).not.toContain(opaqueHeaderVal);
	});

	it("redacts URL query secret echoed on HTTP 400", async () => {
		const encoded = encodeURIComponent(opaqueQueryVal);
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response(`Unknown key ${encoded}`, { status: 400, statusText: "Bad Request" })),
		);
		const d = new TestDiscoverer();
		let message = "";
		try {
			await d.callFetch(`https://example.invalid/v1/models?key=${encoded}`);
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toContain("[REDACTED]");
		expect(message).not.toContain(encoded);
		expect(message).not.toContain(opaqueQueryVal);
	});

	it("redacts query secrets from ENOTFOUND network error without retrying and preserves code", async () => {
		const encoded = encodeURIComponent(opaqueQueryVal);
		const fetchMock = vi.fn().mockImplementation(async () => {
			const err = new Error(`getaddrinfo ENOTFOUND https://example.invalid/v1/models?key=${encoded}`) as NodeJS.ErrnoException;
			err.code = "ENOTFOUND";
			throw err;
		});
		vi.stubGlobal("fetch", fetchMock);
		const d = new TestDiscoverer();
		let caught: NodeJS.ErrnoException | undefined;
		try {
			await d.callFetch(`https://example.invalid/v1/models?key=${encoded}`);
		} catch (err) {
			caught = err as NodeJS.ErrnoException;
		}
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(caught?.code).toBe("ENOTFOUND");
		expect(caught?.message).toContain("[REDACTED]");
		expect(caught?.message).not.toContain(encoded);
		expect(caught?.message).not.toContain(opaqueQueryVal);
	});
});
