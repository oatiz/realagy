// Embedded AgyBroker (Parent Pi process):
// Owns at most one physical `agy acp` process, one `pi-bridge` MCP server,
// one `CatalogProxy`, the IPC listener (UDS / Windows Named Pipe), and the
// in-process endpoint for the parent Pi.
//
// Invariants enforced:
//   - INV-1: Single physical `agy` process per parent session group (single-flight `#starting` + `#stopping` barrier, D-2).
//   - INV-2: Zero `agy`, `pi-bridge`, or `CatalogProxy` until first Antigravity turn or forced/cold catalog discovery.
//   - INV-3: No implicit fallback to extra `agy` processes; unsupported models rejected with UNSUPPORTED_MODEL.
//   - INV-4: 5-state OwnedSessionState (`idle | reserving | running | cancelling | tainted`, D-1) + strict client/session isolation.
//   - INV-5: Non-global turn concurrency; single-session cancel timeout taints only that session without killing `agy`.
//   - INV-6: Exact attribution & fail-closed routing for MCP `tools/call`, ACP `session/update`, and `session/request_permission`.
//   - D-3: `close()` checks `#closing` around every async startup step and drains `#starting`/`#stopping`/`conn.stop()`.
//   - D-4: `pendingRestart` cleared in `#onAcpExit` and synchronously at `#startConnection` snapshot entry.
//   - D-5: Only cancel-timeout (or exit while cancelling) taints a session; crash reverts live turns to `idle` and advances generation.
//   - D-6: Pre-Ack `turn.cancel` recorded in `#pendingTurnCancels` by `turnId` and checked before/after every `await`.

import crypto from "node:crypto";
import fs from "node:fs";

import { resolveAgyLaunch } from "../acp/agy-launch.js";
import { CatalogProxy } from "../acp/catalog-proxy.js";
import {
	AcpAuthError,
	AcpConnection,
	type AcpExitInfo,
	type AcpMcpServer,
	type AcpPermissionRequest,
	type PermissionResponse,
} from "../acp/connection.js";
import { startAgyBackend } from "../acp/agy-backend.js";
import { contextMismatch, INCOMPLETE_REPLAY } from "../context-contract.js";
import type { ContextSample } from "../acp/context-monitor.js";
import type { SessionRetention } from "../acp/session-retention.js";
import { conversationDbPath, lastStepIdx, userInputSince } from "../acp/step-usage.js";
import { installAgentProfile } from "../agent-profile.js";
import { bridgeInputSchema, UNBRIDGED_TOOLS, type BridgeToolInfo } from "../bridge-catalog.js";
import { startMcpServer, TOKEN_HEADER, type BridgeResult, type McpServerHandle, type McpToolCallMeta } from "../mcp-server.js";
import { entriesFromAcpModels, isHiddenAgyModel, type AgyModelEntry } from "../models.js";
import { PI_BRIDGE_SERVER } from "../native-tools.js";
import { PARALLEL_TOOL_INFO, PARALLEL_TOOL_NAME } from "../parallel.js";
import { POLL_TOOL_NAME } from "../provider.js";
import {
	brokerDescriptorPath,
	makeBrokerSocketPath,
	pruneStaleDescriptors,
	removeBrokerDescriptor,
	writeBrokerDescriptor,
} from "./discovery.js";
import {
	BrokerError,
	canonicalSchemaHash,
	isBrokerError,
	PI_CALL_TOOL_INFO,
	PI_CALL_TOOL_NAME,
	type BrokerActiveTurn,
	type BrokerClientRole,
	type BrokerDescriptor,
	type BrokerPushEvent,
	type BrokerStatusInfo,
	type CatalogGetResult,
	type ClientNotificationPayload,
	type ClientRequestPayload,
	type FrozenToolEntry,
	type FrozenToolSummary,
	type HelloMessage,
	type OwnedAcpSession,
	type ProcessProfileKey,
	type TurnStartAck,
	type TurnStartParams,
} from "./protocol.js";
import {
	BrokerIpcServer,
	InProcessBrokerEndpoint,
	type BrokerClientChannel,
	type BrokerHelloAckData,
	type BrokerServerHandler,
	type InProcessBrokerTransport,
} from "./transport.js";

const DEFAULT_CANCEL_GRACE_MS = 10_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 1_500;
const MAX_PENDING_TURN_CANCELS = 1_024;

const POLL_TOOL_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: { callId: { type: "string" } },
	required: ["callId"],
};

export interface AgyBrokerStats {
	readonly spawnCount: number;
	readonly maxLiveAgy: number;
	readonly liveAgyPid: number | null;
	readonly generation: number;
	readonly clientCount: number;
	readonly sessionCount: number;
}

export interface AgyBrokerOptions {
	/** `agy` binary path or resolver evaluated per backend spawn. */
	bin: string | (() => string);
	/** Explicit argv for the binary (tests: fake ACP server script). Disables deriveAgy and CatalogProxy. */
	binArgs?: string[];
	/** Include the full MCP output patch in the derived `agy` binary. Default true. */
	fullMcpOutput?: boolean | (() => boolean);
	/** Run loopback CatalogProxy and unlock context window. Default true. */
	noAutoCompaction?: boolean | (() => boolean);
	/** Install and pass realagy's hidden standard agent profile (`--agent`). Default true. */
	agentProfile?: boolean | (() => boolean);
	/** Override directory for installed agent profiles (tests). */
	agentProfileDir?: string;
	/** Idle shutdown timeout in minutes for the shared `agy` process (DEC-3). 0 = disabled. */
	idleShutdownMin?: number | (() => number | undefined);
	/** Explicit idle shutdown timeout in ms (tests). Overrides `idleShutdownMin` when set. */
	idleShutdownMs?: number | (() => number | undefined);
	/** Custom derive hook (default: `deriveAgy`). */
	deriveBin?: (
		source: string,
		options: { fullMcpOutput: boolean; contextUnlock: boolean; log: (msg: string, data?: unknown) => void },
	) => Promise<string>;
	/** Cloud Code origin for CatalogProxy (tests). */
	cloudCodeUpstream?: string;
	/** Extra environment variables for the spawned `agy` process. */
	extraEnv?: Record<string, string>;
	/** Parent Pi's bridged tools frozen into each `agy` generation's MCP catalog. */
	getInitialTools: () => ReadonlyArray<BridgeToolInfo>;
	/** Pre-loaded cached models (returned by `catalog.get` without spawning `agy`). */
	initialModels?: ReadonlyArray<AgyModelEntry>;
	/** Called after a live catalog discovery completes. */
	onCatalogDiscovered?: (models: AgyModelEntry[]) => void;
	onContextSample?: (sample: ContextSample) => void;
	/** Directory holding `<sessionId>.db` stores for `expectedStep` verification before reopen. */
	conversationsDir?: () => string | undefined;
	/** Optional SessionRetention owned by the Broker ONLY for temporary catalog discovery sessions (C-8). */
	catalogSessionRetention?: SessionRetention;
	/** Agent dir override for `<agentDir>/realagy/brokers/pid-<pid>.json`. */
	agentDir?: string;
	/** Descriptor file path override (tests). */
	descriptorPath?: string;
	/** IPC socket path override (tests). */
	socketPath?: string;
	/** Cleanup directory for custom `socketPath` (tests). */
	socketCleanupDir?: string;
	/** Owner PID written into the broker descriptor (default: `process.pid`). */
	ownerPid?: number;
	/** Cancel grace timeout before tainting a session (default: 10_000 ms). */
	cancelGraceMs?: number;
	/** Max wait for external IPC clients to disconnect during `close()` (default: 1_500 ms). */
	drainTimeoutMs?: number;
	/** IPC authentication timeout ms. */
	authTimeoutMs?: number;
	/** IPC max NDJSON frame bytes. */
	maxFrameBytes?: number;
	/** Fallback working directory when none is supplied (e.g. `catalog.get`). */
	defaultCwd?: string;
	log?: (msg: string, data?: unknown) => void;
}

interface ConnectedClient {
	readonly channel: BrokerClientChannel;
	readonly pendingMcp: Set<string>;
}

interface PendingMcpCall {
	readonly callId: string;
	readonly sessionId: string;
	readonly turnId: string;
	readonly generation: number;
	readonly clientId: string;
	resolve: (result: BridgeResult) => void;
	reject: (err: Error) => void;
	cleanup: () => void;
}

