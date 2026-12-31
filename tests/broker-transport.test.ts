import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { BrokerClientDriver } from "../src/broker/client-driver.js";
import {
	brokerDescriptorPath,
	makeBrokerSocketPath,
	writeBrokerDescriptor,
} from "../src/broker/discovery.js";
import {
	BROKER_PROTOCOL_VERSION,
	BrokerError,
	isBrokerError,
	type BrokerDescriptor,
	type BrokerPushEvent,
	type BrokerStatusInfo,
	type ClientNotificationPayload,
	type ClientRequestPayload,
	type FrozenToolSummary,
} from "../src/broker/protocol.js";
import {
	BrokerIpcServer,
	InProcessBrokerEndpoint,
	InProcessBrokerTransport,
	IpcBrokerTransport,
	type BrokerClientChannel,
	type BrokerServerHandler,
} from "../src/broker/transport.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()!;
		await fn();
	}
});

function makeTempDir(prefix = "realagy-broker-tx-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	return new Promise((resolve, reject) => {
		const start = Date.now();
		const tick = (): void => {
			if (predicate()) {
				resolve();
				return;
			}
			if (Date.now() - start >= timeoutMs) {
				reject(new Error(`Timed out after ${timeoutMs}ms`));
				return;
			}
			setTimeout(tick, 10);
		};
		tick();
	});
}

const SAMPLE_FROZEN: ReadonlyArray<FrozenToolSummary> = [
	{ name: "read", schemaHash: "0123456789abcdef" },
	{ name: "pi_call_tool", schemaHash: "fedcba9876543210" },
];

async function startTestIpcServer(opts?: {
	brokerId?: string;
	brokerPid?: number;
	token?: string;
	authTimeoutMs?: number;
	maxFrameBytes?: number;
	handler?: Partial<BrokerServerHandler>;
}) {
	const root = makeTempDir();
	const brokerId = opts?.brokerId ?? crypto.randomUUID();
	const brokerPid = opts?.brokerPid ?? process.pid;
	const token = opts?.token ?? crypto.randomBytes(32).toString("hex");
	const { socketPath, cleanupDir } = makeBrokerSocketPath(brokerPid, { tmpDir: root });
	const descriptorPath = brokerDescriptorPath(brokerPid, root);

	const notifications: Array<{ client: BrokerClientChannel; payload: ClientNotificationPayload }> = [];
	const disconnects: Array<{ client: BrokerClientChannel; reason: string }> = [];
	const connectedClients: BrokerClientChannel[] = [];

	const handler: BrokerServerHandler = {
		onHello: (hello, channel) => {
			connectedClients.push(channel);
			if (opts?.handler?.onHello) return opts.handler.onHello(hello, channel);
			return { frozenTools: SAMPLE_FROZEN, liveAgyPid: 8888 };
		},
		onRequest: (client, payload) => {
			if (opts?.handler?.onRequest) return opts.handler.onRequest(client, payload);
			if (payload.type === "broker.status") {
				const status: BrokerStatusInfo = {
					liveAgyPid: 8888,
					generation: 1,
					activeTurnCount: 0,
					pendingRestart: false,
				};
				return status;
			}
			if (payload.type === "catalog.get") {
				return { models: [{ full: "gemini-4-neon", id: "gemini-4-neon" }] };
			}
			throw new BrokerError("UNSUPPORTED_MODEL", "Model blocked", { model: "gemini-pro-orchestrator" });
		},
		onNotify: (client, payload) => {
			notifications.push({ client, payload });
			opts?.handler?.onNotify?.(client, payload);
		},
		onDisconnect: (client, reason) => {
			disconnects.push({ client, reason });
			opts?.handler?.onDisconnect?.(client, reason);
		},
	};

	const server = new BrokerIpcServer({
		socketPath,
		cleanupDir,
		brokerId,
		brokerPid,
		token,
		handler,
		authTimeoutMs: opts?.authTimeoutMs,
		maxFrameBytes: opts?.maxFrameBytes,
	});
	await server.start();
	cleanups.push(() => server.close());

	const descriptor: BrokerDescriptor = {
		version: 1,
		brokerId,
		ownerPid: brokerPid,
		socketPath,
		token,
		createdAt: Date.now(),
	};
	writeBrokerDescriptor(descriptorPath, descriptor);

	return {
		root,
		server,
		descriptorPath,
		descriptor,
		socketPath,
		cleanupDir,
		notifications,
		disconnects,
		connectedClients,
	};
}

// ---------------------------------------------------------------------------
// BrokerIpcServer + IpcBrokerTransport
// ---------------------------------------------------------------------------

