import type { ContextMode } from "../context-contract.js";
import type { AgyUsage } from "../driver-types.js";

type Occupancy = { used: number; size: number };
type Observation = {
	promptBytes: number;
	resourceBytes: number;
	images: number;
	echoBytes?: number;
	occupancy?: Occupancy;
};

export interface ContextSample extends Observation {
	version: string;
	mode: ContextMode;
	previousUsed?: number;
	occupancyDrop: boolean;
	shortEcho: boolean;
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
}

/** One observer per physical connection. Session and model identifiers never leave it. */
export class ContextMonitor {
	readonly #sessions = new Map<string, { model?: string; previous?: Occupancy; current?: Observation }>();

	#session(id: string) {
		const state = this.#sessions.get(id) ?? {};
		this.#sessions.delete(id);
		this.#sessions.set(id, state);
		if (this.#sessions.size > 128) {
			for (const [key, entry] of this.#sessions) {
				if (key !== id && !entry.current) { this.#sessions.delete(key); break; }
			}
		}
		return state;
	}

	reset(id: string): void {
		this.#sessions.delete(id);
	}

	selectModel(id: string, model: string): void {
		if (this.#sessions.get(id)?.model === model) return;
		this.reset(id);
		this.#session(id).model = model;
	}

	begin(id: string, text: string, resource: string | undefined, images: number): Observation {
		const state = this.#session(id);
		const current: Observation = {
			promptBytes: Buffer.byteLength(text), resourceBytes: resource ? Buffer.byteLength(resource) : 0, images,
		};
		state.current = current;
		return current;
	}

	update(id: string, frame: Record<string, unknown>): void {
		const current = this.#sessions.get(id)?.current;
		if (!current) return;
		if (frame.sessionUpdate === "usage_update") {
			const { used, size } = frame;
			if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0 &&
				typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
				current.occupancy = { used, size };
			}
		} else if (frame.sessionUpdate === "user_message_chunk" && !current.resourceBytes && !current.images) {
			const content = frame.content as { type?: unknown; text?: unknown } | null;
			if (content?.type === "text" && typeof content.text === "string" && content.text.length) {
				current.echoBytes = (current.echoBytes ?? 0) + Buffer.byteLength(content.text);
			}
		}
	}

	finish(id: string, current: Observation, mode: ContextMode, version: string | undefined, usage?: AgyUsage): ContextSample | undefined {
		const state = this.#sessions.get(id);
		if (!state || state.current !== current) return;
		state.current = undefined;
		const { occupancy, echoBytes, promptBytes } = current;
		const previousUsed = occupancy?.used && state.previous?.size === occupancy.size ? state.previous.used : undefined;
		state.previous = state.model && occupancy?.used ? occupancy : undefined;
		return {
			...current,
			version: version && /^\d+(?:\.\d+){0,3}(?:[-+][\w.-]+)?$/.test(version) && version.length <= 64 ? version : "unknown",
			mode,
			previousUsed,
			occupancyDrop: previousUsed !== undefined && occupancy !== undefined &&
				previousUsed - occupancy.used >= 4096 && occupancy.used <= previousUsed / 2,
			shortEcho: echoBytes !== undefined && echoBytes < promptBytes,
			inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, totalTokens: usage?.total_tokens,
		};
	}
}

interface Totals {
	prompts: number;
	promptBytes: number;
	resourceBytes: number;
	images: number;
	usageReports: number;
	totalTokens: number;
	lastOccupancy?: Occupancy;
	comparisons: number;
	drops: number;
	lastDrop?: string;
	echoes: number;
	shortEchoes: number;
	lastShortEcho?: string;
}

/** Aggregate across backend restarts, not across Pi runtimes. */
export class ContextReport {
	readonly #groups = new Map<string, Totals>();

	add(sample: ContextSample): void {
		const key = `agy ${sample.version} · ${sample.mode}`;
		const row: Totals = this.#groups.get(key) ?? {
			prompts: 0, promptBytes: 0, resourceBytes: 0, images: 0, usageReports: 0,
			totalTokens: 0, comparisons: 0, drops: 0, echoes: 0, shortEchoes: 0,
		};
		row.prompts++;
		row.promptBytes += sample.promptBytes;
		row.resourceBytes += sample.resourceBytes;
		row.images += sample.images;
		if (sample.totalTokens !== undefined) { row.usageReports++; row.totalTokens += sample.totalTokens; }
		if (sample.occupancy) row.lastOccupancy = sample.occupancy;
		if (sample.previousUsed !== undefined) row.comparisons++;
		if (sample.occupancyDrop && sample.occupancy && sample.previousUsed !== undefined) {
			row.drops++;
			row.lastDrop = `Last large drop: ${sample.previousUsed} to ${sample.occupancy.used} tokens`;
		}
		if (sample.echoBytes !== undefined) row.echoes++;
		if (sample.shortEcho && sample.echoBytes !== undefined) {
			row.shortEchoes++;
			row.lastShortEcho = `Last short echo: ${sample.echoBytes} of ${sample.promptBytes} text bytes`;
		}
		this.#groups.set(key, row);
	}

	format(): string {
		if (!this.#groups.size) return "No completed ACP prompts observed in this Pi runtime. No probe was sent.";
		const sections = Array.from(this.#groups, ([key, row]) => {
			const last = row.lastOccupancy;
			return [
				`${key} · ${row.prompts} completed ACP prompts`,
				`Sent: ${row.promptBytes} text bytes, ${row.resourceBytes} resource bytes, ${row.images} images`,
				`Last reported context: ${last ? `${last.used} / ${last.size} tokens` : "unavailable"}`,
				`Reported usage: ${row.usageReports ? `${row.totalTokens} tokens across ${row.usageReports} reports` : "unavailable"}`,
				`Large drops: ${row.comparisons ? `${row.drops}/${row.comparisons}` : "no comparable pairs"} · Short echoes: ${row.echoes ? `${row.shortEchoes}/${row.echoes}` : "no comparable echoes"}`,
				row.lastDrop,
				row.lastShortEcho,
			].filter(Boolean).join("\n");
		});
		return sections.join("\n\n") + "\n\nLocal observations only. Drops and short echoes do not prove compression or truncation.";
	}
}