interface TurnPromptInput {
	readonly prompt: string;
	readonly images?: ReadonlyArray<{ data: string; mimeType: string }>;
	readonly contextBlock?: { uri: string; text: string };
	readonly parts?: ReadonlyArray<{ prompt: string; contextBlock: { uri: string; text: string } }>;
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class AgyBroker implements BrokerServerHandler {
	readonly #opts: AgyBrokerOptions;
	readonly #brokerId: string;
	readonly #token: string;
	readonly #ownerPid: number;
	readonly #cancelGraceMs: number;
	readonly #drainTimeoutMs: number;
	readonly #inProcessEndpoint: InProcessBrokerEndpoint;

	#ipcServer: BrokerIpcServer | null = null;
	#descriptor: BrokerDescriptor | undefined;
	#descriptorPath: string | undefined;
	#socketCleanupDir: string | undefined;
	#exitHookRegistered = false;

	// Physical backend state (single agy generation at a time)
	#conn: AcpConnection | undefined;
	#mcp: McpServerHandle | undefined;
	#catalogProxy: CatalogProxy | undefined;
	#generation = 0;
	#starting: Promise<{ conn: AcpConnection; generation: number }> | undefined;
	#stopping: Promise<void> | undefined;
	#pendingRestart = false;
	#idleTimer: ReturnType<typeof setTimeout> | undefined;
	#closing = false;
	#closePromise: Promise<void> | undefined;

	// Bootstrap gate (Experiment C1-3: loop-recheck leader election)
	#bootstrapDoneGen = 0;
	#bootstrapFlight: Promise<void> | undefined;

	// Frozen catalog for the current generation
	#frozenCatalog?: FrozenToolEntry[];
	#startupPhase: "new" | "preload" | "runtime" = "new";

	// Model catalog cache & single-flight discovery
	#cachedModels: AgyModelEntry[] | undefined;
	#catalogFlight: Promise<CatalogGetResult> | undefined;
	#activeCatalogOps = 0;

	// Connected clients, owned ACP sessions, in-flight turns & MCP calls
	#clients = new Map<string, ConnectedClient>();
	#sessions = new Map<string, OwnedAcpSession>();
	#liveSessions = new Set<string>();
	#runningTurnToSession = new Map<string, string>();
	#inFlightTurns = new Set<string>();
	#pendingTurnCancels = new Set<string>();
	#pendingMcp = new Map<string, PendingMcpCall>();

	// External IPC client drain waiters for close()
	#ipcDrainWaiters = new Set<() => void>();

	// Metrics
	#liveConns = new Set<AcpConnection>();
	#spawnCount = 0;
	#maxLiveAgy = 0;

	readonly #exitCleanup = (): void => {
		if (this.#descriptorPath) {
			removeBrokerDescriptor(this.#descriptorPath, this.#brokerId);
		}
		const socketPath = this.#descriptor?.socketPath;
		if (socketPath && !socketPath.startsWith("\\\\.\\pipe\\")) {
			try {
				fs.unlinkSync(socketPath);
			} catch {
				// Best-effort synchronous cleanup.
			}
		}
		if (this.#socketCleanupDir) {
			try {
				fs.rmSync(this.#socketCleanupDir, { recursive: true, force: true });
			} catch {
				// Best-effort synchronous cleanup.
			}
		}
		this.#conn?.kill();
	};

	constructor(opts: AgyBrokerOptions) {
		this.#opts = opts;
		this.#brokerId = crypto.randomUUID();
		this.#token = crypto.randomBytes(32).toString("hex");
		this.#ownerPid = opts.ownerPid ?? process.pid;
		this.#cancelGraceMs = opts.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
		this.#drainTimeoutMs = opts.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
		if (opts.initialModels && opts.initialModels.length > 0) {
			this.#cachedModels = [...opts.initialModels];
		}
		this.#inProcessEndpoint = new InProcessBrokerEndpoint({
			brokerId: this.#brokerId,
			brokerPid: this.#ownerPid,
			handler: this,
		});
	}

