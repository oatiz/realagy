import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { AcpConnection, type AcpExitInfo, type AcpPermissionRequest } from "../src/acp/connection.js";
import { AcpDriver } from "../src/acp/driver.js";
import { MAX_FRAME_BYTES } from "../src/frame-guard.js";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function customServerFixture(script: string): { capture: string; binArgs: string[] } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-acp-multi-"));
	tempDirs.push(dir);
	const capture = path.join(dir, "requests.ndjson");
	const server = path.join(dir, "server.mjs");
	fs.writeFileSync(capture, "");
	fs.writeFileSync(server, script);
	return { capture, binArgs: [server, capture] };
}

function fixture(): { capture: string; binArgs: string[] } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-acp-test-"));
	const capture = path.join(dir, "requests.ndjson");
	fs.writeFileSync(capture, "");
	return { capture, binArgs: [path.join(process.cwd(), "tests/helpers/fake-acp-server.mjs"), capture] };
}

function requests(capture: string): Array<{ method: string; params: Record<string, unknown> }> {
	return fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("ACP initialize enables third-party models and sessions expose pi tools eagerly", async () => {
	const { capture, binArgs } = fixture();
	const connection = new AcpConnection({
		bin: process.execPath,
		binArgs,
		cwd: process.cwd(),
		mcpServers: () => [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:1/mcp", headers: [] }],
		log: () => {},
		onUpdate: () => {},
		onExit: () => {},
	});
	try {
		await connection.start();
		const session = await connection.newSession(process.cwd());
		assert.ok(session.availableModels.some((model) => model.modelId.startsWith("claude-")));
		assert.ok(session.availableModels.some((model) => model.modelId.startsWith("gpt-oss-")));
		await connection.prompt(session.sessionId, "continue", [{ data: "aW1hZ2U=", mimeType: "image/png" }], { uri: "pi://transcript", text: "history" });
		const wire = requests(capture);
		const init = wire.find((request) => request.method === "initialize")!;
		assert.equal((init.params.clientInfo as { name: string }).name, "zed");
		const created = wire.find((request) => request.method === "session/new")!;
		const meta = (created.params._meta as { antigravity: Record<string, unknown> }).antigravity;
		assert.equal(meta.enabledTools, undefined);
		assert.deepEqual(meta.eagerMcpServers, ["pi-bridge"]);
		assert.equal((created.params.mcpServers as Array<{ name: string }>)[0].name, "pi-bridge");
		const prompt = wire.find((request) => request.method === "session/prompt")!;
		assert.deepEqual(prompt.params.prompt, [
			{ type: "resource", resource: { uri: "pi://transcript", mimeType: "text/markdown", text: "history" } },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			{ type: "text", text: "continue" },
		]);
	} finally {
		connection.kill();
	}
});

test.skipIf(process.platform === "win32").each(["overflow", "stdin"])(
	"stop waits for OS exit after %s failure and reports the original transport error once",
	async (failure) => {
		const { binArgs } = customServerFixture(`
			import fs from "node:fs";
			process.on("SIGTERM", () => {});
			setInterval(() => {}, 1000);
			if (${failure === "overflow"}) {
				process.stdout.write("x".repeat(${MAX_FRAME_BYTES + 1}));
			} else {
				// Do not close a descriptor owned by a live libuv stream.
				const data = Buffer.alloc(4096);
				const bytes = fs.readSync(0, data);
				fs.closeSync(0);
				const { id } = JSON.parse(data.toString("utf8", 0, bytes));
				console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
			}
		`);
		const exits: AcpExitInfo[] = [];
		const conn = new AcpConnection({
			bin: process.execPath, binArgs, cwd: process.cwd(), mcpServers: () => [],
			log: () => {}, onUpdate: () => {}, onExit: (info) => exits.push(info),
		});
		const failureReason = failure === "overflow" ? /stdout frame overflow/ : /stdin closed/;
		try {
			if (failure === "overflow") await assert.rejects(conn.start(), failureReason);
			else {
				await conn.start();
				await assert.rejects(conn.request("test", {}, 2000), failureReason);
			}
			assert.equal(conn.alive, false);
			assert.equal(exits.length, 0);
		} finally {
			await conn.stop();
		}
		assert.throws(() => process.kill(conn.pid!, 0), { code: "ESRCH" });
		assert.equal(exits.length, 1);
		assert.equal(exits[0]!.signal, "SIGKILL");
		assert.match(exits[0]!.reason, failureReason);
	},
);

test("AcpDriver lists all families and sends GPT's full medium model slug", async () => {
	const { capture, binArgs } = fixture();
	const driver = new AcpDriver({ bin: process.execPath, binArgs });
	try {
		const models = await driver.listModels(process.cwd());
		assert.equal(models.length, 3);
		const handle = await driver.run({ cwd: process.cwd(), model: "gpt-oss-120b", effort: "medium", mode: "default", skipPermissions: true, prompt: "Reply" });
		const activities = [];
		for await (const activity of { async *[Symbol.asyncIterator]() { for (;;) { const next = await handle.next(); if (!next) return; yield next; } } }) activities.push(activity);
		assert.deepEqual(activities.filter((activity) => activity.type !== "usage" && activity.type !== "context_usage").map((activity) => activity.type), ["thought", "text"]);
		assert.equal((await handle.outcome).status, "OK");
		assert.deepEqual(activities.filter((activity) => activity.type === "context_usage"), [{ type: "context_usage", contextUsage: { used: 321, size: 1000 } }]);
		assert.deepEqual((await handle.outcome).contextUsage, { used: 321, size: 1000 });
		const modelConfig = requests(capture).find((request) => request.method === "session/set_config_option" && (request.params as { configId?: string }).configId === "model")!;
		assert.equal(modelConfig.params.value, "gpt-oss-120b-medium");
	} finally {
		await driver.close();
	}
});

test("session/load suppresses only the loading session's replay while letting concurrent sessions stream", async () => {
	const { binArgs } = customServerFixture(`
		import readline from "node:readline";
		const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
		const rl = readline.createInterface({ input: process.stdin });
		let pendingLoadId = null;
		rl.on("line", (line) => {
			if (!line.trim()) return;
			const req = JSON.parse(line);
			const { id, method, params } = req;
			if (method === "initialize") {
				send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1" }, agentCapabilities: { loadSession: true, sessionCapabilities: { load: {} } } } });
				return;
			}
			if (method === "session/load") {
				pendingLoadId = id;
				// Replay for A, live frame for B, and an unattributed frame while A is loading.
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { text: "replay-A" } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-B", update: { text: "live-B-during-load" } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { update: { text: "missing-id-during-load" } } });
				return;
			}
			if (method === "session/prompt") {
				if (params.sessionId === "session-B") {
					send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-B", update: { text: "prompt-B" } } });
					if (pendingLoadId !== null) {
						const loadId = pendingLoadId;
						pendingLoadId = null;
						send({ jsonrpc: "2.0", id: loadId, result: {} });
					}
				} else {
					send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { text: "live-A-after-load" } } });
				}
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}
		});
	`);
	const updates: Array<{ sessionId: string | null; update: unknown }> = [];
	const logs: string[] = [];
	const connection = new AcpConnection({
		bin: process.execPath,
		binArgs,
		cwd: process.cwd(),
		log: (msg) => logs.push(msg),
		onUpdate: (sessionId, update) => updates.push({ sessionId, update }),
		onExit: () => {},
	});
	try {
		await connection.start();
		const loadA = connection.reopenSession("session-A", process.cwd());
		const promptB = connection.prompt("session-B", "go");
		assert.equal(await loadA, "loaded");
		assert.equal((await promptB).stopReason, "end_turn");
		await connection.prompt("session-A", "live");
		assert.deepEqual(updates, [
			{ sessionId: "session-B", update: { text: "live-B-during-load" } },
			{ sessionId: "session-B", update: { text: "prompt-B" } },
			{ sessionId: "session-A", update: { text: "live-A-after-load" } },
		]);
		assert.ok(logs.includes("update-missing-session-id"));
	} finally {
		await connection.stop();
	}
});

test("requireSessionId drops updates without a valid sessionId", async () => {
	const { binArgs } = customServerFixture(`
		import readline from "node:readline";
		const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
		const rl = readline.createInterface({ input: process.stdin });
		rl.on("line", (line) => {
			if (!line.trim()) return;
			const { id, method, params } = JSON.parse(line);
			if (method === "initialize") {
				send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
				return;
			}
			if (method === "session/prompt") {
				send({ jsonrpc: "2.0", method: "session/update", params: { update: { text: "no-id" } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "", update: { text: "empty-id" } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { text: "ok" } } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}
		});
	`);
	const updates: Array<{ sessionId: string | null; update: unknown }> = [];
	const logs: string[] = [];
	const connection = new AcpConnection({
		bin: process.execPath,
		binArgs,
		cwd: process.cwd(),
		requireSessionId: true,
		log: (msg) => logs.push(msg),
		onUpdate: (sessionId, update) => updates.push({ sessionId, update }),
		onExit: () => {},
	});
	try {
		await connection.start();
		await connection.prompt("session-1", "hi");
		assert.deepEqual(updates, [{ sessionId: "session-1", update: { text: "ok" } }]);
		assert.equal(logs.filter((entry) => entry === "update-missing-session-id").length, 2);
	} finally {
		await connection.stop();
	}
});

test("onPermissionRequest receives sessionId, toolCall, and options and fails closed when it throws", async () => {
	const { capture, binArgs } = customServerFixture(`
		import fs from "node:fs";
		import readline from "node:readline";
		const capture = process.argv[2];
		const record = (msg) => fs.appendFileSync(capture, JSON.stringify(msg) + "\\n");
		const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
		const pending = new Map();
		let nextServerId = 100;
		const ask = (params) => new Promise((resolve) => {
			const reqId = nextServerId++;
			pending.set(reqId, resolve);
			send({ jsonrpc: "2.0", id: reqId, method: "session/request_permission", params });
		});
		const rl = readline.createInterface({ input: process.stdin });
		rl.on("line", async (line) => {
			if (!line.trim()) return;
			const msg = JSON.parse(line);
			if (msg.id !== undefined && msg.method === undefined) {
				const resolve = pending.get(msg.id);
				if (resolve) {
					pending.delete(msg.id);
					resolve(msg);
				}
				return;
			}
			const { id, method, params } = msg;
			if (method === "initialize") {
				send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
				return;
			}
			if (method === "session/prompt") {
				const allowReply = await ask({
					sessionId: params.sessionId,
					toolCall: { toolCallId: "tc-1", name: "read_file", rawInput: { Path: "/tmp/img.png" } },
					options: [{ optionId: "opt-allow", kind: "allow_once" }, { optionId: "opt-deny", kind: "reject_once" }],
				});
				const syncThrowReply = await ask({
					sessionId: params.sessionId,
					toolCall: { toolCallId: "tc-2", name: "sync_boom" },
					options: [{ optionId: "opt-allow", kind: "allow_once" }],
				});
				const asyncThrowReply = await ask({
					sessionId: params.sessionId,
					toolCall: { toolCallId: "tc-3", name: "async_boom" },
					options: [{ optionId: "opt-allow", kind: "allow_once" }],
				});
				record({ method: "permission_replies", params: { allowReply: allowReply.result, syncThrowReply: syncThrowReply.result, asyncThrowReply: asyncThrowReply.result } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}
		});
	`);
	const received: AcpPermissionRequest[] = [];
	const connection = new AcpConnection({
		bin: process.execPath,
		binArgs,
		cwd: process.cwd(),
		log: () => {},
		onUpdate: () => {},
		onExit: () => {},
		onPermissionRequest: (req) => {
			received.push(req);
			if (req.toolCall?.name === "sync_boom") throw new Error("sync fail");
			if (req.toolCall?.name === "async_boom") return Promise.reject(new Error("async fail"));
			return { outcome: { outcome: "selected", optionId: req.options[0].optionId } };
		},
	});
	try {
		await connection.start();
		await connection.prompt("session-perm", "check");
		assert.equal(received.length, 3);
		assert.deepEqual(received[0], {
			sessionId: "session-perm",
			toolCall: { toolCallId: "tc-1", name: "read_file", rawInput: { Path: "/tmp/img.png" } },
			options: [{ optionId: "opt-allow", kind: "allow_once" }, { optionId: "opt-deny", kind: "reject_once" }],
		});
		const replies = requests(capture).find((entry) => entry.method === "permission_replies")!.params;
		assert.deepEqual(replies.allowReply, { outcome: { outcome: "selected", optionId: "opt-allow" } });
		assert.deepEqual(replies.syncThrowReply, { outcome: { outcome: "cancelled" } });
		assert.deepEqual(replies.asyncThrowReply, { outcome: { outcome: "cancelled" } });
	} finally {
		await connection.stop();
	}
});

test("per-call systemPromptAppend and mcpServers override defaults on newSession/reopenSession and closeSession sends session/close", async () => {
	const { capture, binArgs } = fixture();
	const connection = new AcpConnection({
		bin: process.execPath,
		binArgs,
		cwd: process.cwd(),
		extraEnv: { FAKE_ACP_RESUME: "1" },
		mcpServers: () => [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:1/mcp", headers: [] }],
		systemPrompt: () => "default-append",
		log: () => {},
		onUpdate: () => {},
		onExit: () => {},
	});
	try {
		await connection.start();
		const s1 = await connection.newSession(process.cwd(), {
			systemPromptAppend: "override-new",
			mcpServers: [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:2/mcp", headers: [] }],
		});
		await connection.newSession(process.cwd(), { systemPromptAppend: undefined });
		await connection.reopenSession(s1.sessionId, process.cwd(), { systemPromptAppend: "override-reopen" });
		await connection.reopenSession(s1.sessionId, process.cwd(), { systemPromptAppend: undefined });
		await connection.closeSession(s1.sessionId);

		const wire = requests(capture);
		const news = wire.filter((entry) => entry.method === "session/new");
		assert.equal(news.length, 2);
		assert.deepEqual((news[0].params._meta as { antigravity: Record<string, unknown> }).antigravity.systemPrompt, { append: "override-new" });
		assert.equal((news[0].params.mcpServers as Array<{ url: string }>)[0].url, "http://127.0.0.1:2/mcp");
		assert.equal((news[1].params._meta as { antigravity: Record<string, unknown> }).antigravity.systemPrompt, undefined);
		assert.equal((news[1].params.mcpServers as Array<{ url: string }>)[0].url, "http://127.0.0.1:1/mcp");

		const resumes = wire.filter((entry) => entry.method === "session/resume");
		assert.equal(resumes.length, 2);
		assert.deepEqual((resumes[0].params._meta as { antigravity: Record<string, unknown> }).antigravity.systemPrompt, { append: "override-reopen" });
		assert.equal((resumes[1].params._meta as { antigravity: Record<string, unknown> }).antigravity.systemPrompt, undefined);

		const closed = wire.find((entry) => entry.method === "session/close");
		assert.deepEqual(closed?.params, { sessionId: s1.sessionId });
	} finally {
		await connection.stop();
	}
	// closeSession is a safe no-op once the connection is no longer alive.
	await connection.closeSession("session-1");
});
