#!/usr/bin/env node
// Concurrent multi-session fake ACP server for Layer 2 Broker & BrokerClientDriver tests.
// Self-contained; does not alter tests/helpers/fake-acp-server.mjs.

import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

const captureFile = process.env.FAKE_ACP_CAPTURE || (process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "");
const noResume = process.env.FAKE_ACP_NO_RESUME === "1";
const newSessionDelayMs = Number(process.env.FAKE_ACP_NEW_SESSION_DELAY_MS ?? "0") || 0;
const firstNewDelayMs = Number(process.env.FAKE_ACP_FIRST_NEW_DELAY_MS ?? "0") || 0;
const resumeDelayMs = Number(process.env.FAKE_ACP_RESUME_DELAY_MS ?? "0") || 0;
const loadDelayMs = Number(process.env.FAKE_ACP_LOAD_DELAY_MS ?? "10") || 10;
const initDelayMs = Number(process.env.FAKE_ACP_INIT_DELAY_MS ?? "0") || 0;
const dbDir = process.env.FAKE_ACP_DB_DIR || "";
const failReopenSet = new Set(
	(process.env.FAKE_ACP_FAIL_REOPEN || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean),
);
let failFirstNewRemaining = process.env.FAKE_ACP_FAIL_FIRST_NEW === "1" ? 1 : 0;

const record = (entry) => {
	if (!captureFile) return;
	try {
		fs.appendFileSync(captureFile, `${JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry })}\n`);
	} catch {
		// Ignore capture write errors during teardown.
	}
};

const send = (msg) => {
	try {
		process.stdout.write(`${JSON.stringify(msg)}\n`);
	} catch {
		// Stdout closed during shutdown.
	}
};

const sendResult = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const sendError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const sendUpdate = (sessionId, value) =>
	send({
		jsonrpc: "2.0",
		method: "session/update",
		params: sessionId !== undefined ? { sessionId, update: value } : { update: value },
	});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.FAKE_ACP_RECORD_ARGV === "1") {
	record({ method: "argv", argv: process.argv.slice(2) });
}
record({ method: "spawn" });

const sessions = new Map(); // sid -> { mcpUrl, mcpToken, cwd, systemPromptAppend }
const activePrompts = new Map(); // sid -> { reqId, cancelled, silentCancel }
const pendingServerReqs = new Map(); // id -> { resolve, reject }
let newSessionCount = 0;
let serverReqSeq = 0;

function sendServerRequest(method, params) {
	const id = `srv-${++serverReqSeq}`;
	return new Promise((resolve, reject) => {
		pendingServerReqs.set(id, { resolve, reject });
		send({ jsonrpc: "2.0", id, method, params });
	});
}

// SQLite step helpers (mirrors agy's conversations/<sid>.db format)
const varint = (n) => {
	const out = [];
	while (n > 127) {
		out.push((n & 127) | 128);
		n = Math.floor(n / 128);
	}
	out.push(n);
	return out;
};
const field = (n, value) => [...varint(n * 8), ...varint(value)];
const bytesField = (n, bytes) => [...varint(n * 8 + 2), ...varint(bytes.length), ...bytes];

async function appendStep(sessionId, stepType, metadata) {
	if (!dbDir) return;
	fs.mkdirSync(dbDir, { recursive: true });
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(`${dbDir}/${sessionId}.db`);
	db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
	const next = db.prepare("SELECT COALESCE(MAX(idx), -1) + 1 AS idx FROM steps").get().idx;
	db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)").run(next, stepType, metadata);
	db.close();
}

const writeUserInput = (sessionId) => appendStep(sessionId, 14, null);
function writeAgentStep(sessionId, tokens) {
	const usage = [
		...field(1, 7),
		...field(2, tokens.input),
		...field(3, tokens.output),
		...field(5, tokens.cacheRead),
	];
	return appendStep(sessionId, 15, Uint8Array.from([...field(1, 3), ...bytesField(9, usage)]));
}

function registerSessionMcp(sid, params) {
	const mcp = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : null;
	const tokenHdr = mcp?.headers?.find((h) => h.name === "x-bridge-token")?.value;
	const append = params?._meta?.antigravity?.systemPrompt?.append;
	sessions.set(sid, {
		mcpUrl: mcp?.url,
		mcpToken: tokenHdr,
		cwd: params?.cwd,
		systemPromptAppend: append,
	});
}