	/** Pi validates an explicit --model before its tool API is callable. Only
	 *  the model cache may survive this private, pre-IPC discovery generation. */
	async preloadCatalog(): Promise<AgyModelEntry[]> {
		if (this.#startupPhase !== "new") {
			throw new Error("Catalog preload must run before IPC and client attachment");
		}
		this.#startupPhase = "preload";
		try {
			return (await this.#handleCatalogGet(false)).models;
		} finally {
			try {
				await this.#stopBackendForRestart("catalog-preload");
				await this.#catalogProxy?.close();
				this.#catalogProxy = undefined;
			} finally {
				this.#startupPhase = "runtime";
			}
		}
	}

	/** Prune stale descriptors, start the lightweight IPC server ONLY (zero `agy`,
	 *  zero `pi-bridge`, zero `CatalogProxy` — INV-2), and atomically write the
	 *  broker descriptor file (`0600`). */
	async startIpc(): Promise<BrokerDescriptor> {
		if (this.#startupPhase === "preload") throw new Error("Cannot publish IPC during catalog preload");
		this.#startupPhase = "runtime";
		if (this.#closing) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}
		if (this.#descriptor) return this.#descriptor;

		// Prune stale descriptors in the configured agent directory (avoid touching
		// the host user's default directory when tests pass a custom descriptorPath).
		if (this.#opts.descriptorPath === undefined || this.#opts.agentDir !== undefined) {
			pruneStaleDescriptors({ agentDir: this.#opts.agentDir, currentPid: this.#ownerPid });
		}

		const { socketPath, cleanupDir } = this.#opts.socketPath
			? { socketPath: this.#opts.socketPath, cleanupDir: this.#opts.socketCleanupDir }
			: makeBrokerSocketPath(this.#ownerPid);

		const ipcServer = new BrokerIpcServer({
			socketPath,
			cleanupDir,
			brokerId: this.#brokerId,
			brokerPid: this.#ownerPid,
			token: this.#token,
			handler: this,
			authTimeoutMs: this.#opts.authTimeoutMs,
			maxFrameBytes: this.#opts.maxFrameBytes,
			log: this.#opts.log,
		});

		await ipcServer.start();
		if (this.#closing) {
			await ipcServer.close().catch(() => {});
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker shut down during IPC startup");
		}

		const descriptor: BrokerDescriptor = {
			version: 1,
			brokerId: this.#brokerId,
			ownerPid: this.#ownerPid,
			socketPath,
			token: this.#token,
			createdAt: Date.now(),
		};
		const descriptorPath = this.#opts.descriptorPath ?? brokerDescriptorPath(this.#ownerPid, this.#opts.agentDir);
		try {
			writeBrokerDescriptor(descriptorPath, descriptor);
		} catch (err) {
			await ipcServer.close().catch(() => {});
			throw err;
		}

		this.#ipcServer = ipcServer;
		this.#descriptor = descriptor;
		this.#descriptorPath = descriptorPath;
		this.#socketCleanupDir = cleanupDir;

		if (!this.#exitHookRegistered) {
			this.#exitHookRegistered = true;
			process.once("exit", this.#exitCleanup);
		}

		this.#log("broker-ipc-started", {
			brokerId: this.#brokerId,
			socketPath,
			descriptorPath,
		});
		return descriptor;
	}

	/** Create an in-process transport for Parent Pi running through the exact same
	 *  BrokerServerHandler state machine and validation as external IPC clients. */
	createInProcessTransport(opts: {
		piSessionId: string;
		role?: BrokerClientRole;
		clientPid?: number;
	}): InProcessBrokerTransport {
		return this.#inProcessEndpoint.createTransport({
			piSessionId: opts.piSessionId,
			role: opts.role ?? "parent",
			clientPid: opts.clientPid ?? this.#ownerPid,
		});
	}

	getDescriptor(): BrokerDescriptor | undefined {
		return this.#descriptor;
	}

	#liveAgyPid(): number | null {
		return this.#conn && this.#liveConns.has(this.#conn) ? (this.#conn.pid ?? null) : null;
	}

	getStatus(): BrokerStatusInfo {
		return {
			liveAgyPid: this.#liveAgyPid(),
			generation: this.#generation,
			activeTurnCount: this.#activeTurnCount(),
			pendingRestart: this.#pendingRestart,
		};
	}

	getStats(): AgyBrokerStats {
		return {
			spawnCount: this.#spawnCount,
			maxLiveAgy: this.#maxLiveAgy,
			liveAgyPid: this.#liveAgyPid(),
			generation: this.#generation,
			clientCount: this.#clients.size,
			sessionCount: this.#sessions.size,
		};
	}

	/** Notify the Broker that process-level configuration changed (DEC-3 / DEC-5 / D-4).
	 *  If idle, tears down the running `agy` through `#stopping` immediately; if active
	 *  work is running, arms `#pendingRestart` to drain automatically once work finishes. */
	notifyConfigChanged(): void {
		if (this.#closing) return;
		if (this.#starting) {
			// Config changed after #startConnection read its snapshot (D-4).
			this.#pendingRestart = true;
			return;
		}
		if (!this.#conn?.alive || this.#stopping) {
			this.#pendingRestart = false;
			return;
		}
		if (!this.#hasActiveBackendWork()) {
			void this.#stopBackendForRestart("config-changed");
		} else {
			this.#pendingRestart = true;
			this.#log("broker-pending-restart-armed", { generation: this.#generation });
		}
	}

	/** 4-step ordered teardown (Section 4.2 & D-3):
	 *  1. Synchronously mark closing, cancel idle timer, reject new work.
	 *  2. Broadcast `broker.shutting_down`, cancel active turns, abort in-flight MCP calls.
	 *  3. Wait up to `drainTimeoutMs` for external IPC clients to disconnect.
	 *  4. Await `#starting`/`#stopping`, stop `#conn` (waiting for exit), close MCP,
	 *     CatalogProxy, endpoints, remove descriptor matching `brokerId`, and unhook exit. */
	close(reason = "Broker shutting down"): Promise<void> {
		if (this.#closePromise) return this.#closePromise;

		// Step 1: synchronous close gate.
		this.#closing = true;
		this.#clearIdleTimer();
		this.#pendingRestart = false;

		this.#closePromise = this.#runClose(reason);
		return this.#closePromise;
	}

	async #runClose(reason: string): Promise<void> {
		this.#log("broker-closing", { reason, clients: this.#clients.size, generation: this.#generation });

		// Step 2: broadcast shutdown, cancel active turns, abort all in-flight MCP calls.
		const shutdownEvent: BrokerPushEvent = { type: "broker.shutting_down", reason };
		this.#broadcast(shutdownEvent);
		this.#abortAllMcp("Broker shutting down");

		for (const turnId of this.#inFlightTurns) {
			this.#recordPendingTurnCancel(turnId);
		}
		for (const owned of this.#sessions.values()) {
			if (owned.state.kind === "running") {
				const turn = owned.state.turn;
				this.#abortTurnMcpCalls(turn, reason);
				this.#runningTurnToSession.delete(turn.turnId);
				if (this.#conn?.alive && owned.generation === this.#generation) {
					this.#conn.cancel(owned.sessionId);
				}
				const client = this.#clients.get(owned.clientId);
				client?.channel.sendEvent({
					type: "turn.failed",
					sessionId: owned.sessionId,
					turnId: turn.turnId,
					generation: turn.generation,
					code: "BROKER_SHUTTING_DOWN",
					message: reason,
				});
				owned.state = { kind: "idle" };
			} else if (owned.state.kind === "cancelling") {
				clearTimeout(owned.state.cancelTimer);
				const turn = owned.state.turn;
				this.#abortTurnMcpCalls(turn, reason);
				this.#runningTurnToSession.delete(turn.turnId);
				owned.state = { kind: "tainted", reason: "broker-shutting-down-while-cancelling" };
			} else if (owned.state.kind === "reserving") {
				this.#recordPendingTurnCancel(owned.state.turnId);
				owned.state = { kind: "idle" };
			}
		}
		this.#inFlightTurns.clear();

		// Step 3: wait up to drainTimeoutMs for external IPC clients to disconnect.
		if (this.#ipcServer && this.#ipcServer.clientCount > 0) {
			await this.#waitForIpcClientsToDrain();
		}

		// Step 4: await in-flight #starting / #stopping, wait for actual agy exit, close resources.
		if (this.#starting) {
			// If a child already spawned and is mid-initialize, kill it so #starting unblocks promptly.
			this.#conn?.kill();
			await this.#starting.catch(() => {});
		}
		if (this.#stopping) {
			await this.#stopping.catch(() => {});
		}
		if (this.#conn) {
			const conn = this.#conn;
			this.#conn = undefined;
			this.#liveSessions.clear();
			await conn.stop().catch(() => {});
			this.#liveConns.delete(conn);
		}

		const mcp = this.#mcp;
		this.#mcp = undefined;
		if (mcp) await mcp.close().catch(() => {});

		const catalogProxy = this.#catalogProxy;
		this.#catalogProxy = undefined;
		if (catalogProxy) await catalogProxy.close().catch(() => {});

		this.#inProcessEndpoint.close(reason);

		const ipcServer = this.#ipcServer;
		this.#ipcServer = null;
		if (ipcServer) await ipcServer.close().catch(() => {});

		if (this.#descriptorPath) {
			removeBrokerDescriptor(this.#descriptorPath, this.#brokerId);
			this.#descriptorPath = undefined;
		}
		this.#descriptor = undefined;

		if (this.#exitHookRegistered) {
			this.#exitHookRegistered = false;
			process.removeListener("exit", this.#exitCleanup);
		}
	}

	// ---------------------------------------------------------------------------
	// BrokerServerHandler implementation
	// ---------------------------------------------------------------------------

	onHello(
		_hello: Omit<HelloMessage, "type" | "token">,
		channel: BrokerClientChannel,
	): BrokerHelloAckData {
		if (this.#startupPhase === "preload") throw new Error("Cannot attach a client during catalog preload");
		this.#startupPhase = "runtime";
		if (this.#closing) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}
		this.#clients.set(channel.clientId, {
			channel,
			pendingMcp: new Set<string>(),
		});
		return {
			frozenTools: this.#getFrozenToolSummaries(),
			liveAgyPid: this.#liveAgyPid(),
		};
	}

	async onRequest(client: BrokerClientChannel, payload: ClientRequestPayload): Promise<unknown> {
		try {
			switch (payload.type) {
				case "broker.status":
					return this.getStatus();
				case "catalog.get":
					return await this.#handleCatalogGet(payload.forceRefresh === true);
				case "turn.start":
					return await this.#handleTurnStart(client, payload.params);
				case "turn.cancel":
					return this.#handleTurnCancel(client, payload, /* fromRequest */ true);
				case "session.release":
					return this.#handleSessionRelease(client, payload.sessionId, payload.close !== false);
			}
		} catch (err) {
			if (err instanceof AcpAuthError) throw new BrokerError("ACP_AUTH_REQUIRED", err.message);
			throw err;
		}
	}

	onNotify(client: BrokerClientChannel, payload: ClientNotificationPayload): void {
		switch (payload.type) {
			case "mcp.tool_result":
				this.#handleMcpToolResult(client, payload);
				return;
			case "turn.cancel":
				this.#handleTurnCancel(client, payload, /* fromRequest */ false);
				return;
		}
	}

	onDisconnect(client: BrokerClientChannel, reason: string): void {
		const connected = this.#clients.get(client.clientId);
		if (!connected) return;
		this.#clients.delete(client.clientId);
		this.#log("broker-client-disconnected", { clientId: client.clientId, role: client.role, reason });

		// Wake close() drain waiter if all external IPC clients have disconnected.
		if (!this.#ipcServer || this.#ipcServer.clientCount === 0) {
			for (const wake of [...this.#ipcDrainWaiters]) wake();
		}

		// Abort all in-flight MCP calls belonging to this client (FI-9).
		for (const callId of [...connected.pendingMcp]) {
			const pending = this.#pendingMcp.get(callId);
			if (!pending) continue;
			this.#settlePendingMcpError(pending, new Error(`Owning client disconnected: ${reason}`), /* notifyClient */ false);
		}

		// Cancel & best-effort close sessions owned by this client.
		for (const [sid, owned] of [...this.#sessions.entries()]) {
			if (owned.clientId !== client.clientId) continue;
			if (owned.state.kind === "running") {
				const turn = owned.state.turn;
				this.#abortTurnMcpCalls(turn, "owning client disconnected", /* notifyClient */ false);
				this.#runningTurnToSession.delete(turn.turnId);
				this.#inFlightTurns.delete(turn.turnId);
				if (this.#conn?.alive && owned.generation === this.#generation) {
					this.#conn.cancel(sid);
					void this.#conn.closeSession(sid).catch(() => {});
				}
				this.#liveSessions.delete(sid);
				this.#sessions.delete(sid);
			} else if (owned.state.kind === "cancelling") {
				clearTimeout(owned.state.cancelTimer);
				const turn = owned.state.turn;
				this.#abortTurnMcpCalls(turn, "owning client disconnected", /* notifyClient */ false);
				this.#runningTurnToSession.delete(turn.turnId);
				this.#inFlightTurns.delete(turn.turnId);
				owned.state = { kind: "tainted", reason: "client-disconnected-while-cancelling" };
				if (this.#conn?.alive && owned.generation === this.#generation) {
					void this.#conn.closeSession(sid).catch(() => {});
				}
				this.#liveSessions.delete(sid);
			} else if (owned.state.kind === "reserving") {
				// Only the opener can release this lock, after the reopen RPC settles.
				this.#recordPendingTurnCancel(owned.state.turnId);
			} else if (owned.state.kind === "idle") {
				if (this.#conn?.alive && owned.generation === this.#generation) {
					void this.#conn.closeSession(sid).catch(() => {});
				}
				this.#liveSessions.delete(sid);
				this.#sessions.delete(sid);
			} else if (owned.state.kind === "tainted") {
				// Keep tainted tombstone irreversible; still best-effort close if live.
				if (this.#liveSessions.has(sid) && this.#conn?.alive && owned.generation === this.#generation) {
					void this.#conn.closeSession(sid).catch(() => {});
				}
				this.#liveSessions.delete(sid);
			}
		}

		this.#maybeDrainIdleAndPendingRestart();
	}

	// ---------------------------------------------------------------------------
	// Physical backend lifecycle (D-2, D-3, D-4, INV-1, INV-2, INV-3)
	// ---------------------------------------------------------------------------

	#readProfileKey(): ProcessProfileKey {
		const bin = typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin;
		const fullMcpOutput = typeof this.#opts.fullMcpOutput === "function"
			? this.#opts.fullMcpOutput()
			: this.#opts.fullMcpOutput !== false;
		const noAutoCompaction = typeof this.#opts.noAutoCompaction === "function"
			? this.#opts.noAutoCompaction()
			: this.#opts.noAutoCompaction !== false;
		const agentProfile = typeof this.#opts.agentProfile === "function"
			? this.#opts.agentProfile()
			: this.#opts.agentProfile !== false;
		return { bin, fullMcpOutput, noAutoCompaction, agentProfile };
	}

	#buildFrozenCatalog(): FrozenToolEntry[] {
		const initialTools = this.#startupPhase === "preload" ? [] : this.#opts.getInitialTools();
		const entries: FrozenToolEntry[] = [];
		const seen = new Set<string>();

		const addTool = (name: string, description: string, rawParams: object | undefined): void => {
			if (!name || seen.has(name)) return;
			seen.add(name);
			const inputSchema = bridgeInputSchema(rawParams);
			entries.push({
				name,
				description,
				inputSchema,
				schemaHash: canonicalSchemaHash(inputSchema),
			});
		};

		for (const tool of initialTools) {
			if (!tool.name || UNBRIDGED_TOOLS.has(tool.name)) continue;
			addTool(tool.name, tool.description ?? tool.name, tool.parameters);
		}
		if (!seen.has(PARALLEL_TOOL_NAME)) {
			addTool(PARALLEL_TOOL_INFO.name, PARALLEL_TOOL_INFO.description, PARALLEL_TOOL_INFO.parameters);
		}
		if (!seen.has(PI_CALL_TOOL_NAME)) {
			addTool(PI_CALL_TOOL_INFO.name, PI_CALL_TOOL_INFO.description, PI_CALL_TOOL_INFO.parameters);
		}
		if (!seen.has(POLL_TOOL_NAME)) {
			const inputSchema = { ...POLL_TOOL_SCHEMA };
			entries.push({
				name: POLL_TOOL_NAME,
				description: "Fetch a slow pi tool result using the callId from a STILL RUNNING response.",
				inputSchema,
				schemaHash: canonicalSchemaHash(inputSchema),
			});
			seen.add(POLL_TOOL_NAME);
		}
		return entries;
	}

	#getFrozenToolSummaries(): FrozenToolSummary[] {
		return (this.#frozenCatalog ?? this.#buildFrozenCatalog()).map(({ name, schemaHash }) => ({ name, schemaHash }));
	}

	#broadcastBackendExit(generation: number, reason: string): void {
		this.#frozenCatalog = undefined;
		let frozenTools: FrozenToolSummary[] = [];
		try {
			frozenTools = this.#getFrozenToolSummaries();
		} catch (err) {
			this.#log("broker-tool-refresh-failed", { message: describe(err) });
		}
		this.#broadcast({ type: "backend.exited", generation, reason, frozenTools });
	}

	async #ensureConnection(cwd: string): Promise<{ conn: AcpConnection; generation: number }> {
		if (this.#closing) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}
		// D-2: NEVER spawn a new generation while an old agy is still stopping!
		while (this.#stopping || (!this.#starting && this.#conn && !this.#conn.alive)) {
			// A failed transport is unusable before the OS process exits.
			await (this.#stopping ?? this.#stopBackendForRestart("transport-failed"));
			if (this.#closing) {
				throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
			}
		}
		if (this.#starting) {
			return this.#starting;
		}
		if (this.#conn?.alive) {
			return { conn: this.#conn, generation: this.#generation };
		}

		// INV-1: single-flight #starting shared by all concurrent callers.
		const starting = this.#startConnection(cwd);
		this.#starting = starting;
		const clear = (): void => {
			if (this.#starting === starting) this.#starting = undefined;
		};
		void starting.then(clear, clear);
		return starting;
	}

	async #startConnection(cwd: string): Promise<{ conn: AcpConnection; generation: number }> {
		// D-4: Read ProcessProfileKey snapshot synchronously and clear pendingRestart at snapshot entry.
		const profileKey = this.#readProfileKey();
		this.#pendingRestart = false;

		const assertNotClosing = (): void => {
			if (this.#closing) {
				throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
			}
		};
		assertNotClosing();

		const frozenEntries = this.#buildFrozenCatalog();

		const nextGen = this.#generation + 1;
		let mcpHandle: McpServerHandle | undefined;
		let conn: AcpConnection | undefined;

		try {
			// 1. Start single pi-bridge MCP server for this generation.
			const mcpStart = await startMcpServer({
				listTools: () =>
					frozenEntries.map((entry) => ({
						name: entry.name,
						description: entry.description,
						inputSchema: entry.inputSchema,
					})),
				onToolCall: (callId, name, args, signal, meta) =>
					this.#handleMcpToolCall(nextGen, callId, name, args, signal, meta),
			});
			if (!mcpStart.ok) {
				throw new BrokerError("BACKEND_START_FAILED", `Cannot start pi-bridge MCP server: ${mcpStart.reason}`);
			}
			mcpHandle = mcpStart.handle;
			assertNotClosing();

			const launch = this.#opts.binArgs ? { bin: profileKey.bin } : resolveAgyLaunch(profileKey.bin);
			const extraEnv = { ...this.#opts.extraEnv, ...launch.extraEnv };

			// 3. Start CatalogProxy when !binArgs && noAutoCompaction.
			let binArgs = this.#opts.binArgs;
			const useCatalogProxy = !binArgs && profileKey.noAutoCompaction;
			if (useCatalogProxy) {
				this.#catalogProxy ??= new CatalogProxy({
					upstream: this.#opts.cloudCodeUpstream,
					env: { ...process.env, ...extraEnv },
					log: (msg, data) => this.#log(msg, data),
				});
				const endpoint = await this.#catalogProxy.start();
				assertNotClosing();
				binArgs = ["acp", "--cloud_code_endpoint", endpoint];
			}

			// 4. Install single standard agent profile (no orchestrator branch, DEC-1).
			let agent: string | undefined;
			if (!this.#opts.binArgs && profileKey.agentProfile) {
				agent = installAgentProfile(
					frozenEntries.map((entry) => entry.name),
					{
						dir: this.#opts.agentProfileDir,
						log: (msg, data) => this.#log(msg, data),
					},
				);
			}
			assertNotClosing();

			// 5. Create and start AcpConnection.
			const gen = nextGen;
			const mcpServerEntry: AcpMcpServer = {
				name: PI_BRIDGE_SERVER,
				type: "http",
				url: `http://127.0.0.1:${mcpHandle.port}/mcp`,
				headers: [{ name: TOKEN_HEADER, value: mcpHandle.token }],
			};

			let published = false;
			const log = (msg: string, data?: unknown) => this.#log(msg, data);
			conn = await startAgyBackend({
				installation: profileKey.bin, source: launch.bin, binArgs: this.#opts.binArgs,
				fullMcpOutput: profileKey.fullMcpOutput, contextUnlock: profileKey.noAutoCompaction,
				deriveBin: this.#opts.deriveBin, assertOpen: assertNotClosing, log,
			}, (bin) => {
				const attempt = new AcpConnection({
					bin, binArgs, agent, extraEnv, log,
					contextMode: useCatalogProxy ? "pi" : "native",
					onContextSample: this.#opts.onContextSample,
					cwd: cwd || this.#opts.defaultCwd || process.cwd(),
					requireSessionId: true,
					mcpServers: () => [mcpServerEntry],
					onPermissionRequest: (req) => this.#handlePermissionRequest(gen, req),
					onUpdate: (sessionId, update) => this.#handleAcpUpdate(gen, sessionId, update),
					onExit: (info) => {
						this.#liveConns.delete(attempt);
						if (published) this.#onAcpExit(gen, attempt, info);
					},
				});
				this.#generation = gen;
				conn = attempt;
				this.#conn = attempt;
				this.#liveConns.add(attempt);
				this.#spawnCount += 1;
				this.#maxLiveAgy = Math.max(this.#maxLiveAgy, this.#liveConns.size);
				log("broker-spawn-agy", { generation: gen, bin, agent: agent ?? null, noAutoCompaction: useCatalogProxy });
				return attempt;
			});
			assertNotClosing();
			if (!conn.alive) throw new BrokerError("BACKEND_START_FAILED", "Antigravity CLI exited during startup");
			this.#mcp = mcpHandle;
			this.#frozenCatalog = frozenEntries;
			this.#liveSessions.clear();
			published = true;
			return { conn, generation: gen };
		} catch (err) {
			if (conn) {
				await conn.stop().catch(() => {});
				this.#liveConns.delete(conn);
				if (this.#conn === conn) {
					this.#conn = undefined;
					this.#liveSessions.clear();
				}
			}
			if (mcpHandle) {
				if (this.#mcp === mcpHandle) this.#mcp = undefined;
				await mcpHandle.close().catch(() => {});
			}
			if (!this.#conn) this.#pendingRestart = false;
			if (isBrokerError(err) || err instanceof AcpAuthError) throw err;
			throw new BrokerError("BACKEND_START_FAILED", `Cannot start Antigravity backend: ${describe(err)}`);
		}
	}

	/** Tear down the current backend via explicit `#stopping` barrier (D-2). */
	#stopBackendForRestart(reason: string): Promise<void> {
		if (this.#stopping) return this.#stopping;
		const conn = this.#conn;
		if (!conn) return Promise.resolve();
		this.#clearIdleTimer();
		this.#pendingRestart = false;

		const stoppingGen = this.#generation;
		this.#log("broker-stopping-backend", { reason, generation: stoppingGen, pid: conn.pid });

		let resolveStopping!: () => void;
		const stoppingPromise = new Promise<void>((resolve) => {
			resolveStopping = resolve;
		});
		this.#stopping = stoppingPromise;

		void (async () => {
			try {
				await conn.stop();
			} catch (err) {
				this.#log("broker-stop-backend-error", { reason, message: describe(err) });
			} finally {
				this.#liveConns.delete(conn);
				if (this.#conn === conn) {
					this.#conn = undefined;
					this.#liveSessions.clear();
					// Normally onExit already released this generation and notified clients.
					this.#broadcastBackendExit(stoppingGen, reason);
				}
				const mcp = this.#mcp;
				this.#mcp = undefined;
				if (mcp) {
					await mcp.close().catch(() => {});
				}
				if (this.#stopping === stoppingPromise) {
					this.#stopping = undefined;
				}
				resolveStopping();
			}
		})();

		return stoppingPromise;
	}

	#onAcpExit(gen: number, conn: AcpConnection, info: AcpExitInfo): void {
		if (gen !== this.#generation || this.#conn !== conn) return;

		this.#log("broker-agy-exited", {
			generation: gen,
			code: info.code,
			signal: info.signal,
			reason: info.reason,
		});

		this.#conn = undefined;
		this.#liveSessions.clear();
		// D-4: Clear pendingRestart on unexpected exit so status never stays stuck.
		this.#pendingRestart = false;
		this.#clearIdleTimer();

		// Close the dead generation's MCP server asynchronously (unless #stopBackendForRestart owns it).
		if (!this.#stopping && this.#mcp) {
			const oldMcp = this.#mcp;
			this.#mcp = undefined;
			void oldMcp.close().catch(() => {});
		}

		// Abort all in-flight MCP calls for this generation.
		this.#abortAllMcpForGeneration(gen, `Antigravity CLI exited (${info.reason})`);
		this.#broadcastBackendExit(gen, info.reason);

		// D-5: Only `cancelling` sessions become irreversibly `tainted`; `running` / `reserving`
		// sessions revert to `idle` so they can attempt `session/resume` on `generation + 1`.
		for (const owned of this.#sessions.values()) {
			if (owned.generation !== gen) continue;
			if (owned.state.kind === "cancelling") {
				clearTimeout(owned.state.cancelTimer);
				const turn = owned.state.turn;
				this.#runningTurnToSession.delete(turn.turnId);
				this.#inFlightTurns.delete(turn.turnId);
				owned.state = { kind: "tainted", reason: "backend-exited-while-cancelling" };
				const client = this.#clients.get(owned.clientId);
				client?.channel.sendEvent({
					type: "turn.done",
					sessionId: owned.sessionId,
					turnId: turn.turnId,
					generation: gen,
					stopReason: "cancelled",
					promptDelivered: false,
					tainted: true,
					reason: "backend-exited-while-cancelling",
				});
			} else if (owned.state.kind === "running") {
				const turn = owned.state.turn;
				this.#runningTurnToSession.delete(turn.turnId);
				this.#inFlightTurns.delete(turn.turnId);
				owned.state = { kind: "idle" };
				const client = this.#clients.get(owned.clientId);
				client?.channel.sendEvent({
					type: "turn.failed",
					sessionId: owned.sessionId,
					turnId: turn.turnId,
					generation: gen,
					code: "BACKEND_EXITED",
					message: `Antigravity CLI exited mid-turn (${info.reason}); it restarts on the next turn`,
				});
			} else if (owned.state.kind === "reserving") {
				owned.state = { kind: "idle" };
			}
		}
	}

	// ---------------------------------------------------------------------------
	// Cold bootstrap gate (Experiment C1-3: loop-recheck leader election)
	// ---------------------------------------------------------------------------

	async #withBootstrapGate<T>(
		gen: number,
		checkCancelled: () => void,
		openSession: () => Promise<T>,
	): Promise<T> {
		while (this.#bootstrapDoneGen !== gen) {
			if (this.#closing) {
				throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
			}
			if (this.#generation !== gen || !this.#conn?.alive) {
				throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited during cold bootstrap");
			}
			checkCancelled();

			if (this.#bootstrapFlight) {
				await this.#bootstrapFlight.catch(() => {});
				continue;
			}

			let done!: () => void;
			const flight = new Promise<void>((resolve) => {
				done = resolve;
			});
			this.#bootstrapFlight = flight;
			try {
				const result = await openSession();
				if (this.#generation === gen && this.#conn?.alive) {
					this.#bootstrapDoneGen = gen;
				}
				return result;
			} finally {
				if (this.#bootstrapFlight === flight) {
					this.#bootstrapFlight = undefined;
				}
				done();
			}
		}

		if (this.#closing) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}
		if (this.#generation !== gen || !this.#conn?.alive) {
			throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited");
		}
		checkCancelled();
		return openSession();
	}

	// ---------------------------------------------------------------------------
	// Turn execution, 5-state session ownership (D-1), and cancel isolation
	// ---------------------------------------------------------------------------

	async #handleTurnStart(client: BrokerClientChannel, params: TurnStartParams): Promise<TurnStartAck> {
		if (this.#closing) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}

		// DEC-1: Reject hidden models immediately BEFORE spawning `agy`.
		if (isHiddenAgyModel(params.modelSlug)) {
			throw new BrokerError(
				"UNSUPPORTED_MODEL",
				`Model "${params.modelSlug}" is unsupported in shared-agy mode; use Pi's native orchestration mode instead.`,
			);
		}

		// D-6: Check pre-Ack cancel before starting backend work.
		const checkNotCancelled = (): void => {
			if (this.#pendingTurnCancels.has(params.turnId)) {
				this.#pendingTurnCancels.delete(params.turnId);
				throw new BrokerError("INTERNAL_ERROR", "Turn cancelled before start", { cancelled: true });
			}
			if (!this.#clients.has(client.clientId)) {
				throw new BrokerError("BROKER_UNAVAILABLE", "Client disconnected before turn start");
			}
		};
		checkNotCancelled();

		this.#clearIdleTimer();
		this.#inFlightTurns.add(params.turnId);
		let handedOffToPrompt = false;

		try {
			const { conn, generation: gen } = await this.#ensureConnection(params.cwd);
			if (this.#closing) {
				throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
			}
			if (this.#generation !== gen || this.#conn !== conn || !conn.alive) {
				throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited before session open");
			}
			checkNotCancelled();

			const mismatch = contextMismatch(params.contextMode, conn.contextMode);
			if (mismatch) throw new BrokerError("CONTEXT_MODE_MISMATCH", mismatch);

			const { owned, sessionMode, createdSession } = await this.#openOrReuseSession(
				client,
				conn,
				gen,
				params,
				checkNotCancelled,
			);

			// Final pre-running checks (D-5, D-6).
			if (this.#closing) {
				if (owned.state.kind === "reserving") owned.state = { kind: "idle" };
				throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
			}
			if (this.#generation !== gen || this.#conn !== conn || !conn.alive) {
				if (owned.state.kind === "reserving") owned.state = { kind: "idle" };
				throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited");
			}
			if (this.#pendingTurnCancels.has(params.turnId) || !this.#clients.has(client.clientId)) {
				this.#pendingTurnCancels.delete(params.turnId);
				if (createdSession || owned.state.kind === "reserving") {
					void conn.closeSession(owned.sessionId).catch(() => {});
					this.#liveSessions.delete(owned.sessionId);
					this.#sessions.delete(owned.sessionId);
				}
				throw new BrokerError("INTERNAL_ERROR", "Turn cancelled before prompt", { cancelled: true });
			}

			const activeTurn: BrokerActiveTurn = {
				turnId: params.turnId,
				generation: gen,
				clientId: client.clientId,
				sessionId: owned.sessionId,
				skipPermissions: params.skipPermissions,
				priming: false,
				inFlightMcp: new Set<string>(),
			};
			owned.state = { kind: "running", turn: activeTurn };
			this.#runningTurnToSession.set(params.turnId, owned.sessionId);

			const input: TurnPromptInput = sessionMode === "fallback" && params.fallback
				? {
					prompt: params.fallback.prompt,
					images: params.fallback.images,
					contextBlock: params.fallback.contextBlock,
					parts: params.fallback.parts,
				}
				: {
					prompt: params.prompt,
					images: params.images,
					contextBlock: params.contextBlock,
					parts: params.parts,
				};

			const ack: TurnStartAck = {
				sessionId: owned.sessionId,
				sessionMode,
				createdSession,
				generation: gen,
				serverPid: conn.pid,
				frozenTools: this.#getFrozenToolSummaries(),
			};

			handedOffToPrompt = true;
			// Schedule prompt execution asynchronously after TurnStartAck resolves.
			queueMicrotask(() => {
				void this.#runTurnPrompt(client, conn, gen, owned, activeTurn, params, input);
			});

			return ack;
		} finally {
			if (!handedOffToPrompt) {
				this.#inFlightTurns.delete(params.turnId);
				this.#maybeDrainIdleAndPendingRestart();
			}
		}
	}

	async #openOrReuseSession(
		client: BrokerClientChannel,
		conn: AcpConnection,
		gen: number,
		params: TurnStartParams,
		checkNotCancelled: () => void,
	): Promise<{
		owned: OwnedAcpSession;
		sessionMode: TurnStartAck["sessionMode"];
		createdSession: boolean;
	}> {
		const requestedSid = params.conversationId && params.conversationId.length > 0 ? params.conversationId : null;
		let mustFallback = false;

		if (requestedSid) {
			const existing = this.#sessions.get(requestedSid);

			if (existing && existing.state.kind === "tainted") {
				if (!params.fallback) {
					throw new BrokerError(
						"SESSION_TAINTED",
						`ACP session "${requestedSid}" is tainted (${existing.state.reason}) and cannot be reused`,
					);
				}
				mustFallback = true;
			} else if (
				existing &&
				(existing.clientId !== client.clientId ||
					existing.piSessionId !== params.piSessionId ||
					existing.state.kind !== "idle")
			) {
				if (!params.fallback) {
					throw new BrokerError(
						"SESSION_OWNED_BY_OTHER",
						`ACP session "${requestedSid}" is owned or currently active`,
					);
				}
				mustFallback = true;
			} else if (!this.#storeMatches(requestedSid, params.expectedStep)) {
				this.#log("broker-session-store-mismatch", { sessionId: requestedSid, expectedStep: params.expectedStep });
				mustFallback = true;
			} else if (existing && existing.generation === gen && this.#liveSessions.has(requestedSid)) {
				// Fast path: already live in this exact generation and idle.
				return { owned: existing, sessionMode: "reused", createdSession: false };
			} else {
				// D-1: Synchronously transition to `reserving` BEFORE any `await`!
				const prevOwned = existing;
				const reservedOwned: OwnedAcpSession = {
					sessionId: requestedSid,
					clientId: client.clientId,
					piSessionId: params.piSessionId,
					cwd: params.cwd,
					generation: gen,
					state: {
						kind: "reserving",
						turnId: params.turnId,
						clientId: client.clientId,
						generation: gen,
					},
				};
				this.#sessions.set(requestedSid, reservedOwned);

				const restoreReservation = (): void => {
					if (this.#sessions.get(requestedSid) !== reservedOwned) return;
					if (prevOwned && this.#clients.has(prevOwned.clientId)) {
						this.#sessions.set(requestedSid, prevOwned);
					} else {
						this.#sessions.delete(requestedSid);
					}
				};

				try {
					const reopenMode = await this.#withBootstrapGate(gen, checkNotCancelled, () =>
						conn.reopenSession(requestedSid, params.cwd, {
							systemPromptAppend: params.systemPromptAppend,
						}),
					);
					// A successful RPC opened a physical session even if its owner left.
					// Send close before restoring the reservation and admitting another opener.
					try {
						if (this.#generation !== gen || this.#conn !== conn || !conn.alive) {
							throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited during session reopen");
						}
						if (this.#closing) throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
						checkNotCancelled();
					} catch (err) {
						void conn.closeSession(requestedSid).catch(() => {});
						throw err;
					}

					this.#liveSessions.add(requestedSid);
					return { owned: reservedOwned, sessionMode: reopenMode, createdSession: false };
				} catch (err) {
					restoreReservation();
					if (isBrokerError(err) || err instanceof AcpAuthError) throw err;
					if (this.#closing) {
						throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
					}
					if (this.#generation !== gen || this.#conn !== conn || !conn.alive) {
						throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited during session reopen");
					}
					checkNotCancelled();
					this.#log("broker-session-reopen-failed", {
						sessionId: requestedSid,
						message: describe(err),
					});
					mustFallback = true;
				}
			}
		}

		if (requestedSid && params.contextMode === "pi" && (!params.fallback || params.fallback.replayIncomplete)) {
			throw new BrokerError("INCOMPLETE_REPLAY", INCOMPLETE_REPLAY);
		}

		// Fresh session (`new` or `fallback`).
		const created = await this.#withBootstrapGate(gen, checkNotCancelled, () =>
			conn.newSession(params.cwd, {
				systemPromptAppend: params.systemPromptAppend,
			}),
		);

		// D-5: Verify generation/connection before mutating `#liveSessions` or `#sessions`.
		if (this.#generation !== gen || this.#conn !== conn || !conn.alive) {
			throw new BrokerError("BACKEND_EXITED", "Antigravity backend exited during session/new");
		}
		if (this.#closing) {
			void conn.closeSession(created.sessionId).catch(() => {});
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}
		if (this.#pendingTurnCancels.has(params.turnId) || !this.#clients.has(client.clientId)) {
			this.#pendingTurnCancels.delete(params.turnId);
			void conn.closeSession(created.sessionId).catch(() => {});
			throw new BrokerError("INTERNAL_ERROR", "Turn cancelled during session/new", { cancelled: true });
		}

		this.#liveSessions.add(created.sessionId);
		const owned: OwnedAcpSession = {
			sessionId: created.sessionId,
			clientId: client.clientId,
			piSessionId: params.piSessionId,
			cwd: params.cwd,
			generation: gen,
			state: { kind: "idle" },
		};
		this.#sessions.set(created.sessionId, owned);
		return {
			owned,
			sessionMode: requestedSid || mustFallback ? "fallback" : "new",
			createdSession: true,
		};
	}

	async #runTurnPrompt(
		client: BrokerClientChannel,
		conn: AcpConnection,
		gen: number,
		owned: OwnedAcpSession,
		activeTurn: BrokerActiveTurn,
		params: TurnStartParams,
		input: TurnPromptInput,
	): Promise<void> {
		const sid = owned.sessionId;
		const turnId = activeTurn.turnId;
		let finalPromptSent = false;
		let finalPromptCursor = -1;
		let dbPath: string | undefined;

		const isStillActive = (): boolean =>
			this.#generation === gen &&
			this.#conn === conn &&
			(owned.state.kind === "running" || owned.state.kind === "cancelling") &&
			owned.state.turn === activeTurn;
		const isCancelling = (): boolean => owned.state.kind === "cancelling";

		const finishAsIdle = (): void => {
			if (owned.state.kind === "cancelling" && owned.state.turn === activeTurn) {
				clearTimeout(owned.state.cancelTimer);
			}
			if ((owned.state.kind === "running" || owned.state.kind === "cancelling") && owned.state.turn === activeTurn) {
				owned.state = { kind: "idle" };
			}
			this.#runningTurnToSession.delete(turnId);
			this.#inFlightTurns.delete(turnId);
			this.#maybeDrainIdleAndPendingRestart();
		};

		const emitDone = (stopReason: string, usage?: import("../driver-types.js").AgyUsage): void => {
			const target = this.#clients.get(client.clientId);
			target?.channel.sendEvent({
				type: "turn.done",
				sessionId: sid,
				turnId,
				generation: gen,
				stopReason,
				promptDelivered: finalPromptSent && (
					stopReason !== "cancelled" || !dbPath || userInputSince(dbPath, finalPromptCursor) === true
				),
				...(usage ? { usage } : {}),
			});
		};

		const emitFailed = (code: import("./protocol.js").BrokerErrorCode, message: string): void => {
			const target = this.#clients.get(client.clientId);
			target?.channel.sendEvent({
				type: "turn.failed",
				sessionId: sid,
				turnId,
				generation: gen,
				code,
				message,
			});
		};

		try {
			if (!isStillActive()) return;
			if (this.#pendingTurnCancels.delete(turnId) || isCancelling()) {
				this.#abortTurnMcpCalls(activeTurn, "turn cancelled");
				finishAsIdle();
				emitDone("cancelled");
				return;
			}

			// 1. Model & mode config options.
			try {
				await conn.setConfigOption(sid, "model", params.modelSlug);
			} catch (err) {
				if (!isStillActive()) return;
				this.#abortTurnMcpCalls(activeTurn, "model selection failed");
				const wasCancelling = isCancelling();
				finishAsIdle();
				if (wasCancelling) emitDone("cancelled");
				else if (err instanceof AcpAuthError) emitFailed("ACP_AUTH_REQUIRED", err.message);
				else emitFailed("INTERNAL_ERROR", `Antigravity model selection failed: ${describe(err)}`);
				return;
			}

			if (!isStillActive()) return;
			if (this.#pendingTurnCancels.delete(turnId) || isCancelling()) {
				this.#abortTurnMcpCalls(activeTurn, "turn cancelled");
				finishAsIdle();
				emitDone("cancelled");
				return;
			}

			try {
				await conn.setConfigOption(sid, "mode", params.mode);
			} catch (err) {
				if (err instanceof AcpAuthError) throw err;
				this.#log("broker-mode-apply-failed", { sessionId: sid, message: describe(err) });
			}

			if (!isStillActive()) return;
			if (this.#pendingTurnCancels.delete(turnId) || isCancelling()) {
				this.#abortTurnMcpCalls(activeTurn, "turn cancelled");
				finishAsIdle();
				emitDone("cancelled");
				return;
			}

			// 2. Deliver earlier transcript parts (priming = true; non-usage updates dropped).
			const parts = input.parts ?? [];
			for (let i = 0; i < parts.length; i++) {
				const part = parts[i]!;
				activeTurn.priming = true;
				const partResult = await conn.prompt(sid, part.prompt, [], part.contextBlock);
				if (!isStillActive()) return;
				if (isCancelling() || partResult.stopReason === "cancelled") {
					this.#abortTurnMcpCalls(activeTurn, "turn cancelled");
					finishAsIdle();
					emitDone("cancelled");
					return;
				}
				if (partResult.stopReason === "refusal" || partResult.stopReason === "max_turn_requests") {
					this.#abortTurnMcpCalls(activeTurn, "priming part rejected");
					finishAsIdle();
					emitFailed(
						"INTERNAL_ERROR",
						`Antigravity rejected part ${i + 1} of ${parts.length + 1} of the transcript: ${partResult.stopReason}`,
					);
					return;
				}
			}
			activeTurn.priming = false;

			if (!isStillActive()) return;
			if (this.#pendingTurnCancels.delete(turnId) || isCancelling()) {
				this.#abortTurnMcpCalls(activeTurn, "turn cancelled");
				finishAsIdle();
				emitDone("cancelled");
				return;
			}

			// 3. Final prompt RPC.
			const images = input.images ? input.images.map((img) => ({ ...img })) : [];
			// Priming parts write user-input rows too. Only later rows prove final delivery.
			const dir = this.#opts.conversationsDir?.();
			dbPath = dir ? conversationDbPath(dir, sid) : undefined;
			finalPromptCursor = dbPath ? lastStepIdx(dbPath) : -1;
			finalPromptSent = true;
			const res = await conn.prompt(sid, input.prompt, images, input.contextBlock);
			if (!isStillActive()) return;

			this.#abortTurnMcpCalls(activeTurn, "turn completed");
			const wasCancelling = isCancelling();
			finishAsIdle();
			emitDone(wasCancelling ? "cancelled" : res.stopReason, res.usage);
		} catch (err) {
			if (!isStillActive()) return;
			this.#abortTurnMcpCalls(activeTurn, "turn failed");
			const wasCancelling = isCancelling();
			finishAsIdle();
			if (wasCancelling) {
				emitDone("cancelled");
			} else {
				emitFailed(err instanceof AcpAuthError ? "ACP_AUTH_REQUIRED" : "INTERNAL_ERROR", `Antigravity prompt failed: ${describe(err)}`);
			}
		}
	}

	#handleTurnCancel(
		client: BrokerClientChannel,
		payload: { turnId: string; sessionId?: string; generation?: number; reason?: string },
		fromRequest: boolean,
	): { cancelled: boolean; pending?: boolean; stale?: boolean } {
		const { turnId, sessionId, generation, reason } = payload;

		// Stale generation check (INV-6).
		if (generation !== undefined && generation > 0 && generation !== this.#generation) {
			this.#log("broker-cancel-stale-generation", {
				turnId,
				generation,
				currentGeneration: this.#generation,
			});
			if (fromRequest) {
				throw new BrokerError("STALE_GENERATION", `Stale generation ${generation} (current ${this.#generation})`);
			}
			return { cancelled: false, stale: true };
		}

		// Locate running session by turnId first (supports D-6 when sessionId wasn't known yet).
		const mappedSid = this.#runningTurnToSession.get(turnId) ?? sessionId;
		const owned = mappedSid ? this.#sessions.get(mappedSid) : undefined;

		if (
			owned &&
			owned.clientId === client.clientId &&
			owned.state.kind === "running" &&
			owned.state.turn.turnId === turnId
		) {
			if (owned.generation !== this.#generation || !this.#conn?.alive) {
				return { cancelled: false, stale: true };
			}
			const turn = owned.state.turn;
			this.#log("broker-turn-cancel", { sessionId: owned.sessionId, turnId, reason });

			// Immediately abort ALL in-flight MCP calls for this turn (FI-3, M11).
			this.#abortTurnMcpCalls(turn, reason ?? "turn cancelled");

			const cancelTimer = setTimeout(() => {
				if (owned.state.kind !== "cancelling" || owned.state.turn !== turn) return;
				this.#log("broker-cancel-timeout-tainted", { sessionId: owned.sessionId, turnId });
				owned.state = { kind: "tainted", reason: "cancel-timeout" };
				this.#runningTurnToSession.delete(turnId);
				this.#inFlightTurns.delete(turnId);
				this.#abortTurnMcpCalls(turn, "cancel timeout");
				this.#liveSessions.delete(owned.sessionId);

				// Best-effort close ONLY this session; NEVER kill the shared `agy` process (FI-4, M05)!
				if (this.#conn?.alive && owned.generation === this.#generation) {
					void this.#conn.closeSession(owned.sessionId).catch(() => {});
				}

				const target = this.#clients.get(owned.clientId);
				target?.channel.sendEvent({
					type: "turn.done",
					sessionId: owned.sessionId,
					turnId: turn.turnId,
					generation: turn.generation,
					stopReason: "cancelled",
					promptDelivered: false,
					tainted: true,
					reason: "cancel-timeout",
				});

				this.#maybeDrainIdleAndPendingRestart();
			}, this.#cancelGraceMs);
			cancelTimer.unref?.();

			owned.state = { kind: "cancelling", turn, cancelTimer };
			this.#conn.cancel(owned.sessionId);
			return { cancelled: true };
		}

		if (
			owned &&
			owned.clientId === client.clientId &&
			owned.state.kind === "cancelling" &&
			owned.state.turn.turnId === turnId
		) {
			return { cancelled: true };
		}

		// D-6: Turn is not running yet (still in #ensureConnection, #bootstrapGate, reserving, or not arrived yet).
		this.#recordPendingTurnCancel(turnId);
		return { cancelled: true, pending: true };
	}

	#handleSessionRelease(
		client: BrokerClientChannel,
		sessionId: string,
		closeRemote: boolean,
	): { released: boolean } {
		const owned = this.#sessions.get(sessionId);
		if (!owned || owned.clientId !== client.clientId) {
			return { released: false };
		}
		if (owned.state.kind === "running" || owned.state.kind === "cancelling" || owned.state.kind === "reserving") {
			return { released: false };
		}
		if (closeRemote && this.#conn?.alive && owned.generation === this.#generation && this.#liveSessions.has(sessionId)) {
			void this.#conn.closeSession(sessionId).catch(() => {});
		}
		this.#liveSessions.delete(sessionId);
		if (owned.state.kind === "idle") {
			this.#sessions.delete(sessionId);
		}
		// Keep `tainted` tombstones in `#sessions` so a tainted sessionId can never be reopened.
		return { released: true };
	}