test("IPC transport completes handshake, request/response, structured BrokerError, push events, and notifications", async () => {
	const env = await startTestIpcServer();

	if (process.platform !== "win32") {
		assert.equal(fs.statSync(env.socketPath).mode & 0o777, 0o600);
		if (env.cleanupDir) {
			assert.equal(fs.statSync(env.cleanupDir).mode & 0o777, 0o700);
		}
	}

	const client = new IpcBrokerTransport({
		descriptorPath: env.descriptorPath,
		expectedOwnerPid: env.descriptor.ownerPid,
		piSessionId: "pi-sess-1",
		role: "worker",
	});
	cleanups.push(() => client.close());

	const ack = await client.connect();
	assert.equal(ack.brokerId, env.descriptor.brokerId);
	assert.equal(ack.brokerPid, env.descriptor.ownerPid);
	assert.equal(ack.liveAgyPid, 8888);
	assert.deepEqual(ack.frozenTools, SAMPLE_FROZEN);
	assert.equal(env.server.clientCount, 1);

	// Request/response round-trip.
	const status = await client.request<BrokerStatusInfo>({ type: "broker.status" });
	assert.deepEqual(status, {
		liveAgyPid: 8888,
		generation: 1,
		activeTurnCount: 0,
		pendingRestart: false,
	});

	// Structured BrokerError round-trip preserves code, message, and details.
	await assert.rejects(
		() => client.request({ type: "session.release", sessionId: "s-1" }),
		(err) =>
			isBrokerError(err) &&
			err.code === "UNSUPPORTED_MODEL" &&
			err.message === "Model blocked" &&
			err.details?.model === "gemini-pro-orchestrator",
	);

	// Server push events (targeted and broadcast).
	const events: BrokerPushEvent[] = [];
	const unsub = client.onEvent((ev) => events.push(ev));
	env.connectedClients[0].sendEvent({
		type: "turn.update",
		sessionId: "acp-1",
		turnId: "turn-1",
		generation: 1,
		update: { text: "hello 世界 🚀" },
	});
	env.server.broadcast({ type: "broker.shutting_down", reason: "reload" });
	await waitFor(() => events.length === 2);
	assert.equal(events[0].type, "turn.update");
	assert.equal(events[1].type, "broker.shutting_down");

	// Unsubscribe stops further delivery.
	unsub();
	env.server.broadcast({ type: "broker.shutting_down", reason: "ignored" });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(events.length, 2);

	// Client notifications arrive at server handler.
	client.notify({
		type: "mcp.tool_result",
		callId: "call-1",
		sessionId: "acp-1",
		turnId: "turn-1",
		generation: 1,
		result: { content: [{ type: "text", text: "ok" }] },
	});
	client.notify({ type: "turn.cancel", turnId: "turn-1", reason: "user" });
	await waitFor(() => env.notifications.length === 2);
	assert.equal(env.notifications[0].payload.type, "mcp.tool_result");
	assert.equal(env.notifications[1].payload.type, "turn.cancel");

	// Clean server close removes socket file and cleanupDir.
	await env.server.close();
	assert.equal(fs.existsSync(env.socketPath), false);
	if (env.cleanupDir) assert.equal(fs.existsSync(env.cleanupDir), false);
});

test("IPC server rejects wrong token with UNAUTHORIZED (timingSafeEqual) and client rejects brokerId/ownerPid mismatch", async () => {
	const env = await startTestIpcServer();

	// 1. Wrong token (different content and different length).
	for (const badToken of ["0".repeat(env.descriptor.token.length), "short-wrong-token"]) {
		const badDescPath = path.join(env.root, `bad-tok-${badToken.length}.json`);
		writeBrokerDescriptor(badDescPath, { ...env.descriptor, token: badToken });
		const badClient = new IpcBrokerTransport({
			descriptorPath: badDescPath,
			expectedOwnerPid: env.descriptor.ownerPid,
			piSessionId: "pi-bad-tok",
		});
		await assert.rejects(
			() => badClient.connect(),
			(err) => isBrokerError(err) && err.code === "UNAUTHORIZED",
		);
	}

	// 2. Mismatched expectedOwnerPid against descriptor.
	const wrongExpectedPid = new IpcBrokerTransport({
		descriptorPath: env.descriptorPath,
		expectedOwnerPid: env.descriptor.ownerPid + 1,
		piSessionId: "pi-bad-expected-pid",
	});
	await assert.rejects(
		() => wrongExpectedPid.connect(),
		(err) => isBrokerError(err) && err.code === "UNAUTHORIZED",
	);

	// 3. Mismatched brokerId between descriptor and server hello_ack.
	const wrongBrokerIdDesc = path.join(env.root, "wrong-broker-id.json");
	writeBrokerDescriptor(wrongBrokerIdDesc, { ...env.descriptor, brokerId: "other-broker-id" });
	const wrongBrokerIdClient = new IpcBrokerTransport({
		descriptorPath: wrongBrokerIdDesc,
		piSessionId: "pi-bad-broker-id",
	});
	await assert.rejects(
		() => wrongBrokerIdClient.connect(),
		(err) => isBrokerError(err) && err.code === "UNAUTHORIZED",
	);

	// 4. Mismatched ownerPid between descriptor and server hello_ack.
	const wrongOwnerPidDesc = path.join(env.root, "wrong-owner-pid.json");
	writeBrokerDescriptor(wrongOwnerPidDesc, { ...env.descriptor, ownerPid: env.descriptor.ownerPid + 99 });
	const wrongOwnerPidClient = new IpcBrokerTransport({
		descriptorPath: wrongOwnerPidDesc,
		piSessionId: "pi-bad-owner-pid",
	});
	await assert.rejects(
		() => wrongOwnerPidClient.connect(),
		(err) => isBrokerError(err) && err.code === "UNAUTHORIZED",
	);
});

