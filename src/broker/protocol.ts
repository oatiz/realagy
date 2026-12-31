// Shared-agy Broker wire protocol, domain types, error codes, and pure helpers.
// No runtime dependency on AcpConnection or the Pi SDK.

import crypto from "node:crypto";
import type { ContextMode } from "../context-contract.js";
import type { AgyUsage } from "../driver-types.js";
import type { BridgeResult } from "../mcp-server.js";
import type { AgyModelEntry } from "../models.js";

export const BROKER_PROTOCOL_VERSION = 2 as const;
export const BROKER_MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const BROKER_AUTH_TIMEOUT_MS = 3_000;
export const PI_CALL_TOOL_NAME = "pi_call_tool" as const;

export const DEFAULT_RESERVED_PI_CALL_TOOL_NAMES: readonly string[] = [
	PI_CALL_TOOL_NAME,
	"parallel",
	"bridge_poll_result",
];

export type PiCallToolParametersSchema = {
	type: "object";
	properties: {
		name: { type: "string"; minLength: 1 };
		arguments: { type: "object"; additionalProperties: true };
	};
	required: ["name"];
	additionalProperties: false;
};

export interface PiCallToolInfo {
	readonly name: typeof PI_CALL_TOOL_NAME;
	readonly description: string;
	readonly parameters: PiCallToolParametersSchema;
}

export const PI_CALL_TOOL_INFO: PiCallToolInfo = {
	name: PI_CALL_TOOL_NAME,
	description:
		"Fallback dispatcher for active Pi tools declared in <pi-extra-tools> that are not directly present in the frozen MCP tool list or whose schema differs. Pass the exact Pi tool name in `name` and its JSON object arguments in `arguments`.",
	parameters: {
		type: "object",
		properties: {
			name: { type: "string", minLength: 1 },
			arguments: { type: "object", additionalProperties: true },
		},
		required: ["name"],
		additionalProperties: false,
	},
};

export interface ProcessProfileKey {
	readonly bin: string;
	readonly fullMcpOutput: boolean;
	readonly noAutoCompaction: boolean;
	readonly agentProfile: boolean;
}

export interface FrozenToolSummary {
	readonly name: string;
	readonly schemaHash: string;
}

export interface FrozenToolEntry {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	readonly schemaHash: string;
}

export interface BrokerDescriptor {
	readonly version: 1;
	readonly brokerId: string;
	readonly ownerPid: number;
	readonly socketPath: string;
	readonly token: string;
	readonly createdAt: number;
}

export const BROKER_ERROR_CODES = [
	"BROKER_UNAVAILABLE",
	"UNAUTHORIZED",
	"BROKER_SHUTTING_DOWN",
	"UNSUPPORTED_MODEL",
	"SESSION_OWNED_BY_OTHER",
	"SESSION_TAINTED",
	"STALE_GENERATION",
	"UNBOUND_CONVERSATION_ID",
	"TOOL_NOT_DISPATCHABLE",
	"BACKEND_START_FAILED",
	"CONTEXT_MODE_MISMATCH",
	"INCOMPLETE_REPLAY",
	"ACP_AUTH_REQUIRED",
	"BACKEND_EXITED",
	"INTERNAL_ERROR",
] as const;

export type BrokerErrorCode = (typeof BROKER_ERROR_CODES)[number];

const BROKER_ERROR_CODE_SET: ReadonlySet<string> = new Set(BROKER_ERROR_CODES);

export function isBrokerErrorCode(value: unknown): value is BrokerErrorCode {
	return typeof value === "string" && BROKER_ERROR_CODE_SET.has(value);
}

export class BrokerError extends Error {
	readonly code: BrokerErrorCode;
	readonly details?: Record<string, unknown>;

