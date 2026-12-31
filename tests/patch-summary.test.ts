import { describe, expect, it } from "vitest";
import { patchReport, type PatchSnapshot } from "../src/acp/patch-report.js";
import { formatPatchDetails, formatPatchNotice } from "../src/acp/patch-summary.js";

const source = "a".repeat(64);
const stable = "b".repeat(64);
const options = { contextUnlock: true, fullMcpOutput: true };
const report = {
	...patchReport(source, options, { step: "context-unlock", check: "stepcompactor.CompactIfNeeded" }),
	installedVersion: "1.6.7",
};
const fallback = { kind: "fallback", stage: "patch", version: "1.6.6", stableSourceSha256: stable } as const;

describe("patch notices and last startup details", () => {
	it("leads with what started and keeps the installed build's diagnostics in the report", () => {
		const snapshot = { report, outcome: fallback };
		expect(formatPatchNotice(snapshot)).toBe([
			"Antigravity: using fallback agy 1.6.6.",
			"Installed agy 1.6.7: The auto-compaction patch is incompatible.",
			"You can continue with the same patch settings. No action needed.",
			"Realagy retries the installed CLI at the next backend start.",
			"Failed check: stepcompactor.CompactIfNeeded  Details: /realagy patches",
		].join("\n"));
		const details = formatPatchDetails(snapshot);
		expect(details).toContain("Last startup: fallback started.");
		expect(details).toContain("Fallback: agy 1.6.6 (bbbbbbbbbbbb)");
		expect(details).toContain("Installed: agy 1.6.7 (aaaaaaaaaaaa)");
		expect(details).toContain("Failed check: stepcompactor.CompactIfNeeded");
		expect(details).toContain("customization-budget: verified\ncontext-unlock: failed\noutput-decorator: not checked\nmcp-serialization: not checked");
		expect(details).not.toMatch(/running|signed in|model access|[ab]{13}/);
	});

	it("never borrows a fallback version for an unknown installed build", () => {
		const snapshot = { report: { ...report, installedVersion: undefined }, outcome: fallback };
		for (const text of [formatPatchNotice(snapshot), formatPatchDetails(snapshot)]) {
			expect(text).toContain("agy build aaaaaaaaaaaa");
			expect(text.match(/1\.6\.6/g)).toHaveLength(1);
		}
	});

	it("distinguishes two builds with the same version and uses only safe short IDs", () => {
		const outcome = { ...fallback, version: "1.6.7" };
		const notice = formatPatchNotice({ report, outcome });
		expect(notice).toContain("using fallback agy 1.6.7 (bbbbbbbbbbbb)");
		expect(notice).toContain("Installed agy 1.6.7 (aaaaaaaaaaaa)");
		expect(notice.split("\n").every(line => line.length <= 76)).toBe(true);
		const unsafe = { ...fallback, version: "/tmp/private\nstderr", stableSourceSha256: "\x1b[31mprivate" };
		for (const render of [formatPatchNotice, formatPatchDetails]) {
			const text = render({ report, outcome: unsafe });
			expect(text).toContain("agy (version unknown)");
			expect(text).not.toMatch(/private|stderr|\x1b/);
		}
		expect(formatPatchNotice({ report, outcome: { ...fallback, version: undefined } })).toContain("fallback agy build bbbbbbbbbbbb (version unknown)");
	});

	it.each([
		["missing", "No verified fallback is available"],
		["same-build", "same as the installed build"],
		["invalid-cache", "could not verify the cached fallback"],
		["start-failed", "fallback also failed to start"],
	] as const)("explains a blocked startup: %s", (failure, reason) => {
		const snapshot: PatchSnapshot = { report, outcome: { kind: "failed", stage: "patch", failure } };
		const notice = formatPatchNotice(snapshot);
		expect(notice).toMatch(/^Antigravity: Realagy could not start agy\./);
		expect(notice).toContain("/realagy patches");
		for (const text of [notice, formatPatchDetails(snapshot)]) {
			expect(text).toContain(reason);
			expect(text).toContain("Update Realagy or set AGY_BIN to a compatible agy build.");
			expect(text).not.toMatch(/continue|deleted|sign.in|setup|ACP/i);
		}
	});

	it("explains a successful fallback after a handshake failure without asking for setup", () => {
		const snapshot: PatchSnapshot = {
			report: patchReport(source, options, "verified"),
			outcome: { ...fallback, stage: "initialize" },
		};
		const notice = formatPatchNotice(snapshot);
		expect(notice).toContain("using fallback agy 1.6.6.");
		expect(notice).toContain("You can continue with the same patch settings.");
		expect(notice).toContain("ACP startup handshake failed");
		expect(notice).not.toMatch(/layout|setup/i);
	});

	it("separates ACP initialization from layout failures and identifies the failed fallback", () => {
		const snapshot: PatchSnapshot = {
			report: patchReport(source, options, "cached"),
			outcome: { ...fallback, kind: "failed", stage: "initialize", failure: "start-failed" },
		};
		for (const text of [formatPatchNotice(snapshot), formatPatchDetails(snapshot)]) {
			expect(text).toContain("ACP startup handshake failed");
			expect(text).toContain("/realagy setup");
			expect(text).not.toMatch(/layout|started|continue/i);
		}
		expect(formatPatchDetails(snapshot)).toContain("Last verified build: agy 1.6.6 (bbbbbbbbbbbb)");
	});

	it.each([
		["customization-budget", "tool declaration budget"],
		["full-mcp-output", "full MCP tool output"],
		["executable header", "agy file header"],
		["executable image", "agy executable"],
	] as const)("explains %s even without a named check", (step, feature) => {
		const snapshot = { report: patchReport(source, options, { step }), outcome: fallback };
		expect(formatPatchNotice(snapshot)).toContain(feature);
		expect(formatPatchDetails(snapshot)).toContain(`Failed check: ${step}`);
	});

	it("uses the startup version for recovery without calling every installed success a recovery", () => {
		const snapshot: PatchSnapshot = {
			report: { ...patchReport(source, options, "verified"), installedVersion: "1.6.7" },
			outcome: { kind: "installed", version: "1.6.8" },
		};
		expect(formatPatchNotice(snapshot)).toMatch(/installed agy 1\.6\.8 started\.\s+No fallback needed\./);
		const details = formatPatchDetails(snapshot);
		expect(details).toContain("Installed: agy 1.6.8 (aaaaaaaaaaaa)");
		expect(details).not.toMatch(/1\.6\.7|fallback|recovered/i);
		expect(formatPatchNotice({ ...snapshot, outcome: { kind: "installed" } })).toContain("installed agy 1.6.7 started");
	});

	it("only recommends sign-in when the fallback explicitly requires it", () => {
		const snapshot: PatchSnapshot = { report, outcome: { ...fallback, kind: "failed", failure: "sign-in" } };
		for (const text of [formatPatchNotice(snapshot), formatPatchDetails(snapshot)]) {
			expect(text).toContain("agy acp --login");
			expect(text).not.toContain("You can continue");
		}
	});

	it("keeps notices readable at 72 columns even when versions are missing or identical", () => {
		for (const version of [undefined, "1.6.7"]) {
			const candidate = { ...report, installedVersion: version };
			const outcome = { ...fallback, version };
			for (const line of formatPatchNotice({ report: candidate, outcome }).split("\n")) {
				expect(line.length, line).toBeLessThanOrEqual(72);
			}
		}
	});

	it("keeps an absent or pending report passive", () => {
		const pending = { report: patchReport(source, { fullMcpOutput: true }, "cached") };
		expect(formatPatchNotice(pending)).toBe("");
		expect(formatPatchDetails()).toContain("No patch report yet");
		expect(formatPatchDetails(pending)).toContain("no startup result recorded");
		expect(formatPatchDetails(pending)).toContain("context-unlock: disabled");
		expect(formatPatchDetails(pending)).toContain("output-decorator: cached");
		for (const text of [formatPatchDetails(), formatPatchDetails(pending)]) {
			expect(text).not.toMatch(/started|fallback|failed|\/realagy|retry|send/i);
		}
	});
});