test("IPC server disconnects unauthenticated socket after authTimeoutMs", async () => {
	const env = await startTestIpcServer({ authTimeoutMs: 60 });

	const raw = net.createConnection(env.socketPath);
	cleanups.push(() => {
		if (!raw.destroyed) raw.destroy();
	});

	const closed = new Promise<void>((resolve) => raw.once("close", () => resolve()));
	await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
	// Send nothing; server should drop the socket promptly.
	const start = Date.now();
	await closed;
	assert.ok(Date.now() - start < 1500, "auth timeout should disconnect promptly");
	assert.equal(env.server.clientCount, 0);
});

test("IPC server enforces maxFrameBytes by disconnecting only the offending client while healthy client keeps working", async () => {
	const env = await startTestIpcServer({ maxFrameBytes: 512 });

	const healthy = new IpcBrokerTransport({
		descriptorPath: env.descriptorPath,
		piSessionId: "pi-healthy",
		maxFrameBytes: 4096,
	});
	cleanups.push(() => healthy.close());
	await healthy.connect();

	// Connect an authenticated raw offender and send an oversized frame with no newline.
	const offender = net.createConnection(env.socketPath);
	cleanups.push(() => {
		if (!offender.destroyed) offender.destroy();
	});
	await new Promise<void>((resolve) => offender.once("connect", () => resolve()));
	const ackReceived = new Promise<void>((resolve) => {
		offender.once("data", () => resolve());
	});
	offender.write(
		`${JSON.stringify({
			type: "hello",
			protocolVersion: BROKER_PROTOCOL_VERSION,
			token: env.descriptor.token,
			clientPid: process.pid,
			piSessionId: "pi-offender",
			role: "worker",
		})}\n`,
	);
	await ackReceived;
	assert.equal(env.server.clientCount, 2);

	const offenderClosed = new Promise<void>((resolve) => offender.once("close", () => resolve()));
	// Flood > 512 bytes without a newline.
	offender.write("x".repeat(600));
	await offenderClosed;
	await waitFor(() => env.server.clientCount === 1);

	// Healthy client continues working seamlessly.
	const status = await healthy.request<BrokerStatusInfo>({ type: "broker.status" });
	assert.equal(status.liveAgyPid, 8888);
});

test("IPC framing preserves multi-byte UTF-8 split across chunks", async () => {
	const env = await startTestIpcServer({
		handler: {
			onRequest: (_client, payload) => {
				if (payload.type === "turn.cancel") return { echoed: payload.reason };
				return {};
			},
		},
	});

	const raw = net.createConnection(env.socketPath);
	cleanups.push(() => {
		if (!raw.destroyed) raw.destroy();
	});
	await new Promise<void>((resolve) => raw.once("connect", () => resolve()));

	const lines: string[] = [];
	let buf = "";
	raw.on("data", (chunk: Buffer) => {
		buf += chunk.toString("utf8");
		let idx: number;
		while ((idx = buf.indexOf("\n")) !== -1) {
			lines.push(buf.slice(0, idx));
			buf = buf.slice(idx + 1);
		}
	});

	raw.write(
		`${JSON.stringify({
			type: "hello",
			protocolVersion: BROKER_PROTOCOL_VERSION,
			token: env.descriptor.token,
			clientPid: process.pid,
			piSessionId: "pi-utf8",
			role: "worker",
		})}\n`,
	);
	await waitFor(() => lines.length === 1);

	const reason = "取消任务🚀中文测试";
	const frame = Buffer.from(
		`${JSON.stringify({ type: "turn.cancel", id: 1, turnId: "t-utf8", reason })}\n`,
		"utf8",
	);
	// Split right inside a multi-byte UTF-8 sequence (the 4-byte rocket emoji).
	const emojiOffset = frame.indexOf(Buffer.from("🚀", "utf8"));
	assert.ok(emojiOffset > 0);
	raw.write(frame.subarray(0, emojiOffset + 2));
	await new Promise((r) => setTimeout(r, 10));
	raw.write(frame.subarray(emojiOffset + 2));

	await waitFor(() => lines.length === 2);
	const res = JSON.parse(lines[1]) as { ok: boolean; result: { echoed: string } };
	assert.equal(res.ok, true);
	assert.equal(res.result.echoed, reason);
});

