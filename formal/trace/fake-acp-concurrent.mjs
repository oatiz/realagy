#!/usr/bin/env node
// Enhanced concurrent fake ACP server for shared-agy formal trace conformance experiments.
// Supports:
//   - Multiple concurrent sessions (session/new, session/resume, session/load with replay)
//   - Concurrent session/prompt without blocking other sessions
//   - Real loopback MCP HTTP tools/call carrying _meta["antigravity.google/conversation_id"]
//   - Realistic agy 1.5.23 session/cancel behavior (ends prompt in ~2ms WITHOUT closing in-flight MCP HTTP!)
//   - [silent-cancel] mode (ignores session/cancel to trigger Broker cancelTimer -> tainted isolation)

import readline from "node:readline";
import crypto from "node:crypto";

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const update = (sessionId, value) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let sessionSeq = 0;
const sessions = new Map(); // sid -> { mcpUrl, mcpToken }
const activePrompts = new Map(); // sid -> { reqId, cancelled, silentCancel }

async function callMcpTool(sid, name, args) {
	const info = sessions.get(sid);
	if (!info?.mcpUrl) throw new Error("no mcp server configured");
	const res = await fetch(info.mcpUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(info.mcpToken ? { "x-bridge-token": info.mcpToken } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: Math.floor(Math.random() * 1e9),
			method: "tools/call",
			params: {
				name,
				arguments: args,
				_meta: { "antigravity.google/conversation_id": sid },
			},
		}),
	});
	return await res.json();
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const req = JSON.parse(line);
	void handleMessage(req);
});

async function handleMessage(req) {
	const { id, method, params } = req;
	if (method === "initialize") {
		result(id, {
			protocolVersion: 1,
			agentInfo: { name: "fake-concurrent-acp", version: "1.5.23-sim" },
			agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } },
		});
		return;
	}

	if (method === "session/new") {
		const sid = `sid-${process.pid}-${++sessionSeq}-${crypto.randomBytes(3).toString("hex")}`;
		const mcp = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : null;
		const tokenHdr = mcp?.headers?.find((h) => h.name === "x-bridge-token")?.value;
		sessions.set(sid, { mcpUrl: mcp?.url, mcpToken: tokenHdr });
		result(id, { sessionId: sid, models: { availableModels: [{ modelId: "gemini-4-neon-low" }] } });
		return;
	}

	if (method === "session/resume") {
		const sid = params.sessionId;
		const mcp = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : null;
		const tokenHdr = mcp?.headers?.find((h) => h.name === "x-bridge-token")?.value;
		sessions.set(sid, { mcpUrl: mcp?.url, mcpToken: tokenHdr });
		await sleep(10);
		result(id, {});
		return;
	}

	if (method === "session/load") {
		const sid = params.sessionId;
		const mcp = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : null;
		const tokenHdr = mcp?.headers?.find((h) => h.name === "x-bridge-token")?.value;
		sessions.set(sid, { mcpUrl: mcp?.url, mcpToken: tokenHdr });
		// Replay 20 historical frames spread over ~40ms so concurrent sessions interleave!
		for (let i = 1; i <= 20; i++) {
			update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `REPLAY_${i}` } });
			if (i % 5 === 0) await sleep(10);
		}
		result(id, {});
		return;
	}

	if (method === "session/set_config_option" || method === "session/close") {
		if (id !== undefined) result(id, {});
		return;
	}

	if (method === "session/cancel") {
		const sid = params?.sessionId;
		const active = activePrompts.get(sid);
		if (active && !active.cancelled && !active.silentCancel) {
			active.cancelled = true;
			activePrompts.delete(sid);
			// Mirror agy 1.5.23 proto1 Exp 1C: settle session/prompt in ~2ms WITHOUT aborting the HTTP fetch!
			setTimeout(() => result(active.reqId, { stopReason: "cancelled" }), 2);
		}
		return;
	}

	if (method === "session/prompt") {
		const sid = params.sessionId;
		const text = (params.prompt ?? []).map((b) => b.text ?? "").join("\n");
		const silentCancel = text.includes("[silent-cancel]");
		const entry = { reqId: id, cancelled: false, silentCancel };
		activePrompts.set(sid, entry);

		if (silentCancel) {
			update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HANGING_PARTIAL" } });
			// Intentionally never resolve!
			return;
		}

		if (text.includes("[stream-live]")) {
			for (let i = 1; i <= 10; i++) {
				if (entry.cancelled) return;
				update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `LIVE_${sid}_${i}` } });
				await sleep(6);
			}
			if (!entry.cancelled) {
				activePrompts.delete(sid);
				result(id, { stopReason: "end_turn" });
			}
			return;
		}

		if (text.includes("[call-tool:")) {
			const m = /\[call-tool:([^\]]+)\]/.exec(text);
			const toolName = m ? m[1] : "slow_tool";
			// Launch MCP HTTP call WITHOUT abort signal on cancel (mirrors agy 1.5.23!)
			const mcpPromise = callMcpTool(sid, toolName, { sid });
			const mcpResp = await mcpPromise.catch(() => null);
			if (entry.cancelled) return;
			const toolText = mcpResp?.result?.content?.[0]?.text ?? "TOOL_EMPTY";
			update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `DONE:${toolText}` } });
			activePrompts.delete(sid);
			result(id, { stopReason: "end_turn" });
			return;
		}

		update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `OK:${sid}` } });
		activePrompts.delete(sid);
		result(id, { stopReason: "end_turn" });
		return;
	}

	if (id !== undefined) result(id, {});
}