async function callMcpTool(sid, name, args, opts = {}) {
	const info = sessions.get(sid);
	if (!info?.mcpUrl) throw new Error(`no mcp server configured for ${sid}`);
	const meta = opts.omitCid
		? undefined
		: { "antigravity.google/conversation_id": opts.overrideCid ?? sid };
	const params = {
		name,
		arguments: args,
		...(meta ? { _meta: meta } : {}),
	};
	const res = await fetch(info.mcpUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(info.mcpToken ? { "x-bridge-token": info.mcpToken } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: Math.floor(Math.random() * 1e9),
			method: "tools/call",
			params,
		}),
	});
	const contentType = res.headers.get("content-type") || "";
	const raw = await res.text();
	if (contentType.includes("text/event-stream")) {
		const dataLine = raw
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.startsWith("data:"))
			.pop();
		if (dataLine) return JSON.parse(dataLine.slice(5).trim());
	}
	return JSON.parse(raw);
}

function extractMcpText(resp) {
	const result = resp?.result;
	const isError = Boolean(result?.isError);
	const text = result?.content?.find((b) => b.type === "text")?.text ?? "";
	return { isError, text };
}

function parseOptionalJson(raw) {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return { raw };
	}
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	if (!line.trim()) return;
	let msg;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	// Response to a server-initiated JSON-RPC request (e.g. session/request_permission)
	if (!msg.method && msg.id !== undefined) {
		const pending = pendingServerReqs.get(msg.id);
		if (pending) {
			pendingServerReqs.delete(msg.id);
			if (msg.error) pending.reject(new Error(msg.error.message || "server request failed"));
			else pending.resolve(msg.result);
		}
		return;
	}
	void handleMessage(msg);
});

