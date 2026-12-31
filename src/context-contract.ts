export const CONTEXT_CONTRACTS = {
	native: { mode: "native", replayBudgetBytes: 160_000 },
	pi: { mode: "pi", replayBudgetBytes: 2_200_000 },
} as const;

export type ContextMode = keyof typeof CONTEXT_CONTRACTS;

export function contextMismatch(required: ContextMode | undefined, active: ContextMode): string | undefined {
	if (required === undefined || required === active) return;
	return `This turn requires ${required} context management, but the active backend uses ${active}. `
		+ "No prompt was sent. Check the parent Pi's noAutoCompaction setting and retry after the backend restarts.";
}

export const INCOMPLETE_REPLAY = "Pi history exceeds the replay limit. No prompt was sent. Compact the history in Pi or start a new session.";
