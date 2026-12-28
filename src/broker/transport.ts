// Dual Broker transports:
//   - InProcessBrokerEndpoint / InProcessBrokerTransport (zero-serialization parent channel)
//   - BrokerIpcServer / IpcBrokerTransport (UDS / Windows Named Pipe NDJSON channel)

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { readBrokerDescriptor } from "./discovery.js";
import {
	BROKER_AUTH_TIMEOUT_MS,
	BROKER_MAX_FRAME_BYTES,
	BROKER_PROTOCOL_VERSION,
	BrokerError,
	isBrokerError,
	isBrokerErrorCode,
	type BrokerClientRole,
	type BrokerErrorCode,
	type BrokerPushEvent,
	type BrokerResponseMessage,
	type BrokerTransport,
	type ClientNotificationPayload,
	type ClientRequestPayload,
	type FrozenToolSummary,
	type HelloAck,
	type HelloMessage,
} from "./protocol.js";

export type { BrokerTransport } from "./protocol.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

export interface BrokerClientSessionInfo {
	readonly clientId: string;
	readonly clientPid: number;
	readonly piSessionId: string;
	readonly role: BrokerClientRole;
}

export interface BrokerClientChannel extends BrokerClientSessionInfo {
	sendEvent(event: BrokerPushEvent): void;
	disconnect(reason?: string): void;
}

export interface BrokerHelloAckData {
	readonly frozenTools: ReadonlyArray<FrozenToolSummary>;
	readonly liveAgyPid: number | null;
}

export interface BrokerServerHandler {
	/** Called after protocol version and token auth succeed. Return handshake metadata
	 *  or throw BrokerError (e.g. BROKER_SHUTTING_DOWN) to reject the client. */
	onHello(
		hello: Omit<HelloMessage, "type" | "token">,
		channel: BrokerClientChannel,
	): Promise<BrokerHelloAckData> | BrokerHelloAckData;
	onRequest(client: BrokerClientChannel, payload: ClientRequestPayload): Promise<unknown> | unknown;
	onNotify(client: BrokerClientChannel, payload: ClientNotificationPayload): void;
	onDisconnect?(client: BrokerClientChannel, reason: string): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function makeAbortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	const err = new Error(typeof signal.reason === "string" && signal.reason ? signal.reason : "Request aborted");
	err.name = "AbortError";
	return err;
}

function normalizeServerError(err: unknown): BrokerError {
	if (isBrokerError(err)) return err;
	return new BrokerError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
}