async function handleMessage(req) {
	const { id, method, params } = req;
	record({ method, params });
	if (method === process.env.FAKE_ACP_AUTH_REQUIRED && id !== undefined) {
		sendError(id, -32000, "Authentication required");
		return;
	}

	if (method === "initialize") {
		if (initDelayMs > 0) await sleep(initDelayMs);
		sendResult(id, {
			protocolVersion: 1,
			agentInfo: { name: "fake-concurrent-acp", version: "1.5.23-test" },
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: noResume ? { load: {}, close: {} } : { resume: {}, load: {}, close: {} },
			},
			authMethods: [],
		});
		return;
	}

	if (method === "session/new") {
		const seq = ++newSessionCount;
		const delay = seq === 1 && firstNewDelayMs > 0 ? firstNewDelayMs : newSessionDelayMs;
		if (delay > 0) await sleep(delay);
		if (failFirstNewRemaining > 0) {
			failFirstNewRemaining -= 1;
			sendError(id, -32603, "Simulated first session/new failure");
			return;
		}
		const sid = crypto.randomUUID();
		registerSessionMcp(sid, params);
		record({ method: "session/new:done", seq, sessionId: sid });
		sendResult(id, {
			sessionId: sid,
			modes: {
				currentModeId: "default",
				availableModes: [
					{ id: "default", name: "default" },
					{ id: "accept-edits", name: "accept-edits" },
					{ id: "plan", name: "plan" },
				],
			},
			models: {
				currentModelId: "gemini-4-neon-low",
				availableModels: process.env.FAKE_ACP_AVAILABLE_MODELS ? JSON.parse(process.env.FAKE_ACP_AVAILABLE_MODELS) : [
					{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
					{ modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
					{ modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
					{ modelId: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator" },
					{ modelId: "gemini-pro-orchestrator-high", name: "Gemini Pro Orchestrator (High)" },
				],
			},
			configOptions: [],
		});
		return;
	}

	if (method === "session/resume") {
		const sid = params?.sessionId;
		if (noResume) {
			sendError(id, -32601, "Method not found: session/resume");
			return;
		}
		if (resumeDelayMs > 0) await sleep(resumeDelayMs);
		if (failReopenSet.has("*") || failReopenSet.has(sid)) {
			sendError(id, -32603, `Failed to resume session ${sid}`);
			return;
		}
		registerSessionMcp(sid, params);
		record({ method: "session/resume:done", sessionId: sid });
		sendResult(id, {});
		return;
	}

	if (method === "session/load") {
		const sid = params?.sessionId;
		if (failReopenSet.has("*") || failReopenSet.has(sid)) {
			sendError(id, -32603, `Failed to load session ${sid}`);
			return;
		}
		registerSessionMcp(sid, params);
		// Replay 20 historical frames spread over ~40ms so concurrent live streams interleave!
		for (let i = 1; i <= 20; i++) {
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `REPLAY_${i}` },
			});
			if (i % 5 === 0) await sleep(loadDelayMs);
		}
		record({ method: "session/load:done", sessionId: sid });
		sendResult(id, {});
		return;
	}

	if (method === "session/close") {
		const sid = params?.sessionId;
		sessions.delete(sid);
		record({ method: "session/close:done", sessionId: sid });
		if (id !== undefined) sendResult(id, {});
		return;
	}

	if (method === "session/set_config_option") {
		if (id !== undefined) sendResult(id, { configOptions: [] });
		return;
	}

	if (method === "session/cancel") {
		const sid = params?.sessionId;
		const active = activePrompts.get(sid);
		if (active && !active.cancelled && !active.silentCancel) {
			active.cancelled = true;
			activePrompts.delete(sid);
			// Mirror agy 1.5.23: settle prompt in ~2ms WITHOUT aborting in-flight MCP HTTP fetch!
			setTimeout(() => sendResult(active.reqId, { stopReason: "cancelled" }), 2);
		}
		return;
	}

	if (method === "session/prompt") {
		const sid = params?.sessionId;
		const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
		const text = blocks.map((b) => b.text ?? b.resource?.text ?? "").join("\n");
		const silentCancel = text.includes("[silent-cancel]");
		const entry = { reqId: id, cancelled: false, silentCancel };
		activePrompts.set(sid, entry);

		if (dbDir) await writeUserInput(sid);

		// Echo user prompt (unless suppressed)
		if (!text.includes("[no-echo]")) {
			sendUpdate(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
		}

		if (silentCancel) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HANGING_PARTIAL" } });
			// Intentionally never resolve!
			return;
		}

		if (text.includes("[hang]")) {
			sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARTIAL" } });
			return;
		}

		const delayMatch = /\[delay:(\d+)\]/.exec(text);
		if (delayMatch) {
			await sleep(Number(delayMatch[1]));
			if (entry.cancelled) return;
		}

		if (text.includes("[missing-sid-update]")) {
			// Emit update without sessionId (must be dropped by AcpConnection requireSessionId: true)
			sendUpdate(undefined, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "ORPHAN_NO_SID" },
			});
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `OK:${sid}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		if (text.includes("[ask-perm:native]")) {
			const perm = await sendServerRequest("session/request_permission", {
				sessionId: sid,
				toolCall: { toolCallId: "perm-native", name: "run_command", rawInput: { CommandLine: "echo hi" } },
				options: [
					{ optionId: "allow_once", kind: "allow_once" },
					{ optionId: "reject_once", kind: "reject_once" },
				],
			});
			if (entry.cancelled) return;
			const outcome = perm?.outcome?.outcome ?? "unknown";
			const optionId = perm?.outcome?.optionId ?? "none";
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `PERM_NATIVE:${outcome}:${optionId}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		if (text.includes("[ask-perm:bridge]")) {
			const perm = await sendServerRequest("session/request_permission", {
				sessionId: sid,
				toolCall: { toolCallId: "perm-bridge", name: "mcp_pi-bridge_read", rawInput: { path: "a.txt" } },
				options: [
					{ optionId: "allow_once", kind: "allow_once" },
					{ optionId: "reject_once", kind: "reject_once" },
				],
			});
			if (entry.cancelled) return;
			const outcome = perm?.outcome?.outcome ?? "unknown";
			const optionId = perm?.outcome?.optionId ?? "none";
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `PERM_BRIDGE:${outcome}:${optionId}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		if (text.includes("[ask-perm:unknown]")) {
			const perm = await sendServerRequest("session/request_permission", {
				sessionId: "unknown-session-xyz",
				toolCall: { toolCallId: "perm-unk", name: "run_command" },
				options: [
					{ optionId: "allow_once", kind: "allow_once" },
					{ optionId: "reject_once", kind: "reject_once" },
				],
			});
			if (entry.cancelled) return;
			const outcome = perm?.outcome?.outcome ?? "unknown";
			const optionId = perm?.outcome?.optionId ?? "none";
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `PERM_UNKNOWN:${outcome}:${optionId}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		if (text.includes("[mcp-no-cid]")) {
			const mcpResp = await callMcpTool(sid, "read", { path: "x" }, { omitCid: true }).catch((e) => ({
				result: { isError: true, content: [{ type: "text", text: e.message }] },
			}));
			if (entry.cancelled) return;
			const { isError, text: toolText } = extractMcpText(mcpResp);
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `MCP_NO_CID:${isError}:${toolText}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		const wrongCidMatch = /\[mcp-wrong-cid:([^\]]+)\]/.exec(text);
		if (wrongCidMatch) {
			const mcpResp = await callMcpTool(sid, "read", { path: "x" }, { overrideCid: wrongCidMatch[1] }).catch((e) => ({
				result: { isError: true, content: [{ type: "text", text: e.message }] },
			}));
			if (entry.cancelled) return;
			const { isError, text: toolText } = extractMcpText(mcpResp);
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `MCP_WRONG_CID:${isError}:${toolText}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		const pollMatch = /\[poll-call:([^\]]+)\]/.exec(text);
		if (pollMatch) {
			const mcpResp = await callMcpTool(sid, "bridge_poll_result", { callId: pollMatch[1] }).catch((e) => ({
				result: { isError: true, content: [{ type: "text", text: e.message }] },
			}));
			if (entry.cancelled) return;
			const { isError, text: toolText } = extractMcpText(mcpResp);
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `POLL_RES:${isError}:${toolText}` },
			});
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		const piCallMatch = /\[mcp-pi-call:([^:\]]+)(?::([^\]]+))?\]/.exec(text);
		if (piCallMatch) {
			const targetTool = piCallMatch[1];
			const targetArgs = parseOptionalJson(piCallMatch[2]);
			const mcpResp = await callMcpTool(sid, "pi_call_tool", {
				name: targetTool,
				arguments: targetArgs,
			}).catch((e) => ({
				result: { isError: true, content: [{ type: "text", text: e.message }] },
			}));
			if (entry.cancelled) return;
			const { isError, text: toolText } = extractMcpText(mcpResp);
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `PI_CALL_DONE:${isError}:${toolText}` },
			});
			if (dbDir) await writeAgentStep(sid, { input: 100, output: 20, cacheRead: 50 });
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		const callToolMatch = /\[call-tool:([^:\]]+)(?::([^\]]+))?\]/.exec(text);
		if (callToolMatch) {
			const toolName = callToolMatch[1];
			const toolArgs = parseOptionalJson(callToolMatch[2]);
			const mcpResp = await callMcpTool(sid, toolName, toolArgs).catch((e) => ({
				result: { isError: true, content: [{ type: "text", text: e.message }] },
			}));
			if (entry.cancelled) return;
			let { isError, text: toolText } = extractMcpText(mcpResp);

			// Automatically follow bridge_poll_result escalation when STILL RUNNING is returned.
			if (!text.includes("[no-auto-poll]") && toolText.startsWith("STILL RUNNING")) {
				const cidMatch = /callId\s+"([^"]+)"/.exec(toolText);
				if (cidMatch) {
					const pollResp = await callMcpTool(sid, "bridge_poll_result", { callId: cidMatch[1] }).catch((e) => ({
						result: { isError: true, content: [{ type: "text", text: e.message }] },
					}));
					if (entry.cancelled) return;
					({ isError, text: toolText } = extractMcpText(pollResp));
				}
			}

			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `${isError ? "TOOL_ERR" : "DONE"}:${toolText}` },
			});
			if (dbDir) await writeAgentStep(sid, { input: 200, output: 40, cacheRead: 100 });
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		const streamMatch = /\[stream-live(?::(\d+):(\d+))?\]/.exec(text);
		if (streamMatch) {
			const count = streamMatch[1] ? Number(streamMatch[1]) : 10;
			const intervalMs = streamMatch[2] ? Number(streamMatch[2]) : 8;
			for (let i = 1; i <= count; i++) {
				if (entry.cancelled) return;
				sendUpdate(sid, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `LIVE_${sid}_${i}` },
				});
				await sleep(intervalMs);
			}
			if (!entry.cancelled) {
				if (dbDir) await writeAgentStep(sid, { input: 150, output: 30, cacheRead: 80 });
				activePrompts.delete(sid);
				sendResult(id, { stopReason: "end_turn" });
			}
			return;
		}

		if (text.includes("[echo-prompt]")) {
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `ECHO:${text}` },
			});
			if (dbDir) await writeAgentStep(sid, { input: 120, output: 25, cacheRead: 60 });
			activePrompts.delete(sid);
			sendResult(id, { stopReason: "end_turn" });
			return;
		}

		if (dbDir) await writeAgentStep(sid, { input: 100, output: 20, cacheRead: 50 });
		sendUpdate(sid, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `OK:${sid}` },
		});
		activePrompts.delete(sid);
		sendResult(id, { stopReason: "end_turn" });
		return;
	}

	if (id !== undefined) sendResult(id, {});
}