	// ---------------------------------------------------------------------------
	// Catalog discovery (single-flight `#catalogFlight`, INV-2)
	// ---------------------------------------------------------------------------

	async #handleCatalogGet(forceRefresh: boolean): Promise<CatalogGetResult> {
		if (this.#closing) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
		}
		if (!forceRefresh && this.#cachedModels && this.#cachedModels.length > 0) {
			return { models: [...this.#cachedModels] };
		}
		if (this.#catalogFlight) {
			return this.#catalogFlight;
		}

		let flight!: Promise<CatalogGetResult>;
		flight = (async (): Promise<CatalogGetResult> => {
			this.#activeCatalogOps += 1;
			this.#clearIdleTimer();
			try {
				const cwd = this.#opts.defaultCwd ?? process.cwd();
				const { conn, generation: gen } = await this.#ensureConnection(cwd);
				if (this.#closing) {
					throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker is shutting down");
				}
				const session = await this.#withBootstrapGate(gen, () => {}, () => conn.newSession(cwd));

				const enriched = session.availableModels.map((model) => {
					const limits = this.#catalogProxy?.modelLimits(model.modelId);
					return limits ? { ...model, ...limits } : model;
				});
				const models = entriesFromAcpModels(enriched);

				// Immediately close the temporary discovery session and record in Broker's own retention if configured.
				void conn.closeSession(session.sessionId).catch(() => {});
				if (this.#opts.catalogSessionRetention) {
					this.#opts.catalogSessionRetention.created(session.sessionId, conn.pid);
					this.#opts.catalogSessionRetention.retire(session.sessionId);
				}

				// Grouping effort variants can hide a repeated upstream ID.
				if (new Set(session.availableModels.map((model) => model.modelId)).size !== session.availableModels.length) {
					throw new BrokerError("INTERNAL_ERROR", "Antigravity catalog contains a duplicate ACP model ID");
				}
				if (models.length === 0) return { models };
				if (new Set(models.map((model) => model.id)).size !== models.length) {
					throw new BrokerError("INTERNAL_ERROR", "Antigravity catalog contains a duplicate Pi model ID");
				}

				this.#cachedModels = models;
				try {
					this.#opts.onCatalogDiscovered?.(models);
				} catch (err) {
					this.#log("broker-catalog-callback-failed", { message: describe(err) });
				}
				this.#broadcast({ type: "catalog.updated", models });
				return { models: [...models] };
			} finally {
				if (this.#catalogFlight === flight) this.#catalogFlight = undefined;
				this.#activeCatalogOps -= 1;
				this.#maybeDrainIdleAndPendingRestart();
			}
		})();

		this.#catalogFlight = flight;
		return flight;
	}

	// ---------------------------------------------------------------------------
	// ACP callbacks & MCP tools/call routing (INV-4, INV-6)
	// ---------------------------------------------------------------------------

	#handlePermissionRequest(gen: number, req: AcpPermissionRequest): PermissionResponse {
		const cancelled: PermissionResponse = { outcome: { outcome: "cancelled" } };
		if (this.#closing || gen !== this.#generation || !req.sessionId) {
			return cancelled;
		}
		const owned = this.#sessions.get(req.sessionId);
		if (!owned || owned.generation !== gen || owned.state.kind !== "running" || owned.state.turn.priming) {
			this.#log("broker-permission-fail-closed", {
				sessionId: req.sessionId,
				state: owned?.state.kind ?? "missing",
			});
			return cancelled;
		}