function tokensMatch(expected: string, actual: string): boolean {
	const expectedBuf = Buffer.from(expected, "utf8");
	const actualBuf = Buffer.from(actual, "utf8");
	if (expectedBuf.length !== actualBuf.length) {
		if (expectedBuf.length > 0) crypto.timingSafeEqual(expectedBuf, expectedBuf);
		return false;
	}
	return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function isValidFrozenTools(value: unknown): value is ReadonlyArray<FrozenToolSummary> {
	if (!Array.isArray(value)) return false;
	return value.every(
		(entry) =>
			isPlainObject(entry) &&
			typeof entry.name === "string" &&
			entry.name.length > 0 &&
			typeof entry.schemaHash === "string" &&
			entry.schemaHash.length > 0,
	);
}

function parseHelloAck(raw: Record<string, unknown>): HelloAck | null {
	if (raw.type !== "hello_ack") return null;
	if (raw.protocolVersion !== BROKER_PROTOCOL_VERSION) return null;
	if (typeof raw.brokerId !== "string" || raw.brokerId.length === 0) return null;
	if (!isPositiveSafeInt(raw.brokerPid)) return null;
	if (typeof raw.clientId !== "string" || raw.clientId.length === 0) return null;
	if (!isValidFrozenTools(raw.frozenTools)) return null;
	if (raw.liveAgyPid !== null && !isPositiveSafeInt(raw.liveAgyPid)) return null;
	return {
		type: "hello_ack",
		protocolVersion: BROKER_PROTOCOL_VERSION,
		brokerId: raw.brokerId,
		brokerPid: raw.brokerPid,
		clientId: raw.clientId,
		frozenTools: raw.frozenTools,
		liveAgyPid: raw.liveAgyPid,
	};
}

function parseClientRequestPayload(raw: Record<string, unknown>): ClientRequestPayload | null {
	switch (raw.type) {
		case "catalog.get":
			if (raw.forceRefresh !== undefined && typeof raw.forceRefresh !== "boolean") return null;
			return raw.forceRefresh === undefined
				? { type: "catalog.get" }
				: { type: "catalog.get", forceRefresh: raw.forceRefresh };
		case "broker.status":
			return { type: "broker.status" };
		case "turn.start":
			if (!isPlainObject(raw.params)) return null;
			return { type: "turn.start", params: raw.params as unknown as Extract<ClientRequestPayload, { type: "turn.start" }>["params"] };
		case "turn.cancel":
			if (typeof raw.turnId !== "string" || raw.turnId.length === 0) return null;
			if (raw.sessionId !== undefined && typeof raw.sessionId !== "string") return null;
			if (raw.generation !== undefined && typeof raw.generation !== "number") return null;
			if (raw.reason !== undefined && typeof raw.reason !== "string") return null;
			return {
				type: "turn.cancel",
				turnId: raw.turnId,
				...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
				...(raw.generation !== undefined ? { generation: raw.generation } : {}),
				...(raw.reason !== undefined ? { reason: raw.reason } : {}),
			};
		case "session.release":
			if (typeof raw.sessionId !== "string" || raw.sessionId.length === 0) return null;
			if (raw.close !== undefined && typeof raw.close !== "boolean") return null;
			return {
				type: "session.release",
				sessionId: raw.sessionId,
				...(raw.close !== undefined ? { close: raw.close } : {}),
			};
		default:
			return null;
	}
}

function parseClientNotificationPayload(raw: Record<string, unknown>): ClientNotificationPayload | null {
	switch (raw.type) {
		case "mcp.tool_result":
			if (
				typeof raw.callId !== "string" ||
				typeof raw.sessionId !== "string" ||
				typeof raw.turnId !== "string" ||
				typeof raw.generation !== "number" ||
				!isPlainObject(raw.result) ||
				!Array.isArray(raw.result.content)
			) {
				return null;
			}
			return {
				type: "mcp.tool_result",
				callId: raw.callId,
				sessionId: raw.sessionId,
				turnId: raw.turnId,
				generation: raw.generation,
				result: raw.result as unknown as Extract<ClientNotificationPayload, { type: "mcp.tool_result" }>["result"],
			};
		case "turn.cancel":
			if (typeof raw.turnId !== "string" || raw.turnId.length === 0) return null;
			if (raw.sessionId !== undefined && typeof raw.sessionId !== "string") return null;
			if (raw.generation !== undefined && typeof raw.generation !== "number") return null;
			if (raw.reason !== undefined && typeof raw.reason !== "string") return null;
			return {
				type: "turn.cancel",
				turnId: raw.turnId,
				...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
				...(raw.generation !== undefined ? { generation: raw.generation } : {}),
				...(raw.reason !== undefined ? { reason: raw.reason } : {}),
			};
		default:
			return null;
	}
}

const PUSH_EVENT_TYPES: ReadonlySet<string> = new Set([
	"turn.update",
	"turn.done",
	"turn.failed",
	"mcp.tool_call",
	"mcp.tool_cancel",
	"catalog.updated",
	"backend.exited",
	"broker.shutting_down",
]);

function isBrokerPushEvent(raw: Record<string, unknown>): raw is Record<string, unknown> & BrokerPushEvent {
	return typeof raw.type === "string" && PUSH_EVENT_TYPES.has(raw.type);
}

/** Byte-accurate NDJSON frame accumulator. Buffers raw Buffers until 0x0a ('\n')
 *  so multi-byte UTF-8 sequences split across chunks never corrupt, and rejects
 *  oversized frames immediately before growing unbounded. */
class NdjsonFrameReader {
	readonly #maxFrameBytes: number;
	readonly #onFrame: (line: string) => void;
	readonly #onOverflow: (bytes: number) => void;
	#chunks: Buffer[] = [];
	#bufferedBytes = 0;
	#stopped = false;

	constructor(maxFrameBytes: number, onFrame: (line: string) => void, onOverflow: (bytes: number) => void) {
		this.#maxFrameBytes = maxFrameBytes;
		this.#onFrame = onFrame;
		this.#onOverflow = onOverflow;
	}

	stop(): void {
		this.#stopped = true;
		this.#chunks = [];
		this.#bufferedBytes = 0;
	}

	feed(chunk: Buffer): void {
		if (this.#stopped || chunk.length === 0) return;
		let start = 0;
		while (start < chunk.length && !this.#stopped) {
			const nlIdx = chunk.indexOf(0x0a, start);
			if (nlIdx === -1) {
				const slice = start === 0 ? chunk : chunk.subarray(start);
				const nextTotal = this.#bufferedBytes + slice.length;
				if (nextTotal > this.#maxFrameBytes) {
					this.stop();
					this.#onOverflow(nextTotal);
					return;
				}
				this.#chunks.push(slice);
				this.#bufferedBytes = nextTotal;
				return;
			}
			const partLen = nlIdx - start;
			const frameBytes = this.#bufferedBytes + partLen;
			if (frameBytes > this.#maxFrameBytes) {
				this.stop();
				this.#onOverflow(frameBytes);
				return;
			}
			let frameBuf: Buffer;
			if (this.#chunks.length === 0) {
				frameBuf = chunk.subarray(start, nlIdx);
			} else {
				if (partLen > 0) this.#chunks.push(chunk.subarray(start, nlIdx));
				frameBuf = Buffer.concat(this.#chunks, frameBytes);
				this.#chunks = [];
				this.#bufferedBytes = 0;
			}
			const trimmed =
				frameBuf.length > 0 && frameBuf[frameBuf.length - 1] === 0x0d
					? frameBuf.subarray(0, frameBuf.length - 1)
					: frameBuf;
			if (trimmed.length > 0) {
				this.#onFrame(trimmed.toString("utf8"));
			}
			start = nlIdx + 1;
		}
	}
}

// ---------------------------------------------------------------------------
// In-process transport (Parent Pi <-> embedded AgyBroker, zero serialization)
// ---------------------------------------------------------------------------

export interface InProcessBrokerEndpointOptions {
	readonly brokerId: string;
	readonly brokerPid?: number;
	readonly handler: BrokerServerHandler;
}

interface InProcessLink {
	readonly channel: BrokerClientChannel;
	readonly onServerDisconnect: (reason: string) => void;
}

export class InProcessBrokerEndpoint {
	readonly brokerId: string;
	readonly brokerPid: number;
	readonly #handler: BrokerServerHandler;
	readonly #links = new Set<InProcessLink>();
	#closed = false;

	constructor(opts: InProcessBrokerEndpointOptions) {
		this.brokerId = opts.brokerId;
		this.brokerPid = opts.brokerPid ?? process.pid;
		this.#handler = opts.handler;
	}

	get clientCount(): number {
		return this.#links.size;
	}

	get closed(): boolean {
		return this.#closed;
	}

	createTransport(opts: { piSessionId: string; role?: BrokerClientRole; clientPid?: number }): InProcessBrokerTransport {
		return new InProcessBrokerTransport({ endpoint: this, ...opts });
	}

	broadcast(event: BrokerPushEvent): void {
		for (const link of [...this.#links]) {
			link.channel.sendEvent(event);
		}
	}

	close(reason = "Broker endpoint closed"): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const link of [...this.#links]) {
			link.channel.disconnect(reason);
		}
	}

	/** Internal attach used by InProcessBrokerTransport.connect(). */
	async _attach(opts: {
		clientPid: number;
		piSessionId: string;
		role: BrokerClientRole;
		deliverEvent: (event: BrokerPushEvent) => void;
		onDisconnect: (reason: string) => void;
	}): Promise<{
		ack: HelloAck;
		channel: BrokerClientChannel;
		request: (payload: ClientRequestPayload) => Promise<unknown>;
		notify: (payload: ClientNotificationPayload) => void;
		detach: (reason: string) => void;
	}> {
		if (this.#closed) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "In-process broker endpoint is closed");
		}
		const clientId = crypto.randomUUID();
		let detached = false;
		let registered = false;

		const detach = (reason: string): void => {
			if (detached) return;
			detached = true;
			this.#links.delete(link);
			if (registered) {
				try {
					this.#handler.onDisconnect?.(channel, reason);
				} catch {
					// Disconnect callbacks must not break teardown.
				}
			}
			opts.onDisconnect(reason);
		};

		const channel: BrokerClientChannel = {
			clientId,
			clientPid: opts.clientPid,
			piSessionId: opts.piSessionId,
			role: opts.role,
			sendEvent: (event) => {
				if (detached) return;
				opts.deliverEvent(event);
			},
			disconnect: (reason = "Broker disconnected client") => {
				detach(reason);
			},
		};

		const link: InProcessLink = {
			channel,
			onServerDisconnect: detach,
		};

		let ackData: BrokerHelloAckData;
		try {
			ackData = await this.#handler.onHello(
				{
					protocolVersion: BROKER_PROTOCOL_VERSION,
					clientPid: opts.clientPid,
					piSessionId: opts.piSessionId,
					role: opts.role,
				},
				channel,
			);
		} catch (err) {
			detached = true;
			throw normalizeServerError(err);
		}

		if (detached || this.#closed) {
			detached = true;
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker endpoint closed during handshake");
		}

		registered = true;
		this.#links.add(link);

		const ack: HelloAck = {
			type: "hello_ack",
			protocolVersion: BROKER_PROTOCOL_VERSION,
			brokerId: this.brokerId,
			brokerPid: this.brokerPid,
			clientId,
			frozenTools: ackData.frozenTools,
			liveAgyPid: ackData.liveAgyPid,
		};

		return {
			ack,
			channel,
			request: async (payload) => {
				if (detached) throw new BrokerError("BROKER_UNAVAILABLE", "In-process broker transport disconnected");
				try {
					return await this.#handler.onRequest(channel, payload);
				} catch (err) {
					throw normalizeServerError(err);
				}
			},
			notify: (payload) => {
				if (detached) return;
				try {
					this.#handler.onNotify(channel, payload);
				} catch {
					// Fire-and-forget notifications do not throw synchronously to the caller.
				}
			},
			detach,
		};
	}
}

export interface InProcessBrokerTransportOptions {
	readonly endpoint: InProcessBrokerEndpoint;
	readonly piSessionId: string;
	readonly role?: BrokerClientRole;
	readonly clientPid?: number;
}

interface PendingEntry {
	reject: (err: Error) => void;
	cleanup: () => void;
}

export class InProcessBrokerTransport implements BrokerTransport {
	readonly #endpoint: InProcessBrokerEndpoint;
	readonly #piSessionId: string;
	readonly #role: BrokerClientRole;
	readonly #clientPid: number;
	readonly #eventHandlers = new Set<(event: BrokerPushEvent) => void>();
	readonly #disconnectHandlers = new Set<(reason: string) => void>();
	readonly #pending = new Set<PendingEntry>();

	#connected = false;
	#disconnected = false;
	#disconnectFired = false;
	#ack: HelloAck | null = null;
	#attachment: {
		request: (payload: ClientRequestPayload) => Promise<unknown>;
		notify: (payload: ClientNotificationPayload) => void;
		detach: (reason: string) => void;
	} | null = null;

	constructor(opts: InProcessBrokerTransportOptions) {
		this.#endpoint = opts.endpoint;
		this.#piSessionId = opts.piSessionId;
		this.#role = opts.role ?? "parent";
		this.#clientPid = opts.clientPid ?? process.pid;
	}

	async connect(): Promise<HelloAck> {
		if (this.#connected && this.#ack) return this.#ack;
		if (this.#disconnected) {
			throw new BrokerError("BROKER_UNAVAILABLE", "In-process broker transport is closed");
		}
		const attached = await this.#endpoint._attach({
			clientPid: this.#clientPid,
			piSessionId: this.#piSessionId,
			role: this.#role,
			deliverEvent: (event) => {
				if (this.#disconnected) return;
				for (const handler of [...this.#eventHandlers]) {
					handler(event);
				}
			},
			onDisconnect: (reason) => {
				this.#handleDisconnect(reason);
			},
		});
		if (this.#disconnected) {
			attached.detach("Transport closed during connect");
			throw new BrokerError("BROKER_UNAVAILABLE", "In-process broker transport closed during connect");
		}
		this.#attachment = attached;
		this.#ack = attached.ack;
		this.#connected = true;
		return attached.ack;
	}

	request<TRes>(msg: ClientRequestPayload, signal?: AbortSignal): Promise<TRes> {
		if (!this.#connected || this.#disconnected || !this.#attachment) {
			return Promise.reject(new BrokerError("BROKER_UNAVAILABLE", "In-process broker transport is not connected"));
		}
		if (signal?.aborted) {
			return Promise.reject(makeAbortError(signal));
		}

		const attachment = this.#attachment;
		return new Promise<TRes>((resolve, reject) => {
			let settled = false;
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(makeAbortError(signal!));
			};
			const cleanup = (): void => {
				this.#pending.delete(entry);
				signal?.removeEventListener("abort", onAbort);
			};
			const entry: PendingEntry = {
				reject: (err) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(err);
				},
				cleanup,
			};
			this.#pending.add(entry);
			signal?.addEventListener("abort", onAbort, { once: true });

			Promise.resolve()
				.then(() => attachment.request(msg))
				.then(
					(result) => {
						if (settled) return;
						settled = true;
						cleanup();
						resolve(result as TRes);
					},
					(err) => {
						if (settled) return;
						settled = true;
						cleanup();
						reject(err instanceof Error ? err : new BrokerError("INTERNAL_ERROR", String(err)));
					},
				);
		});
	}

	notify(msg: ClientNotificationPayload): void {
		if (!this.#connected || this.#disconnected || !this.#attachment) return;
		this.#attachment.notify(msg);
	}

	onEvent(handler: (event: BrokerPushEvent) => void): () => void {
		this.#eventHandlers.add(handler);
		return () => {
			this.#eventHandlers.delete(handler);
		};
	}

	onDisconnect(handler: (reason: string) => void): () => void {
		this.#disconnectHandlers.add(handler);
		return () => {
			this.#disconnectHandlers.delete(handler);
		};
	}

	async close(): Promise<void> {
		if (this.#disconnected) return;
		const wasConnected = this.#connected || this.#attachment !== null;
		const attachment = this.#attachment;
		this.#disconnected = true;
		this.#connected = false;
		this.#attachment = null;
		if (attachment) {
			attachment.detach("Transport closed");
		}
		this.#handleDisconnect("Transport closed", wasConnected);
	}

	#rejectPending(reason: string): void {
		const err = new BrokerError("BROKER_UNAVAILABLE", reason);
		for (const entry of [...this.#pending]) {
			entry.reject(err);
		}
		this.#pending.clear();
	}

	#handleDisconnect(reason: string, forceWasConnected = false): void {
		const wasConnected = forceWasConnected || this.#connected || this.#attachment !== null;
		this.#disconnected = true;
		this.#connected = false;
		this.#attachment = null;
		this.#rejectPending(reason);
		if (wasConnected && !this.#disconnectFired) {
			this.#disconnectFired = true;
			for (const handler of [...this.#disconnectHandlers]) {
				handler(reason);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// IPC Server (Parent Pi Broker listener over UDS / Windows Named Pipe)
// ---------------------------------------------------------------------------

export interface BrokerIpcServerOptions {
	readonly socketPath: string;
	readonly cleanupDir?: string;
	readonly brokerId: string;
	readonly brokerPid?: number;
	readonly token: string;
	readonly handler: BrokerServerHandler;
	readonly authTimeoutMs?: number;
	readonly maxFrameBytes?: number;
	readonly log?: (msg: string, data?: unknown) => void;
}

export class BrokerIpcServer {
	readonly socketPath: string;
	readonly brokerId: string;
	readonly #cleanupDir?: string;
	readonly #brokerPid: number;
	readonly #token: string;
	readonly #handler: BrokerServerHandler;
	readonly #authTimeoutMs: number;
	readonly #maxFrameBytes: number;
	readonly #log?: (msg: string, data?: unknown) => void;

	#server: net.Server | null = null;
	#sockets = new Set<net.Socket>();
	#clients = new Set<BrokerClientChannel>();
	#closing: Promise<void> | null = null;
	#closed = false;

	constructor(opts: BrokerIpcServerOptions) {
		this.socketPath = opts.socketPath;
		this.brokerId = opts.brokerId;
		this.#cleanupDir = opts.cleanupDir;
		this.#brokerPid = opts.brokerPid ?? process.pid;
		this.#token = opts.token;
		this.#handler = opts.handler;
		this.#authTimeoutMs = opts.authTimeoutMs ?? BROKER_AUTH_TIMEOUT_MS;
		this.#maxFrameBytes = opts.maxFrameBytes ?? BROKER_MAX_FRAME_BYTES;
		this.#log = opts.log;
	}

	get clientCount(): number {
		return this.#clients.size;
	}

	async start(): Promise<void> {
		if (this.#server) return;
		if (this.#closed) {
			throw new BrokerError("BROKER_SHUTTING_DOWN", "Broker IPC server has already been closed");
		}

		const isWindowsPipe = process.platform === "win32" || this.socketPath.startsWith("\\\\.\\pipe\\");
		if (!isWindowsPipe) {
			const dir = path.dirname(this.socketPath);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			fs.chmodSync(dir, 0o700);
			try {
				fs.unlinkSync(this.socketPath);
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
			}
		}

		const server = net.createServer((socket) => {
			this.#handleSocket(socket);
		});

		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error): void => {
				server.removeListener("listening", onListening);
				reject(err);
			};
			const onListening = (): void => {
				server.removeListener("error", onError);
				if (!isWindowsPipe) {
					try {
						fs.chmodSync(this.socketPath, 0o600);
					} catch (err) {
						server.close();
						reject(err);
						return;
					}
				}
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.socketPath);
		});

		server.on("error", (err) => {
			this.#log?.("broker-ipc-server-error", { message: err.message });
		});

		this.#server = server;
	}

	broadcast(event: BrokerPushEvent): void {
		for (const client of [...this.#clients]) {
			client.sendEvent(event);
		}
	}

	close(): Promise<void> {
		if (this.#closing) return this.#closing;
		this.#closed = true;
		const server = this.#server;
		this.#server = null;

		this.#closing = new Promise<void>((resolve) => {
			for (const socket of [...this.#sockets]) {
				socket.destroy();
			}
			const finish = (): void => {
				this.#cleanupSocketFiles();
				resolve();
			};
			if (!server) {
				finish();
				return;
			}
			server.close(() => finish());
		});

		return this.#closing;
	}

	#cleanupSocketFiles(): void {
		const isWindowsPipe = process.platform === "win32" || this.socketPath.startsWith("\\\\.\\pipe\\");
		if (!isWindowsPipe) {
			try {
				fs.unlinkSync(this.socketPath);
			} catch {
				// Already removed or never created.
			}
		}
		if (this.#cleanupDir) {
			try {
				fs.rmSync(this.#cleanupDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup.
			}
		}
	}

	#handleSocket(socket: net.Socket): void {
		if (this.#closed) {
			socket.destroy();
			return;
		}
		this.#sockets.add(socket);

		let authenticated = false;
		let authenticating = false;
		let closed = false;
		let disconnectReason = "Client disconnected";
		let channel: BrokerClientChannel | null = null;
		const queuedWhileAuth: string[] = [];

		const writeJson = (payload: object): void => {
			if (closed || socket.destroyed || !socket.writable) return;
			try {
				socket.write(`${JSON.stringify(payload)}\n`);
			} catch {
				// Socket write errors are handled by error/close events.
			}
		};

		let authTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
			authTimer = null;
			if (!authenticated && !closed) {
				disconnectReason = "Authentication timeout";
				this.#log?.("broker-ipc-auth-timeout");
				reader.stop();
				socket.destroy();
			}
		}, this.#authTimeoutMs);
		authTimer.unref();

		const clearAuthTimer = (): void => {
			if (authTimer !== null) {
				clearTimeout(authTimer);
				authTimer = null;
			}
		};

		const rejectHandshakeAndClose = (code: BrokerErrorCode, message: string): void => {
			if (closed) return;
			closed = true;
			disconnectReason = message;
			clearAuthTimer();
			reader.stop();
			socket.pause();
			const errFrame: BrokerResponseMessage = { type: "res", id: 0, ok: false, code, message };
			try {
				socket.end(`${JSON.stringify(errFrame)}\n`);
			} catch {
				// Ignore write failure on dying socket.
			}
			const killTimer = setTimeout(() => {
				if (!socket.destroyed) socket.destroy();
			}, 50);
			killTimer.unref();
			socket.once("close", () => clearTimeout(killTimer));
		};

		const destroyOffending = (reason: string): void => {
			if (closed) return;
			disconnectReason = reason;
			this.#log?.("broker-ipc-client-kicked", { reason, clientId: channel?.clientId });
			clearAuthTimer();
			reader.stop();
			socket.destroy();
		};

		const processAuthenticatedFrame = (raw: Record<string, unknown>): void => {
			if (!channel || closed) return;
			if (Object.hasOwn(raw, "id")) {
				if (!isPositiveSafeInt(raw.id)) {
					destroyOffending("Invalid request id");
					return;
				}
				const reqId = raw.id;
				const payload = parseClientRequestPayload(raw);
				if (!payload) {
					writeJson({
						type: "res",
						id: reqId,
						ok: false,
						code: "INTERNAL_ERROR",
						message: `Invalid request payload for type ${String(raw.type)}`,
					} satisfies BrokerResponseMessage);
					return;
				}
				const activeChannel = channel;
				Promise.resolve()
					.then(() => this.#handler.onRequest(activeChannel, payload))
					.then(
						(result) => {
							writeJson({ type: "res", id: reqId, ok: true, result } satisfies BrokerResponseMessage);
						},
						(err) => {
							const normalized = normalizeServerError(err);
							writeJson({
								type: "res",
								id: reqId,
								ok: false,
								code: normalized.code,
								message: normalized.message,
								...(normalized.details ? { details: normalized.details } : {}),
							} satisfies BrokerResponseMessage);
						},
					);
				return;
			}

			const notification = parseClientNotificationPayload(raw);
			if (!notification) {
				destroyOffending(`Invalid client notification: ${String(raw.type)}`);
				return;
			}
			try {
				this.#handler.onNotify(channel, notification);
			} catch (err) {
				this.#log?.("broker-ipc-notify-error", {
					clientId: channel.clientId,
					message: err instanceof Error ? err.message : String(err),
				});
			}
		};

		const handleFrameLine = (line: string): void => {
			if (closed) return;
			if (authenticating && !authenticated) {
				queuedWhileAuth.push(line);
				return;
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				destroyOffending("Invalid JSON frame");
				return;
			}
			if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
				destroyOffending("Malformed frame object");
				return;
			}

			if (!authenticated) {
				if (parsed.type !== "hello") {
					rejectHandshakeAndClose("UNAUTHORIZED", "First frame must be hello");
					return;
				}
				if (parsed.protocolVersion !== BROKER_PROTOCOL_VERSION) {
					rejectHandshakeAndClose(
						"UNAUTHORIZED",
						`Unsupported protocol version: ${String(parsed.protocolVersion)}`,
					);
					return;
				}
				if (typeof parsed.token !== "string" || !tokensMatch(this.#token, parsed.token)) {
					rejectHandshakeAndClose("UNAUTHORIZED", "Invalid broker token");
					return;
				}
				if (
					!isPositiveSafeInt(parsed.clientPid) ||
					typeof parsed.piSessionId !== "string" ||
					(parsed.role !== "parent" && parsed.role !== "worker")
				) {
					rejectHandshakeAndClose("UNAUTHORIZED", "Malformed hello payload");
					return;
				}

				authenticating = true;
				clearAuthTimer();

				const clientId = crypto.randomUUID();
				const clientChannel: BrokerClientChannel = {
					clientId,
					clientPid: parsed.clientPid,
					piSessionId: parsed.piSessionId,
					role: parsed.role,
					sendEvent: (event) => {
						writeJson(event);
					},
					disconnect: (reason = "Broker disconnected client") => {
						disconnectReason = reason;
						reader.stop();
						socket.destroy();
					},
				};

				const helloInfo: Omit<HelloMessage, "type" | "token"> = {
					protocolVersion: BROKER_PROTOCOL_VERSION,
					clientPid: parsed.clientPid,
					piSessionId: parsed.piSessionId,
					role: parsed.role,
				};

				Promise.resolve()
					.then(() => this.#handler.onHello(helloInfo, clientChannel))
					.then(
						(ackData) => {
							if (closed || socket.destroyed || this.#closed) {
								try {
									this.#handler.onDisconnect?.(clientChannel, "Closed during handshake");
								} catch {
									// Ignore teardown errors.
								}
								socket.destroy();
								return;
							}
							channel = clientChannel;
							authenticated = true;
							authenticating = false;
							this.#clients.add(clientChannel);

							const ack: HelloAck = {
								type: "hello_ack",
								protocolVersion: BROKER_PROTOCOL_VERSION,
								brokerId: this.brokerId,
								brokerPid: this.#brokerPid,
								clientId,
								frozenTools: ackData.frozenTools,
								liveAgyPid: ackData.liveAgyPid,
							};
							writeJson(ack);

							while (queuedWhileAuth.length > 0 && !closed) {
								const nextLine = queuedWhileAuth.shift()!;
								handleFrameLine(nextLine);
							}
						},
						(err) => {
							const normalized = normalizeServerError(err);
							rejectHandshakeAndClose(normalized.code, normalized.message);
						},
					);
				return;
			}

			processAuthenticatedFrame(parsed);
		};

		const reader = new NdjsonFrameReader(
			this.#maxFrameBytes,
			handleFrameLine,
			(bytes) => {
				destroyOffending(`Frame exceeded maxFrameBytes (${bytes} > ${this.#maxFrameBytes})`);
			},
		);

		socket.on("data", (chunk: Buffer) => {
			reader.feed(chunk);
		});

		socket.on("error", (err) => {
			this.#log?.("broker-ipc-socket-error", { clientId: channel?.clientId, message: err.message });
		});

		socket.on("close", () => {
			closed = true;
			clearAuthTimer();
			reader.stop();
			this.#sockets.delete(socket);
			if (authenticated && channel) {
				const activeChannel = channel;
				channel = null;
				this.#clients.delete(activeChannel);
				try {
					this.#handler.onDisconnect?.(activeChannel, disconnectReason);
				} catch {
					// Disconnect callbacks must not break other clients.
				}
			}
		});
	}
}

// ---------------------------------------------------------------------------
// IPC Client Transport (Worker <-> Parent Pi Broker over UDS / Named Pipe)
// ---------------------------------------------------------------------------

export interface IpcBrokerTransportOptions {
	readonly descriptorPath: string;
	readonly expectedOwnerPid?: number;
	readonly piSessionId: string;
	readonly role?: BrokerClientRole;
	readonly clientPid?: number;
	readonly connectTimeoutMs?: number;
	readonly maxFrameBytes?: number;
}

interface PendingIpcRequest {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	cleanup: () => void;
}

export class IpcBrokerTransport implements BrokerTransport {
	readonly #opts: IpcBrokerTransportOptions;
	readonly #role: BrokerClientRole;
	readonly #clientPid: number;
	readonly #connectTimeoutMs: number;
	readonly #maxFrameBytes: number;
	readonly #eventHandlers = new Set<(event: BrokerPushEvent) => void>();
	readonly #disconnectHandlers = new Set<(reason: string) => void>();
	readonly #pending = new Map<number, PendingIpcRequest>();

	#socket: net.Socket | null = null;
	#reader: NdjsonFrameReader | null = null;
	#nextId = 0;
	#connected = false;
	#closed = false;
	#disconnectFired = false;
	#ack: HelloAck | null = null;
	#connectPromise: Promise<HelloAck> | null = null;

	constructor(opts: IpcBrokerTransportOptions) {
		this.#opts = opts;
		this.#role = opts.role ?? "worker";
		this.#clientPid = opts.clientPid ?? process.pid;
		this.#connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
		this.#maxFrameBytes = opts.maxFrameBytes ?? BROKER_MAX_FRAME_BYTES;
	}

	connect(): Promise<HelloAck> {
		if (this.#connected && this.#ack) return Promise.resolve(this.#ack);
		if (this.#closed) {
			return Promise.reject(new BrokerError("BROKER_UNAVAILABLE", "IPC broker transport is closed"));
		}
		if (this.#connectPromise) return this.#connectPromise;

		const run = async (): Promise<HelloAck> => {
			const descriptor = readBrokerDescriptor(this.#opts.descriptorPath);
			if (this.#opts.expectedOwnerPid !== undefined && descriptor.ownerPid !== this.#opts.expectedOwnerPid) {
				throw new BrokerError(
					"UNAUTHORIZED",
					`Broker descriptor ownerPid (${descriptor.ownerPid}) does not match expectedOwnerPid (${this.#opts.expectedOwnerPid})`,
				);
			}

			return await new Promise<HelloAck>((resolve, reject) => {
				let handshakeSettled = false;
				let disconnectReason = "Broker disconnected";

				const socket = net.createConnection(descriptor.socketPath);
				this.#socket = socket;

				const connectTimer = setTimeout(() => {
					if (handshakeSettled) return;
					handshakeSettled = true;
					reader.stop();
					socket.destroy();
					this.#socket = null;
					reject(
						new BrokerError(
							"BROKER_UNAVAILABLE",
							`Broker IPC handshake timed out after ${this.#connectTimeoutMs}ms`,
						),
					);
				}, this.#connectTimeoutMs);
				connectTimer.unref();

				const failHandshake = (err: BrokerError): void => {
					if (handshakeSettled) return;
					handshakeSettled = true;
					clearTimeout(connectTimer);
					reader.stop();
					socket.destroy();
					this.#socket = null;
					reject(err);
				};

				const reader = new NdjsonFrameReader(
					this.#maxFrameBytes,
					(line) => {
						let parsed: unknown;
						try {
							parsed = JSON.parse(line);
						} catch {
							if (!handshakeSettled) {
								failHandshake(new BrokerError("BROKER_UNAVAILABLE", "Invalid JSON frame during broker handshake"));
							} else {
								disconnectReason = "Invalid JSON frame from broker";
								reader.stop();
								socket.destroy();
							}
							return;
						}
						if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
							if (!handshakeSettled) {
								failHandshake(new BrokerError("BROKER_UNAVAILABLE", "Malformed frame during broker handshake"));
							} else {
								disconnectReason = "Malformed frame from broker";
								reader.stop();
								socket.destroy();
							}
							return;
						}

						if (!handshakeSettled) {
							if (parsed.type === "res" && parsed.ok === false) {
								const code = isBrokerErrorCode(parsed.code) ? parsed.code : "UNAUTHORIZED";
								const message = typeof parsed.message === "string" ? parsed.message : "Broker rejected handshake";
								const details = isPlainObject(parsed.details) ? parsed.details : undefined;
								failHandshake(new BrokerError(code, message, details));
								return;
							}
							const ack = parseHelloAck(parsed);
							if (!ack) {
								failHandshake(new BrokerError("UNAUTHORIZED", "Unexpected or malformed hello_ack from broker"));
								return;
							}
							if (ack.brokerId !== descriptor.brokerId || ack.brokerPid !== descriptor.ownerPid) {
								failHandshake(
									new BrokerError(
										"UNAUTHORIZED",
										`Broker identity mismatch: expected (${descriptor.brokerId}, pid ${descriptor.ownerPid}), got (${ack.brokerId}, pid ${ack.brokerPid})`,
									),
								);
								return;
							}
							handshakeSettled = true;
							clearTimeout(connectTimer);
							if (this.#closed) {
								reader.stop();
								socket.destroy();
								this.#socket = null;
								reject(new BrokerError("BROKER_UNAVAILABLE", "IPC broker transport closed during connect"));
								return;
							}
							this.#ack = ack;
							this.#disconnectFired = false;
							this.#connected = true;
							resolve(ack);
							return;
						}

						if (parsed.type === "res") {
							const id = parsed.id;
							if (typeof id !== "number") return;
							const pending = this.#pending.get(id);
							if (!pending) return;
							this.#pending.delete(id);
							pending.cleanup();
							if (parsed.ok === true) {
								pending.resolve(parsed.result);
							} else {
								const code = isBrokerErrorCode(parsed.code) ? parsed.code : "INTERNAL_ERROR";
								const message = typeof parsed.message === "string" ? parsed.message : "Broker request failed";
								const details = isPlainObject(parsed.details) ? parsed.details : undefined;
								pending.reject(new BrokerError(code, message, details));
							}
							return;
						}

						if (isBrokerPushEvent(parsed)) {
							for (const handler of [...this.#eventHandlers]) {
								handler(parsed);
							}
						}
					},
					(bytes) => {
						const reason = `Broker frame exceeded maxFrameBytes (${bytes} > ${this.#maxFrameBytes})`;
						if (!handshakeSettled) {
							failHandshake(new BrokerError("BROKER_UNAVAILABLE", reason));
						} else {
							disconnectReason = reason;
							socket.destroy();
						}
					},
				);
				this.#reader = reader;

				socket.on("connect", () => {
					if (this.#socket !== socket) return;
					const hello: HelloMessage = {
						type: "hello",
						protocolVersion: BROKER_PROTOCOL_VERSION,
						token: descriptor.token,
						clientPid: this.#clientPid,
						piSessionId: this.#opts.piSessionId,
						role: this.#role,
					};
					try {
						socket.write(`${JSON.stringify(hello)}\n`);
					} catch (err) {
						failHandshake(
							new BrokerError(
								"BROKER_UNAVAILABLE",
								`Failed to write hello frame: ${err instanceof Error ? err.message : String(err)}`,
							),
						);
					}
				});

				socket.on("data", (chunk: Buffer) => {
					if (this.#socket !== socket) return;
					reader.feed(chunk);
				});

				socket.on("error", (err) => {
					if (this.#socket !== socket) return;
					if (!handshakeSettled) {
						failHandshake(
							new BrokerError("BROKER_UNAVAILABLE", `Failed to connect to broker IPC: ${err.message}`),
						);
					} else {
						disconnectReason = `Broker IPC socket error: ${err.message}`;
					}
				});

				socket.on("close", () => {
					if (this.#socket !== socket) return;
					clearTimeout(connectTimer);
					reader.stop();
					this.#socket = null;
					if (!handshakeSettled) {
						failHandshake(new BrokerError("BROKER_UNAVAILABLE", "Broker closed connection before hello_ack"));
						return;
					}
					this.#handleDisconnect(this.#closed ? "Transport closed" : disconnectReason);
				});
			});
		};

		this.#connectPromise = run().finally(() => {
			this.#connectPromise = null;
		});
		return this.#connectPromise;
	}

	request<TRes>(msg: ClientRequestPayload, signal?: AbortSignal): Promise<TRes> {
		if (!this.#connected || this.#closed || !this.#socket || this.#socket.destroyed) {
			return Promise.reject(new BrokerError("BROKER_UNAVAILABLE", "IPC broker transport is not connected"));
		}
		if (signal?.aborted) {
			return Promise.reject(makeAbortError(signal));
		}

		const id = ++this.#nextId;
		const socket = this.#socket;

		return new Promise<TRes>((resolve, reject) => {
			let settled = false;
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				this.#pending.delete(id);
				cleanup();
				reject(makeAbortError(signal!));
			};
			const cleanup = (): void => {
				signal?.removeEventListener("abort", onAbort);
			};

			this.#pending.set(id, {
				resolve: (value) => {
					if (settled) return;
					settled = true;
					resolve(value as TRes);
				},
				reject: (err) => {
					if (settled) return;
					settled = true;
					reject(err);
				},
				cleanup,
			});

			signal?.addEventListener("abort", onAbort, { once: true });

			try {
				socket.write(`${JSON.stringify({ ...msg, id })}\n`);
			} catch (err) {
				const pending = this.#pending.get(id);
				if (pending) {
					this.#pending.delete(id);
					pending.cleanup();
					pending.reject(
						new BrokerError(
							"BROKER_UNAVAILABLE",
							`Failed to write broker request: ${err instanceof Error ? err.message : String(err)}`,
						),
					);
				}
			}
		});
	}

	notify(msg: ClientNotificationPayload): void {
		if (!this.#connected || this.#closed || !this.#socket || this.#socket.destroyed || !this.#socket.writable) return;
		try {
			this.#socket.write(`${JSON.stringify(msg)}\n`);
		} catch {
			// Fire-and-forget notification; socket error/close handles disconnection.
		}
	}

	onEvent(handler: (event: BrokerPushEvent) => void): () => void {
		this.#eventHandlers.add(handler);
		return () => {
			this.#eventHandlers.delete(handler);
		};
	}

	onDisconnect(handler: (reason: string) => void): () => void {
		this.#disconnectHandlers.add(handler);
		return () => {
			this.#disconnectHandlers.delete(handler);
		};
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#reader?.stop();
		const socket = this.#socket;
		this.#handleDisconnect("Transport closed");
		if (!socket || socket.destroyed) return;
		await new Promise<void>((resolve) => {
			socket.once("close", () => resolve());
			socket.destroy();
		});
	}

	#handleDisconnect(reason: string): void {
		const wasConnected = this.#connected;
		this.#connected = false;
		const err = new BrokerError("BROKER_UNAVAILABLE", reason);
		for (const [id, pending] of [...this.#pending]) {
			this.#pending.delete(id);
			pending.cleanup();
			pending.reject(err);
		}
		if (wasConnected && !this.#disconnectFired) {
			this.#disconnectFired = true;
			for (const handler of [...this.#disconnectHandlers]) {
				handler(reason);
			}
		}
	}
}