test("IPC reconnect fires disconnect and settles an acknowledged turn on each socket", async () => {
	const env = await startTestIpcServer({
		handler: {
			onRequest(client, payload) {
				assert.equal(payload.type, "turn.start");
				client.sendEvent({
					type: "turn.update", turnId: payload.params.turnId, sessionId: "sid", generation: 1,
					update: { sessionUpdate: "usage_update", used: 1, size: 100 },
				});
				return { sessionId: "sid", sessionMode: "new", generation: 1, createdSession: true, frozenTools: SAMPLE_FROZEN };
			},
		},
	});
	const piSessionId = "pi-reconnect";
	const transport = new IpcBrokerTransport({ descriptorPath: env.descriptorPath, piSessionId });
	const driver = new BrokerClientDriver({ transport, piSessionId });
	cleanups.push(() => driver.close());
	const reasons: string[] = [];
	transport.onDisconnect((reason) => reasons.push(reason));
	for (let i = 0; i < 2; i++) {
		const abort = new AbortController();
		const handle = await driver.run({
			cwd: process.cwd(), model: "gemini-4-neon", mode: "default", skipPermissions: true,
			prompt: "test", signal: abort.signal,
		});
		// The driver dispatches updates only after processing the turn.start ack.
		assert.equal((await handle.next())?.type, "context_usage");
		if (i === 1) abort.abort();
		env.connectedClients[i]!.disconnect();
		await waitFor(() => reasons.length === i + 1);
		const outcome = await handle.outcome;
		assert.equal(outcome.promptDelivered, false);
		if (i === 0) assert.match(outcome.error!, /BROKER_UNAVAILABLE/);
		else assert.equal(outcome.aborted, true);
	}
	assert.equal(reasons.length, 2);
});

test("IPC server close triggers onDisconnect and rejects pending requests; AbortSignal cancels single request", async () => {
	let releaseSlow: ((value: unknown) => void) | undefined;
	const env = await startTestIpcServer({
		handler: {
			onRequest: (_client, payload) => {
				if (payload.type === "catalog.get") {
					return new Promise((resolve) => {
						releaseSlow = resolve;
					});
				}
				return { ok: true };
			},
		},
	});

	const client = new IpcBrokerTransport({
		descriptorPath: env.descriptorPath,
		piSessionId: "pi-disconnect",
	});
	cleanups.push(() => client.close());
	await client.connect();

	// AbortSignal cancels just that request without disconnecting the transport.
	const ac = new AbortController();
	const abortedReq = client.request({ type: "catalog.get" }, ac.signal);
	ac.abort();
	await assert.rejects(() => abortedReq, (err: Error) => err.name === "AbortError");
	releaseSlow?.({ models: [] });

	// Now start another slow request and close the server mid-flight.
	const disconnectReasons: string[] = [];
	client.onDisconnect((reason) => disconnectReasons.push(reason));

	const pendingReq = client.request({ type: "catalog.get" });
	await new Promise((r) => setTimeout(r, 20));
	await env.server.close();

	await assert.rejects(
		() => pendingReq,
		(err) => isBrokerError(err) && err.code === "BROKER_UNAVAILABLE",
	);
	await waitFor(() => disconnectReasons.length === 1);
	assert.equal(disconnectReasons.length, 1);
});

// ---------------------------------------------------------------------------
// InProcessBrokerEndpoint + InProcessBrokerTransport
// ---------------------------------------------------------------------------

