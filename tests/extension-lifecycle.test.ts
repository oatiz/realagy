import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	ensure: vi.fn(),
	resolveAgyBinary: vi.fn<() => string | null>(() => "agy"),
	listModels: vi.fn(),
	getLiveAgyPid: vi.fn<() => Promise<number | null>>(async () => 4242),
	releaseSession: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
	close: vi.fn<() => Promise<void>>(async () => undefined),
	retire: vi.fn(),
	register: vi.fn(),
	fetchCliUsage: vi.fn(),
	streamDeps: undefined as undefined | Record<string, any>,
	driverOptions: undefined as undefined | Record<string, any>,
	driver: undefined as undefined | Record<string, any>,
	brokerConstructed: vi.fn(),
	brokerOptions: undefined as undefined | Record<string, any>,
	broker: undefined as undefined | Record<string, any>,
	brokerStartIpc: vi.fn(),
	brokerPreloadCatalog: vi.fn(),
	brokerCreateInProcessTransport: vi.fn(),
	brokerNotifyConfigChanged: vi.fn(),
	brokerGetStatus: vi.fn(),
	brokerClose: vi.fn<(reason?: string) => Promise<void>>(async () => undefined),
	ipcTransportConstructed: vi.fn(),
	ipcTransportOptions: undefined as undefined | Record<string, any>,
	catalogListeners: [] as Array<(models: readonly any[]) => void>,
	roundTrips: undefined as undefined | Record<string, any>,
	onToolCall: vi.fn(),
	failParkedCalls: vi.fn(),
}));

vi.mock("../src/acp/setup.js", () => ({
	agyDataDir: () => path.join(process.env.PI_CODING_AGENT_DIR ?? os.tmpdir(), "fake-agy"),
	ensureAgyReady: mocks.ensure,
	resolveAgyBinary: mocks.resolveAgyBinary,
	MANUAL_SETUP: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
}));
vi.mock("../src/acp/connection.js", () => ({ resolveAcpBinary: () => "agy" }));
vi.mock("../src/quota.js", () => ({
	fetchCliUsage: mocks.fetchCliUsage,
	UsageMeter: class {
		setQuota() {}
		report() { return "REPORT"; }
	},
}));
vi.mock("../src/broker/broker.js", () => ({
	AgyBroker: class {
		startIpc = mocks.brokerStartIpc;
		preloadCatalog = mocks.brokerPreloadCatalog;
		createInProcessTransport = mocks.brokerCreateInProcessTransport;
		notifyConfigChanged = mocks.brokerNotifyConfigChanged;
		getStatus = mocks.brokerGetStatus;
		close = mocks.brokerClose;
		constructor(options: Record<string, any>) {
			mocks.brokerConstructed(options);
			mocks.brokerOptions = options;
			mocks.broker = this;
		}
	},
}));
vi.mock("../src/broker/transport.js", () => ({
	IpcBrokerTransport: class {
		connect = vi.fn();
		request = vi.fn();
		notify = vi.fn();
		onEvent = vi.fn(() => () => {});
		onDisconnect = vi.fn(() => () => {});
		close = vi.fn(async () => undefined);
		constructor(options: Record<string, any>) {
			mocks.ipcTransportConstructed(options);
			mocks.ipcTransportOptions = options;
		}
	},
}));
vi.mock("../src/broker/client-driver.js", () => ({
	BrokerClientDriver: class {
		frozenTools: Array<{ name: string; schemaHash: string }> = [];
		listModels = mocks.listModels;
		getLiveAgyPid = mocks.getLiveAgyPid;
		releaseSession = mocks.releaseSession;
		retireSession = mocks.retire;
		close = mocks.close;
		activeHandle = null;
		onTurnEnd: ((outcome: unknown) => void) | undefined;
		onCatalogUpdated = (fn: (models: readonly any[]) => void) => {
			mocks.catalogListeners.push(fn);
			return () => {
				const idx = mocks.catalogListeners.indexOf(fn);
				if (idx >= 0) mocks.catalogListeners.splice(idx, 1);
			};
		};
		constructor(options: Record<string, any>) {
			mocks.driverOptions = options;
			mocks.driver = this;
		}
	},
}));
vi.mock("../src/provider.js", () => ({
	createStreamSimple: vi.fn((deps: Record<string, any>) => {
		mocks.streamDeps = deps;
		return vi.fn();
	}),
	failParkedCalls: mocks.failParkedCalls,
	POLL_TOOL_NAME: "poll",
	ToolRoundTrips: class {
		constructor() { mocks.roundTrips = this; }
		onToolCall = mocks.onToolCall;
		failAll() {}
	},
}));

import { initTheme } from "@earendil-works/pi-coding-agent";
import extension, { wantsAntigravityOnStartup } from "../extensions/index.js";
import { SessionRetention } from "../src/acp/session-retention.js";
import { bridgeInputSchema, type BridgeToolInfo } from "../src/bridge-catalog.js";
import { BrokerError, canonicalSchemaHash, type FrozenToolSummary } from "../src/broker/protocol.js";
import { TEST_MODELS } from "./helpers/model-fixtures.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

type FakeTool = { name: string; description?: string; exposure?: string; parameters?: object; sourceInfo?: { source?: string } };

function frozenFrom(tools: readonly BridgeToolInfo[]): FrozenToolSummary[] {
	return tools.map((tool) => ({
		name: tool.name,
		schemaHash: canonicalSchemaHash(bridgeInputSchema(tool.parameters)),
	}));
}

let tempAgentDirs: string[] = [];

function agentDirWithModels(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-ext-agent-"));
	fs.mkdirSync(path.join(dir, "realagy"), { recursive: true });
	fs.writeFileSync(path.join(dir, "realagy", "models.json"), JSON.stringify({ version: 1, models: TEST_MODELS }));
	return dir;
}

interface StartOptions {
	tools?: { all: FakeTool[]; active: string[] };
	config?: Record<string, unknown>;
	existingAgentDir?: string;
	model?: { provider: string; id?: string };
	skipSessionStart?: boolean;
}

async function start(opts: StartOptions = {}) {
	const tools = opts.tools ?? { all: [], active: [] };
	const agentDir = opts.existingAgentDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "realagy-ext-agent-"));
	if (opts.config) {
		const configFile = path.join(agentDir, "realagy", "config.json");
		fs.mkdirSync(path.dirname(configFile), { recursive: true });
		fs.writeFileSync(configFile, JSON.stringify(opts.config));
	}
	tempAgentDirs.push(agentDir);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, any>();
	const renderers = new Map<string, any>();
	const sendMessage = vi.fn();
	const pi = {
		on: (name: string, cb: (...args: any[]) => any) => handlers.set(name, cb),
		registerProvider: mocks.register,
		registerCommand: (name: string, command: unknown) => commands.set(name, command),
		registerMessageRenderer: (type: string, renderer: unknown) => renderers.set(type, renderer),
		sendMessage,
		getAllTools: () => tools.all,
		getActiveTools: () => [...tools.active],
		setActiveTools: vi.fn((names: string[]) => { tools.active = [...names]; }),
		appendEntry: vi.fn(),
	};
	await extension(pi as never);
	let stale = false;
	const ui = { setStatus: vi.fn(), notify: vi.fn(), setWidget: vi.fn(), theme: undefined };
	const sessionManager = { getSessionId: () => "pi-a", getBranch: () => [] };
	const ctx = {
		sessionManager,
		hasUI: true,
		model: opts.model,
		get ui() {
			if (stale) throw new Error("stale context");
			return ui;
		},
	};
	if (!opts.skipSessionStart) {
		handlers.get("session_start")!({}, ctx);
	}
	return {
		agentDir,
		shutdown: async () => {
			await handlers.get("session_shutdown")!();
			stale = true;
		},
		ui,
		commands,
		ctx,
		renderers,
		sendMessage,
		driver: mocks.driverOptions!,
		driverInstance: mocks.driver!,
		broker: mocks.brokerOptions,
		handlers,
		pi,
		tools,
	};
}

function clearBrokerEnv() {
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.PI_HERALD_CHILD;
	delete process.env.PI_HERALD_OWNER_PID;
	delete process.env.PI_HERALD_LAUNCH_MODEL;
	delete process.env.REALAGY_BROKER_FILE;
}

