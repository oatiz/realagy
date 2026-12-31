import type { PatchCheck } from "./patch-check.js";

export type LayoutStep = "executable header" | "executable image" | "customization-budget" | "context-unlock" | "full-mcp-output";
export type PatchModule = "customization-budget" | "context-unlock" | "output-decorator" | "mcp-serialization";
export type PatchStatus = "verified" | "cached" | "disabled" | "failed" | "not-checked";

export interface PatchReport {
	sourceSha256: string;
	installedVersion?: string;
	modules: Record<PatchModule, PatchStatus>;
	failedStep?: LayoutStep;
	failedCheck?: PatchCheck;
}

export type PatchFailureStage = "patch" | "initialize";
export type FallbackFailure = "missing" | "same-build" | "invalid-cache" | "start-failed" | "sign-in";
export type PatchOutcome =
	| { kind: "installed"; version?: string }
	| { kind: "fallback"; stage: PatchFailureStage; version?: string; stableSourceSha256?: string }
	| { kind: "failed"; stage: PatchFailureStage; failure: FallbackFailure; version?: string; stableSourceSha256?: string };

export interface PatchSnapshot {
	report: PatchReport;
	outcome?: PatchOutcome;
}

export function patchReport(
	sourceSha256: string,
	{ contextUnlock, fullMcpOutput }: { contextUnlock?: boolean; fullMcpOutput: boolean },
	result: "verified" | "cached" | { step: LayoutStep; check?: PatchCheck },
	installedVersion?: string,
): PatchReport {
	const status = typeof result === "string" ? result : "not-checked";
	const modules: PatchReport["modules"] = {
		"customization-budget": status,
		"context-unlock": contextUnlock ? status : "disabled",
		"output-decorator": fullMcpOutput ? status : "disabled",
		"mcp-serialization": fullMcpOutput ? status : "disabled",
	};
	const report: PatchReport = { sourceSha256, modules };
	if (installedVersion) report.installedVersion = installedVersion;
	if (typeof result === "string") return report;

	const { step, check } = result;
	if (step === "customization-budget" || step === "context-unlock") modules[step] = "failed";
	if (step === "context-unlock" || step === "full-mcp-output") modules["customization-budget"] = "verified";
	if (step === "full-mcp-output") {
		if (contextUnlock) modules["context-unlock"] = "verified";
		if (check === "output-decorator") modules[check] = "failed";
		if (check === "mcp-serialization" || check === "mcp-legacy" || check === "mcp-serializer") {
			modules["output-decorator"] = "verified";
			modules["mcp-serialization"] = "failed";
		}
	}
	return { ...report, failedStep: step, ...(check && { failedCheck: check }) };
}