test("InProcessBrokerTransport supports handshake, zero-serialization request/response, push events, notifications, and disconnect/close", async () => {
	const receivedNotifications: ClientNotificationPayload[] = [];
	const serverDisconnects: string[] = [];
	const sharedPayloadObj = { models: [{ full: "gemini-4-neon", id: "gemini-4-neon" }] };
	let resolvePending: ((value: unknown) => void) | undefined;

	const handler: BrokerServerHandler = {
		onHello: () => ({ frozenTools: SAMPLE_FROZEN, liveAgyPid: null }),
		onRequest: (_client, payload: ClientRequestPayload) => {
			if (payload.type === "catalog.get") return sharedPayloadObj;
			if (payload.type === "broker.status") {
				return new Promise((resolve) => {
					resolvePending = resolve;
				});
			}
			throw new BrokerError("SESSION_TAINTED", "Session tainted", { sessionId: "s-bad" });
		},
		onNotify: (_client, payload) => {
			receivedNotifications.push(payload);
		},
		onDisconnect: (_client, reason) => {
			serverDisconnects.push(reason);
		},
	};

	const endpoint = new InProcessBrokerEndpoint({
		brokerId: "inproc-broker-1",
		brokerPid: process.pid,
		handler,
	});

	const transport = new InProcessBrokerTransport({
		endpoint,
		piSessionId: "pi-parent-1",
		role: "parent",
	});

	const ack = await transport.connect();
	assert.equal(ack.brokerId, "inproc-broker-1");
	assert.equal(ack.brokerPid, process.pid);
	assert.equal(ack.liveAgyPid, null);
	assert.deepEqual(ack.frozenTools, SAMPLE_FROZEN);
	assert.equal(endpoint.clientCount, 1);

	// Zero-serialization: exact object reference returned.
	const catalog = await transport.request<typeof sharedPayloadObj>({ type: "catalog.get" });
	assert.equal(catalog, sharedPayloadObj);

	// BrokerError propagates with code and details.
	await assert.rejects(
		() => transport.request({ type: "session.release", sessionId: "s-bad" }),
		(err) => isBrokerError(err) && err.code === "SESSION_TAINTED" && err.details?.sessionId === "s-bad",
	);

	// Push events delivered directly.
	const events: BrokerPushEvent[] = [];
	transport.onEvent((ev) => events.push(ev));
	endpoint.broadcast({ type: "catalog.updated", models: [] });
	assert.equal(events.length, 1);
	assert.equal(events[0].type, "catalog.updated");

	// Notifications delivered to server handler.
	transport.notify({ type: "turn.cancel", turnId: "t-1" });
	assert.equal(receivedNotifications.length, 1);
	assert.equal(receivedNotifications[0].type, "turn.cancel");

	// Endpoint close disconnects client and rejects in-flight requests.
	const clientDisconnects: string[] = [];
	transport.onDisconnect((reason) => clientDisconnects.push(reason));
	const inflight = transport.request({ type: "broker.status" });
	endpoint.close("shutdown");

	await assert.rejects(
		() => inflight,
		(err) => isBrokerError(err) && err.code === "BROKER_UNAVAILABLE",
	);
	resolvePending?.({});
	assert.equal(clientDisconnects.length, 1);
	assert.equal(serverDisconnects.length, 1);
	assert.equal(endpoint.clientCount, 0);

	// Further connect on closed endpoint fails with BROKER_SHUTTING_DOWN.
	const transport2 = endpoint.createTransport({ piSessionId: "pi-parent-2" });
	await assert.rejects(
		() => transport2.connect(),
		(err) => isBrokerError(err) && err.code === "BROKER_SHUTTING_DOWN",
	);
	await transport.close();
});

test("InProcessBrokerTransport client close notifies server and is idempotent", async () => {
	const serverDisconnects: string[] = [];
	const endpoint = new InProcessBrokerEndpoint({
		brokerId: "inproc-broker-2",
		handler: {
			onHello: () => ({ frozenTools: [], liveAgyPid: null }),
			onRequest: () => new Promise(() => {}),
			onNotify: () => {},
			onDisconnect: (_client, reason) => serverDisconnects.push(reason),
		},
	});

	const transport = endpoint.createTransport({ piSessionId: "pi-parent-close" });
	await transport.connect();
	const disconnects: string[] = [];
	transport.onDisconnect((r) => disconnects.push(r));

	const pending = transport.request({ type: "broker.status" });
	await transport.close();
	await transport.close();

	await assert.rejects(
		() => pending,
		(err) => isBrokerError(err) && err.code === "BROKER_UNAVAILABLE",
	);
	assert.equal(disconnects.length, 1);
	assert.equal(serverDisconnects.length, 1);
	assert.equal(endpoint.clientCount, 0);
});