beforeEach(() => {
	vi.clearAllMocks();
	clearBrokerEnv();
	mocks.brokerOptions = undefined;
	mocks.broker = undefined;
	mocks.driverOptions = undefined;
	mocks.driver = undefined;
	mocks.streamDeps = undefined;
	mocks.ipcTransportOptions = undefined;
	mocks.catalogListeners.length = 0;

	mocks.resolveAgyBinary.mockReturnValue("agy");
	mocks.getLiveAgyPid.mockResolvedValue(4242);
	mocks.releaseSession.mockResolvedValue(undefined);
	mocks.close.mockResolvedValue(undefined);
	mocks.fetchCliUsage.mockResolvedValue([]);
	mocks.brokerStartIpc.mockResolvedValue({
		version: 1,
		brokerId: "broker-1",
		ownerPid: process.pid,
		socketPath: "/tmp/realagy-test.sock",
		token: "tok",
		createdAt: Date.now(),
	});
	mocks.brokerCreateInProcessTransport.mockReturnValue({
		kind: "in-process",
		connect: vi.fn(),
		request: vi.fn(),
		notify: vi.fn(),
		onEvent: vi.fn(() => () => {}),
		onDisconnect: vi.fn(() => () => {}),
		close: vi.fn(async () => undefined),
	});
	mocks.brokerGetStatus.mockReturnValue({
		liveAgyPid: null,
		generation: 0,
		activeTurnCount: 0,
		pendingRestart: false,
	});
	mocks.brokerClose.mockResolvedValue(undefined);
	for (const dir of tempAgentDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
	clearBrokerEnv();
	for (const dir of tempAgentDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const finished = {
	sessionId: "s",
	kind: "task" as const,
	workId: "bg1",
	tool: "run_command",
	target: "sleep 15 && echo DONE",
	title: "Sleep and print DONE finished",
	exitCode: 0,
	durationMs: 15_200,
	output: "DONE",
	logPath: "/tmp/task-4.log",
};

describe("wantsAntigravityOnStartup", () => {
	it("matches PI_HERALD_LAUNCH_MODEL and --provider/--model CLI arguments", () => {
		expect(wantsAntigravityOnStartup({}, ["node", "pi"])).toBe(false);
		expect(wantsAntigravityOnStartup({ PI_HERALD_LAUNCH_MODEL: "openai/gpt-5" }, ["node", "pi"])).toBe(false);
		expect(wantsAntigravityOnStartup({ PI_HERALD_LAUNCH_MODEL: "antigravity/gemini-4-neon" }, ["node", "pi"])).toBe(true);
		expect(wantsAntigravityOnStartup({}, ["node", "pi", "--provider", "antigravity"])).toBe(true);
		expect(wantsAntigravityOnStartup({}, ["node", "pi", "--provider=antigravity"])).toBe(true);
		expect(wantsAntigravityOnStartup({}, ["node", "pi", "--model", "antigravity/claude-sonnet-5-5"])).toBe(true);
		expect(wantsAntigravityOnStartup({}, ["node", "pi", "--model=antigravity/gemini-4-neon"])).toBe(true);
		expect(wantsAntigravityOnStartup({}, ["node", "pi", "--", "--provider", "antigravity"])).toBe(false);
	});
});

describe("agy background work in pi", () => {
	it("wakes pi's agent with a follow-up message that renders as a card", async () => {
		mocks.ensure.mockReturnValue({ ok: false, error: "x", manual: "y" });
		const session = await start();
		session.driver.onBackgroundMessages([finished]);
		expect(session.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = session.sendMessage.mock.calls[0]!;
		expect(options).toEqual({ deliverAs: "followUp", triggerTurn: true });
		expect(message).toMatchObject({ customType: "agy-background", display: true, details: { items: [finished] } });
		expect(message.content).toMatch(/^Antigravity background work .* finished:\n\n- Background command run_command `sleep 15 && echo DONE` .*exit code 0, ran 15s\.\nOutput \(last lines\):\n```\nDONE\n```\nFull log: \/tmp\/task-4\.log$/s);
		expect(session.renderers.has("agy-background")).toBe(true);
		await session.shutdown();
	});

	it("shows running agy work in a widget above the editor and clears it on shutdown", async () => {
		mocks.ensure.mockReturnValue({ ok: false, error: "x", manual: "y" });
		const session = await start();
		session.driver.onNativeTool({ type: "start", id: "a", tool: "run_command", target: "npm test", startedAt: Date.now() });
		const [key, factory] = session.ui.setWidget.mock.lastCall!;
		expect(key).toBe("agy-work");
		const requestRender = vi.fn();
		const widget = factory({ requestRender }, { fg: (_color: string, text: string) => text });
		expect(widget.render(80)).toEqual([expect.stringMatching(/agy {2}run_command {2}npm test {2}0\.0s$/)]);
		session.driver.onNativeTool({ type: "start", id: "a2", tool: "read_file", startedAt: Date.now() });
		expect(session.ui.setWidget).toHaveBeenCalledTimes(1);
		expect(requestRender).toHaveBeenCalled();
		session.driver.onNativeTool({ type: "end", id: "a2" });
		session.driver.onNativeTool({ type: "end", id: "a" });
		expect(session.ui.setWidget).toHaveBeenLastCalledWith("agy-work", undefined);
		session.driver.onNativeTool({ type: "start", id: "b", tool: "read_file", startedAt: Date.now() });
		await session.shutdown();
		expect(session.ui.setWidget).toHaveBeenLastCalledWith("agy-work", undefined);
		const calls = session.ui.setWidget.mock.calls.length;
		session.driver.onNativeTool({ type: "start", id: "c", tool: "read_file", startedAt: Date.now() });
		session.driver.onBackgroundMessages([finished]);
		expect(session.ui.setWidget).toHaveBeenCalledTimes(calls);
		expect(session.sendMessage).not.toHaveBeenCalled();
	});
});

describe("shared-agy lazy startup, role split, and teardown", () => {
	it("shows the fallback reason once even when the first handshake precedes session_start", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels(), skipSessionStart: true });
		const retry = (sourceSha256: string) => {
			session.broker!.log("agy-patch-report", {
				sourceSha256, installedVersion: "1.6.7", failedStep: "context-unlock", failedCheck: "checkpoint.shouldCheckpoint",
				modules: { "context-unlock": "failed" },
			});
			session.broker!.log("agy-fallback", { version: "1.6.6", stage: "patch", sourceSha256, stableSourceSha256: "c".repeat(64) });
		};
		retry("a".repeat(64));
		expect(session.ui.notify).not.toHaveBeenCalled();
		session.handlers.get("session_start")!({}, session.ctx);
		retry("a".repeat(64));
		expect(session.ui.notify).toHaveBeenCalledTimes(1);
		expect(session.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/fallback agy 1\.6\.6.*Installed agy 1\.6\.7.*continue.*checkpoint\.shouldCheckpoint.*\/realagy patches/s), "warning");
		retry("b".repeat(64));
		expect(session.ui.notify).toHaveBeenCalledTimes(2);
		await session.shutdown();
		retry("b".repeat(64));
		expect(session.ui.notify).toHaveBeenCalledTimes(2);
	});

	it("setup names the fallback, then announces recovery exactly once even on warm startup", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const log = session.broker!.log;
		const sourceSha256 = "a".repeat(64);
		const report = { sourceSha256, installedVersion: "1.6.7", modules: { "context-unlock": "cached" } };
		const installed = () => {
			log("agy-patch-report", report);
			log("agy-started", { sourceSha256, version: "1.6.7" });
		};
		installed();
		expect(session.ui.notify).not.toHaveBeenCalled();
		log("agy-patch-report", report);
		log("agy-fallback", { sourceSha256, version: "1.6.6", stableSourceSha256: "b".repeat(64), stage: "initialize" });
		expect(session.ui.notify.mock.lastCall?.[0]).toContain("ACP startup handshake failed");
		mocks.ensure.mockReturnValue({ ok: true, bin: "/bin/agy" });
		mocks.listModels.mockResolvedValueOnce(TEST_MODELS);
		await session.commands.get("realagy").handler("setup", session.ctx);
		expect(session.ui.notify.mock.lastCall?.[0]).toContain("ready: fallback agy 1.6.6");
		session.ui.notify.mockClear();
		installed();
		installed();
		expect(session.ui.notify).toHaveBeenCalledTimes(1);
		expect(session.ui.notify).toHaveBeenCalledWith(expect.stringContaining("installed agy 1.6.7 started"), "info");
		await session.shutdown();
	});

	it("setup and refresh explain failed fallback without duplicate sign-in or network advice", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const sourceSha256 = "a".repeat(64);
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.listModels.mockImplementation(async () => {
			session.broker!.log("agy-patch-report", { sourceSha256, failedStep: "context-unlock", modules: { "context-unlock": "failed" } });
			session.broker!.log("agy-fallback-failed", { sourceSha256, stage: "patch", failure: "missing" });
			throw new Error("private startup details");
		});
		for (const command of ["setup", "refresh"]) {
			session.ui.notify.mockClear();
			await session.commands.get("realagy").handler(command, session.ctx);
			expect(session.ui.notify).toHaveBeenCalledTimes(1);
			const message = session.ui.notify.mock.lastCall?.[0];
			expect(message).toContain("No verified fallback");
			expect(message).not.toMatch(/private|login|network|continue/i);
		}
		await session.shutdown();
	});

	it("INV-2: parent warm-cache startup and session_start spawn 0 agy and never call listModels automatically", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels(), model: { provider: "antigravity", id: "gemini-4-argon" } });
		expect(mocks.brokerConstructed).toHaveBeenCalledTimes(1);
		expect(mocks.brokerStartIpc).toHaveBeenCalledTimes(1);
		expect(mocks.ipcTransportConstructed).not.toHaveBeenCalled();
		expect(mocks.listModels).not.toHaveBeenCalled();
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(session.ui.notify).not.toHaveBeenCalled();
		expect(mocks.register.mock.calls[0]![0].getModels().map((m: { id: string }) => m.id)).toEqual(TEST_MODELS.map((m) => m.id));
		await session.shutdown();
	});

	it("DEC-2: parent cold-cache startup with non-Antigravity model keeps 0 agy and notifies one-time refresh hint", async () => {
		const session = await start({ model: { provider: "openai", id: "gpt-5" } });
		expect(mocks.brokerConstructed).toHaveBeenCalledTimes(1);
		expect(mocks.brokerStartIpc).toHaveBeenCalledTimes(1);
		expect(mocks.listModels).not.toHaveBeenCalled();
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(session.ui.notify).toHaveBeenCalledTimes(1);
		expect(session.ui.notify).toHaveBeenCalledWith(
			"Antigravity CLI detected, but no models are cached yet. Run /realagy refresh or /realagy setup when ready.",
			"info",
		);
		// Second session_start does not repeat the one-time hint.
		session.handlers.get("session_start")!({}, session.ctx);
		expect(session.ui.notify).toHaveBeenCalledTimes(1);
		await session.shutdown();
	});

	it("DEC-2: parent cold-cache non-Antigravity startup stays silent when agy CLI is not installed", async () => {
		mocks.resolveAgyBinary.mockReturnValue(null);
		const session = await start({ model: { provider: "openai", id: "gpt-5" } });
		expect(mocks.listModels).not.toHaveBeenCalled();
		expect(session.ui.notify).not.toHaveBeenCalled();
		await session.shutdown();
	});

	it("parent discovers a cold-cache --model target before session_start", async () => {
		const argv = process.argv;
		process.argv = ["node", "pi", "--model", `antigravity/${TEST_MODELS[0]!.id}`];
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.brokerPreloadCatalog.mockResolvedValueOnce(TEST_MODELS);
		try {
			const session = await start({ skipSessionStart: true });
			expect(mocks.brokerStartIpc).toHaveBeenCalledTimes(1);
			expect(mocks.brokerPreloadCatalog).toHaveBeenCalledBefore(mocks.brokerStartIpc);
			expect(mocks.listModels).not.toHaveBeenCalled();
			expect(mocks.register.mock.lastCall![0].getModels().map((m: { id: string }) => m.id)).toEqual(TEST_MODELS.map((m) => m.id));
			await session.shutdown();
		} finally {
			process.argv = argv;
		}
	});

	it("parent cold-cache startup runs discovery when ctx.model.provider === antigravity", async () => {
		const pending = deferred<Array<{ id: string; full: string; name: string }>>();
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.listModels.mockReturnValueOnce(pending.promise);
		const session = await start({ model: { provider: "antigravity", id: "gemini-4-carbon" } });
		expect(mocks.register.mock.calls[0]![0].getModels()).toEqual([]);
		expect(session.ui.setStatus).toHaveBeenCalledWith("realagy-model-discovery", expect.stringContaining("discovering"));
		expect(mocks.listModels).toHaveBeenCalledWith({ forceRefresh: false });
		pending.resolve([{ id: "gemini-4-carbon", full: "gemini-4-carbon-high", name: "Gemini 4 Carbon" }]);
		await vi.waitFor(() =>
			expect(mocks.register.mock.lastCall![0].getModels().map((model: { id: string }) => model.id)).toEqual(["gemini-4-carbon"]),
		);
		await vi.waitFor(() =>
			expect(session.ui.setStatus).toHaveBeenLastCalledWith("realagy-model-discovery", undefined),
		);
		expect(fs.existsSync(path.join(session.agentDir, "realagy", "models.json"))).toBe(true);
		await session.shutdown();
	});

	it("managed worker does not start AgyBroker, makes 0 broker calls for non-Antigravity, and stays auth-configured", async () => {
		process.env.PI_HERALD_CHILD = "1";
		process.env.PI_HERALD_OWNER_PID = "98765";
		mocks.resolveAgyBinary.mockReturnValue(null);

		const session = await start({ model: { provider: "openai", id: "gpt-5" } });
		expect(mocks.brokerConstructed).not.toHaveBeenCalled();
		expect(mocks.brokerStartIpc).not.toHaveBeenCalled();
		expect(mocks.ipcTransportConstructed).toHaveBeenCalledTimes(1);
		expect(mocks.ipcTransportOptions).toMatchObject({
			descriptorPath: path.join(session.agentDir, "realagy", "brokers", "pid-98765.json"),
			expectedOwnerPid: 98765,
			role: "worker",
		});
		expect(mocks.listModels).not.toHaveBeenCalled();
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(session.ui.notify).not.toHaveBeenCalled();

		await session.commands.get("realagy").handler("patches", session.ctx);
		expect(session.ui.notify.mock.lastCall?.[0]).toContain("Run /realagy patches in the parent Pi");

		// Worker remains configured even when local resolveAgyBinary() is null.
		const provider = mocks.register.mock.calls[0]![0];
		expect(await provider.auth.apiKey.resolve({})).toEqual({ auth: {}, source: "agy CLI" });

		// Worker shutdown closes driver only (never closes a broker).
		await session.shutdown();
		expect(mocks.close).toHaveBeenCalledTimes(1);
		expect(mocks.brokerClose).not.toHaveBeenCalled();
	});

	it("cold-cache Antigravity worker discovers models over IPC during init without ensureAgyReady or writing models.json", async () => {
		process.env.PI_HERALD_CHILD = "1";
		process.env.PI_HERALD_OWNER_PID = "98765";
		process.env.PI_HERALD_LAUNCH_MODEL = "antigravity/gemini-4-argon";
		mocks.listModels.mockResolvedValueOnce(TEST_MODELS);

		const session = await start({ skipSessionStart: true });
		expect(mocks.brokerConstructed).not.toHaveBeenCalled();
		expect(mocks.ipcTransportConstructed).toHaveBeenCalledTimes(1);
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(mocks.listModels).toHaveBeenCalledTimes(1);
		expect(mocks.listModels).toHaveBeenCalledWith({ forceRefresh: false });
		expect(mocks.register.mock.lastCall![0].getModels().map((m: { id: string }) => m.id)).toEqual(TEST_MODELS.map((m) => m.id));
		// Workers never write models.json redundantly.
		expect(fs.existsSync(path.join(session.agentDir, "realagy", "models.json"))).toBe(false);
		await session.shutdown();
	});

	it("warm-cache Antigravity worker skips init IPC discovery and updates models on catalog.updated push without writing cache", async () => {
		process.env.PI_HERALD_CHILD = "1";
		process.env.PI_HERALD_OWNER_PID = "98765";
		process.env.PI_HERALD_LAUNCH_MODEL = "antigravity/gemini-4-argon";
		const dir = agentDirWithModels();
		const beforeCache = fs.readFileSync(path.join(dir, "realagy", "models.json"), "utf8");

		const session = await start({ existingAgentDir: dir, model: { provider: "antigravity", id: "gemini-4-argon" } });
		expect(mocks.listModels).not.toHaveBeenCalled();

		// Parent Broker pushes an updated catalog over IPC.
		const pushed = [{ id: "gemini-4-carbon", full: "gemini-4-carbon-high", name: "Gemini 4 Carbon" }];
		for (const listener of mocks.catalogListeners) listener(pushed);
		expect(mocks.register.mock.lastCall![0].getModels().map((m: { id: string }) => m.id)).toEqual(["gemini-4-carbon"]);
		expect(fs.readFileSync(path.join(dir, "realagy", "models.json"), "utf8")).toBe(beforeCache);

		// /realagy refresh on Worker calls driver.listModels({ forceRefresh: true }) without ensureAgyReady().
		mocks.listModels.mockResolvedValueOnce([{ id: "gemini-4-argon", full: "gemini-4-argon", name: "Gemini 4 Argon" }]);
		await session.commands.get("realagy").handler("refresh", session.ctx);
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(mocks.listModels).toHaveBeenCalledWith({ forceRefresh: true });
		expect(fs.readFileSync(path.join(dir, "realagy", "models.json"), "utf8")).toBe(beforeCache);
		await session.shutdown();
	});

	it("INV-3 / FI-12: managed worker with missing or invalid PI_HERALD_OWNER_PID fails closed with BROKER_UNAVAILABLE", async () => {
		process.env.PI_HERALD_CHILD = "1";
		delete process.env.PI_HERALD_OWNER_PID;

		const session = await start({ skipSessionStart: true });
		expect(mocks.brokerConstructed).not.toHaveBeenCalled();
		expect(mocks.brokerStartIpc).not.toHaveBeenCalled();
		expect(mocks.ipcTransportConstructed).not.toHaveBeenCalled();
		expect(mocks.ensure).not.toHaveBeenCalled();

		const transport = session.driver.transport;
		await expect(transport.connect()).rejects.toBeInstanceOf(BrokerError);
		await expect(transport.connect()).rejects.toMatchObject({ code: "BROKER_UNAVAILABLE" });
		await expect(transport.request({ type: "broker.status" })).rejects.toMatchObject({ code: "BROKER_UNAVAILABLE" });
		await session.shutdown();
	});

	it("session_tree and session_compact release warm session, and session_shutdown awaits driver.close() then broker.close()", async () => {
		const order: string[] = [];
		mocks.close.mockImplementation(async () => {
			await Promise.resolve();
			order.push("driver.close");
		});
		mocks.brokerClose.mockImplementation(async (reason?: string) => {
			await Promise.resolve();
			order.push(`broker.close:${reason}`);
		});

		const session = await start({ existingAgentDir: agentDirWithModels() });
		const sessions = mocks.streamDeps!.sessions;
		sessions.warm = { sessionId: "warm-tree-1", cwd: "/w", count: 2, hash: "h", systemPrompt: "s", tools: "" };
		session.handlers.get("session_tree")!({}, session.ctx);
		expect(mocks.releaseSession).toHaveBeenCalledWith("warm-tree-1");
		expect(sessions.retirementCandidates.has("warm-tree-1")).toBe(true);

		sessions.warm = { sessionId: "warm-compact-2", cwd: "/w", count: 3, hash: "h", systemPrompt: "s", tools: "" };
		session.handlers.get("session_compact")!({}, session.ctx);
		expect(mocks.releaseSession).toHaveBeenCalledWith("warm-compact-2");
		expect(sessions.retirementCandidates.has("warm-compact-2")).toBe(true);

		await session.shutdown();
		expect(order).toEqual(["driver.close", "broker.close:session_shutdown"]);
	});
});

