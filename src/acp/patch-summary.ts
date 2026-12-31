import type { FallbackFailure, LayoutStep, PatchFailureStage, PatchOutcome, PatchReport, PatchSnapshot } from "./patch-report.js";

const features: Record<LayoutStep, string> = {
	"executable header": "The agy file header is unsupported.",
	"executable image": "The agy executable layout is unsupported.",
	"customization-budget": "The tool declaration budget patch is incompatible.",
	"context-unlock": "The context window patch is incompatible.",
	"full-mcp-output": "The full MCP tool output patch is incompatible.",
};

const fallbackFailures: Record<FallbackFailure, string> = {
	missing: "No verified fallback is available for this installation and settings.",
	"same-build": "The last verified build is the same as the installed build.",
	"invalid-cache": "Realagy could not verify the cached fallback.",
	"start-failed": "The fallback also failed to start.",
	"sign-in": "The fallback needs you to sign in.",
};

const startup = { installed: "installed build ready", fallback: "fallback started", failed: "failed" };
const retry = "Realagy retries the installed CLI at the next backend start.";

function builds({ report, outcome }: PatchSnapshot, showIds: boolean) {
	const installed = outcome?.kind === "installed" ? outcome.version ?? report.installedVersion : report.installedVersion;
	const fallback = outcome?.kind === "installed" ? undefined : outcome;
	function label(version?: string, hash?: string) {
		const id = hash && /^[a-f0-9]{64}$/i.test(hash) ? hash.slice(0, 12) : undefined;
		if (!version || !/^[a-z0-9._+-]{1,32}$/i.test(version)) return id ? `agy build ${id} (version unknown)` : "agy (version unknown)";
		return id && (showIds || installed === fallback?.version) ? `agy ${version} (${id})` : `agy ${version}`;
	}
	return {
		installed: label(installed, report.sourceSha256),
		fallback: label(fallback?.version, fallback?.stableSourceSha256),
	};
}

export function startedBuild(snapshot?: PatchSnapshot): string | undefined {
	if (!snapshot?.outcome || snapshot.outcome.kind === "failed") return undefined;
	const build = builds(snapshot, false);
	return snapshot.outcome.kind === "fallback" ? `fallback ${build.fallback}` : `installed ${build.installed}`;
}

function cause(stage: PatchFailureStage, { failedCheck, failedStep }: PatchReport): string {
	if (stage === "initialize") return "Patches ready. The ACP startup handshake failed.";
	switch (failedCheck) {
		case "checkpoint.shouldCheckpoint":
		case "stepcompactor.CompactIfNeeded": return "The auto-compaction patch is incompatible.";
		case "input-legacy":
		case "input-serializer": return "The input length patch is incompatible.";
		case "output-decorator": return "The MCP output preview patch is incompatible.";
		case "mcp-serialization":
		case "mcp-legacy":
		case "mcp-serializer": return "The MCP output serialization patch is incompatible.";
	}
	return failedStep ? features[failedStep] : "The patch does not match this build.";
}

function action(outcome: PatchOutcome, report: PatchReport): string {
	if (outcome.kind !== "failed") return retry;
	if (outcome.failure === "sign-in") return "Run agy acp --login in a terminal, then run /realagy setup.";
	if (outcome.stage === "initialize") return "Set AGY_BIN to an ACP-compatible agy, then run /realagy setup.";
	const fix = "Update Realagy or set AGY_BIN to a compatible agy build.";
	if (outcome.failure === "missing" && (report.failedStep === "context-unlock" || report.failedStep === "full-mcp-output")) {
		return `${fix}\nIf you changed patch settings, restore them in /realagy settings.`;
	}
	return fix;
}

export function formatPatchNotice(snapshot: PatchSnapshot): string {
	const { outcome } = snapshot;
	if (!outcome) return "";
	const build = builds(snapshot, false);
	if (outcome.kind === "installed") return `Antigravity: installed ${build.installed} started.\nNo fallback needed.`;

	const lines = [outcome.kind === "fallback"
		? `Antigravity: using fallback ${build.fallback}.`
		: "Antigravity: Realagy could not start agy."];
	const installed = `Installed ${build.installed}:`;
	const reason = cause(outcome.stage, snapshot.report);
	const summary = `${installed} ${reason}`;
	lines.push(summary.length <= 72 ? summary : `${installed}\n${reason}`);
	if (outcome.kind === "fallback") {
		lines.push("You can continue with the same patch settings. No action needed.");
	} else {
		lines.push(fallbackFailures[outcome.failure]);
		if (outcome.failure !== "missing" && outcome.failure !== "same-build") lines.push(`Fallback: ${build.fallback}`);
	}
	const check = snapshot.report.failedCheck;
	return [...lines, action(outcome, snapshot.report), `${check ? `Failed check: ${check}  ` : ""}Details: /realagy patches`].join("\n");
}

export function formatPatchDetails(snapshot?: PatchSnapshot): string {
	if (!snapshot) return "No patch report yet. Realagy checks agy on the first Antigravity request.\nViewing this report does not start agy.";
	const { report, outcome } = snapshot;
	const build = builds(snapshot, true);
	const status = outcome ? startup[outcome.kind] : "no startup result recorded";
	const stage = outcome && outcome.kind !== "installed" ? outcome.stage : undefined;
	const lines = [`Last startup: ${status}.`, `Installed: ${build.installed}`];
	if (outcome && outcome.kind !== "installed") {
		if (outcome.kind === "fallback") lines.push(`Fallback: ${build.fallback}`, "The fallback uses the same patch settings. You can continue.");
		else {
			lines.push(fallbackFailures[outcome.failure]);
			if (outcome.version || outcome.stableSourceSha256) lines.push(`Last verified build: ${build.fallback}`);
		}
	}
	if (stage || report.failedStep) lines.push(cause(stage ?? "patch", report));
	const failed = report.failedCheck ?? report.failedStep;
	if (failed) lines.push(`Failed check: ${failed}`);
	if (outcome && outcome.kind !== "installed") lines.push(action(outcome, report));
	lines.push("", "Patch checks for the installed build:");
	for (const [name, status] of Object.entries(report.modules)) {
		lines.push(`${name}: ${status === "not-checked" ? "not checked" : status}`);
	}
	return lines.join("\n");
}
