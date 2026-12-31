export type PatchCheck =
	| "budget-selector" | "applyTruncation"
	| "native-window" | "selector-window" | "store-window"
	| "checkpoint.shouldCheckpoint" | "stepcompactor.CompactIfNeeded"
	| "checkpoint-limit" | "checkpoint-override" | "input-legacy" | "input-serializer"
	| "output-decorator" | "mcp-serialization" | "mcp-legacy" | "mcp-serializer";

// Keep the original exception for callers. Only the static check name is safe to report.
const checks = new WeakMap<Error, PatchCheck>();

export function withPatchCheck<T>(check: PatchCheck, run: () => T): T {
	try {
		return run();
	} catch (error) {
		if (error instanceof Error && !checks.has(error)) checks.set(error, check);
		throw error;
	}
}

export function failedPatchCheck(error: unknown): PatchCheck | undefined {
	return error instanceof Error ? checks.get(error) : undefined;
}
