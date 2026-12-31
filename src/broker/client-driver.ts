// BrokerClientDriver: client-side TurnDriver shared by Parent Pi (via
// InProcessBrokerTransport) and Herald Workers (via IpcBrokerTransport).
//
// Responsibilities:
//   - Lazy connection to AgyBroker (NEVER connects in constructor — INV-2).
//   - Per-Pi turn serialization (`#queueTail` serializes ONLY this Pi's turns).
//   - Local TextAccumulator, step-usage measurement, BackgroundMessages,
//     native-tool panel callbacks, and inactivity guard (paused while parked).
//   - Local SessionRetention ownership (`created` / `acquire` / `retire` — C-8).
//   - Transparent `pi_call_tool` unwrapping before delegating to `onToolCall`.
//   - Pre-Ack `turn.cancel` notification (D-6) and tainted cancel-timeout
//     settlement (`aborted: true`, `promptDelivered: false`).
//   - Intentionally does NOT define `outdated()` so dynamic tool activation
//     never triggers a backend respawn.

import { randomUUID } from "node:crypto";
import { INCOMPLETE_REPLAY } from "../context-contract.js";
import { BackgroundMessages, type BackgroundItem, type BackgroundNotice } from "../acp/background.js";
import { acpMode, acpModelSlug } from "../acp/driver.js";
import { isAgyRetryNotice, mapStopReason, mapUpdate, TextAccumulator, type AcpEditDiff } from "../acp/events.js";
import type { SessionRetention } from "../acp/session-retention.js";
import {
	conversationDbPath,
	lastStepIdx,
	readStepState,
	siblingUsage,
	summarizeSteps,
	type StepTokens,
	type StepUsage,
} from "../acp/step-usage.js";
import type {
	AgyStepUsage,
	DriverActivity,
	DriverTurnRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../driver-types.js";
import type { BridgeResult } from "../mcp-server.js";
import type { AgyModelEntry } from "../models.js";
import { nativeToolLabel, nativeToolTarget, PI_BRIDGE_SERVER, type NativeToolEvent } from "../native-tools.js";
import { traceUsage } from "../usage-trace.js";
import {
	BrokerError,
	DEFAULT_RESERVED_PI_CALL_TOOL_NAMES,
	isBrokerError,
	parsePiCallToolArgs,
	PI_CALL_TOOL_NAME,
	type BrokerPushEvent,
	type BrokerStatusInfo,
	type BrokerTransport,
	type CatalogGetResult,
	type FrozenToolSummary,
	type HelloAck,
	type TurnStartAck,
	type TurnStartParams,
} from "./protocol.js";

const DEFAULT_INACTIVITY_MIN = 0;

/** Content frames that can be leftovers of background work; status frames always apply. */
const LEFTOVER_KINDS = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"]);

export type BrokerClientToolCallHandler = (
	callId: string,
	name: string,
	args: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<BridgeResult>;

export interface BrokerClientDriverOptions {
	/** Transport connecting to the embedded or parent AgyBroker (never connected in constructor). */
	transport: BrokerTransport;
	/** Stable identifier of this Pi session (used when `request.piSessionId` is omitted). */
	piSessionId?: string | (() => string);
	/** Per-session `_meta.antigravity.systemPrompt.append` evaluated given the Broker's frozen catalog. */
	systemPrompt?: (frozenTools: readonly FrozenToolSummary[]) => string | undefined;
	/** Handler invoked for MCP `tools/call` routed to this client (after `pi_call_tool` unwrapping). */
	onToolCall?: BrokerClientToolCallHandler;
	/** Directory holding `<sessionId>.db` conversation stores for local step-usage measurement. */
	conversationsDir?: () => string | undefined;
	/** Local SessionRetention instance owned by THIS Pi process (C-8). */
	sessionRetention?: SessionRetention;
	/** `agy` brain directory watched locally for background work of this client's sessions. */
	brainDir?: () => string | undefined;
	/** Native tool lifecycle listener for the live TUI work panel. */
	onNativeTool?: (event: NativeToolEvent) => void;
	/** Finished background work notices listener. */
	onBackgroundMessages?: (notices: BackgroundNotice[]) => void;
	/** Background watcher poll interval (tests shrink it). */
	backgroundPollMs?: number;
	/** Reserved tool names disallowed inside `pi_call_tool`. */
	reservedPiCallToolNames?: readonly string[];
	log?: (msg: string, data?: unknown) => void;
}

interface ActiveClientTurn {
	readonly id: string;
	readonly request: DriverTurnRequest;
	readonly startAbort: AbortController;
	ackReceived: boolean;
	sessionId: string;
	generation: number;
	serverPid: number | undefined;
	createdSession: boolean;
	dbPath?: string;
	stepCursor: number;
	lastStep?: StepTokens;
	stepUsageSeen: boolean;
	buffer: DriverActivity[];
	wake: Array<() => void>;
	closed: boolean;
	resolve: (outcome: TurnOutcome) => void;
	outcome: Promise<TurnOutcome>;
	response: TextAccumulator;
	contextUsage?: { used: number; size: number };
	promptStarted: boolean;
	promptCursor: number;
	aborted: boolean;
	parks: number;
	idleTimer?: ReturnType<typeof setTimeout>;
	toolCalls: Map<string, { name: string; args: Record<string, unknown>; diff?: AcpEditDiff; mcpServer?: string }>;
	natives: Map<string, BackgroundItem>;
	subagents: BackgroundItem[];
	promptStartedAt: number;
	echoSeen: boolean;
	held: unknown[];
	mcpControllers: Map<string, AbortController>;
	earlyEvents: BrokerPushEvent[];
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function formatMinutes(min: number): string {
	return min >= 1 ? `${Math.round(min)} min` : `${Math.round(min * 60)} s`;
}

function stripIdx({ lastIdx: _lastIdx, ...usage }: StepUsage): AgyStepUsage {
	return usage;
}

export class BrokerClientDriver implements TurnDriver {
	readonly #opts: BrokerClientDriverOptions;
	readonly #transport: BrokerTransport;
	readonly #unsubEvent: () => void;
	readonly #unsubDisconnect: () => void;
	readonly #catalogListeners = new Set<(models: readonly AgyModelEntry[]) => void>();

	#onToolCall: BrokerClientToolCallHandler | undefined;
	#onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;

	#connected = false;
	#connectFlight: Promise<HelloAck> | null = null;
	#frozenTools: readonly FrozenToolSummary[] = [];
	#liveAgyPid: number | null = null;
	#closed = false;

	#active: ActiveClientTurn | undefined;
	#queueTail: Promise<void> = Promise.resolve();
	#background: BackgroundMessages | undefined;

	constructor(opts: BrokerClientDriverOptions) {
		this.#opts = opts;
		this.#transport = opts.transport;
		this.#onToolCall = opts.onToolCall;

		// Wire listeners only; NEVER call transport.connect() in constructor (INV-2).
		this.#unsubEvent = this.#transport.onEvent((event) => this.#onBrokerEvent(event));
		this.#unsubDisconnect = this.#transport.onDisconnect((reason) => this.#onTransportDisconnect(reason));
	}

	get activeHandle(): TurnHandle | null {
		const turn = this.#active;
		return turn && !turn.closed ? this.#makeHandle(turn) : null;
	}

	/** Broker filters non-usage frames and refuses MCP calls during priming. */
	get priming(): boolean {
		return false;
	}

	get frozenTools(): readonly FrozenToolSummary[] {
		return this.#frozenTools;
	}

	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
		this.#onTurnEnd = fn;
	}

	set onToolCall(fn: BrokerClientToolCallHandler | undefined) {
		this.#onToolCall = fn;
	}

	onCatalogUpdated(fn: (models: readonly AgyModelEntry[]) => void): () => void {
		this.#catalogListeners.add(fn);
		return () => {
			this.#catalogListeners.delete(fn);
		};
	}

	/** Mark an owned native session DB obsolete locally after replacement succeeds (C-8). */
	retireSession(sessionId: string): void {
		this.#opts.sessionRetention?.retire(sessionId);
		this.#opts.sessionRetention?.sweep();
	}

	async listModels(opts?: { forceRefresh?: boolean }): Promise<AgyModelEntry[]> {
		await this.#ensureConnected();
		const res = await this.#transport.request<CatalogGetResult>({
			type: "catalog.get",
			...(opts?.forceRefresh !== undefined ? { forceRefresh: opts.forceRefresh } : {}),
		});
		return res.models;
	}

	async getStatus(): Promise<BrokerStatusInfo> {
		await this.#ensureConnected();
		const status = await this.#transport.request<BrokerStatusInfo>({ type: "broker.status" });
		this.#liveAgyPid = status.liveAgyPid;
		return status;
	}

	async getLiveAgyPid(): Promise<number | null> {
		const status = await this.getStatus();
		return status.liveAgyPid;
	}

	async releaseSession(sessionId: string, close = true): Promise<void> {
		if (!sessionId || this.#closed) return;
		await this.#ensureConnected();
		await this.#transport.request({ type: "session.release", sessionId, close });
	}

	/** Inject a synthetic activity into this Pi's active turn (bridge inbox). */
	pushExternal(activity: DriverActivity): void {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		if (activity.type === "bridge_call") {
			traceUsage("bridge-call", {
				sessionId: turn.sessionId,
				callId: activity.callId,
				name: activity.name,
				parks: turn.parks,
			});
			const collected = this.#collectStepUsage(turn);
			if (!collected.measured && turn.lastStep) {
				this.#emit(turn, { type: "step_usage", usage: stripIdx(siblingUsage(turn.lastStep)) });
			}
			turn.parks += 1;
			this.#clearIdle(turn);
			this.#emit(turn, {
				...activity,
				sessionId: turn.sessionId,
			});
			return;
		}
		this.#emit(turn, activity);
	}

	kickIdle(): void {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		if (turn.parks > 0) turn.parks -= 1;
		if (turn.parks === 0) this.#armIdle(turn);
	}

	/** Serialize ONLY this Pi's turns; other Pi clients run concurrently on the shared Broker. */
	run(request: DriverTurnRequest): Promise<TurnHandle> {
		let release!: () => void;
		const prev = this.#queueTail;
		this.#queueTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		return prev
			.then(() => this.#runExclusive(request))
			.then((handle) => {
				void handle.outcome.then(release, release);
				return handle;
			})
			.catch((err) => {
				release();
				throw err;
			});
	}

	reentry(): TurnHandle | null {
		return this.activeHandle;
	}

	async cancelActive(reason: string): Promise<void> {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		this.#log("client-cancel-active", { reason, turnId: turn.id, sessionId: turn.sessionId || null });
		this.#abortTurn(turn, reason);
		await turn.outcome;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#log("client-close");

		const turn = this.#active;
		if (turn && !turn.closed) {
			this.#abortTurnMcpControllers(turn, "driver closed");
			if (this.#connected) {
				this.#transport.notify({
					type: "turn.cancel",
					turnId: turn.id,
					...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
					...(turn.generation ? { generation: turn.generation } : {}),
					reason: "driver closed",
				});
			}
			turn.startAbort.abort(new Error("Antigravity driver shut down mid-turn"));
			this.#failTurn(turn, "Antigravity driver shut down mid-turn");
		}

		this.#unsubEvent();
		this.#unsubDisconnect();
		this.#background?.close();
		this.#background = undefined;
		this.#connected = false;
		this.#connectFlight = null;
		this.#liveAgyPid = null;
		await this.#transport.close().catch(() => {});
	}

	// ---------------------------------------------------------------------------
	// Connection & Turn Lifecycle
	// ---------------------------------------------------------------------------

	#ensureConnected(): Promise<HelloAck> {
		if (this.#closed) {
			return Promise.reject(new BrokerError("BROKER_SHUTTING_DOWN", "BrokerClientDriver is closed"));
		}
		if (this.#connected && this.#connectFlight) {
			return this.#connectFlight;
		}
		if (this.#connectFlight) return this.#connectFlight;

		const flight = this.#transport
			.connect()
			.then((ack) => {
				this.#connected = true;
				this.#frozenTools = ack.frozenTools;
				this.#liveAgyPid = ack.liveAgyPid;
				return ack;
			})
			.catch((err) => {
				if (this.#connectFlight === flight) this.#connectFlight = null;
				this.#connected = false;
				throw err;
			});

		this.#connectFlight = flight;
		return flight;
	}

	#resolvePiSessionId(request?: DriverTurnRequest): string {
		if (request?.piSessionId) return request.piSessionId;
		if (typeof this.#opts.piSessionId === "function") return this.#opts.piSessionId();
		if (typeof this.#opts.piSessionId === "string" && this.#opts.piSessionId.length > 0) {
			return this.#opts.piSessionId;
		}
		return "default";
	}

	#runExclusive(request: DriverTurnRequest): Promise<TurnHandle> {
		if (request.signal?.aborted) {
			return Promise.reject(new Error("aborted before start"));
		}
		if (this.#closed) {
			return Promise.reject(new BrokerError("BROKER_SHUTTING_DOWN", "BrokerClientDriver is closed"));
		}

		const turn = this.#createTurn(request);
		this.#active = turn;

		if (request.signal) {
			const signal = request.signal;
			const onAbort = (): void => this.#abortTurn(turn, "aborted by signal");
			signal.addEventListener("abort", onAbort, { once: true });
			void turn.outcome.then(() => signal.removeEventListener("abort", onAbort));
		}

		void this.#executeTurn(turn).catch((err: unknown) => {
			if (turn.closed) return;
			if (turn.aborted) {
				this.#settleAborted(turn);
			} else {
				const message = isBrokerError(err)
					? `[${err.code}] ${err.message}`
					: `Antigravity turn failed: ${describe(err)}`;
				this.#failTurn(turn, message);
			}
		});

		return Promise.resolve(this.#makeHandle(turn));
	}

	async #executeTurn(turn: ActiveClientTurn): Promise<void> {
		const request = turn.request;
		await this.#ensureConnected();
		if (turn.closed) return;
		if (turn.aborted) {
			this.#settleAborted(turn);
			return;
		}

		// Local SessionRetention lease acquisition (C-8) before reusing any persisted conversationId.
		let conversationId = request.conversationId ?? null;
		let useFallbackDirectly = false;
		if (conversationId && this.#opts.sessionRetention) {
			const acquired = this.#opts.sessionRetention.acquire(conversationId, this.#liveAgyPid ?? undefined);
			if (!acquired) {
				this.#log("client-retention-acquire-denied", { sessionId: conversationId });
				conversationId = null;
				useFallbackDirectly = true;
			}
		}

		const rawFallback = request.fallback;
		if (useFallbackDirectly && request.contextMode === "pi" && (!rawFallback || rawFallback.replayIncomplete)) {
			throw new BrokerError("INCOMPLETE_REPLAY", INCOMPLETE_REPLAY);
		}
		const effectivePrompt = useFallbackDirectly && rawFallback ? rawFallback.prompt : request.prompt;
		const effectiveImages = useFallbackDirectly && rawFallback ? rawFallback.images : request.images;
		const effectiveContextBlock = useFallbackDirectly && rawFallback ? rawFallback.contextBlock : request.contextBlock;
		const effectiveParts = useFallbackDirectly && rawFallback ? rawFallback.parts : request.parts;

		const systemPromptAppend = this.#opts.systemPrompt?.(this.#frozenTools);
		const params: TurnStartParams = {
			...(request.contextMode !== undefined ? { contextMode: request.contextMode } : {}),
			turnId: turn.id,
			piSessionId: this.#resolvePiSessionId(request),
			cwd: request.cwd,
			modelSlug: acpModelSlug(request.model, request.effort),
			mode: acpMode(request.mode) as "default" | "plan",
			skipPermissions: request.skipPermissions,
			...(systemPromptAppend !== undefined ? { systemPromptAppend } : {}),
			conversationId,
			...(conversationId && request.expectedStep !== undefined ? { expectedStep: request.expectedStep } : {}),
			prompt: effectivePrompt,
			...(effectiveImages ? { images: effectiveImages } : {}),
			...(effectiveContextBlock ? { contextBlock: effectiveContextBlock } : {}),
			...(effectiveParts ? { parts: effectiveParts } : {}),
			...(!useFallbackDirectly && rawFallback ? { fallback: rawFallback } : {}),
		};

		let ack: TurnStartAck;
		try {
			ack = await this.#transport.request<TurnStartAck>({ type: "turn.start", params }, turn.startAbort.signal);
		} catch (err) {
			if (turn.closed) return;
			if (turn.aborted) {
				this.#settleAborted(turn);
				return;
			}
			const message = isBrokerError(err)
				? `[${err.code}] ${err.message}`
				: `Antigravity turn start failed: ${describe(err)}`;
			this.#failTurn(turn, message);
			return;
		}

		// Always update frozenTools & liveAgyPid from Ack.
		this.#frozenTools = ack.frozenTools;
		this.#liveAgyPid = ack.serverPid ?? null;

		// Local SessionRetention registration (C-8): client records its OWN created sessions.
		if (ack.createdSession) {
			this.#opts.sessionRetention?.created(ack.sessionId, ack.serverPid);
		} else if (ack.serverPid !== undefined) {
			this.#opts.sessionRetention?.acquire(ack.sessionId, ack.serverPid);
		}

		if (turn.closed) return;

		turn.ackReceived = true;
		turn.sessionId = ack.sessionId;
		turn.generation = ack.generation;
		turn.serverPid = ack.serverPid;
		turn.createdSession = ack.createdSession;

		if (turn.aborted) {
			// Ensure Broker receives cancel with the concrete sessionId + generation too.
			this.#transport.notify({
				type: "turn.cancel",
				turnId: turn.id,
				sessionId: ack.sessionId,
				generation: ack.generation,
				reason: "aborted before ack",
			});
			this.#settleAborted(turn);
			return;
		}

		const dir = this.#opts.conversationsDir?.();
		turn.dbPath = dir ? conversationDbPath(dir, ack.sessionId) : undefined;
		turn.stepCursor = turn.dbPath ? lastStepIdx(turn.dbPath) : -1;
		turn.promptCursor = turn.stepCursor;
		turn.promptStarted = true;
		turn.promptStartedAt = Date.now();

		traceUsage("turn-start", {
			sessionId: turn.sessionId,
			session: ack.sessionMode,
			model: params.modelSlug,
			generation: ack.generation,
			stepCursor: turn.stepCursor,
		});

		this.#armIdle(turn);

		// Replay any push events that arrived right around Ack delivery.
		if (turn.earlyEvents.length > 0) {
			const queued = turn.earlyEvents;
			turn.earlyEvents = [];
			for (const event of queued) {
				if (turn.closed) break;
				this.#dispatchTurnEvent(turn, event);
			}
		}
	}

	/** D-6: Always notify Broker on abort, even BEFORE TurnStartAck (`sessionId === ""`). */
	#abortTurn(turn: ActiveClientTurn, reason: string): void {
		if (turn.closed || turn.aborted) return;
		turn.aborted = true;
		this.#abortTurnMcpControllers(turn, reason);

		if (this.#connected) {
			this.#transport.notify({
				type: "turn.cancel",
				turnId: turn.id,
				...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
				...(turn.generation ? { generation: turn.generation } : {}),
				reason,
			});
		}

		if (!turn.ackReceived) {
			// Unblock pending `turn.start` request immediately and settle aborted locally.
			turn.startAbort.abort(new Error(reason));
			this.#settleAborted(turn);
		}
	}

	// ---------------------------------------------------------------------------
	// Broker Push Events & MCP Tool Dispatch (with transparent pi_call_tool unwrap)
	// ---------------------------------------------------------------------------

	#onBrokerEvent(event: BrokerPushEvent): void {
		if (event.type === "catalog.updated") {
			for (const listener of [...this.#catalogListeners]) {
				try {
					listener(event.models);
				} catch (err) {
					this.#log("client-catalog-listener-failed", { message: describe(err) });
				}
			}
			return;
		}

		if (event.type === "broker.shutting_down") {
			this.#liveAgyPid = null;
			this.#background?.forgetAll();
			const turn = this.#active;
			if (turn && !turn.closed) {
				this.#abortTurnMcpControllers(turn, event.reason);
				this.#failTurn(turn, `[BROKER_SHUTTING_DOWN] ${event.reason}`);
			}
			return;
		}

		if (event.type === "backend.exited") {
			this.#liveAgyPid = null;
			this.#frozenTools = [...event.frozenTools];
			this.#background?.forgetAll();
			return;
		}

		const turn = this.#active;
		if (!turn || turn.closed) return;

		if (event.turnId !== turn.id) return;

		if (!turn.ackReceived) {
			// Buffer events arriving on the wire right before Ack resolves locally.
			turn.earlyEvents.push(event);
			return;
		}

		this.#dispatchTurnEvent(turn, event);
	}

	#dispatchTurnEvent(turn: ActiveClientTurn, event: BrokerPushEvent): void {
		switch (event.type) {
			case "turn.update": {
				if (event.sessionId !== turn.sessionId || event.generation !== turn.generation) return;
				this.#handleTurnUpdate(turn, event.update);
				return;
			}
			case "turn.done": {
				if (event.sessionId !== turn.sessionId || event.generation !== turn.generation) return;
				this.#abortTurnMcpControllers(turn, "turn ended");
				this.#finishPrompt(turn);
				const collected = this.#collectStepUsage(turn);
				if (event.usage && !turn.stepUsageSeen) {
					this.#emit(turn, { type: "usage", usage: event.usage });
				}

				// D-6: Tainted cancel-timeout settles as aborted with promptDelivered=false
				// so the tainted session is NEVER persisted as a warm checkpoint.
				if (event.tainted === true) {
					this.#emit(turn, {
						type: "thought",
						delta: "\n[Session tainted after cancel timeout; next turn will open a fresh ACP session.]\n",
					});
					this.#settle(
						turn,
						{
							conversationId: turn.sessionId,
							status: "OK",
							response: turn.response.text,
							usage: event.usage,
							aborted: true,
							promptDelivered: false,
						},
						collected,
					);
					return;
				}

				const mapped = mapStopReason(event.stopReason);
				const aborted = mapped.aborted || turn.aborted;
				this.#settle(
					turn,
					{
						conversationId: turn.sessionId,
						status: aborted ? "OK" : mapped.status,
						response: turn.response.text,
						usage: event.usage,
						error: aborted ? undefined : mapped.error,
						truncated: mapped.truncated,
						promptDelivered: event.promptDelivered ?? (!aborted && mapped.status === "OK"),
						aborted,
					},
					collected,
				);
				return;
			}
			case "turn.failed": {
				if (event.generation !== 0 && turn.generation !== 0 && event.generation !== turn.generation) return;
				this.#abortTurnMcpControllers(turn, event.message);
				if (turn.aborted) {
					this.#settleAborted(turn);
					return;
				}
				this.#failTurn(turn, `[${event.code}] ${event.message}`);
				return;
			}
			case "mcp.tool_call": {
				this.#handleMcpToolCall(turn, event);
				return;
			}
			case "mcp.tool_cancel": {
				if (event.sessionId !== turn.sessionId || event.generation !== turn.generation) return;
				const controller = turn.mcpControllers.get(event.callId);
				if (controller) {
					turn.mcpControllers.delete(event.callId);
					controller.abort(new Error(event.reason ?? "MCP tool call cancelled"));
				}
				return;
			}
		}
	}

	#handleMcpToolCall(
		turn: ActiveClientTurn,
		event: Extract<BrokerPushEvent, { type: "mcp.tool_call" }>,
	): void {
		const reply = (result: BridgeResult): void => {
			if (!this.#connected || this.#closed) return;
			this.#transport.notify({
				type: "mcp.tool_result",
				callId: event.callId,
				sessionId: event.sessionId,
				turnId: event.turnId,
				generation: event.generation,
				result,
			});
		};

		if (
			turn.closed ||
			turn.aborted ||
			event.sessionId !== turn.sessionId ||
			event.generation !== turn.generation ||
			event.turnId !== turn.id
		) {
			reply({
				content: [{ type: "text", text: "Error [UNBOUND_CONVERSATION_ID]: Tool call does not match active turn." }],
				isError: true,
			});
			return;
		}

		const handler = this.#onToolCall;
		if (!handler) {
			reply({
				content: [{ type: "text", text: "Error [TOOL_NOT_DISPATCHABLE]: Client has no MCP tool handler." }],
				isError: true,
			});
			return;
		}

		// Transparent `pi_call_tool` unwrapping before delegating to local Pi tool dispatch.
		let targetName = event.name;
		let targetArgs = event.args;
		if (event.name === PI_CALL_TOOL_NAME) {
			const parsed = parsePiCallToolArgs(
				event.args,
				this.#opts.reservedPiCallToolNames ?? DEFAULT_RESERVED_PI_CALL_TOOL_NAMES,
			);
			if (!parsed.ok) {
				reply({
					content: [{ type: "text", text: `Error [TOOL_NOT_DISPATCHABLE]: ${parsed.error}` }],
					isError: true,
				});
				return;
			}
			targetName = parsed.name;
			targetArgs = parsed.arguments;
		}

		const controller = new AbortController();
		turn.mcpControllers.set(event.callId, controller);

		Promise.resolve()
			.then(() => handler(event.callId, targetName, targetArgs, controller.signal))
			.then(
				(result) => {
					turn.mcpControllers.delete(event.callId);
					if (controller.signal.aborted || turn.closed || turn.aborted) return;
					reply(result);
				},
				(err) => {
					turn.mcpControllers.delete(event.callId);
					if (controller.signal.aborted || turn.closed || turn.aborted) return;
					reply({
						content: [{ type: "text", text: `Error: ${describe(err)}` }],
						isError: true,
					});
				},
			);
	}

	#onTransportDisconnect(reason: string): void {
		this.#connected = false;
		this.#connectFlight = null;
		this.#liveAgyPid = null;
		this.#background?.forgetAll();

		const turn = this.#active;
		if (turn && !turn.closed) {
			this.#abortTurnMcpControllers(turn, reason);
			if (turn.aborted) {
				this.#settleAborted(turn);
			} else {
				this.#failTurn(turn, `[BROKER_UNAVAILABLE] Broker disconnected: ${reason}`);
			}
		}
	}

	// ---------------------------------------------------------------------------
	// ACP Update Decoding, Native Tools, BackgroundMessages, Step Usage
	// ---------------------------------------------------------------------------

	#handleTurnUpdate(turn: ActiveClientTurn, update: unknown): void {
		turn.idleTimer?.refresh();
		const kind = record(update).sessionUpdate;
		if (turn.promptStarted && !turn.echoSeen && (kind === "user_message_chunk" || LEFTOVER_KINDS.has(String(kind)))) {
			if (kind === "user_message_chunk") {
				turn.echoSeen = true;
				if (turn.held.length > 0) {
					this.#log("leftovers-dropped", { sessionId: turn.sessionId, frames: turn.held.length });
				}
				turn.held = [];
			} else {
				turn.held.push(update);
			}
			return;
		}
		this.#applyUpdate(turn, update);
	}

	#applyUpdate(turn: ActiveClientTurn, update: unknown): void {
		const frame = record(update);
		if (
			frame.sessionUpdate === "usage_update" &&
			Number.isSafeInteger(frame.used) &&
			Number.isSafeInteger(frame.size) &&
			(frame.used as number) >= 0 &&
			(frame.size as number) > 0
		) {
			const contextUsage = { used: frame.used as number, size: frame.size as number };
			turn.contextUsage = contextUsage;
			traceUsage("usage-update", { sessionId: turn.sessionId, used: contextUsage.used, size: contextUsage.size });
			this.#emit(turn, { type: "context_usage", contextUsage });
			return;
		}
		const mapped = mapUpdate(update);
		if (!mapped) return;
		switch (mapped.kind) {
			case "text": {
				if (isAgyRetryNotice(mapped.delta)) {
					this.#emit(turn, { type: "thought", delta: `\n${mapped.delta.trim()} agy retries.\n` });
					return;
				}
				const emit = turn.response.append(mapped.delta);
				if (emit) this.#emit(turn, { type: "text", delta: emit });
				return;
			}
			case "thought":
				if (mapped.delta) this.#emit(turn, { type: "thought", delta: mapped.delta });
				return;
			case "tool_start": {
				const released = turn.response.boundary();
				if (released) this.#emit(turn, { type: "text", delta: released });
				turn.toolCalls.set(mapped.toolCallId, {
					name: mapped.name,
					args: mapped.args,
					diff: mapped.diff,
					mcpServer: mapped.mcpServer,
				});
				this.#emit(turn, {
					type: "tool_start",
					name: mapped.name,
					args: mapped.args,
					mcpServer: mapped.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				if (mapped.mcpServer !== PI_BRIDGE_SERVER) {
					this.#nativeStarted(turn, mapped.toolCallId, mapped.name, nativeToolTarget(mapped.name, mapped.args, mapped.title));
				}
				return;
			}
			case "tool_done": {
				let entry = turn.toolCalls.get(mapped.toolCallId);
				if (!entry && turn.toolCalls.size === 1) {
					entry = turn.toolCalls.values().next().value;
					turn.toolCalls.clear();
				}
				turn.toolCalls.delete(mapped.toolCallId);
				this.#emit(turn, {
					type: "tool_done",
					name: entry?.name ?? "tool",
					args: entry?.args ?? {},
					output: mapped.output,
					diff: mapped.diff ?? entry?.diff,
					mcpServer: mapped.mcpServer ?? entry?.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				this.#nativeEnded(turn, mapped.toolCallId, "ok");
				return;
			}
			case "tool_error": {
				const entry = turn.toolCalls.get(mapped.toolCallId);
				turn.toolCalls.delete(mapped.toolCallId);
				this.#emit(turn, {
					type: "tool_error",
					name: entry?.name ?? "tool",
					message: mapped.message,
					mcpServer: mapped.mcpServer ?? entry?.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				this.#nativeEnded(turn, mapped.toolCallId, "failed");
				return;
			}
			case "replay_user":
				return;
		}
	}

	#nativeStarted(turn: ActiveClientTurn, id: string, name: string, target: string | undefined): void {
		if (turn.natives.has(id)) return;
		const startedAt = Date.now();
		turn.natives.set(id, { id, tool: name, target, startedAt });
		this.#clearIdle(turn);
		this.#notifyNative({ type: "start", id, tool: name, ...(target ? { target } : {}), startedAt });
	}

	#nativeEnded(turn: ActiveClientTurn, id: string, status: "ok" | "failed"): void {
		const native = turn.natives.get(id);
		if (!native) return;
		turn.natives.delete(id);
		const background = status === "ok" && native.tool === "invoke_subagent";
		this.#emit(turn, {
			type: "native_tool",
			toolCallId: id,
			label: nativeToolLabel(native.tool, native.target),
			status,
			durationMs: Date.now() - native.startedAt,
			background,
		});
		if (background && this.#canWatchBackground()) {
			turn.subagents.push(native);
			this.#notifyNative({ type: "background", id, kind: "subagent" });
		} else {
			this.#notifyNative({ type: "end", id });
		}
		this.#armIdle(turn);
	}

	#notifyNative(event: NativeToolEvent): void {
		try {
			this.#opts.onNativeTool?.(event);
		} catch (err) {
			this.#log("native-tool-listener-failed", { message: describe(err) });
		}
	}

	#finishPrompt(turn: ActiveClientTurn): void {
		if (!turn.echoSeen && turn.held.length > 0) {
			this.#log("no-prompt-echo", { sessionId: turn.sessionId, frames: turn.held.length });
			const held = turn.held;
			turn.held = [];
			turn.echoSeen = true;
			for (const update of held) this.#applyUpdate(turn, update);
		}
		const tasks = [...turn.natives.values()];
		for (const native of tasks) {
			this.#emit(turn, {
				type: "native_tool",
				toolCallId: native.id,
				label: nativeToolLabel(native.tool, native.target),
				status: "running",
				background: true,
			});
		}
		if (tasks.length === 0 && turn.subagents.length === 0) return;
		const watcher = this.#backgroundWatcher();
		if (!watcher?.track(turn.sessionId, { since: turn.promptStartedAt, tasks, subagents: turn.subagents })) {
			for (const subagent of turn.subagents) this.#notifyNative({ type: "end", id: subagent.id });
			return;
		}
		for (const native of tasks) {
			turn.natives.delete(native.id);
			this.#notifyNative({ type: "background", id: native.id, kind: "task" });
		}
	}

	#canWatchBackground(): boolean {
		return this.#backgroundWatcher() !== undefined && this.#opts.brainDir?.() !== undefined;
	}

	#backgroundWatcher(): BackgroundMessages | undefined {
		const { brainDir, onBackgroundMessages } = this.#opts;
		if (!brainDir || !onBackgroundMessages) return undefined;
		this.#background ??= new BackgroundMessages({
			brainDir,
			onMessages: (notices) => {
				for (const notice of notices) if (notice.workId) this.#notifyNative({ type: "end", id: notice.workId });
				onBackgroundMessages(notices);
			},
			onForget: (ids) => {
				for (const id of ids) this.#notifyNative({ type: "end", id });
			},
			log: (msg, data) => this.#log(msg, data),
			intervalMs: this.#opts.backgroundPollMs,
		});
		return this.#background;
	}

	// ---------------------------------------------------------------------------
	// Handle, Buffering, Inactivity Guard, Settling
	// ---------------------------------------------------------------------------

	#createTurn(request: DriverTurnRequest): ActiveClientTurn {
		let resolve!: (outcome: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => {
			resolve = r;
		});
		return {
			id: randomUUID(),
			request,
			startAbort: new AbortController(),
			ackReceived: false,
			sessionId: "",
			generation: 0,
			serverPid: undefined,
			createdSession: false,
			stepCursor: -1,
			stepUsageSeen: false,
			buffer: [],
			wake: [],
			closed: false,
			resolve,
			outcome,
			response: new TextAccumulator(request.cwd),
			promptStarted: false,
			promptCursor: -1,
			aborted: false,
			parks: 0,
			toolCalls: new Map(),
			natives: new Map(),
			subagents: [],
			promptStartedAt: 0,
			echoSeen: false,
			held: [],
			mcpControllers: new Map(),
			earlyEvents: [],
		};
	}

	#makeHandle(turn: ActiveClientTurn): TurnHandle {
		return {
			id: turn.id,
			outcome: turn.outcome,
			next: () => this.#nextActivity(turn),
			pushExternal: (activity) => this.pushExternal(activity),
		};
	}

	async #nextActivity(turn: ActiveClientTurn): Promise<DriverActivity | null> {
		for (;;) {
			if (turn.buffer.length > 0) return turn.buffer.shift() ?? null;
			if (turn.closed) return null;
			await new Promise<void>((resolve) => turn.wake.push(resolve));
		}
	}

	#emit(turn: ActiveClientTurn, activity: DriverActivity): void {
		if (turn.closed) return;
		turn.buffer.push(activity);
		turn.wake.shift()?.();
	}

	#armIdle(turn: ActiveClientTurn): void {
		this.#clearIdle(turn);
		if (turn.parks > 0 || turn.natives.size > 0 || turn.closed) return;
		const idleMin = turn.request.inactivityMin ?? DEFAULT_INACTIVITY_MIN;
		if (idleMin <= 0) return;
		turn.idleTimer = setTimeout(() => {
			if (turn.closed) return;
			this.#log("client-stall", { sessionId: turn.sessionId, turnId: turn.id });
			this.#abortTurnMcpControllers(turn, "inactivity timeout");
			// Cancel ONLY this session on the shared Broker; never kill the shared `agy`.
			if (this.#connected) {
				this.#transport.notify({
					type: "turn.cancel",
					turnId: turn.id,
					...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
					...(turn.generation ? { generation: turn.generation } : {}),
					reason: "inactivity timeout",
				});
			}
			this.#failTurn(turn, `Antigravity produced no output for ${formatMinutes(idleMin)}; the turn was stopped`);
		}, idleMin * 60_000);
		turn.idleTimer.unref?.();
	}

	#clearIdle(turn: ActiveClientTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
	}

	#abortTurnMcpControllers(turn: ActiveClientTurn, reason: string): void {
		for (const [callId, controller] of [...turn.mcpControllers.entries()]) {
			turn.mcpControllers.delete(callId);
			controller.abort(new Error(reason));
		}
	}

	#settle(
		turn: ActiveClientTurn,
		outcome: TurnOutcome,
		collected?: { maxIdx?: number },
	): void {
		if (turn.closed) return;
		const flushed = turn.response.flush();
		if (flushed) this.#emit(turn, { type: "text", delta: flushed });
		outcome.response = turn.response.text;

		const state = collected ?? (turn.promptStarted ? this.#collectStepUsage(turn) : undefined);
		// Only turn.done can confirm delivery. Local aborts and disconnects have no proof.
		outcome.promptDelivered ??= false;
		if (outcome.promptDelivered && state?.maxIdx !== undefined && state.maxIdx > turn.promptCursor) {
			outcome.nativeStep = state.maxIdx;
		}

		// Re-assert local ownership registration once the DB file is guaranteed on disk (C-8).
		if (turn.createdSession && turn.sessionId) {
			this.#opts.sessionRetention?.created(turn.sessionId, turn.serverPid);
		}
		if (turn.contextUsage) outcome.contextUsage = turn.contextUsage;

		turn.closed = true;
		this.#clearIdle(turn);
		this.#abortTurnMcpControllers(turn, "turn settled");
		for (const id of turn.natives.keys()) this.#notifyNative({ type: "end", id });
		turn.natives.clear();
		if (this.#active === turn) this.#active = undefined;
		for (const wake of turn.wake) wake();
		turn.wake = [];
		turn.resolve(outcome);
		try {
			this.#onTurnEnd?.(outcome);
		} catch (err) {
			this.#log("turn-end-listener-failed", { message: describe(err) });
		}
	}

	#settleAborted(turn: ActiveClientTurn): void {
		this.#settle(turn, {
			conversationId: turn.sessionId || undefined,
			status: "OK",
			response: "",
			aborted: true,
		});
	}

	#failTurn(turn: ActiveClientTurn, message: string): void {
		this.#settle(turn, {
			conversationId: turn.sessionId || undefined,
			status: "ERROR",
			response: "",
			error: message,
			aborted: turn.aborted,
		});
	}

	#collectStepUsage(turn: ActiveClientTurn): { maxIdx?: number; measured: boolean } {
		if (!turn.dbPath || turn.closed) return { measured: false };
		const state = readStepState(turn.dbPath, turn.stepCursor);
		if (!state) return { measured: false };
		const usage = summarizeSteps(state.steps);
		if (!usage) return { maxIdx: state.maxIdx, measured: false };
		turn.stepCursor = usage.lastIdx;
		turn.lastStep = state.steps.at(-1);
		turn.stepUsageSeen = true;
		traceUsage("step-usage", {
			sessionId: turn.sessionId,
			steps: state.steps.map(({ idx, input, output, cacheRead, cacheWrite }) => ({
				idx,
				input,
				output,
				cacheRead,
				cacheWrite,
			})),
			contextTokens: usage.contextTokens,
			usageUpdate: turn.contextUsage?.used,
		});
		this.#emit(turn, { type: "step_usage", usage: stripIdx(usage) });
		return { maxIdx: state.maxIdx, measured: true };
	}

	#log(msg: string, data?: unknown): void {
		this.#opts.log?.(msg, data);
	}
}
