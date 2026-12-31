import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { AgyBroker, type AgyBrokerOptions } from "../src/broker/broker.js";
import { BrokerClientDriver } from "../src/broker/client-driver.js";
import { isProcessAlive, resolveBrokerRole } from "../src/broker/discovery.js";
import { PI_CALL_TOOL_NAME } from "../src/broker/protocol.js";
import { IpcBrokerTransport } from "../src/broker/transport.js";
import type { DriverTurnRequest, TurnOutcome } from "../src/driver-types.js";
import type { BridgeResult } from "../src/mcp-server.js";
import { toPiModel, type AgyModelEntry } from "../src/models.js";
import { SessionRetention } from "../src/acp/session-retention.js";
import { userInputSince } from "../src/acp/step-usage.js";
import { createStreamSimple, failParkedCalls, ToolRoundTrips, type AcpSessions } from "../src/provider.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CONCURRENT_SERVER = path.join(__dirname, "helpers", "fake-acp-concurrent.mjs");

const TEST_ENTRY: AgyModelEntry = {
	full: "gemini-4-neon",
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	efforts: ["low", "medium"],
};
const TEST_MODEL: Model<Api> = toPiModel(TEST_ENTRY);

const BASE_TOOLS = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "slow_tool",
		description: "Slow tool",
		parameters: { type: "object", properties: {}, additionalProperties: true },
	},
	{
		name: "slow_local",
		description: "Slow local tool",
		parameters: { type: "object", properties: {}, additionalProperties: true },
	},
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 10): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(stepMs);
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function readCapture(captureFile: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(captureFile)) return [];
	return fs
		.readFileSync(captureFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeTurnRequest(overrides: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
	return {
		cwd: process.cwd(),
		model: "gemini-4-neon",
		effort: "low",
		mode: "default",
		skipPermissions: true,
		prompt: "hello",
		...overrides,
	};
}

function makeContext(messages: Message[]): TranscriptContext {
	return { messages } as unknown as TranscriptContext;
}

async function runDriverTurn(
	driver: BrokerClientDriver,
	req: DriverTurnRequest,
): Promise<{ outcome: TurnOutcome; texts: string[]; thoughts: string[] }> {
	const handle = await driver.run(req);
	const texts: string[] = [];
	const thoughts: string[] = [];
	for (;;) {
		const activity = await handle.next();
		if (!activity) break;
		if (activity.type === "text") texts.push(activity.delta);
		else if (activity.type === "thought") thoughts.push(activity.delta);
	}
	const outcome = await handle.outcome;
	return { outcome, texts, thoughts };
}

async function drainStream(
	stream: ReturnType<ReturnType<typeof createStreamSimple>>,
): Promise<AssistantMessage> {
	let finalMessage: AssistantMessage | undefined;
	for await (const event of stream) {
		if (event.type === "done") finalMessage = event.message;
		else if (event.type === "error") finalMessage = event.error;
	}
	if (!finalMessage) throw new Error("Stream ended without terminal message");
	return finalMessage;
}

const tempDirs: string[] = [];
const activeBrokers: AgyBroker[] = [];
const activeDrivers: BrokerClientDriver[] = [];

function makeTempDir(prefix = "realagy-broker-test-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createTestBroker(opts: Partial<AgyBrokerOptions> = {}): {
	broker: AgyBroker;
	dir: string;
	captureFile: string;
	descriptorPath: string;
} {
	const dir = makeTempDir();
	const captureFile = path.join(dir, "capture.jsonl");
	const descriptorPath = path.join(dir, "pid-test.json");
	const extraEnv: Record<string, string> = {
		FAKE_ACP_CAPTURE: captureFile,
		...(opts.extraEnv ?? {}),
	};
	const broker = new AgyBroker({
		bin: process.execPath,
		binArgs: [FAKE_CONCURRENT_SERVER],
		getInitialTools: () => BASE_TOOLS,
		agentDir: dir,
		descriptorPath,
		cancelGraceMs: 250,
		drainTimeoutMs: 250,
		...opts,
		extraEnv,
	});
	activeBrokers.push(broker);
	return { broker, dir, captureFile, descriptorPath };
}

function trackDriver(driver: BrokerClientDriver): BrokerClientDriver {
	activeDrivers.push(driver);
	return driver;
}

afterEach(async () => {
	while (activeDrivers.length > 0) {
		const d = activeDrivers.pop()!;
		await d.close().catch(() => {});
	}
	while (activeBrokers.length > 0) {
		const b = activeBrokers.pop()!;
		await b.close("test cleanup").catch(() => {});
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("AgyBroker + BrokerClientDriver (Layer 2 concurrent & fault-injection)", () => {
	it("collects one local context sample per completed ACP prompt across shared clients", async () => {
		const samples: unknown[] = [];
		const { broker, captureFile } = createTestBroker({ onContextSample: sample => samples.push(sample) });
		const inputs = ["private-one", "private-two-世界"];
		await Promise.all(inputs.map(async (prompt, index) => {
			const piSessionId = `passive-${index}`;
			const driver = trackDriver(new BrokerClientDriver({ piSessionId, transport: broker.createInProcessTransport({ piSessionId }) }));
			const { outcome } = await runDriverTurn(driver, makeTurnRequest({ prompt }));
			expect(outcome.status).toBe("OK");
		}));
		expect(samples).toHaveLength(2);
		for (const prompt of inputs) {
			expect(samples).toContainEqual(expect.objectContaining({
				version: "1.5.23-test", promptBytes: Buffer.byteLength(prompt), echoBytes: Buffer.byteLength(prompt), shortEcho: false,
			}));
		}
		expect(JSON.stringify(samples)).not.toMatch(/private-|passive-/);
		expect(readCapture(captureFile).filter(e => e.method === "session/prompt")).toHaveLength(2);
		expect(broker.getStats().spawnCount).toBe(1);
	});

	it("rejects a Pi-managed replay on a native generation before opening a session", async () => {
		const { broker, captureFile } = createTestBroker({ noAutoCompaction: false });
		const piSessionId = "context-contract";
		const driver = trackDriver(new BrokerClientDriver({ piSessionId, transport: broker.createInProcessTransport({ piSessionId }) }));
		const { outcome } = await runDriverTurn(driver, makeTurnRequest({ contextMode: "pi" }));
		expect(outcome.error).toMatch(/CONTEXT_MODE_MISMATCH/);
		expect(readCapture(captureFile).some(e => e.method === "session/new" || e.method === "session/prompt")).toBe(false);
		expect((await runDriverTurn(driver, makeTurnRequest({ contextMode: "native" }))).outcome.status).toBe("OK");
		expect(broker.getStats().spawnCount).toBe(1);
	});

	it("preloads a cold catalog before Pi tools exist, then freezes the real tools for the first turn", async () => {
		let ready = false, readsBeforeReady = 0;
		const { broker, descriptorPath, captureFile } = createTestBroker({ getInitialTools: () => {
			if (!ready) { readsBeforeReady++; throw new Error("Extension runtime not initialized"); }
			return BASE_TOOLS;
		} });
		const loading = broker.preloadCatalog();
		await expect(broker.startIpc()).rejects.toThrow(/during catalog preload/);
		await expect(broker.preloadCatalog()).rejects.toThrow(/before IPC/);
		const models = await loading;
		expect(models.length).toBeGreaterThan(0);
		expect(readsBeforeReady).toBe(0);
		expect(fs.existsSync(descriptorPath)).toBe(false);
		expect(broker.getStats()).toMatchObject({ spawnCount: 1, liveAgyPid: null, clientCount: 0 });
		ready = true;
		await broker.startIpc();
		const piSessionId = "first-real-turn";
		const driver = trackDriver(new BrokerClientDriver({ piSessionId, transport: broker.createInProcessTransport({ piSessionId }) }));
		expect(await driver.listModels()).toEqual(models);
		expect(driver.frozenTools.map(t => t.name)).toContain("read");
		expect(broker.getStats().spawnCount).toBe(1);
		await expect(broker.preloadCatalog()).rejects.toThrow(/before IPC/);
		const { texts } = await runDriverTurn(driver, makeTurnRequest({ prompt: "[echo-prompt] runtime" }));
		expect(texts.join("")).toContain("runtime");
		expect(driver.frozenTools.map(t => t.name)).toContain("read");
		expect(broker.getStats()).toMatchObject({ spawnCount: 2, maxLiveAgy: 1 });
		expect(readCapture(captureFile).filter(e => e.method === "session/prompt")).toHaveLength(1);
	});

	it("cannot enter catalog preload once IPC startup has begun", async () => {
		const { broker } = createTestBroker();
		const starting = broker.startIpc();
		await expect(broker.preloadCatalog()).rejects.toThrow(/before IPC/);
		await starting;
		expect(broker.getStats().spawnCount).toBe(0);
	});

	it("INV-2: startIpc writes 0600 descriptor with 0 agy spawned; cached catalog.get spawns 0; forceRefresh single-flights and filters hidden models", async () => {
		const discovered: AgyModelEntry[][] = [];
		const { broker, descriptorPath, captureFile } = createTestBroker({
			initialModels: [TEST_ENTRY],
			onCatalogDiscovered: (models) => discovered.push(models),
		});

		const descriptor = await broker.startIpc();
		expect(fs.existsSync(descriptorPath)).toBe(true);
		if (process.platform !== "win32") {
			expect(fs.statSync(descriptorPath).mode & 0o777).toBe(0o600);
		}
		expect(broker.getStats().spawnCount).toBe(0);
		expect(broker.getStatus().liveAgyPid).toBeNull();

		// BrokerClientDriver MUST NOT connect in constructor.
		const parentDriver = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "parent-1" }),
				piSessionId: "parent-1",
			}),
		);
		const workerDriver = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "worker-1",
				}),
				piSessionId: "worker-1",
			}),
		);
		expect(broker.getStats().clientCount).toBe(0);

		// Cached catalog.get does NOT spawn agy.
		const cached = await workerDriver.listModels();
		expect(cached.map((m) => m.id)).toEqual(["gemini-4-neon"]);
		expect(broker.getStats().spawnCount).toBe(0);
		expect(await parentDriver.getLiveAgyPid()).toBeNull();
		expect(broker.getStats().spawnCount).toBe(0);

		// Concurrent forceRefresh merges into a single flight, spawns 1 agy, filters orchestrator, closes temp session.
		const updatedEvents: ReadonlyArray<AgyModelEntry>[] = [];
		parentDriver.onCatalogUpdated((models) => updatedEvents.push(models));

		const [m1, m2] = await Promise.all([
			parentDriver.listModels({ forceRefresh: true }),
			workerDriver.listModels({ forceRefresh: true }),
		]);
		expect(m1.length).toBeGreaterThan(0);
		expect(m2).toEqual(m1);
		expect(m1.some((m) => m.id.includes("orchestrator"))).toBe(false);
		expect(discovered).toHaveLength(1);
		expect(updatedEvents.length).toBeGreaterThanOrEqual(1);
		expect(broker.getStats().spawnCount).toBe(1);
		expect(broker.getStats().maxLiveAgy).toBe(1);

		await waitFor(() => readCapture(captureFile).some((e) => e.method === "session/close:done"));
		const newCount = readCapture(captureFile).filter((e) => e.method === "session/new").length;
		expect(newCount).toBe(1);
	});

	it.each([
		{ kind: "empty", available: [] },
		{ kind: "ambiguous", available: [{ modelId: "future-a.b" }, { modelId: "future-a-b" }], error: /duplicate Pi model ID/i },
		{
			kind: "upstream duplicate",
			available: [
				{ modelId: "gemini-fixture-high", name: "First (High)" },
				{ modelId: "gemini-fixture-high", name: "Conflicting (High)" },
			],
			error: /duplicate ACP model ID/i,
		},
	])("keeps the last valid catalog after an $kind refresh without notifying clients", async ({ available, error }) => {
		const published: AgyModelEntry[][] = [];
		const { broker, descriptorPath, captureFile } = createTestBroker({
			initialModels: [TEST_ENTRY],
			extraEnv: { FAKE_ACP_AVAILABLE_MODELS: JSON.stringify(available) },
			onCatalogDiscovered: (models) => published.push(models),
		});
		const { ownerPid } = await broker.startIpc();
		const parent = trackDriver(new BrokerClientDriver({
			transport: broker.createInProcessTransport({ piSessionId: "parent" }), piSessionId: "parent",
		}));
		const worker = trackDriver(new BrokerClientDriver({
			transport: new IpcBrokerTransport({ descriptorPath, expectedOwnerPid: ownerPid, piSessionId: "worker" }), piSessionId: "worker",
		}));
		const updates: ReadonlyArray<AgyModelEntry>[] = [];
		worker.onCatalogUpdated((models) => updates.push(models));
		expect(await worker.listModels()).toEqual([TEST_ENTRY]);
		const refresh = parent.listModels({ forceRefresh: true });
		if (error) await expect(refresh).rejects.toThrow(error);
		else await expect(refresh).resolves.toEqual([]);
		await waitFor(() => readCapture(captureFile).some((e) => e.method === "session/close:done"));
		expect(await worker.listModels()).toEqual([TEST_ENTRY]);
		expect(published).toHaveLength(0);
		expect(updates).toHaveLength(0);
		expect(readCapture(captureFile).filter((e) => e.method === "session/new")).toHaveLength(1);
	});

	it.each(["session/new", "session/set_config_option", "session/prompt"])("reports %s sign-in failures without retrying the turn", async (method) => {
		const { broker } = createTestBroker({ extraEnv: { FAKE_ACP_AUTH_REQUIRED: method } });
		const driver = trackDriver(new BrokerClientDriver({
			transport: broker.createInProcessTransport({ piSessionId: "auth" }), piSessionId: "auth",
		}));
		const stream = createStreamSimple({ entries: [TEST_ENTRY], driver, roundTrips: new ToolRoundTrips(driver) });
		const reply = await drainStream(stream(TEST_MODEL, makeContext([{ role: "user", content: "hello", timestamp: 1 }])));
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toMatch(/sign-in required.*\/realagy setup/);
		expect(isRetryableAssistantError(reply)).toBe(false);
	});

	it("FI-1: concurrent blocking isolation — Client A MCP tool hangs while Client B completes 2 turns", async () => {
		const { broker, descriptorPath } = createTestBroker();
		const descriptor = await broker.startIpc();

		let releaseA!: (res: BridgeResult) => void;
		let aToolStarted = false;
		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "pi-A" }),
				piSessionId: "pi-A",
				onToolCall: async (_callId, name) => {
					if (name === "slow_tool") {
						aToolStarted = true;
						return await new Promise<BridgeResult>((resolve) => {
							releaseA = resolve;
						});
					}
					return { content: [{ type: "text", text: `A:${name}` }] };
				},
			}),
		);

		let bCalls = 0;
		const clientB = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "pi-B",
				}),
				piSessionId: "pi-B",
				onToolCall: async (_callId, name) => {
					bCalls += 1;
					return { content: [{ type: "text", text: `B_RESULT_${bCalls}:${name}` }] };
				},
			}),
		);

		const turnAPromise = runDriverTurn(clientA, makeTurnRequest({ prompt: "[call-tool:slow_tool]" }));
		await waitFor(() => aToolStarted);

		// While A is blocked inside slow_tool, B completes 2 full turns with MCP tool calls!
		const b1 = await runDriverTurn(clientB, makeTurnRequest({ prompt: "[call-tool:read]" }));
		expect(b1.outcome.status).toBe("OK");
		expect(b1.outcome.response).toBe("DONE:B_RESULT_1:read");

		const b2 = await runDriverTurn(
			clientB,
			makeTurnRequest({ conversationId: b1.outcome.conversationId, prompt: "[call-tool:read]" }),
		);
		expect(b2.outcome.status).toBe("OK");
		expect(b2.outcome.conversationId).toBe(b1.outcome.conversationId);
		expect(b2.outcome.response).toBe("DONE:B_RESULT_2:read");

		// Now unblock Client A.
		releaseA({ content: [{ type: "text", text: "A_UNBLOCKED" }] });
		const resA = await turnAPromise;
		expect(resA.outcome.status).toBe("OK");
		expect(resA.outcome.response).toBe("DONE:A_UNBLOCKED");

		expect(broker.getStats().spawnCount).toBe(1);
		expect(broker.getStats().maxLiveAgy).toBe(1);
	});

	it("FI-2: session/load concurrent replay — 20 replay frames suppressed for A, 0 live frames lost for B", async () => {
		const { broker, descriptorPath, captureFile } = createTestBroker({
			extraEnv: { FAKE_ACP_NO_RESUME: "1", FAKE_ACP_LOAD_DELAY_MS: "12" },
		});
		const descriptor = await broker.startIpc();

		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "pi-load-A" }),
				piSessionId: "pi-load-A",
			}),
		);
		const clientB = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "pi-live-B",
				}),
				piSessionId: "pi-live-B",
			}),
		);

		// Prime B's session first so bootstrap gate is already completed.
		const primeB = await runDriverTurn(clientB, makeTurnRequest({ prompt: "prime" }));
		expect(primeB.outcome.status).toBe("OK");
		const sidB = primeB.outcome.conversationId!;

		// Start B streaming 12 live chunks while A concurrently runs session/load (20 delayed REPLAY_ frames).
		const persistedSidA = "persisted-load-session-a";
		const [resB, resA] = await Promise.all([
			runDriverTurn(clientB, makeTurnRequest({ conversationId: sidB, prompt: "[stream-live:12:8]" })),
			runDriverTurn(clientA, makeTurnRequest({ conversationId: persistedSidA, prompt: "after load" })),
		]);

		expect(resA.outcome.status).toBe("OK");
		expect(resA.outcome.conversationId).toBe(persistedSidA);
		expect(resA.outcome.response).toBe(`OK:${persistedSidA}`);
		expect(resA.outcome.response).not.toContain("REPLAY_");

		expect(resB.outcome.status).toBe("OK");
		const expectedB = Array.from({ length: 12 }, (_, i) => `LIVE_${sidB}_${i + 1}`).join("");
		expect(resB.outcome.response).toBe(expectedB);
		expect(resB.outcome.response).not.toContain("REPLAY_");

		expect(readCapture(captureFile).some((e) => e.method === "session/load:done")).toBe(true);
	});

	it("FI-3: single-session cancel + late MCP result — late result dropped, A runs turn 2, B uninterrupted, agy PID unchanged", async () => {
		const { broker, descriptorPath } = createTestBroker();
		const descriptor = await broker.startIpc();

		let aCall1SignalAborted = false;
		let aCall1Started = false;
		let resolveLateA!: (res: BridgeResult) => void;
		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "pi-cancel-A" }),
				piSessionId: "pi-cancel-A",
				onToolCall: async (_callId, name, _args, signal) => {
					if (name === "slow_tool") {
						aCall1Started = true;
						signal.addEventListener("abort", () => {
							aCall1SignalAborted = true;
						});
						return await new Promise<BridgeResult>((resolve) => {
							resolveLateA = resolve;
						});
					}
					return { content: [{ type: "text", text: "TURN2_FRESH_TOOL" }] };
				},
			}),
		);
		const clientB = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "pi-cancel-B",
				}),
				piSessionId: "pi-cancel-B",
			}),
		);

		const turnA1Promise = runDriverTurn(clientA, makeTurnRequest({ prompt: "[call-tool:slow_tool]" }));
		await waitFor(() => aCall1Started);
		const pidBefore = broker.getStatus().liveAgyPid;
		expect(pidBefore).not.toBeNull();

		const turnBPromise = runDriverTurn(clientB, makeTurnRequest({ prompt: "[stream-live:8:12]" }));

		// Cancel A while slow_tool is still running.
		await clientA.cancelActive("user cancelled");
		const resA1 = await turnA1Promise;
		expect(resA1.outcome.aborted).toBe(true);
		expect(aCall1SignalAborted).toBe(true);

		// Resolve A's old tool 50ms late — must be dropped without contaminating Turn 2!
		setTimeout(() => {
			resolveLateA({ content: [{ type: "text", text: "LATE_CONTAMINATED_RESULT" }] });
		}, 50);

		// Immediately start A's Turn 2 on the surviving session.
		const resA2 = await runDriverTurn(
			clientA,
			makeTurnRequest({ conversationId: resA1.outcome.conversationId, prompt: "[call-tool:read]" }),
		);
		expect(resA2.outcome.status).toBe("OK");
		expect(resA2.outcome.response).toBe("DONE:TURN2_FRESH_TOOL");
		expect(resA2.outcome.response).not.toContain("LATE_CONTAMINATED_RESULT");

		const resB = await turnBPromise;
		expect(resB.outcome.status).toBe("OK");
		expect(resB.outcome.response).toContain(`LIVE_${resB.outcome.conversationId}_8`);

		expect(broker.getStatus().liveAgyPid).toBe(pidBefore);
		expect(broker.getStats().spawnCount).toBe(1);
	});

	it("FI-4: single-session cancel timeout taints only A without killing agy; B completes; A opens fresh session on fallback", async () => {
		const { broker, descriptorPath } = createTestBroker({ cancelGraceMs: 80 });
		const descriptor = await broker.startIpc();

		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "pi-taint-A" }),
				piSessionId: "pi-taint-A",
			}),
		);
		const clientB = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "pi-taint-B",
				}),
				piSessionId: "pi-taint-B",
			}),
		);

		const handleA = await clientA.run(makeTurnRequest({ prompt: "[silent-cancel]" }));
		// Wait for HANGING_PARTIAL chunk from A so we know prompt is active on agy.
		const firstAct = await handleA.next();
		expect(firstAct).toEqual({ type: "text", delta: "HANGING_PARTIAL" });
		const pidBefore = broker.getStatus().liveAgyPid;

		const turnBPromise = runDriverTurn(clientB, makeTurnRequest({ prompt: "[delay:160]" }));

		await clientA.cancelActive("esc");
		const outcomeA = await handleA.outcome;
		expect(outcomeA.aborted).toBe(true);
		expect(outcomeA.promptDelivered).toBe(false);
		const taintedSid = outcomeA.conversationId!;
		expect(taintedSid).toBeTruthy();

		// B MUST finish normally on the SAME agy process!
		const resB = await turnBPromise;
		expect(resB.outcome.status).toBe("OK");
		expect(broker.getStatus().liveAgyPid).toBe(pidBefore);
		expect(broker.getStats().spawnCount).toBe(1);

		// Reusing taintedSid WITHOUT fallback fails with SESSION_TAINTED.
		const noFallback = await runDriverTurn(
			clientA,
			makeTurnRequest({ conversationId: taintedSid, prompt: "should fail" }),
		);
		expect(noFallback.outcome.status).toBe("ERROR");
		expect(noFallback.outcome.error).toContain("SESSION_TAINTED");

		// Reusing taintedSid WITH fallback automatically opens a fresh session.
		const withFallback = await runDriverTurn(
			clientA,
			makeTurnRequest({
				conversationId: taintedSid,
				prompt: "delta",
				fallback: { prompt: "[echo-prompt] REPLAYED_FALLBACK" },
			}),
		);
		expect(withFallback.outcome.status).toBe("OK");
		expect(withFallback.outcome.conversationId).not.toBe(taintedSid);
		expect(withFallback.outcome.response).toContain("REPLAYED_FALLBACK");
		expect(broker.getStats().spawnCount).toBe(1);
	});

	it("FI-5: cold-start 6-way concurrent single-flight + bootstrap gate ordering & leader failure handoff", async () => {
		const { broker, descriptorPath, captureFile } = createTestBroker({
			extraEnv: { FAKE_ACP_FIRST_NEW_DELAY_MS: "60" },
		});
		const descriptor = await broker.startIpc();

		const drivers: BrokerClientDriver[] = [
			trackDriver(
				new BrokerClientDriver({
					transport: broker.createInProcessTransport({ piSessionId: "cold-parent" }),
					piSessionId: "cold-parent",
				}),
			),
		];
		for (let i = 1; i <= 5; i++) {
			drivers.push(
				trackDriver(
					new BrokerClientDriver({
						transport: new IpcBrokerTransport({
							descriptorPath,
							expectedOwnerPid: descriptor.ownerPid,
							piSessionId: `cold-worker-${i}`,
						}),
						piSessionId: `cold-worker-${i}`,
					}),
				),
			);
		}

		// Launch all 6 turns in the exact same tick!
		const results = await Promise.all(
			drivers.map((d, idx) => runDriverTurn(d, makeTurnRequest({ prompt: `hello-${idx}` }))),
		);

		const sids = new Set<string>();
		for (const res of results) {
			expect(res.outcome.status).toBe("OK");
			expect(res.outcome.conversationId).toBeTruthy();
			sids.add(res.outcome.conversationId!);
		}
		expect(sids.size).toBe(6);
		expect(broker.getStats().spawnCount).toBe(1);
		expect(broker.getStats().maxLiveAgy).toBe(1);

		// Verify bootstrap gate ordering in capture log: 1st session/new completes BEFORE 2nd..6th session/new arrive!
		const events = readCapture(captureFile);
		const firstDoneIdx = events.findIndex((e) => e.method === "session/new:done" && e.seq === 1);
		const newIndices = events
			.map((e, idx) => (e.method === "session/new" ? idx : -1))
			.filter((idx) => idx >= 0);
		expect(firstDoneIdx).toBeGreaterThan(-1);
		expect(newIndices).toHaveLength(6);
		expect(newIndices[0]).toBeLessThan(firstDoneIdx);
		for (let i = 1; i < newIndices.length; i++) {
			expect(newIndices[i]).toBeGreaterThan(firstDoneIdx);
		}

		// Sub-check: bootstrap gate leader failure handoff (Experiment C1-3: no deadlock, no stampede).
		const failSetup = createTestBroker({ extraEnv: { FAKE_ACP_FAIL_FIRST_NEW: "1" } });
		await failSetup.broker.startIpc();
		const d1 = trackDriver(
			new BrokerClientDriver({
				transport: failSetup.broker.createInProcessTransport({ piSessionId: "fail-leader-1" }),
				piSessionId: "fail-leader-1",
			}),
		);
		const d2 = trackDriver(
			new BrokerClientDriver({
				transport: failSetup.broker.createInProcessTransport({ piSessionId: "fail-leader-2" }),
				piSessionId: "fail-leader-2",
			}),
		);
		const d3 = trackDriver(
			new BrokerClientDriver({
				transport: failSetup.broker.createInProcessTransport({ piSessionId: "fail-leader-3" }),
				piSessionId: "fail-leader-3",
			}),
		);
		const [r1, r2, r3] = await Promise.all([
			runDriverTurn(d1, makeTurnRequest({ prompt: "one" })),
			runDriverTurn(d2, makeTurnRequest({ prompt: "two" })),
			runDriverTurn(d3, makeTurnRequest({ prompt: "three" })),
		]);
		const okCount = [r1, r2, r3].filter((r) => r.outcome.status === "OK").length;
		const errCount = [r1, r2, r3].filter((r) => r.outcome.status === "ERROR").length;
		expect(errCount).toBe(1);
		expect(okCount).toBe(2);
		expect(failSetup.broker.getStats().spawnCount).toBe(1);
	});

	it("FI-6: agy SIGKILL mid-stream fails both clients and merges concurrent retries into 1 restart (gen 1 -> 2, non-tainted)", async () => {
		const { broker, descriptorPath } = createTestBroker();
		const descriptor = await broker.startIpc();

		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "crash-A" }),
				piSessionId: "crash-A",
			}),
		);
		const clientB = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "crash-B",
				}),
				piSessionId: "crash-B",
			}),
		);

		const handleA = await clientA.run(makeTurnRequest({ prompt: "[hang]" }));
		const handleB = await clientB.run(makeTurnRequest({ prompt: "[hang]" }));
		expect(await handleA.next()).toEqual({ type: "text", delta: "PARTIAL" });
		expect(await handleB.next()).toEqual({ type: "text", delta: "PARTIAL" });

		const pid1 = broker.getStatus().liveAgyPid!;
		expect(pid1).toBeGreaterThan(0);
		expect(broker.getStatus().generation).toBe(1);

		// SIGKILL the shared agy process mid-stream.
		process.kill(pid1, "SIGKILL");

		const [outA, outB] = await Promise.all([handleA.outcome, handleB.outcome]);
		expect(outA.status).toBe("ERROR");
		expect(outA.error).toContain("BACKEND_EXITED");
		expect(outB.status).toBe("ERROR");
		expect(outB.error).toContain("BACKEND_EXITED");

		// Both clients concurrently retry (reusing their non-tainted sessionIds via session/resume, D-5!).
		const [retryA, retryB] = await Promise.all([
			runDriverTurn(clientA, makeTurnRequest({ conversationId: outA.conversationId, prompt: "after crash A" })),
			runDriverTurn(clientB, makeTurnRequest({ conversationId: outB.conversationId, prompt: "after crash B" })),
		]);

		expect(retryA.outcome.status).toBe("OK");
		expect(retryA.outcome.conversationId).toBe(outA.conversationId);
		expect(retryB.outcome.status).toBe("OK");
		expect(retryB.outcome.conversationId).toBe(outB.conversationId);
		expect(broker.getStatus().generation).toBe(2);
		expect(broker.getStats().spawnCount).toBe(2);
		expect(broker.getStats().maxLiveAgy).toBe(1);
	});

	it.each(["crash", "config restart"])("idle clients forget background work and refresh tools on %s", async (cause) => {
		const brain = makeTempDir();
		let toolName = "old_tool";
		const { broker, descriptorPath } = createTestBroker({
			binArgs: [path.join(__dirname, "helpers", "fake-acp-server.mjs"), path.join(brain, "capture.jsonl")],
			extraEnv: { FAKE_ACP_BRAIN_DIR: brain },
			getInitialTools: () => [{ name: toolName, description: toolName, parameters: {} }],
		});
		await broker.startIpc();
		const parent = broker.createInProcessTransport({ piSessionId: "idle-parent" });
		const exits: number[] = [];
		parent.onEvent((event) => {
			if (event.type === "backend.exited") exits.push(event.generation);
		});
		await parent.connect();
		const native: string[] = [];
		const worker = trackDriver(new BrokerClientDriver({
			transport: new IpcBrokerTransport({ descriptorPath, piSessionId: "idle-worker" }),
			piSessionId: "idle-worker",
			brainDir: () => brain,
			backgroundPollMs: 60_000,
			onBackgroundMessages: () => {},
			onNativeTool: (event) => native.push(`${event.type}:${event.id}`),
		}));
		const result = await runDriverTurn(worker, makeTurnRequest({ prompt: "[background]" }));
		expect(result.outcome.status).toBe("OK");
		expect(native).toEqual(["start:bg1", "background:bg1"]);
		expect(worker.frozenTools.map((tool) => tool.name)).toContain("old_tool");
		expect(broker.getStatus().activeTurnCount).toBe(0);

		toolName = "replacement_tool";
		if (cause === "crash") process.kill(broker.getStatus().liveAgyPid!, "SIGKILL");
		else broker.notifyConfigChanged();
		await waitFor(() => native.includes("end:bg1"));
		expect(exits).toEqual([1]);
		expect(broker.getStatus().liveAgyPid).toBeNull();
		expect(worker.frozenTools.map((tool) => tool.name)).toContain(toolName);
		expect(worker.frozenTools.map((tool) => tool.name)).not.toContain("old_tool");
		const newcomer = broker.createInProcessTransport({ piSessionId: "after-exit" });
		expect((await newcomer.connect()).frozenTools).toEqual(worker.frozenTools);
		await newcomer.close();
		await parent.close();
	});

	it("FI-7: agy SIGKILL while Client A executes local Pi tool (real ToolRoundTrips + createStreamSimple) completes cleanly on restart", async () => {
		const { broker } = createTestBroker();
		await broker.startIpc();

		const sessions: AcpSessions = {};
		const driver = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "pi-fi7" }),
				piSessionId: "pi-fi7",
			}),
		);
		const roundTrips = new ToolRoundTrips(driver);
		driver.onToolCall = (callId, name, args, signal) => roundTrips.onToolCall(callId, name, args, signal);
		driver.onTurnEnd = (outcome) => failParkedCalls(roundTrips, outcome);

		const streamSimple = createStreamSimple({
			entries: [TEST_ENTRY],
			driver,
			roundTrips,
			sessions,
			piSessionId: () => "pi-fi7",
		});

		const userMsg: Message = {
			role: "user",
			content: "[call-tool:slow_local]",
			timestamp: Date.now(),
		};
		const ctx1 = makeContext([userMsg]);

		// Turn 1 parks on `slow_local` and returns stopReason: "toolUse".
		const assistantToolUse = await drainStream(streamSimple(TEST_MODEL, ctx1));
		expect(assistantToolUse.stopReason).toBe("toolUse");
		const toolCall = assistantToolUse.content.find((b) => b.type === "toolCall");
		expect(toolCall && toolCall.type === "toolCall" ? toolCall.name : "").toBe("slow_local");
		const toolCallId = toolCall && toolCall.type === "toolCall" ? toolCall.id : "";

		// While local Pi tool is executing, SIGKILL the shared agy process!
		const pid1 = broker.getStatus().liveAgyPid!;
		expect(pid1).toBeGreaterThan(0);
		process.kill(pid1, "SIGKILL");
		await waitFor(() => broker.getStatus().liveAgyPid === null && !roundTrips.isPending(toolCallId));

		// Local Pi tool completes and produces its toolResult; Pi calls streamSimple for continuation.
		const toolResultMsg: Message = {
			role: "toolResult",
			toolCallId,
			toolName: "slow_local",
			content: [{ type: "text", text: "[echo-prompt] LOCAL_TOOL_OUTPUT_42" }],
			isError: false,
			timestamp: Date.now(),
		};
		const ctx2 = makeContext([userMsg, assistantToolUse, toolResultMsg]);

		const finalMsg = await drainStream(streamSimple(TEST_MODEL, ctx2));
		expect(finalMsg.stopReason).toBe("stop");
		const finalText = finalMsg.content
			.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
			.map((b) => b.text)
			.join("");
		expect(finalText).toContain("LOCAL_TOOL_OUTPUT_42");
		expect(broker.getStatus().generation).toBe(2);
		expect(broker.getStats().spawnCount).toBe(2);
		expect(broker.getStats().maxLiveAgy).toBe(1);
	});

	it("FI-8: fail-closed security — missing/wrong conversation_id rejected, missing-sid update dropped, permission isolation enforced", async () => {
		const { broker } = createTestBroker();
		await broker.startIpc();

		let clientToolInvoked = 0;
		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "sec-A" }),
				piSessionId: "sec-A",
				onToolCall: async () => {
					clientToolInvoked += 1;
					return { content: [{ type: "text", text: "SHOULD_NOT_RUN" }] };
				},
			}),
		);

		// 1. MCP tools/call without conversation_id -> rejected with UNBOUND_CONVERSATION_ID
		const noCid = await runDriverTurn(clientA, makeTurnRequest({ prompt: "[mcp-no-cid]" }));
		expect(noCid.outcome.status).toBe("OK");
		expect(noCid.outcome.response).toContain("MCP_NO_CID:true:");
		expect(noCid.outcome.response).toContain("UNBOUND_CONVERSATION_ID");
		expect(clientToolInvoked).toBe(0);

		// 2. MCP tools/call with wrong conversation_id -> rejected with UNBOUND_CONVERSATION_ID
		const wrongCid = await runDriverTurn(
			clientA,
			makeTurnRequest({ prompt: "[mcp-wrong-cid:nonexistent-session-id]" }),
		);
		expect(wrongCid.outcome.status).toBe("OK");
		expect(wrongCid.outcome.response).toContain("MCP_WRONG_CID:true:");
		expect(wrongCid.outcome.response).toContain("UNBOUND_CONVERSATION_ID");
		expect(clientToolInvoked).toBe(0);

		// 3. session/update without sessionId -> dropped by AcpConnection requireSessionId
		const missingSid = await runDriverTurn(clientA, makeTurnRequest({ prompt: "[missing-sid-update]" }));
		expect(missingSid.outcome.status).toBe("OK");
		expect(missingSid.outcome.response).not.toContain("ORPHAN_NO_SID");
		expect(missingSid.outcome.response).toBe(`OK:${missingSid.outcome.conversationId}`);

		// 4. session/request_permission for unknown sessionId -> fail-closed cancelled
		const permUnknown = await runDriverTurn(clientA, makeTurnRequest({ prompt: "[ask-perm:unknown]" }));
		expect(permUnknown.outcome.status).toBe("OK");
		expect(permUnknown.outcome.response).toBe("PERM_UNKNOWN:cancelled:none");

		// 5. Per-session permission policy: bridge allowed even when skipPermissions=false; native allowed ONLY when skipPermissions=true
		const permBridgeDeniedNative = await runDriverTurn(
			clientA,
			makeTurnRequest({ skipPermissions: false, prompt: "[ask-perm:bridge]" }),
		);
		expect(permBridgeDeniedNative.outcome.response).toBe("PERM_BRIDGE:selected:allow_once");

		const permNativeRejected = await runDriverTurn(
			clientA,
			makeTurnRequest({ skipPermissions: false, prompt: "[ask-perm:native]" }),
		);
		expect(permNativeRejected.outcome.response).toBe("PERM_NATIVE:selected:reject_once");

		const permNativeAllowed = await runDriverTurn(
			clientA,
			makeTurnRequest({ skipPermissions: true, prompt: "[ask-perm:native]" }),
		);
		expect(permNativeAllowed.outcome.response).toBe("PERM_NATIVE:selected:allow_once");
	});

	it("FI-9: worker disconnect mid-turn aborts its pending MCP, cancels & closes its session, healthy client continues", async () => {
		const { broker, descriptorPath, captureFile } = createTestBroker();
		const descriptor = await broker.startIpc();

		let workerMcpStarted = false;
		const workerTransport = new IpcBrokerTransport({
			descriptorPath,
			expectedOwnerPid: descriptor.ownerPid,
			piSessionId: "worker-die",
		});
		const worker = trackDriver(
			new BrokerClientDriver({
				transport: workerTransport,
				piSessionId: "worker-die",
				onToolCall: async () => {
					workerMcpStarted = true;
					return await new Promise<BridgeResult>(() => {
						// Never resolves before worker crashes.
					});
				},
			}),
		);
		const healthy = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "healthy-parent" }),
				piSessionId: "healthy-parent",
			}),
		);

		const workerTurn = runDriverTurn(worker, makeTurnRequest({ prompt: "[call-tool:slow_tool]" }));
		await waitFor(() => workerMcpStarted);
		const healthyTurn = runDriverTurn(healthy, makeTurnRequest({ prompt: "[stream-live:8:10]" }));

		// Simulate abrupt worker disconnect mid-turn.
		await workerTransport.close();

		const workerRes = await workerTurn;
		expect(workerRes.outcome.status).toBe("ERROR");

		const healthyRes = await healthyTurn;
		expect(healthyRes.outcome.status).toBe("OK");
		expect(healthyRes.outcome.response).toContain(`LIVE_${healthyRes.outcome.conversationId}_8`);

		await waitFor(() => {
			const events = readCapture(captureFile);
			return (
				events.some((e) => e.method === "session/cancel") &&
				events.some((e) => e.method === "session/close:done")
			);
		});
		expect(broker.getStats().clientCount).toBe(1);
	});

	it("FI-10: Broker.close() during active turn, racing with #starting (D-3), and preserving mismatched brokerId descriptor", async () => {
		// 10a: Close during active turn -> zero orphan agy, zero leftover socket/descriptor.
		const s1 = createTestBroker({ drainTimeoutMs: 150 });
		const desc1 = await s1.broker.startIpc();
		const worker1 = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath: s1.descriptorPath,
					expectedOwnerPid: desc1.ownerPid,
					piSessionId: "w-close",
				}),
				piSessionId: "w-close",
			}),
		);
		const handle1 = await worker1.run(makeTurnRequest({ prompt: "[hang]" }));
		expect(await handle1.next()).toEqual({ type: "text", delta: "PARTIAL" });
		const agyPid1 = s1.broker.getStatus().liveAgyPid!;
		expect(isProcessAlive(agyPid1)).toBe(true);

		await s1.broker.close("parent exiting");
		const out1 = await handle1.outcome;
		expect(out1.status).toBe("ERROR");
		expect(out1.error).toContain("BROKER_SHUTTING_DOWN");
		expect(isProcessAlive(agyPid1)).toBe(false);
		expect(fs.existsSync(s1.descriptorPath)).toBe(false);
		expect(fs.existsSync(desc1.socketPath)).toBe(false);

		// 10b (D-3): Broker.close() racing with in-flight #starting during deriveBin -> 0 agy spawned!
		let releaseDerive!: (bin: string) => void;
		let deriveStarted = false;
		const s2 = createTestBroker({
			binArgs: undefined,
			agentProfile: false,
			noAutoCompaction: false,
			deriveBin: async (source) => {
				deriveStarted = true;
				return await new Promise<string>((resolve) => {
					releaseDerive = resolve;
				}).then(() => source);
			},
		});
		await s2.broker.startIpc();
		const client2 = trackDriver(
			new BrokerClientDriver({
				transport: s2.broker.createInProcessTransport({ piSessionId: "race-start" }),
				piSessionId: "race-start",
			}),
		);
		const turn2Promise = runDriverTurn(client2, makeTurnRequest({ prompt: "cold" }));
		await waitFor(() => deriveStarted);

		const close2Promise = s2.broker.close("reload during start");
		releaseDerive(process.execPath);
		await close2Promise;
		const res2 = await turn2Promise;
		expect(res2.outcome.status).toBe("ERROR");
		expect(res2.outcome.error).toContain("BROKER_SHUTTING_DOWN");
		expect(s2.broker.getStats().spawnCount).toBe(0);

		// 10c: Mismatched brokerId on disk (e.g. /reload wrote new descriptor) is preserved by old close().
		const s3 = createTestBroker();
		const desc3 = await s3.broker.startIpc();
		const newerDescriptor = { ...desc3, brokerId: "newer-reload-broker-id" };
		fs.writeFileSync(s3.descriptorPath, JSON.stringify(newerDescriptor, null, 2));
		await s3.broker.close("old reload cleanup");
		expect(fs.existsSync(s3.descriptorPath)).toBe(true);
		const stillOnDisk = JSON.parse(fs.readFileSync(s3.descriptorPath, "utf8")) as { brokerId: string };
		expect(stillOnDisk.brokerId).toBe("newer-reload-broker-id");

		// 10d (D-3): Broker.close() racing with in-flight conn.start() (slow initialize) leaves 0 orphan agy.
		const s4 = createTestBroker({ extraEnv: { FAKE_ACP_INIT_DELAY_MS: "300" } });
		await s4.broker.startIpc();
		const client4 = trackDriver(
			new BrokerClientDriver({
				transport: s4.broker.createInProcessTransport({ piSessionId: "race-init" }),
				piSessionId: "race-init",
			}),
		);
		const turn4Promise = runDriverTurn(client4, makeTurnRequest({ prompt: "during init" }));
		await waitFor(() => readCapture(s4.captureFile).some((e) => e.method === "initialize"));
		const spawningPid = s4.broker.getStatus().liveAgyPid!;
		expect(spawningPid).toBeGreaterThan(0);

		await s4.broker.close("close during initialize");
		const res4 = await turn4Promise;
		expect(res4.outcome.status).toBe("ERROR");
		expect(res4.outcome.error).toContain("BROKER_SHUTTING_DOWN");
		expect(isProcessAlive(spawningPid)).toBe(false);
		expect(s4.broker.getStatus().liveAgyPid).toBeNull();
	});

	it("FI-11: UNSUPPORTED_MODEL rejected with 0 spawn; notifyConfigChanged pendingRestart drains after turn & clears on crash (D-4)", async () => {
		const { broker } = createTestBroker();
		await broker.startIpc();

		const clientA = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "fi11-A" }),
				piSessionId: "fi11-A",
			}),
		);

		// DEC-1: Blocked orchestrator model rejected BEFORE spawning agy!
		const blocked = await runDriverTurn(
			clientA,
			makeTurnRequest({ model: "gemini-pro-orchestrator", effort: undefined, prompt: "hi" }),
		);
		expect(blocked.outcome.status).toBe("ERROR");
		expect(blocked.outcome.error).toContain("UNSUPPORTED_MODEL");
		expect(broker.getStats().spawnCount).toBe(0);

		// Start a live turn, then notifyConfigChanged() -> pendingRestart becomes true without killing active turn!
		const handleActive = await clientA.run(makeTurnRequest({ prompt: "[delay:100]" }));
		await waitFor(() => broker.getStatus().liveAgyPid !== null && broker.getStatus().activeTurnCount === 1);
		const pidGen1 = broker.getStatus().liveAgyPid!;

		broker.notifyConfigChanged();
		expect(broker.getStatus().pendingRestart).toBe(true);
		expect(broker.getStatus().liveAgyPid).toBe(pidGen1);

		// Active turn completes cleanly; Broker drains via stopping barrier automatically.
		const activeOut = await handleActive.outcome;
		expect(activeOut.status).toBe("OK");
		await waitFor(() => broker.getStatus().liveAgyPid === null);
		expect(broker.getStatus().pendingRestart).toBe(false);
		expect(isProcessAlive(pidGen1)).toBe(false);

		// Next turn spawns gen 2 (maxLiveAgy === 1).
		const gen2Res = await runDriverTurn(clientA, makeTurnRequest({ prompt: "gen2" }));
		expect(gen2Res.outcome.status).toBe("OK");
		expect(broker.getStatus().generation).toBe(2);
		expect(broker.getStats().maxLiveAgy).toBe(1);

		// Same-tick D-2 race: notifyConfigChanged() while idle enters #stopping, and immediate turn.start waits on #stopping.
		const pidBeforeRace = broker.getStatus().liveAgyPid!;
		broker.notifyConfigChanged();
		const gen3Res = await runDriverTurn(clientA, makeTurnRequest({ prompt: "gen3-after-stopping-barrier" }));
		expect(gen3Res.outcome.status).toBe("OK");
		expect(isProcessAlive(pidBeforeRace)).toBe(false);
		expect(broker.getStatus().generation).toBe(3);
		expect(broker.getStats().maxLiveAgy).toBe(1);

		// D-4: pendingRestart set during active turn is cleared if agy crashes (SIGKILL).
		const handleCrash = await clientA.run(makeTurnRequest({ prompt: "[hang]" }));
		expect(await handleCrash.next()).toEqual({ type: "text", delta: "PARTIAL" });
		const pidGen2 = broker.getStatus().liveAgyPid!;
		broker.notifyConfigChanged();
		expect(broker.getStatus().pendingRestart).toBe(true);

		process.kill(pidGen2, "SIGKILL");
		const crashOut = await handleCrash.outcome;
		expect(crashOut.status).toBe("ERROR");
		expect(broker.getStatus().liveAgyPid).toBeNull();
		expect(broker.getStatus().pendingRestart).toBe(false);
	});

	it("D-4: a failed start clears a config change queued during binary derivation", async () => {
		let armed = false;
		const { broker } = createTestBroker({
			binArgs: undefined,
			deriveBin: async () => {
				broker.notifyConfigChanged();
				armed = broker.getStatus().pendingRestart;
				throw new Error("derive failed");
			},
		});
		const driver = trackDriver(new BrokerClientDriver({
			transport: broker.createInProcessTransport({ piSessionId: "failed-start" }),
			piSessionId: "failed-start",
		}));
		const { outcome } = await runDriverTurn(driver, makeTurnRequest());
		expect(armed).toBe(true);
		expect(outcome.error).toContain("derive failed");
		expect(broker.getStats().spawnCount).toBe(0);
		expect(broker.getStatus().pendingRestart).toBe(false);
	});

	it("FI-12: managed worker with missing parent broker fails closed with BROKER_UNAVAILABLE and spawns 0 agy", async () => {
		const agentDir = makeTempDir("realagy-fi12-");
		const role = resolveBrokerRole(
			{ PI_HERALD_CHILD: "1", PI_HERALD_OWNER_PID: "999999" },
			agentDir,
		);
		expect(role.kind).toBe("client");
		if (role.kind !== "client") throw new Error("Expected client role");

		const worker = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath: role.descriptorPath,
					expectedOwnerPid: role.expectedOwnerPid,
					piSessionId: "orphan-worker",
					connectTimeoutMs: 500,
				}),
				piSessionId: "orphan-worker",
			}),
		);

		const res = await runDriverTurn(worker, makeTurnRequest({ prompt: "hello" }));
		expect(res.outcome.status).toBe("ERROR");
		expect(res.outcome.error).toContain("BROKER_UNAVAILABLE");
	});

	it.each(["disconnect", "cancel"])("D-1/D-6: %s holds the reopen lock until RPC settlement, then closes the session", async (action) => {
		const { broker, captureFile } = createTestBroker({ extraEnv: { FAKE_ACP_RESUME_DELAY_MS: "350" } });
		const transport = broker.createInProcessTransport({ piSessionId: "opener" });
		const opener = trackDriver(new BrokerClientDriver({ transport, piSessionId: "opener" }));
		const challenger = trackDriver(new BrokerClientDriver({
			transport: broker.createInProcessTransport({ piSessionId: "challenger" }),
			piSessionId: "challenger",
		}));
		const conversationId = "persisted-reopen";
		const request = makeTurnRequest({ conversationId });
		const handle = await opener.run(request);
		await waitFor(() => readCapture(captureFile).some((e) => e.method === "session/resume"));
		if (action === "disconnect") await transport.close();
		else await opener.cancelActive("cancel reopen");
		expect((await handle.outcome).promptDelivered).toBe(false);

		const rejected = await runDriverTurn(challenger, request);
		expect(rejected.outcome.error).toContain("SESSION_OWNED_BY_OTHER");
		await waitFor(() => readCapture(captureFile).some((e) => e.method === "session/close:done" && e.sessionId === conversationId));
		const calls = readCapture(captureFile).map((e) => e.method);
		expect(calls.filter((m) => m === "session/resume")).toHaveLength(1);
		expect(calls.indexOf("session/resume:done")).toBeLessThan(calls.indexOf("session/close"));
		expect(calls).not.toContain("session/prompt");
		expect((await runDriverTurn(challenger, request)).outcome.status).toBe("OK");
	});

	it("FI-13: /fork contention & 5-state reserving lock (D-1) prevent concurrent session clobbering", async () => {
		const { broker, descriptorPath } = createTestBroker({
			extraEnv: { FAKE_ACP_RESUME_DELAY_MS: "80" },
		});
		const descriptor = await broker.startIpc();

		const client1 = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "fork-owner-1" }),
				piSessionId: "fork-owner-1",
			}),
		);
		const client2 = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "fork-challenger-2",
				}),
				piSessionId: "fork-challenger-2",
			}),
		);

		// Subtest 13a: Concurrent reopen race on the exact same persisted conversationId (D-1 reserving lock).
		const sharedSid = "persisted-fork-sid-1";
		const [r1, r2] = await Promise.all([
			runDriverTurn(
				client1,
				makeTurnRequest({
					conversationId: sharedSid,
					prompt: "owner",
					fallback: { prompt: "[echo-prompt] FALLBACK_1" },
				}),
			),
			runDriverTurn(
				client2,
				makeTurnRequest({
					conversationId: sharedSid,
					prompt: "challenger",
					fallback: { prompt: "[echo-prompt] FALLBACK_2" },
				}),
			),
		]);
		expect(r1.outcome.status).toBe("OK");
		expect(r2.outcome.status).toBe("OK");
		expect(r1.outcome.conversationId).not.toBe(r2.outcome.conversationId);
		expect([r1.outcome.conversationId, r2.outcome.conversationId]).toContain(sharedSid);

		// Subtest 13b: Without fallback, contending for an active/owned session fails with SESSION_OWNED_BY_OTHER.
		const winnerSid = r1.outcome.conversationId === sharedSid ? sharedSid : r2.outcome.conversationId!;
		const loserClient = r1.outcome.conversationId === sharedSid ? client2 : client1;
		const rejected = await runDriverTurn(
			loserClient,
			makeTurnRequest({ conversationId: winnerSid, prompt: "steal without fallback" }),
		);
		expect(rejected.outcome.status).toBe("ERROR");
		expect(rejected.outcome.error).toContain("SESSION_OWNED_BY_OTHER");
	});

	it("Dual real ToolRoundTrips + createStreamSimple: identical tool/args isolation (both orders), pi_call_tool unwrap, cross-session poll isolation, pre-Ack cancel (D-6), and idleShutdown stopping barrier (D-2)", async () => {
		// 1. Identical tool names & args in swapped session orders + pi_call_tool transparent unwrap + cross-session bridge_poll_result isolation
		const { broker, descriptorPath } = createTestBroker();
		const descriptor = await broker.startIpc();

		const makePiClient = (
			label: string,
			useIpc: boolean,
			toolExec: (name: string, args: Record<string, unknown>) => Promise<string>,
			escalateAfterMs?: number,
		) => {
			const transport = useIpc
				? new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: label,
				})
				: broker.createInProcessTransport({ piSessionId: label });
			const driver = trackDriver(new BrokerClientDriver({ transport, piSessionId: label }));
			const roundTrips = new ToolRoundTrips(driver, escalateAfterMs ? { escalateAfterMs, pollWaitMs: 40 } : {});
			driver.onToolCall = (callId, name, args, signal) => roundTrips.onToolCall(callId, name, args, signal);
			driver.onTurnEnd = (outcome) => failParkedCalls(roundTrips, outcome);
			const sessions: AcpSessions = {};
			const streamSimple = createStreamSimple({
				entries: [TEST_ENTRY],
				driver,
				roundTrips,
				sessions,
				piSessionId: () => label,
			});

			const runFullConversation = async (prompt: string) => {
				const seenToolNames: string[] = [];
				const messages: Message[] = [{ role: "user", content: prompt, timestamp: Date.now() }];
				for (;;) {
					const msg = await drainStream(streamSimple(TEST_MODEL, makeContext(messages)));
					messages.push(msg);
					if (msg.stopReason !== "toolUse") {
						const text = msg.content
							.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
							.map((b) => b.text)
							.join("");
						return { msg, text, seenToolNames };
					}
					for (const block of msg.content) {
						if (block.type !== "toolCall") continue;
						seenToolNames.push(block.name);
						const output = await toolExec(block.name, block.arguments as Record<string, unknown>);
						messages.push({
							role: "toolResult",
							toolCallId: block.id,
							toolName: block.name,
							content: [{ type: "text", text: output }],
							isError: false,
							timestamp: Date.now(),
						});
					}
				}
			};
			return { driver, roundTrips, sessions, runFullConversation };
		};

		// Order 1: A then B with identical tool name `read` & identical args `{ path: "same.txt" }`
		const piA = makePiClient("pi-dual-A", false, async (name, args) => `TOKEN_A:${name}:${String(args.path ?? "")}`);
		const piB = makePiClient("pi-dual-B", true, async (name, args) => `TOKEN_B:${name}:${String(args.path ?? "")}`);

		const [convA1, convB1] = await Promise.all([
			piA.runFullConversation('[call-tool:read:{"path":"same.txt"}]'),
			piB.runFullConversation('[call-tool:read:{"path":"same.txt"}]'),
		]);
		expect(convA1.text).toBe("DONE:TOKEN_A:read:same.txt");
		expect(convB1.text).toBe("DONE:TOKEN_B:read:same.txt");

		// Order 2: Swapped creation order (B2 then A2)
		const piB2 = makePiClient("pi-dual-B2", true, async (name, args) => `SWAP_B:${name}:${String(args.path ?? "")}`);
		const piA2 = makePiClient("pi-dual-A2", false, async (name, args) => `SWAP_A:${name}:${String(args.path ?? "")}`);
		const [convB2, convA2] = await Promise.all([
			piB2.runFullConversation('[call-tool:read:{"path":"same.txt"}]'),
			piA2.runFullConversation('[call-tool:read:{"path":"same.txt"}]'),
		]);
		expect(convB2.text).toBe("DONE:SWAP_B:read:same.txt");
		expect(convA2.text).toBe("DONE:SWAP_A:read:same.txt");

		// Transparent `pi_call_tool` unwrap: native Pi tool name `herald_report` recorded in Pi history (NOT `pi_call_tool`)!
		const piExtra = makePiClient("pi-extra", true, async (name, args) => `UNWRAPPED:${name}:${String(args.summary ?? "")}`);
		const extraRes = await piExtra.runFullConversation('[mcp-pi-call:herald_report:{"summary":"phase3b"}]');
		expect(extraRes.seenToolNames).toEqual(["herald_report"]);
		expect(extraRes.seenToolNames).not.toContain(PI_CALL_TOOL_NAME);
		expect(extraRes.text).toBe("PI_CALL_DONE:false:UNWRAPPED:herald_report:phase3b");

		// Reserved tool names rejected inside `pi_call_tool`
		const badNested = await runDriverTurn(
			piExtra.driver,
			makeTurnRequest({ prompt: "[mcp-pi-call:bridge_poll_result:{}]" }),
		);
		expect(badNested.outcome.response).toContain("PI_CALL_DONE:true:");
		expect(badNested.outcome.response).toContain("TOOL_NOT_DISPATCHABLE");

		// Cross-session `bridge_poll_result` isolation:
		let releaseSlowPoll!: (val: string) => void;
		let capturedCallId = "";
		const piPollA = makePiClient(
			"pi-poll-A",
			false,
			async () =>
				await new Promise<string>((resolve) => {
					releaseSlowPoll = resolve;
				}),
			35, // escalate to STILL RUNNING after 35ms
		);
		let ownerPollId: unknown;
		let resumeOwnerPoll!: () => void;
		const otherClientChecked = new Promise<void>((resolve) => { resumeOwnerPoll = resolve; });
		piPollA.driver.onToolCall = async (callId, name, args, signal) => {
			if (name === "slow_tool") capturedCallId = callId;
			if (name === "bridge_poll_result") {
				ownerPollId = args.callId;
				await otherClientChecked;
			}
			return piPollA.roundTrips.onToolCall(callId, name, args, signal);
		};

		const pollATurn = piPollA.runFullConversation("[call-tool:slow_tool]");
		try {
			await waitFor(() => ownerPollId !== undefined && releaseSlowPoll !== undefined);
			expect(ownerPollId).toBe(capturedCallId);
			const stolenPoll = await runDriverTurn(
				piB.driver,
				makeTurnRequest({ prompt: `[poll-call:${capturedCallId}]` }),
			);
			expect(stolenPoll.outcome.status).toBe("OK");
			expect(stolenPoll.outcome.response).toContain("POLL_RES:true:");
			expect(stolenPoll.outcome.response).not.toContain("SECRET_POLL_PAYLOAD");
		} finally {
			resumeOwnerPoll();
			releaseSlowPoll?.("SECRET_POLL_PAYLOAD");
		}
		const pollARes = await pollATurn;
		expect(pollARes.text).toBe("DONE:SECRET_POLL_PAYLOAD");

		// 2. Pre-Ack turn.cancel (D-6): abort BEFORE TurnStartAck -> Broker MUST NOT send session/prompt!
		const preAckSetup = createTestBroker({
			extraEnv: { FAKE_ACP_FIRST_NEW_DELAY_MS: "120" },
		});
		await preAckSetup.broker.startIpc();
		const preAckClient = trackDriver(
			new BrokerClientDriver({
				transport: preAckSetup.broker.createInProcessTransport({ piSessionId: "pre-ack" }),
				piSessionId: "pre-ack",
			}),
		);
		const abortCtrl = new AbortController();
		const preAckHandle = await preAckClient.run(
			makeTurnRequest({ prompt: "NEVER_SEND_THIS_PROMPT", signal: abortCtrl.signal }),
		);
		// Abort while Broker is still inside 120ms session/new (before TurnStartAck).
		await sleep(30);
		abortCtrl.abort();
		const preAckOut = await preAckHandle.outcome;
		expect(preAckOut.aborted).toBe(true);
		expect(preAckOut.promptDelivered).toBe(false);
		// Wait past the 120ms session/new delay and verify session/prompt was NEVER sent!
		await sleep(160);
		const preAckEvents = readCapture(preAckSetup.captureFile);
		expect(preAckEvents.filter((e) => e.method === "session/prompt")).toHaveLength(0);

		// 3. idleShutdownMs > 0 stopping barrier (D-2): idle teardown waits for conn.stop() before next spawn!
		const idleSetup = createTestBroker({ idleShutdownMs: 60 });
		await idleSetup.broker.startIpc();
		const idleClient = trackDriver(
			new BrokerClientDriver({
				transport: idleSetup.broker.createInProcessTransport({ piSessionId: "idle-c" }),
				piSessionId: "idle-c",
			}),
		);
		const t1 = await runDriverTurn(idleClient, makeTurnRequest({ prompt: "first" }));
		expect(t1.outcome.status).toBe("OK");
		expect(idleSetup.broker.getStatus().generation).toBe(1);

		await waitFor(() => idleSetup.broker.getStatus().liveAgyPid === null);
		const t2 = await runDriverTurn(idleClient, makeTurnRequest({ prompt: "second" }));
		expect(t2.outcome.status).toBe("OK");
		expect(idleSetup.broker.getStatus().generation).toBe(2);
		expect(idleSetup.broker.getStats().spawnCount).toBe(2);
		expect(idleSetup.broker.getStats().maxLiveAgy).toBe(1);
	});

	it.each(["priming", "final"])("multipart cancellation during %s counts only final user-input rows", async (phase) => {
		const dbDir = makeTempDir();
		const { broker, captureFile } = createTestBroker({
			conversationsDir: () => dbDir,
			extraEnv: { FAKE_ACP_DB_DIR: dbDir },
		});
		const driver = trackDriver(new BrokerClientDriver({
			transport: broker.createInProcessTransport({ piSessionId: "multipart" }),
			piSessionId: "multipart", conversationsDir: () => dbDir,
		}));
		const handle = await driver.run(makeTurnRequest({
			parts: [{
				prompt: phase === "priming" ? "prime [hang]" : "prime",
				contextBlock: { uri: "pi://part/1", text: "context" },
			}],
			prompt: "final [hang]",
		}));
		// Wait for the actual SQLite input row. A successful priming prompt writes
		// one user step and one agent step, so the final user step is after idx 1.
		await waitFor(() => {
			const sid = readCapture(captureFile).find((e) => e.method === "session/new:done")?.sessionId;
			return !!sid && userInputSince(path.join(dbDir, `${sid}.db`), phase === "priming" ? -1 : 1) === true;
		});
		await driver.cancelActive("cancel multipart");
		const outcome = await handle.outcome;
		expect(outcome.aborted).toBe(true);
		expect(outcome.promptDelivered).toBe(phase === "final");
		expect(readCapture(captureFile).filter((e) => e.method === "session/prompt")).toHaveLength(phase === "priming" ? 1 : 2);
	});

	it("C-8 local SessionRetention, SQLite step-usage & expectedStep fallback, parts priming, session.release, and no outdated()", async () => {
		const dbDir = makeTempDir("realagy-conv-db-");
		const { broker, descriptorPath, captureFile } = createTestBroker({
			conversationsDir: () => dbDir,
			extraEnv: { FAKE_ACP_DB_DIR: dbDir },
		});
		const descriptor = await broker.startIpc();

		const workerRetention = new SessionRetention({ conversationsDir: dbDir, owner: "worker-owner-uuid" });
		const workerDriver = trackDriver(
			new BrokerClientDriver({
				transport: new IpcBrokerTransport({
					descriptorPath,
					expectedOwnerPid: descriptor.ownerPid,
					piSessionId: "pi-c8-worker",
				}),
				piSessionId: "pi-c8-worker",
				conversationsDir: () => dbDir,
				sessionRetention: workerRetention,
			}),
		);
		const otherDriver = trackDriver(
			new BrokerClientDriver({
				transport: broker.createInProcessTransport({ piSessionId: "pi-c8-other" }),
				piSessionId: "pi-c8-other",
			}),
		);

		// BrokerClientDriver intentionally does NOT define outdated().
		expect("outdated" in workerDriver).toBe(false);

		// 1. Parts priming: part replies dropped, final prompt reply delivered, SQLite step usage collected!
		const stepUsages: unknown[] = [];
		const handle1 = await workerDriver.run(
			makeTurnRequest({
				parts: [
					{
						prompt: "PRIMING_PART_1_SHOULD_DROP",
						contextBlock: { uri: "pi://part/1", text: "context part 1" },
					},
				],
				prompt: "[echo-prompt] FINAL_PROMPT_ONLY",
			}),
		);
		for (;;) {
			const act = await handle1.next();
			if (!act) break;
			if (act.type === "step_usage") stepUsages.push(act.usage);
		}
		const out1 = await handle1.outcome;
		expect(out1.status).toBe("OK");
		expect(out1.response).toContain("FINAL_PROMPT_ONLY");
		expect(out1.response).not.toContain("PRIMING_PART_1_SHOULD_DROP");
		expect(stepUsages.length).toBeGreaterThan(0);
		expect(out1.nativeStep).toBeDefined();

		const sid1 = out1.conversationId!;
		const livePid = broker.getStatus().liveAgyPid!;

		// 2. Reusing same session with matching expectedStep succeeds and keeps shared === 0 in local SessionRetention (C-8)!
		const out2 = await runDriverTurn(
			workerDriver,
			makeTurnRequest({
				conversationId: sid1,
				expectedStep: out1.nativeStep,
				prompt: "reuse with exact step",
			}),
		);
		expect(out2.outcome.status).toBe("OK");
		expect(out2.outcome.conversationId).toBe(sid1);

		// Inspect SQLite ownership ledger directly: creator === worker-owner-uuid, shared === 0, lease has live server_pid!
		const { DatabaseSync } = await import("node:sqlite");
		const ledgerPath = path.join(path.dirname(dbDir), ".realagy-session-ownership-v2.sqlite");
		const ledger = new DatabaseSync(ledgerPath, { readOnly: true });
		const sessionRow = ledger
			.prepare("SELECT creator, shared FROM sessions WHERE id = ?")
			.get(sid1) as { creator: string; shared: number } | undefined;
		const leaseRows = ledger
			.prepare("SELECT server_pid FROM leases WHERE id = ?")
			.all(sid1) as Array<{ server_pid: number | null }>;
		ledger.close();
		expect(sessionRow).toEqual({ creator: "worker-owner-uuid", shared: 0 });
		expect(leaseRows.some((r) => r.server_pid === livePid)).toBe(true);

		// 3. Mismatched expectedStep falls back to a fresh session with fallback payload.
		const outMismatch = await runDriverTurn(
			workerDriver,
			makeTurnRequest({
				conversationId: sid1,
				expectedStep: 999999,
				prompt: "stale delta",
				fallback: { prompt: "[echo-prompt] FALLBACK_STEP_MISMATCH" },
			}),
		);
		expect(outMismatch.outcome.status).toBe("OK");
		expect(outMismatch.outcome.conversationId).not.toBe(sid1);
		expect(outMismatch.outcome.response).toContain("FALLBACK_STEP_MISMATCH");

		// 4. session.release: other client cannot release worker's session; worker can release its own idle session.
		await otherDriver.releaseSession(sid1);
		await sleep(30);
		expect(readCapture(captureFile).some((e) => e.method === "session/close:done" && e.sessionId === sid1)).toBe(false);

		await workerDriver.releaseSession(sid1);
		await waitFor(() =>
			readCapture(captureFile).some((e) => e.method === "session/close:done" && e.sessionId === sid1),
		);
	});
});