describe("extension session lifecycle", () => {
	it("warns when discovery returns no models and recovers with refresh", async () => {
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.listModels.mockResolvedValueOnce([]);
		const session = await start({ model: { provider: "antigravity" } });
		await vi.waitFor(() => expect(session.ui.notify).toHaveBeenCalledWith(expect.stringContaining("/realagy refresh"), "warning"));
		expect(mocks.register.mock.calls[0]![0].getModels()).toEqual([]);
		mocks.listModels.mockResolvedValueOnce([{ id: "gemini-4-carbon", full: "gemini-4-carbon-high", name: "Gemini 4 Carbon" }]);
		await session.commands.get("realagy").handler("refresh", session.ctx);
		expect(mocks.listModels).toHaveBeenLastCalledWith({ forceRefresh: true });
		expect(mocks.register.mock.lastCall![0].getModels().map((model: { id: string }) => model.id)).toEqual(["gemini-4-carbon"]);
		await session.shutdown();
	});

	it("leases the restored checkpoint before sweeping and skips cleanup if leasing fails", async () => {
		const h = await start({ existingAgentDir: agentDirWithModels() });
		const events: string[] = [];
		const acquire = vi.spyOn(SessionRetention.prototype, "acquire").mockImplementation(() => { events.push("lease"); return false; });
		const sweep = vi.spyOn(SessionRetention.prototype, "sweep").mockImplementation(() => { events.push("sweep"); return 0; });
		const warm = { sessionId: "00000000-0000-4000-8000-000000000001", cwd: "/w", count: 1, hash: "h", systemPrompt: "s", tools: "", piSessionId: "pi-a", nativeStep: 3 };
		const ctx = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getBranch: () => [{ type: "custom", customType: "realagy-warm-session", data: warm }] } };
		try {
			h.handlers.get("session_start")!({}, ctx);
			expect(events).toEqual(["lease"]);
			expect(mocks.streamDeps!.sessions.warm).toBeUndefined();
			acquire.mockImplementation(() => { events.push("lease"); return true; });
			h.handlers.get("session_start")!({}, ctx);
			expect(events).toEqual(["lease", "lease", "sweep"]);
		} finally {
			acquire.mockRestore();
			sweep.mockRestore();
			await h.shutdown();
		}
	});

	it("restores only the originating Pi session, never a fork or a checkpoint without native proof", async () => {
		const h = await start({ existingAgentDir: agentDirWithModels() });
		const sessions = mocks.streamDeps!.sessions;
		const acquire = vi.spyOn(SessionRetention.prototype, "acquire").mockReturnValue(true);
		try {
			const warm = { sessionId: "s1", cwd: "/w", count: 2, hash: "h", systemPrompt: "s", tools: "", nativeStep: 4 };
			sessions.onWarm(warm, true);
			h.handlers.get("turn_end")!({}, h.ctx);
			const [customType, data] = h.pi.appendEntry.mock.calls[0]!;
			const branch = [{ type: "custom", customType, data }];
			const load = (id: string, reason: string) => {
				const sessionManager = { getSessionId: () => id, getBranch: () => branch };
				h.handlers.get("session_start")!({ reason }, { ...h.ctx, sessionManager });
				return sessions.warm;
			};
			expect(load("pi-a", "reload")).toMatchObject({ sessionId: "s1", nativeStep: 4 });
			expect(load("pi-b", "fork")).toBeUndefined();
			expect(load("pi-b", "reload")).toBeUndefined();
			branch.push({ type: "custom", customType, data: { ...data, nativeStep: undefined } });
			expect(load("pi-a", "resume")).toBeUndefined();
		} finally {
			acquire.mockRestore();
			await h.shutdown();
		}
	});

	it("a pending summary or superseded turn cannot publish a checkpoint after navigation or failure", async () => {
		const h = await start({ existingAgentDir: agentDirWithModels() });
		const sessions = mocks.streamDeps!.sessions;
		try {
			sessions.retirementCandidates = new Set(["keep"]);
			sessions.onWarm({ sessionId: "summary" }, true);
			h.handlers.get("session_tree")!({}, h.ctx);
			h.handlers.get("turn_end")!({}, h.ctx);
			sessions.onWarm({ sessionId: "superseded" }, true);
			h.handlers.get("turn_end")!({ message: { role: "assistant", stopReason: "error" } }, h.ctx);
			h.handlers.get("turn_end")!({}, h.ctx);
			expect(h.pi.appendEntry).not.toHaveBeenCalled();
			expect(mocks.retire).not.toHaveBeenCalled();
		} finally {
			await h.shutdown();
		}
	});

	it("retires candidates only after a successful checkpoint is persisted", async () => {
		const h = await start({ existingAgentDir: agentDirWithModels() });
		const sessions = mocks.streamDeps!.sessions;
		sessions.retirementCandidates = new Set(["old", "current"]);
		sessions.onWarm({ sessionId: "unverified" }, true);
		h.handlers.get("turn_end")!({}, h.ctx);
		expect(mocks.retire).not.toHaveBeenCalled();
		const entry = { sessionId: "current", nativeStep: 5 };
		sessions.onWarm(entry, false);
		h.handlers.get("turn_end")!();
		expect(mocks.retire).not.toHaveBeenCalled();
		sessions.onWarm(entry, true);
		h.pi.appendEntry.mockImplementationOnce(() => { throw new Error("read only"); });
		h.handlers.get("turn_end")!();
		expect(mocks.retire).not.toHaveBeenCalled();
		sessions.onWarm(entry, true);
		h.handlers.get("turn_end")!();
		expect(mocks.retire).toHaveBeenCalledExactlyOnceWith("old");
		expect(sessions.retirementCandidates.has("current")).toBe(true);
		await h.shutdown();
	});

	it("does not misdiagnose discovery and setup failures as sign-in errors", async () => {
		mocks.ensure.mockReturnValue({ ok: true, bin: "/opt/homebrew/bin/agy" });
		mocks.listModels.mockRejectedValue(new Error("Unsupported agy binary"));
		const session = await start({ model: { provider: "antigravity" } });
		await vi.waitFor(() => expect(session.ui.notify).toHaveBeenCalled());
		const startup = session.ui.notify.mock.calls[0]![0] as string;
		expect(startup).toContain("Unsupported agy binary");
		expect(startup).not.toContain("setup to sign in");
		await session.commands.get("realagy").handler("setup", session.ctx);
		const setup = session.ui.notify.mock.lastCall![0] as string;
		expect(setup).toContain("If authentication is required");
		await session.shutdown();
	});

	it("prompts with install instructions when agy is missing and does not install", async () => {
		mocks.ensure.mockReturnValue({ ok: false, error: "the Antigravity CLI (agy) is not installed", manual: "curl -fsSL https://antigravity.google/cli/install.sh | bash" });
		const session = await start({ model: { provider: "antigravity" } });
		await vi.waitFor(() => expect(session.ui.notify).toHaveBeenCalled());
		expect(session.ui.notify.mock.calls[0]![0]).toMatch(/not installed.*\/realagy setup/);
		expect(mocks.listModels).not.toHaveBeenCalled();
		await session.shutdown();
	});

	it("persists discovered models and restores them immediately on restart without auto-spawning agy", async () => {
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.listModels.mockResolvedValueOnce([
			{ id: "gemini-4-carbon", full: "gemini-4-carbon-high", name: "Gemini 4 Carbon", contextWindow: 500000, maxTokens: 8192 },
		]);
		const first = await start({ model: { provider: "antigravity" } });
		await vi.waitFor(() => expect(fs.existsSync(path.join(first.agentDir, "realagy", "models.json"))).toBe(true));
		await first.shutdown();

		mocks.register.mockClear();
		mocks.listModels.mockClear();
		const second = await start({ existingAgentDir: first.agentDir, model: { provider: "antigravity" } });
		expect(mocks.streamDeps!.entries).toEqual([expect.objectContaining({ id: "gemini-4-carbon", contextWindow: 500000, maxTokens: 8192 })]);
		expect(mocks.listModels).not.toHaveBeenCalled();
		await second.shutdown();
	});

	it("refreshes the catalog on demand and retains it on failure or empty response", async () => {
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		const session = await start({ model: { provider: "openai" } });
		mocks.listModels.mockResolvedValueOnce([{ id: "gemini-4-carbon", full: "gemini-4-carbon-high", name: "Gemini 4 Carbon" }]);
		await session.commands.get("realagy").handler("refresh", session.ctx);
		expect(session.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("catalog refreshed: 1 models"), "info");
		expect(mocks.streamDeps!.entries[0].id).toBe("gemini-4-carbon");
		const cache = fs.readFileSync(path.join(session.agentDir, "realagy", "models.json"), "utf8");
		mocks.listModels.mockRejectedValueOnce(new Error("offline"));
		await session.commands.get("realagy").handler("refresh", session.ctx);
		expect(session.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("offline"), "warning");
		mocks.listModels.mockResolvedValueOnce([]);
		await session.commands.get("realagy").handler("refresh", session.ctx);
		expect(session.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("no models"), "warning");
		expect(fs.readFileSync(path.join(session.agentDir, "realagy", "models.json"), "utf8")).toBe(cache);
		await session.shutdown();
	});

	it("ignores model discovery completion after shutdown", async () => {
		const discovery = deferred<never[]>();
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.listModels.mockReturnValue(discovery.promise);
		const session = await start({ model: { provider: "antigravity" } });
		await vi.waitFor(() => expect(mocks.listModels).toHaveBeenCalled());
		await session.shutdown();
		discovery.resolve([]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mocks.register).toHaveBeenCalledTimes(1);
		expect(session.ui.notify).not.toHaveBeenCalled();
	});

	it("reports passive observations by version and mode without launching agy or querying quota", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const show = () => session.commands.get("realagy").handler("context", session.ctx);
		await show();
		expect(session.ui.notify.mock.lastCall?.[0]).toMatch(/No completed ACP prompts/);
		const sample = { version: "1.6.5", mode: "pi", promptBytes: 17, resourceBytes: 3, images: 0, echoBytes: 12, shortEcho: true, totalTokens: 120, occupancy: { used: 2500, size: 10000 } };
		session.broker!.onContextSample(sample);
		session.broker!.onContextSample({ ...sample, previousUsed: 8000, occupancyDrop: true });
		session.broker!.onContextSample({ ...sample, version: "1.6.6", mode: "native" });
		await show();
		const report = session.ui.notify.mock.lastCall?.[0];
		expect(report).toMatch(/agy 1\.6\.5 · pi · 2 completed/);
		expect(report).toContain("34 text bytes");
		expect(report).toContain("2500 / 10000 tokens");
		expect(report).toContain("240 tokens across 2 reports");
		expect(report).toContain("Large drops: 1/1 · Short echoes: 2/2");
		expect(report).toContain("8000 to 2500 tokens");
		expect(report).toContain("12 of 17 text bytes");
		expect(report).toContain("agy 1.6.6 · native");
		expect(mocks.getLiveAgyPid).not.toHaveBeenCalled();
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(mocks.listModels).not.toHaveBeenCalled();
		expect(mocks.fetchCliUsage).not.toHaveBeenCalled();
		await session.shutdown();
	});

	it("shows the latest installed CLI patch report without a new launch or a quota call", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const show = async () => {
			await session.commands.get("realagy").handler("patches", session.ctx);
			return session.ui.notify.mock.lastCall?.[0];
		};
		expect(await show()).toMatch(/No patch report/);
		const sourceSha256 = "a".repeat(64);
		session.broker!.log("agy-patch-report", {
			sourceSha256,
			modules: { "customization-budget": "verified", "context-unlock": "failed", "output-decorator": "not-checked", "mcp-serialization": "not-checked" },
			failedStep: "context-unlock", failedCheck: "stepcompactor.CompactIfNeeded",
		});
		session.broker!.log("agy-fallback", { version: "1.6.6", sourceSha256, stage: "patch", reason: "Unsupported context-unlock layout" });
		const report = await show();
		expect(report).toContain("aaaaaaaaaaaa");
		expect(report).toContain("customization-budget: verified");
		expect(report).toContain("context-unlock: failed");
		expect(report).toContain("stepcompactor.CompactIfNeeded");
		expect(report).toContain("mcp-serialization: not checked");
		expect(report).toContain("Fallback: agy 1.6.6");
		session.broker!.log("agy-patch-report", {
			sourceSha256: "b".repeat(64),
			modules: { "customization-budget": "cached", "context-unlock": "disabled", "output-decorator": "cached", "mcp-serialization": "cached" },
		});
		const next = await show();
		expect(next).toContain("context-unlock: disabled");
		expect(next).toContain("output-decorator: cached");
		expect(next).not.toMatch(/Fallback|failed|stepcompactor/);
		expect(mocks.getLiveAgyPid).not.toHaveBeenCalled();
		expect(mocks.ensure).not.toHaveBeenCalled();
		expect(mocks.listModels).not.toHaveBeenCalled();
		expect(mocks.fetchCliUsage).not.toHaveBeenCalled();
		await session.shutdown();
	});

	it("opens Settings, Usage, Context, Patches, or Setup from bare /realagy and honors menu cancellation", async () => {
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.listModels.mockResolvedValue([{ id: "gemini-4-carbon", full: "gemini-4-carbon-high", name: "Gemini 4 Carbon" }]);
		const session = await start({ existingAgentDir: agentDirWithModels() });
		let selected: string | undefined;
		const select = vi.fn(async (title: string, _options: string[]) => {
			if (title === "Antigravity") return selected;
			if (title === "Antigravity settings") return "Cancel";
			throw new Error(`Unexpected menu: ${title}`);
		});
		const ui = { ...session.ui, select, input: vi.fn() };
		const invoke = () => session.commands.get("realagy").handler("", { ...session.ctx, mode: "rpc", ui });

		selected = "Settings";
		await invoke();
		expect(select).toHaveBeenCalledWith("Antigravity", ["Settings", "Usage", "Context", "Patches", "Setup"]);
		expect(select).toHaveBeenCalledWith("Antigravity settings", expect.any(Array));

		selected = "Usage";
		await invoke();
		expect(session.ui.notify).toHaveBeenLastCalledWith("REPORT", "info");

		selected = "Patches";
		await invoke();
		expect(session.ui.notify.mock.lastCall?.[0]).toMatch(/No patch report/);

		selected = "Setup";
		await invoke();
		expect(session.ui.notify.mock.lastCall?.[0]).toMatch(/Antigravity is ready: agy is signed in/);

		const callCount = select.mock.calls.length;
		selected = undefined;
		await invoke();
		expect(select).toHaveBeenCalledTimes(callCount + 1);
		await session.shutdown();
	});

	it("registers /realagy with completions and passes liveAgyPid to fetchCliUsage without spawning agy when idle", async () => {
		const quota = deferred<never[]>();
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.getLiveAgyPid.mockResolvedValueOnce(4242);
		mocks.fetchCliUsage.mockReturnValueOnce(quota.promise);
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const realagy = session.commands.get("realagy");
		expect([...session.commands.keys()]).toEqual(["realagy"]);
		expect(realagy.getArgumentCompletions("u")).toEqual([{ value: "usage", label: "usage", description: "Cache hits and plan quota" }]);
		expect(realagy.getArgumentCompletions("").map((item: { value: string }) => item.value)).toEqual(["settings", "setup", "refresh", "usage", "context", "patches"]);
		expect(realagy.getArgumentCompletions("x")).toBeNull();

		const pending = realagy.handler("usage", session.ctx);
		await vi.waitFor(() => expect(mocks.fetchCliUsage).toHaveBeenCalled());
		expect(session.ui.notify).not.toHaveBeenCalled();
		expect(mocks.fetchCliUsage).toHaveBeenCalledWith("agy", expect.objectContaining({ pid: 4242 }));
		quota.resolve([]);
		await pending;
		expect(session.ui.notify).toHaveBeenCalledTimes(1);
		expect(session.ui.notify).toHaveBeenLastCalledWith("REPORT", "info");

		// Idle broker (liveAgyPid === null): verifies ensureAgyReady() and calls fetchCliUsage with pid: undefined without spawning agy.
		mocks.getLiveAgyPid.mockResolvedValueOnce(null);
		mocks.ensure.mockReturnValueOnce({ ok: true, bin: "/custom/agy" });
		mocks.fetchCliUsage.mockResolvedValueOnce([]);
		await realagy.handler("usage", session.ctx);
		expect(mocks.fetchCliUsage).toHaveBeenLastCalledWith("/custom/agy", expect.objectContaining({ pid: undefined }));
		expect(mocks.listModels).not.toHaveBeenCalled();

		// Idle broker when agy CLI is missing: notifies user instead of calling fetchCliUsage.
		mocks.getLiveAgyPid.mockResolvedValueOnce(null);
		mocks.ensure.mockReturnValueOnce({ ok: false, error: "the Antigravity CLI (agy) is not installed", manual: "" });
		await realagy.handler("usage", session.ctx);
		expect(session.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Run /realagy setup"), "warning");
		await session.shutdown();
	});

	it("managed worker usage requires a live parent and disables local CLI fallback", async () => {
		process.env.PI_HERALD_CHILD = "1";
		process.env.PI_HERALD_OWNER_PID = "98765";
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const realagy = session.commands.get("realagy");
		mocks.getLiveAgyPid.mockResolvedValueOnce(null);
		await realagy.handler("usage", session.ctx);
		expect(mocks.fetchCliUsage).not.toHaveBeenCalled();
		expect(session.ui.notify).toHaveBeenLastCalledWith("Quota requires an active Antigravity session on the parent Pi.", "info");

		mocks.getLiveAgyPid.mockResolvedValueOnce(4242);
		mocks.fetchCliUsage.mockRejectedValueOnce(new Error("endpoint unavailable"));
		await realagy.handler("usage", session.ctx);
		expect(mocks.fetchCliUsage).toHaveBeenCalledTimes(1);
		expect(mocks.fetchCliUsage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ pid: 4242, allowCliFallback: false }));
		expect(session.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("endpoint unavailable"), "info");
		expect(mocks.ensure).not.toHaveBeenCalled();
		await session.shutdown();
	});

	it("shows a cancellable TUI loader during /realagy usage and aborts fetchCliUsage on Esc", async () => {
		initTheme();
		let capturedSignal: AbortSignal | undefined;
		mocks.ensure.mockReturnValue({ ok: true, bin: "agy" });
		mocks.fetchCliUsage.mockImplementationOnce((_bin: string, opts?: { signal?: AbortSignal }) => {
			capturedSignal = opts?.signal;
			return new Promise<never[]>(() => {});
		});
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const custom = vi.fn(async (factory: any) => {
			let result: unknown;
			const loader = factory(
				{ requestRender: vi.fn() },
				{ fg: (_c: string, s: string) => s },
				{},
				(val: unknown) => { result = val; },
			);
			loader.handleInput("\x1b");
			loader.dispose();
			return result;
		});
		await session.commands.get("realagy").handler("usage", { ...session.ctx, mode: "tui", ui: { ...session.ui, custom } });
		expect(custom).toHaveBeenCalledTimes(1);
		expect(capturedSignal?.aborted).toBe(true);
		expect(session.ui.notify).toHaveBeenLastCalledWith("REPORT", "info");
		await session.shutdown();
	});

	it("/realagy setup explains install, sign-in, or readiness", async () => {
		mocks.ensure.mockReturnValue({ ok: false, error: "the Antigravity CLI (agy) is not installed", manual: "" });
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const realagy = session.commands.get("realagy");
		await realagy.handler("setup", session.ctx);
		expect(session.ui.notify.mock.lastCall?.[0]).toMatch(/not installed[\s\S]*install\.sh[\s\S]*\/realagy setup again/);

		mocks.ensure.mockReturnValue({ ok: true, bin: "/bin/agy" });
		mocks.listModels.mockRejectedValueOnce(new Error("ACP authentication required"));
		await realagy.handler("setup", session.ctx);
		expect(session.ui.notify.mock.lastCall?.[0]).toMatch(/not usable[\s\S]*agy acp --login/);

		mocks.listModels.mockResolvedValue([{ id: "gemini-3-8-flash", full: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }]);
		await realagy.handler("setup", session.ctx);
		expect(session.ui.notify.mock.lastCall?.[0]).toMatch(/ready: \/bin\/agy is signed in and offers 1 models/);
		await session.shutdown();
	});

	it("registers per-model context overrides and preserves them when editing the global fallback", async () => {
		const session = await start({
			config: {
				contextWindow: 400_000,
				contextWindowOverrides: { "gemini-4-argon": 700_000 },
			},
			existingAgentDir: agentDirWithModels(),
		});
		const initialModels = mocks.register.mock.calls[0]![0].getModels();
		expect(initialModels.find((m: { id: string }) => m.id === "gemini-4-argon").contextWindow).toBe(700_000);
		expect(initialModels.find((m: { id: string }) => m.id === "claude-sonnet-5-5").contextWindow).toBe(400_000);

		const choices = ["Pi context window: 400,000", "Save and close"];
		await session.commands.get("realagy").handler("settings", {
			...session.ctx,
			mode: "rpc",
			ui: {
				...session.ui,
				select: vi.fn(async () => choices.shift()),
				input: vi.fn(async () => "500000"),
			},
		});

		const updatedModels = mocks.register.mock.lastCall![0].getModels();
		expect(updatedModels.find((m: { id: string }) => m.id === "gemini-4-argon").contextWindow).toBe(700_000);
		expect(updatedModels.find((m: { id: string }) => m.id === "claude-sonnet-5-5").contextWindow).toBe(500_000);
		expect(mocks.brokerNotifyConfigChanged).not.toHaveBeenCalled();

		const perModelChoices = [
			"Per-model context windows…",
			"claude-sonnet-5-5: inherit global",
			"Save and close",
		];
		await session.commands.get("realagy").handler("settings", {
			...session.ctx,
			mode: "rpc",
			ui: {
				...session.ui,
				select: vi.fn(async () => perModelChoices.shift()),
				input: vi.fn(async () => "250000"),
			},
		});
		const perModelModels = mocks.register.mock.lastCall![0].getModels();
		expect(perModelModels.find((m: { id: string }) => m.id === "gemini-4-argon").contextWindow).toBe(700_000);
		expect(perModelModels.find((m: { id: string }) => m.id === "claude-sonnet-5-5").contextWindow).toBe(250_000);
		expect(perModelModels.find((m: { id: string }) => m.id === "gpt-oss-120b").contextWindow).toBe(500_000);
		expect(mocks.brokerNotifyConfigChanged).not.toHaveBeenCalled();

		const outputChoices = [
			"Per-model output tokens…",
			"claude-sonnet-5-5: inherit global",
			"Save and close",
		];
		await session.commands.get("realagy").handler("settings", {
			...session.ctx,
			mode: "rpc",
			ui: {
				...session.ui,
				select: vi.fn(async () => outputChoices.shift()),
				input: vi.fn(async () => "24000"),
			},
		});
		const outputModels = mocks.register.mock.lastCall![0].getModels();
		expect(outputModels.find((m: { id: string }) => m.id === "claude-sonnet-5-5").maxTokens).toBe(24_000);
		expect(outputModels.find((m: { id: string }) => m.id === "gemini-4-argon").maxTokens).toBe(65_536);
		expect(mocks.brokerNotifyConfigChanged).not.toHaveBeenCalled();
		expect(JSON.parse(fs.readFileSync(path.join(session.agentDir, "realagy", "config.json"), "utf8"))).toEqual({
			noAutoCompaction: true,
			fullMcpOutput: true,
			agentProfile: true,
			contextWindow: 500_000,
			contextWindowOverrides: {
				"gemini-4-argon": 700_000,
				"claude-sonnet-5-5": 250_000,
			},
			maxOutputTokensOverrides: { "claude-sonnet-5-5": 24_000 },
		});
		await session.shutdown();
	});

	it("enables compaction bypass and 1M Argon window by default, notifies broker on toggle, and reports deferred pendingRestart", async () => {
		initTheme();
		const session = await start({
			tools: { all: [{ name: "bash", exposure: "direct" }], active: ["bash"] },
			existingAgentDir: agentDirWithModels(),
		});
		expect(session.broker!.noAutoCompaction()).toBe(true);
		expect(session.broker!.fullMcpOutput()).toBe(true);
		const initialProvider = mocks.register.mock.calls[0]![0];
		const argon = initialProvider.getModels().find((m: { id: string }) => m.id === "gemini-4-argon");
		expect(argon.contextWindow).toBe(1_048_576);
		expect(argon.maxTokens).toBe(65_536);

		// Open /realagy settings in TUI mode, toggle noAutoCompaction off, and close with Esc.
		const custom = vi.fn(async (factory: any) => {
			let doneCalled = false;
			const component = factory(
				{ requestRender: vi.fn() },
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => { doneCalled = true; },
			);
			component.handleInput("\r"); // toggle noAutoCompaction -> false
			component.handleInput("\x1b"); // close
			expect(doneCalled).toBe(true);
		});
		await session.commands.get("realagy").handler("settings", { ...session.ctx, mode: "tui", ui: { ...session.ui, custom } });
		expect(session.broker!.noAutoCompaction()).toBe(false);
		expect(mocks.brokerNotifyConfigChanged).toHaveBeenCalledTimes(1);
		expect(session.ui.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("Agy will use the updated process settings on its next turn."),
			"info",
		);
		const savedFile = path.join(session.agentDir, "realagy", "config.json");
		expect(JSON.parse(fs.readFileSync(savedFile, "utf8"))).toEqual({
			noAutoCompaction: false,
			fullMcpOutput: true,
			agentProfile: true,
		});

		// When active sessions are running, pendingRestart === true triggers the deferred notice.
		mocks.brokerGetStatus.mockReturnValue({
			liveAgyPid: 4242,
			generation: 1,
			activeTurnCount: 2,
			pendingRestart: true,
		});
		const toggleFullMcp = ["Full MCP output (binary patch): ON", "Save and close"];
		await session.commands.get("realagy").handler("settings", {
			...session.ctx,
			mode: "rpc",
			ui: { ...session.ui, select: vi.fn(async () => toggleFullMcp.shift()), input: vi.fn() },
		});
		expect(session.broker!.fullMcpOutput()).toBe(false);
		expect(mocks.brokerNotifyConfigChanged).toHaveBeenCalledTimes(2);
		expect(session.ui.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("Active sessions are running; updated process settings will take effect once they finish."),
			"info",
		);

		// Changing only contextWindow re-registers models immediately without notifying broker.
		const choices = ["Pi context window: model default", "Save and close"];
		await session.commands.get("realagy").handler("settings", {
			...session.ctx,
			mode: "rpc",
			ui: {
				...session.ui,
				select: vi.fn(async () => choices.shift()),
				input: vi.fn(async () => "500000"),
			},
		});
		expect(mocks.brokerNotifyConfigChanged).toHaveBeenCalledTimes(2);
		const updatedProvider = mocks.register.mock.lastCall![0];
		expect(updatedProvider.getModels().find((m: { id: string }) => m.id === "gemini-4-argon").contextWindow).toBe(500_000);
		await session.shutdown();
	});

	it("bridges every tool an extension may activate, splits direct vs extra tools, and dispatches only active tools", async () => {
		const session = await start({
			tools: {
				all: [
					{ name: "bash", exposure: "direct" },
					{ name: "read", exposure: "direct" },
					{ name: "pi_lens_activate_tools", exposure: "direct" },
					{ name: "lens_symbols", exposure: "direct" },
					{ name: "mcp__docs__search", exposure: "deferred" },
				],
				active: ["bash", "read", "pi_lens_activate_tools"],
			},
			existingAgentDir: agentDirWithModels(),
		});
		const initial = session.broker!.getInitialTools();
		expect(initial.map((tool: { name: string }) => tool.name)).toEqual(["bash", "read", "pi_lens_activate_tools", "lens_symbols"]);
		const frozen = frozenFrom(initial);
		const policy = session.driver.systemPrompt(frozen);
		expect(policy).toMatch(/bash, read, pi_lens_activate_tools, lens_symbols/);

		const inactive = await session.driver.onToolCall("c1", "lens_symbols", {}, new AbortController().signal);
		expect(inactive).toEqual({
			content: [{ type: "text", text: "Pi tool lens_symbols is not active in pi right now. Active pi tools: bash, read, pi_lens_activate_tools." }],
			isError: true,
		});
		expect(mocks.onToolCall).not.toHaveBeenCalled();

		const invalidBatch = await session.driver.onToolCall("batch-0", "parallel", { calls: [] }, new AbortController().signal);
		expect(invalidBatch.isError).toBe(true);

		const nestedPiCall = await session.driver.onToolCall("batch-pi", "parallel", {
			calls: [{ name: "pi_call_tool", arguments: { name: "read" } }],
		}, new AbortController().signal);
		expect(nestedPiCall.isError).toBe(true);
		expect(mocks.onToolCall).not.toHaveBeenCalled();

		const inactiveBatch = await session.driver.onToolCall("batch-1", "parallel", {
			calls: [{ name: "bash", arguments: {} }, { name: "lens_symbols", arguments: {} }],
		}, new AbortController().signal);
		expect(inactiveBatch).toEqual({
			content: [{ type: "text", text: "Pi tool lens_symbols is not active in pi right now. Active pi tools: bash, read, pi_lens_activate_tools." }],
			isError: true,
		});
		expect(mocks.onToolCall).not.toHaveBeenCalled();

		// pi_lens_activate_tools mid-session: same list and policy, now callable.
		session.tools.active.push("lens_symbols");
		expect(session.broker!.getInitialTools().map((tool: { name: string }) => tool.name)).toEqual(["bash", "read", "pi_lens_activate_tools", "lens_symbols"]);
		expect(session.driver.systemPrompt(frozen)).toBe(policy);
		mocks.onToolCall.mockResolvedValueOnce({ content: [{ type: "text", text: "ok" }] });
		const signal = new AbortController().signal;
		await session.driver.onToolCall("c2", "lens_symbols", { name: "x" }, signal);
		expect(mocks.onToolCall).toHaveBeenCalledWith("c2", "lens_symbols", { name: "x" }, signal);
		mocks.onToolCall.mockResolvedValueOnce({ content: [{ type: "text", text: "batch ok" }] });
		const batchArgs = { calls: [{ name: "lens_symbols", arguments: { name: "x" } }, { name: "read" }] };
		await session.driver.onToolCall("batch-2", "parallel", batchArgs, signal);
		expect(mocks.onToolCall).toHaveBeenCalledWith("batch-2", "parallel", batchArgs, signal);
		await session.shutdown();
	});

	it("splits direct vs extra tools into pi_call_tool and <pi-extra-tools> in both systemPrompt and extraToolsPrompt", async () => {
		const readTool = { name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } };
		const reportTool = { name: "herald_report", description: "Submit report", parameters: { type: "object", properties: { outcome: { type: "string" } } } };
		const session = await start({
			tools: { all: [readTool, reportTool], active: ["read", "herald_report"] },
			existingAgentDir: agentDirWithModels(),
		});
		const frozen = frozenFrom([readTool]);
		const policy = session.driver.systemPrompt(frozen);
		expect(policy).toMatch(/^read$/m);
		expect(policy).toContain("pi_call_tool");
		expect(policy).toContain("<pi-extra-tools>");
		expect(policy).toContain("herald_report");

		// Before driver connects (frozenTools empty), extraToolsPrompt returns undefined.
		const ctx = {
			messages: [
				{ role: "system", content: "Rules", toolsAdded: [readTool, reportTool], timestamp: 0 },
				{ role: "user", content: "hi", timestamp: 1 },
			],
		};
		expect(mocks.streamDeps!.extraToolsPrompt(ctx)).toBeUndefined();

		// Once driver holds frozenTools, extraToolsPrompt renders <pi-extra-tools> for extra tools only.
		session.driverInstance.frozenTools = frozen;
		const extra = mocks.streamDeps!.extraToolsPrompt(ctx);
		expect(extra).toContain("<pi-extra-tools>");
		expect(extra).toContain("herald_report");
		expect(extra).not.toContain("- read");
		await session.shutdown();
	});

	it("declares pi's inactive core builtins only with toolCatalog registered, and only active tools with active", async () => {
		const builtin = (name: string) => ({ name, sourceInfo: { source: "builtin" } });
		const tools = {
			all: [...["read", "bash", "ls", "powershell"].map(builtin), { name: "lens_symbols", sourceInfo: { source: "npm:pi-lens" } }],
			active: ["read", "bash"],
		};
		const listed = () => mocks.brokerOptions!.getInitialTools().map((tool: { name: string }) => tool.name);

		const s1 = await start({ tools, existingAgentDir: agentDirWithModels() });
		expect(listed()).toEqual(["read", "bash", "lens_symbols"]);
		await s1.shutdown();

		const s2 = await start({ tools, config: { toolCatalog: "registered" }, existingAgentDir: agentDirWithModels() });
		expect(listed()).toEqual(["read", "bash", "ls", "powershell", "lens_symbols"]);
		await s2.shutdown();

		const s3 = await start({ tools, config: { toolCatalog: "active" }, existingAgentDir: agentDirWithModels() });
		expect(listed()).toEqual(["read", "bash"]);
		await s3.shutdown();
	});

	it("follows tool changes another extension makes after realagy's session_start, such as pi-fff replacing builtins", async () => {
		const builtin = (name: string) => ({ name, sourceInfo: { source: "builtin" } });
		const fff = (name: string) => ({ name, sourceInfo: { source: "npm:@ff-labs/pi-fff" } });
		const session = await start({
			tools: {
				all: [...["read", "bash", "grep", "find", "ls"].map(builtin), fff("ffgrep"), fff("fffind")],
				active: ["read", "bash", "grep", "find", "ls"],
			},
			existingAgentDir: agentDirWithModels(),
		});
		const listed = () => session.broker!.getInitialTools().map((tool: { name: string }) => tool.name);
		expect(listed()).toEqual(["read", "bash", "grep", "find", "ls", "ffgrep", "fffind"]);
		const frozen = frozenFrom(session.broker!.getInitialTools());
		const earlyPolicy = session.driver.systemPrompt(frozen);

		// pi-fff's session_start then swaps the builtins for its own tools.
		session.pi.setActiveTools(["read", "bash", "ffgrep", "fffind"]);
		expect(listed()).toEqual(["read", "bash", "ffgrep", "fffind"]);
		const policy = session.driver.systemPrompt(frozen);
		expect(policy).toMatch(/^read, bash, ffgrep, fffind$/m);
		expect(policy).toMatch(/The bridge's own parallel and poll are not pi tools/);
		expect(policy).not.toBe(earlyPolicy);

		const inactive = await session.driver.onToolCall("c1", "ls", {}, new AbortController().signal);
		expect(inactive.isError).toBe(true);
		await session.shutdown();
	});

	it("appends the user's instructions to the policy with and without the agent profile", async () => {
		const tools = { all: [{ name: "bash" }], active: ["bash"] };
		const frozen = frozenFrom(tools.all);

		const withProfile = await start({
			tools,
			config: { agentProfile: true, instructions: "Ask before background tasks." },
			existingAgentDir: agentDirWithModels(),
		});
		expect(withProfile.driver.systemPrompt(frozen)).toMatch(/mcp_pi-bridge_<name>/);
		expect(withProfile.driver.systemPrompt(frozen)).toMatch(/<user-instructions>\nAsk before background tasks\.\n<\/user-instructions>$/);
		await withProfile.shutdown();

		const withoutProfile = await start({
			tools,
			config: { agentProfile: false, instructions: "Ask before background tasks." },
			existingAgentDir: agentDirWithModels(),
		});
		expect(withoutProfile.driver.systemPrompt(frozen)).toMatch(/Do not use your built-in run_command/);
		expect(withoutProfile.driver.systemPrompt(frozen)).toMatch(/<user-instructions>\nAsk before background tasks\.\n<\/user-instructions>$/);
		await withoutProfile.shutdown();
	});

	it("leaves out the tools pi hides from the model's declarations, such as codemode's only mode", async () => {
		const session = await start({
			tools: { all: [{ name: "codemode" }, { name: "read" }, { name: "bash" }], active: ["codemode", "read", "bash"] },
			existingAgentDir: agentDirWithModels(),
		});
		const listed = () => session.broker!.getInitialTools().map((tool: { name: string }) => tool.name);
		expect(listed()).toEqual(["codemode", "read", "bash"]);
		const provider = mocks.register.mock.lastCall![0];
		const declaring = (...names: string[]) => ({
			messages: [
				{ role: "system", content: "Rules", toolsAdded: names.map((name) => ({ name, description: name, parameters: {} })), timestamp: 0 },
				{ role: "user", content: "hi", timestamp: 1 },
			],
		});
		provider.streamSimple({ api: "agy-bridge" }, declaring("codemode"), {});
		expect(mocks.streamDeps).toBeDefined();
		expect(listed()).toEqual(["codemode"]);
		const hidden = await session.driver.onToolCall("c1", "read", {}, new AbortController().signal);
		expect(hidden.isError).toBe(true);
		expect(hidden.content[0].text).toMatch(/Active pi tools: codemode\./);
		expect(mocks.onToolCall).not.toHaveBeenCalled();
		// pi declares them again once codemode leaves only mode.
		provider.stream({ api: "agy-bridge" }, declaring("codemode", "read", "bash"), {});
		expect(listed()).toEqual(["codemode", "read", "bash"]);
		await session.shutdown();
	});

	it("keeps policy stable when an extension unhides situational prepareLoadout tools mid-session", async () => {
		const all = [
			{ name: "read", sourceInfo: { source: "builtin" } },
			{ name: "codemode", exposure: "model-only", sourceInfo: { source: "builtin" } },
			{ name: "herald", sourceInfo: { source: "ext:herald" } },
			{ name: "herald_wait", sourceInfo: { source: "ext:herald" } },
		];
		const session = await start({
			tools: { all, active: ["read", "codemode", "herald", "herald_wait"] },
			existingAgentDir: agentDirWithModels(),
		});
		const frozen = frozenFrom(all);
		const provider = mocks.register.mock.lastCall![0];
		const declaring = (...names: string[]) => ({
			messages: [
				{ role: "system", content: "Rules", toolsAdded: names.map((name) => ({ name, description: name, parameters: {} })), timestamp: 0 },
				{ role: "user", content: "hi", timestamp: 1 },
			],
		});

		// Turn 1: herald hides herald & herald_wait via prepareLoadout while idle in solo mode.
		provider.streamSimple({ api: "agy-bridge" }, declaring("read", "codemode"), {});
		const policyBefore = session.driver.systemPrompt(frozen);
		const denied = await session.driver.onToolCall("c1", "herald_wait", {}, new AbortController().signal);
		expect(denied.isError).toBe(true);
		expect(denied.content[0].text).toMatch(/Active pi tools: read, codemode\./);

		// Turn 2: herald unhides herald & herald_wait after codemode dispatches a worker.
		provider.streamSimple({ api: "agy-bridge" }, declaring("read", "codemode", "herald", "herald_wait"), {});
		expect(session.driver.systemPrompt(frozen)).toBe(policyBefore);
		await session.shutdown();
	});

	it("a context that declares no tools (a compaction summary, or no pi system message) keeps the previous loadout", async () => {
		const session = await start({
			tools: { all: [{ name: "codemode" }, { name: "read" }, { name: "bash" }], active: ["codemode", "read", "bash"] },
			existingAgentDir: agentDirWithModels(),
		});
		const frozen = frozenFrom(session.tools.all);
		const listed = () => session.broker!.getInitialTools().map((tool: { name: string }) => tool.name);
		const provider = mocks.register.mock.lastCall![0];
		const user = { role: "user", content: "hi", timestamp: 1 };
		// codemode's only mode hides read and bash.
		provider.streamSimple({ api: "agy-bridge" }, { messages: [
			{ role: "system", content: "Rules", toolsAdded: [{ name: "codemode", description: "codemode", parameters: {} }], timestamp: 0 },
			user,
		] }, {});
		const loadout = { tools: listed(), policy: session.driver.systemPrompt(frozen) };
		expect(loadout.tools).toEqual(["codemode"]);
		// pi's compaction and branch summaries: a system message, no tools.
		provider.streamSimple({ api: "agy-bridge" }, { messages: [{ role: "system", content: "Summarize", timestamp: 0 }, user] }, {});
		expect({ tools: listed(), policy: session.driver.systemPrompt(frozen) }).toEqual(loadout);
		provider.streamSimple({ api: "agy-bridge" }, { messages: [user] }, {});
		expect({ tools: listed(), policy: session.driver.systemPrompt(frozen) }).toEqual(loadout);
		await session.shutdown();
	});

	it("a pi tool named parallel replaces realagy's batching tool", async () => {
		const tools = { all: [{ name: "read" }, { name: "parallel", description: "pi's parallel" }], active: ["read", "parallel"] };
		const session = await start({ tools, existingAgentDir: agentDirWithModels() });
		const frozen = frozenFrom(tools.all);
		// pi's parallel is a pi tool; only the poll helper is the bridge's own.
		expect(session.driver.systemPrompt(frozen)).toMatch(/^read, parallel$/m);
		expect(session.driver.systemPrompt(frozen)).toMatch(/The bridge's own poll is not a pi tool/);
		mocks.onToolCall.mockResolvedValueOnce({ content: [{ type: "text", text: "ran pi's parallel" }] });
		const signal = new AbortController().signal;
		const args = { jobs: ["a", "b"] };
		expect(await session.driver.onToolCall("c1", "parallel", args, signal)).toEqual({ content: [{ type: "text", text: "ran pi's parallel" }] });
		expect(mocks.onToolCall).toHaveBeenCalledWith("c1", "parallel", args, signal);
		await session.shutdown();
	});

	it("toggles agentProfile setting off and notifies broker", async () => {
		const session = await start({
			tools: { all: [{ name: "bash", exposure: "direct" }, { name: "read", exposure: "direct" }], active: ["bash", "read"] },
			existingAgentDir: agentDirWithModels(),
		});
		const frozen = frozenFrom(session.tools.all);
		expect(session.broker!.agentProfile()).toBe(true);
		expect(session.driver.systemPrompt(frozen)).toMatch(/mcp_pi-bridge_<name>/);

		const selectChoices = ["Pi-only agent profile: ON", "Save and close"];
		await session.commands.get("realagy").handler("settings", {
			...session.ctx,
			mode: "rpc",
			ui: {
				...session.ui,
				select: vi.fn(async () => selectChoices.shift()),
				input: vi.fn(),
			},
		});
		expect(session.broker!.agentProfile()).toBe(false);
		expect(session.driver.systemPrompt(frozen)).toMatch(/Do not use your built-in run_command/);
		expect(mocks.brokerNotifyConfigChanged).toHaveBeenCalledTimes(1);
		await session.shutdown();
	});

	it("fails a settled turn's parked calls through failParkedCalls", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const outcome = { status: "OK", response: "", aborted: true };
		mocks.driver!.onTurnEnd(outcome);
		expect(mocks.failParkedCalls).toHaveBeenCalledWith(mocks.roundTrips, outcome);
		await session.shutdown();
	});

	it("/tree rewind deactivates the pi-lens tools pi's restore activated, keeping tools active before or declared by the branch", async () => {
		const lens = ["lens_symbols", "lens_references", "lens_diagnostics", "lens_rename", "lens_outline"];
		const session = await start({
			tools: {
				all: ["bash", "read", "new_ext_tool", "lens_declared", ...lens].map((name) => ({ name })),
				active: ["bash", "read", "new_ext_tool"],
			},
			existingAgentDir: agentDirWithModels(),
		});
		const warm = { sessionId: "s1", cwd: "/w", count: 3, hash: "h", systemPrompt: "Rules", tools: "bash,lens_declared,read" };
		const branch = [
			{ type: "message", message: { role: "system", content: "Rules", toolsAdded: [{ name: "bash" }, { name: "read" }] } },
			{ type: "message", message: { role: "user", content: "hi" } },
			{ type: "message", message: { role: "system", content: "", toolsAdded: [{ name: "lens_declared" }] } },
			{ type: "custom", customType: "realagy-warm-session", data: warm },
		];
		const ctx = { ...session.ctx, sessionManager: { getBranch: () => branch, getEntries: () => branch } };
		session.handlers.get("session_before_tree")!({}, ctx);
		// pi's _restoreToolsFromTranscript(): the recorded loadout plus every
		// extension tool the branch never mentions.
		session.tools.active = ["bash", "read", "lens_declared", "new_ext_tool", ...lens];
		session.handlers.get("session_tree")!({}, ctx);
		expect(session.pi.setActiveTools).toHaveBeenCalledTimes(1);
		expect(session.tools.active).toEqual(["bash", "read", "lens_declared", "new_ext_tool"]);

		// Nothing to undo when the navigation activated nothing new.
		session.handlers.get("session_before_tree")!({}, ctx);
		session.handlers.get("session_tree")!({}, ctx);
		expect(session.pi.setActiveTools).toHaveBeenCalledTimes(1);
		await session.shutdown();
	});

	it("registers a provider whose auth is ambient (no /login key prompt)", async () => {
		const session = await start({ existingAgentDir: agentDirWithModels() });
		const provider = mocks.register.mock.calls[0]![0];
		expect(provider.id).toBe("antigravity");
		expect(provider.auth.oauth).toBeUndefined();
		expect(provider.auth.apiKey.login).toBeUndefined();
		expect(await provider.auth.apiKey.resolve({})).toEqual({ auth: {}, source: "agy CLI" });
		await session.shutdown();
	});
});