	constructor(code: BrokerErrorCode, message: string, details?: Record<string, unknown>) {
		super(message);
		this.name = "BrokerError";
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

export function isBrokerError(err: unknown): err is BrokerError {
	return err instanceof BrokerError;
}

export interface BrokerActiveTurn {
	readonly turnId: string;
	readonly generation: number;
	readonly clientId: string;
	readonly sessionId: string;
	readonly skipPermissions: boolean;
	priming: boolean;
	readonly inFlightMcp: Set<string>;
}

/** 5-state discriminated union for ACP session ownership (DEC-4). */
export type OwnedSessionState =
	| { readonly kind: "idle" }
	| { readonly kind: "reserving"; readonly turnId: string; readonly clientId: string; readonly generation: number }
	| { readonly kind: "running"; readonly turn: BrokerActiveTurn }
	| { readonly kind: "cancelling"; readonly turn: BrokerActiveTurn; readonly cancelTimer: ReturnType<typeof setTimeout> }
	| { readonly kind: "tainted"; readonly reason: string };

export interface OwnedAcpSession {
	readonly sessionId: string;
	readonly clientId: string;
	readonly piSessionId: string;
	readonly cwd: string;
	readonly generation: number;
	state: OwnedSessionState;
}

export interface TurnStartParams {
	readonly contextMode?: ContextMode;
	readonly turnId: string;
	readonly piSessionId: string;
	readonly cwd: string;
	readonly modelSlug: string;
	readonly mode: "default" | "plan";
	readonly skipPermissions: boolean;
	readonly systemPromptAppend?: string;
	readonly conversationId?: string | null;
	readonly expectedStep?: number;
	readonly prompt: string;
	readonly images?: ReadonlyArray<{ data: string; mimeType: string }>;
	readonly contextBlock?: { uri: string; text: string };
	readonly parts?: ReadonlyArray<{ prompt: string; contextBlock: { uri: string; text: string } }>;
	readonly fallback?: {
		readonly replayIncomplete?: true;
		prompt: string;
		images?: ReadonlyArray<{ data: string; mimeType: string }>;
		contextBlock?: { uri: string; text: string };
		parts?: ReadonlyArray<{ prompt: string; contextBlock: { uri: string; text: string } }>;
	};
}

export interface TurnStartAck {
	readonly sessionId: string;
	readonly sessionMode: "new" | "reused" | "resumed" | "loaded" | "fallback";
	readonly createdSession: boolean;
	readonly generation: number;
	readonly serverPid: number | undefined;
	readonly frozenTools: ReadonlyArray<FrozenToolSummary>;
}

export interface BrokerStatusInfo {
	readonly liveAgyPid: number | null;
	readonly generation: number;
	readonly activeTurnCount: number;
	readonly pendingRestart: boolean;
}

export interface CatalogGetResult {
	readonly models: AgyModelEntry[];
}

export type BrokerClientRole = "parent" | "worker";

export interface HelloMessage {
	readonly type: "hello";
	readonly protocolVersion: typeof BROKER_PROTOCOL_VERSION;
	readonly token: string;
	readonly clientPid: number;
	readonly piSessionId: string;
	readonly role: BrokerClientRole;
}

export interface HelloAck {
	readonly type: "hello_ack";
	readonly protocolVersion: typeof BROKER_PROTOCOL_VERSION;
	readonly brokerId: string;
	readonly brokerPid: number;
	readonly clientId: string;
	readonly frozenTools: ReadonlyArray<FrozenToolSummary>;
	readonly liveAgyPid: number | null;
}

export type ClientRequestPayload =
	| { readonly type: "catalog.get"; readonly forceRefresh?: boolean }
	| { readonly type: "broker.status" }
	| { readonly type: "turn.start"; readonly params: TurnStartParams }
	| {
			readonly type: "turn.cancel";
			readonly turnId: string;
			readonly sessionId?: string;
			readonly generation?: number;
			readonly reason?: string;
	  }
	| { readonly type: "session.release"; readonly sessionId: string; readonly close?: boolean };

export type ClientNotificationPayload =
	| {
			readonly type: "mcp.tool_result";
			readonly callId: string;
			readonly sessionId: string;
			readonly turnId: string;
			readonly generation: number;
			readonly result: BridgeResult;
	  }
	| {
			readonly type: "turn.cancel";
			readonly turnId: string;
			readonly sessionId?: string;
			readonly generation?: number;
			readonly reason?: string;
	  };

export type BrokerPushEvent =
	| {
			readonly type: "turn.update";
			readonly sessionId: string;
			readonly turnId: string;
			readonly generation: number;
			readonly update: unknown;
	  }
	| {
			readonly type: "turn.done";
			readonly sessionId: string;
			readonly turnId: string;
			readonly generation: number;
			readonly stopReason: string;
			readonly promptDelivered?: boolean;
			readonly usage?: AgyUsage;
			readonly tainted?: boolean;
			readonly reason?: string;
	  }
	| {
			readonly type: "turn.failed";
			readonly sessionId?: string;
			readonly turnId: string;
			readonly generation: number;
			readonly code: BrokerErrorCode;
			readonly message: string;
			readonly details?: Record<string, unknown>;
	  }
	| {
			readonly type: "mcp.tool_call";
			readonly callId: string;
			readonly sessionId: string;
			readonly turnId: string;
			readonly generation: number;
			readonly name: string;
			readonly args: Record<string, unknown>;
	  }
	| {
			readonly type: "mcp.tool_cancel";
			readonly callId: string;
			readonly sessionId: string;
			readonly turnId: string;
			readonly generation: number;
			readonly reason?: string;
	  }
	| {
			readonly type: "catalog.updated";
			readonly models: ReadonlyArray<AgyModelEntry>;
	  }
	| {
			readonly type: "backend.exited";
			readonly generation: number;
			readonly reason: string;
			readonly frozenTools: ReadonlyArray<FrozenToolSummary>;
	  }
	| {
			readonly type: "broker.shutting_down";
			readonly reason: string;
	  };

export type BrokerResponseMessage =
	| { readonly type: "res"; readonly id: number; readonly ok: true; readonly result: unknown }
	| {
			readonly type: "res";
			readonly id: number;
			readonly ok: false;
			readonly code: BrokerErrorCode;
			readonly message: string;
			readonly details?: Record<string, unknown>;
	  };

export type ClientRequestWireMessage = ClientRequestPayload & { readonly id: number };

export type ClientWireMessage = HelloMessage | ClientRequestWireMessage | ClientNotificationPayload;

export type BrokerWireMessage = HelloAck | BrokerResponseMessage | BrokerPushEvent;

export interface BrokerTransport {
	connect(): Promise<HelloAck>;
	request<TRes>(msg: ClientRequestPayload, signal?: AbortSignal): Promise<TRes>;
	notify(msg: ClientNotificationPayload): void;
	onEvent(handler: (event: BrokerPushEvent) => void): () => void;
	onDisconnect(handler: (reason: string) => void): () => void;
	close(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serializeCanonical(value: unknown, seen: Set<object>): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
	if (typeof value === "bigint") return JSON.stringify(value.toString());
	if (typeof value !== "object") return "null";

	// Honor toJSON when defined (mirrors JSON.stringify semantics).
	const maybeToJson = (value as { toJSON?: unknown }).toJSON;
	if (typeof maybeToJson === "function") {
		const converted = (maybeToJson as () => unknown).call(value);
		return serializeCanonical(converted, seen);
	}

	if (seen.has(value)) throw new TypeError("Cannot canonicalize circular schema");
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const items = value.map((item) => {
				if (item === undefined || typeof item === "function" || typeof item === "symbol") return "null";
				return serializeCanonical(item, seen);
			});
			return `[${items.join(",")}]`;
		}

		const record = value as Record<string, unknown>;
		const keys = Object.keys(record).sort();
		const pairs: string[] = [];
		for (const key of keys) {
			const prop = record[key];
			if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") continue;
			pairs.push(`${JSON.stringify(key)}:${serializeCanonical(prop, seen)}`);
		}
		return `{${pairs.join(",")}}`;
	} finally {
		seen.delete(value);
	}
}

/** Key-order-independent SHA-256 fingerprint (16 lowercase hex chars) of a JSON schema. */
export function canonicalSchemaHash(schema: unknown): string {
	const canonical = schema === undefined ? "undefined" : serializeCanonical(schema, new Set<object>());
	return crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

export type ParsePiCallToolArgsResult =
	| { readonly ok: true; readonly name: string; readonly arguments: Record<string, unknown> }
	| { readonly ok: false; readonly error: string };

/** Validate and unpack `pi_call_tool` arguments at the client dispatch boundary. */
export function parsePiCallToolArgs(
	args: Record<string, unknown>,
	reservedNames: readonly string[] = DEFAULT_RESERVED_PI_CALL_TOOL_NAMES,
): ParsePiCallToolArgsResult {
	if (!isPlainObject(args)) {
		return { ok: false, error: `${PI_CALL_TOOL_NAME} arguments must be a JSON object` };
	}

	for (const key of Object.keys(args)) {
		if (key !== "name" && key !== "arguments") {
			return { ok: false, error: `Unknown ${PI_CALL_TOOL_NAME} property: ${key}` };
		}
	}

	const rawName = args.name;
	if (typeof rawName !== "string" || rawName.trim().length === 0) {
		return { ok: false, error: `${PI_CALL_TOOL_NAME} requires a non-empty string "name"` };
	}

	if (rawName === PI_CALL_TOOL_NAME || reservedNames.includes(rawName)) {
		return { ok: false, error: `${PI_CALL_TOOL_NAME} cannot dispatch reserved tool "${rawName}"` };
	}

	let parsedArgs: Record<string, unknown> = {};
	if (Object.hasOwn(args, "arguments") && args.arguments !== undefined) {
		if (!isPlainObject(args.arguments)) {
			return { ok: false, error: `${PI_CALL_TOOL_NAME} "arguments" must be a JSON object` };
		}
		parsedArgs = { ...args.arguments };
	}

	return { ok: true, name: rawName, arguments: parsedArgs };
}