		const toolName = req.toolCall?.name ?? "";
		const isBridgeTool = toolName.startsWith(`mcp_${PI_BRIDGE_SERVER}_`);
		const findByPrefix = (prefix: string) =>
			req.options.find((opt) => typeof opt.kind === "string" && opt.kind.startsWith(prefix));

		if (isBridgeTool || owned.state.turn.skipPermissions) {
			const allow = findByPrefix("allow") ?? req.options[0];
			return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : cancelled;
		}
		const reject = findByPrefix("reject");
		return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : cancelled;
	}

	#handleAcpUpdate(gen: number, sessionId: string | null, update: unknown): void {
		if (gen !== this.#generation || !sessionId) return;
		const owned = this.#sessions.get(sessionId);
		if (!owned || owned.generation !== gen || owned.state.kind !== "running") return;

		const turn = owned.state.turn;
		if (turn.priming) {
			if (record(update).sessionUpdate !== "usage_update") return;
		}

		const client = this.#clients.get(owned.clientId);
		if (!client) return;
		client.channel.sendEvent({
			type: "turn.update",
			sessionId,
			turnId: turn.turnId,
			generation: gen,
			update,
		});
	}

	#handleMcpToolCall(
		gen: number,
		callId: string,
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
		meta?: McpToolCallMeta,
	): Promise<BridgeResult> {
		if (this.#closing) {
			return Promise.resolve({
				content: [{ type: "text", text: "Error [BROKER_SHUTTING_DOWN]: Broker is shutting down." }],
				isError: true,
			});
		}
		if (gen !== this.#generation) {
			return Promise.resolve({
				content: [{ type: "text", text: "Error [STALE_GENERATION]: Stale Antigravity backend generation." }],
				isError: true,
			});
		}

		const sid = meta?.conversationId;
		if (!sid) {
			this.#log("broker-mcp-missing-conversation-id", { callId, name });
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: "Error [UNBOUND_CONVERSATION_ID]: Missing antigravity.google/conversation_id metadata.",
					},
				],
				isError: true,
			});
		}

		const owned = this.#sessions.get(sid);
		if (!owned || owned.generation !== gen || owned.state.kind !== "running" || owned.state.turn.priming) {
			this.#log("broker-mcp-unbound-session", {
				callId,
				name,
				sessionId: sid,
				state: owned?.state.kind ?? "missing",
			});
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: `Error [UNBOUND_CONVERSATION_ID]: Session "${sid}" has no active running turn.`,
					},
				],
				isError: true,
			});
		}

		const client = this.#clients.get(owned.clientId);
		if (!client) {
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: `Error [UNBOUND_CONVERSATION_ID]: Owning client for session "${sid}" is disconnected.`,
					},
				],
				isError: true,
			});
		}

		if (signal.aborted) {
			return Promise.resolve({
				content: [{ type: "text", text: "Error: MCP request aborted before dispatch." }],
				isError: true,
			});
		}

		const turn = owned.state.turn;
		return new Promise<BridgeResult>((resolve, reject) => {
			const onHttpAbort = (): void => {
				const current = this.#pendingMcp.get(callId);
				if (!current) return;
				this.#settlePendingMcpError(current, new Error("MCP HTTP request aborted"), /* notifyClient */ true);
			};

			const cleanup = (): void => {
				signal.removeEventListener("abort", onHttpAbort);
				this.#pendingMcp.delete(callId);
				turn.inFlightMcp.delete(callId);
				client.pendingMcp.delete(callId);
			};

			const pending: PendingMcpCall = {
				callId,
				sessionId: sid,
				turnId: turn.turnId,
				generation: gen,
				clientId: client.channel.clientId,
				resolve: (result) => {
					cleanup();
					resolve(result);
				},
				reject: (err) => {
					cleanup();
					reject(err);
				},
				cleanup,
			};

			this.#pendingMcp.set(callId, pending);
			turn.inFlightMcp.add(callId);
			client.pendingMcp.add(callId);
			signal.addEventListener("abort", onHttpAbort, { once: true });

			client.channel.sendEvent({
				type: "mcp.tool_call",
				callId,
				sessionId: sid,
				turnId: turn.turnId,
				generation: gen,
				name,
				args,
			});
		});
	}

	#handleMcpToolResult(
		client: BrokerClientChannel,
		payload: Extract<ClientNotificationPayload, { type: "mcp.tool_result" }>,
	): void {
		const pending = this.#pendingMcp.get(payload.callId);
		if (!pending) {
			this.#log("broker-late-mcp-result-dropped", {
				callId: payload.callId,
				sessionId: payload.sessionId,
				turnId: payload.turnId,
			});
			return;
		}
		if (
			pending.clientId !== client.clientId ||
			pending.sessionId !== payload.sessionId ||
			pending.turnId !== payload.turnId ||
			pending.generation !== payload.generation ||
			payload.generation !== this.#generation
		) {
			this.#log("broker-mismatched-mcp-result-dropped", {
				callId: payload.callId,
				clientId: client.clientId,
				expectedClientId: pending.clientId,
			});
			return;
		}

		const owned = this.#sessions.get(payload.sessionId);
		if (!owned || owned.state.kind !== "running" || owned.state.turn.turnId !== payload.turnId) {
			this.#log("broker-inactive-turn-mcp-result-dropped", {
				callId: payload.callId,
				sessionId: payload.sessionId,
				state: owned?.state.kind ?? "missing",
			});
			return;
		}

		pending.resolve(payload.result);
	}

	#settlePendingMcpError(pending: PendingMcpCall, err: Error, notifyClient: boolean): void {
		pending.reject(err);
		if (notifyClient) {
			const client = this.#clients.get(pending.clientId);
			client?.channel.sendEvent({
				type: "mcp.tool_cancel",
				callId: pending.callId,
				sessionId: pending.sessionId,
				turnId: pending.turnId,
				generation: pending.generation,
				reason: err.message,
			});
		}
	}

	#abortTurnMcpCalls(turn: BrokerActiveTurn, reason: string, notifyClient = true): void {
		for (const callId of [...turn.inFlightMcp]) {
			const pending = this.#pendingMcp.get(callId);
			if (!pending) {
				turn.inFlightMcp.delete(callId);
				continue;
			}
			this.#settlePendingMcpError(pending, new Error(reason), notifyClient);
		}
	}

	#abortAllMcpForGeneration(gen: number, reason: string): void {
		for (const pending of [...this.#pendingMcp.values()]) {
			if (pending.generation !== gen) continue;
			this.#settlePendingMcpError(pending, new Error(reason), /* notifyClient */ true);
		}
	}

	#abortAllMcp(reason: string): void {
		for (const pending of [...this.#pendingMcp.values()]) {
			this.#settlePendingMcpError(pending, new Error(reason), /* notifyClient */ true);
		}
	}

	// ---------------------------------------------------------------------------
	// Idle timer, pendingRestart drain, helpers
	// ---------------------------------------------------------------------------

	#activeTurnCount(): number {
		let count = this.#inFlightTurns.size;
		for (const owned of this.#sessions.values()) {
			if (owned.state.kind === "running" || owned.state.kind === "cancelling") {
				if (!this.#inFlightTurns.has(owned.state.turn.turnId)) count += 1;
			} else if (owned.state.kind === "reserving") {
				if (!this.#inFlightTurns.has(owned.state.turnId)) count += 1;
			}
		}
		return count;
	}

	#hasActiveBackendWork(): boolean {
		if (this.#activeCatalogOps > 0 || this.#inFlightTurns.size > 0) return true;
		for (const owned of this.#sessions.values()) {
			if (
				owned.state.kind === "reserving" ||
				owned.state.kind === "running" ||
				owned.state.kind === "cancelling"
			) {
				return true;
			}
		}
		return false;
	}

	#idleShutdownMs(): number {
		if (this.#opts.idleShutdownMs !== undefined) {
			const ms = typeof this.#opts.idleShutdownMs === "function"
				? this.#opts.idleShutdownMs()
				: this.#opts.idleShutdownMs;
			return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
		}
		const min = typeof this.#opts.idleShutdownMin === "function"
			? this.#opts.idleShutdownMin()
			: this.#opts.idleShutdownMin;
		return typeof min === "number" && Number.isFinite(min) && min > 0 ? min * 60_000 : 0;
	}

	#maybeDrainIdleAndPendingRestart(): void {
		if (this.#closing) return;
		if (this.#hasActiveBackendWork()) {
			this.#clearIdleTimer();
			return;
		}
		if (!this.#conn?.alive || this.#starting || this.#stopping) return;

		if (this.#pendingRestart) {
			void this.#stopBackendForRestart("pending-restart");
			return;
		}

		const idleMs = this.#idleShutdownMs();
		if (idleMs <= 0) {
			this.#clearIdleTimer();
			return;
		}

		this.#clearIdleTimer();
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			if (this.#closing || this.#hasActiveBackendWork() || !this.#conn?.alive || this.#starting || this.#stopping) {
				return;
			}
			void this.#stopBackendForRestart("idle-shutdown");
		}, idleMs);
		this.#idleTimer.unref?.();
	}

	#clearIdleTimer(): void {
		if (this.#idleTimer !== undefined) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
		}
	}

	#storeMatches(sessionId: string, expectedStep?: number): boolean {
		const dir = this.#opts.conversationsDir?.();
		if (!dir) return expectedStep === undefined;
		const dbPath = conversationDbPath(dir, sessionId);
		if (!dbPath) return false;
		return expectedStep === undefined ? fs.existsSync(dbPath) : lastStepIdx(dbPath) === expectedStep;
	}

	#recordPendingTurnCancel(turnId: string): void {
		this.#pendingTurnCancels.add(turnId);
		if (this.#pendingTurnCancels.size > MAX_PENDING_TURN_CANCELS) {
			const oldest = this.#pendingTurnCancels.values().next().value;
			if (oldest !== undefined) this.#pendingTurnCancels.delete(oldest);
		}
	}

	#broadcast(event: BrokerPushEvent): void {
		this.#inProcessEndpoint.broadcast(event);
		this.#ipcServer?.broadcast(event);
	}

	#waitForIpcClientsToDrain(): Promise<void> {
		if (!this.#ipcServer || this.#ipcServer.clientCount === 0 || this.#drainTimeoutMs <= 0) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.#ipcDrainWaiters.delete(finish);
				resolve();
			};
			const timer = setTimeout(finish, this.#drainTimeoutMs);
			timer.unref?.();
			this.#ipcDrainWaiters.add(finish);
			if (!this.#ipcServer || this.#ipcServer.clientCount === 0) {
				finish();
			}
		});
	}

	#log(msg: string, data?: unknown): void {
		this.#opts.log?.(msg, data);
	}
}


