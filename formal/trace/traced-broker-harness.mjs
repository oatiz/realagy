#!/usr/bin/env node
// Experiment D: Real concurrent fake-ACP + loopback MCP HTTP + UDS IPC Broker harness
// that records JSONL traces aligned to SharedAgyBroker.tla and evaluates `everystate conform`
// across -hidden 0 (explicit action+state) vs -hidden N (coarse snapshots) on:
//   5 Positive real concurrent scenarios:
//     T1_concurrent_blocking
//     T2_session_load_concurrent
//     T3_cancel_late_mcp
//     T4_cancel_timeout_tainted
//     T5_sigkill_local_tool_recovery
//   5 Fault-injected negative traces:
//     F1_cancel_timeout_kills_agy
//     F2_late_mcp_accepted
//     F3_double_spawn_live_agy
//     F4_tainted_session_reset_to_idle
//     F5_unlogged_bootstrap_skip

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = path.join(__dirname, "fake-acp-concurrent.mjs");
const SPEC_TLA = path.resolve(__dirname, "../specs/SharedAgyBroker.tla");
const CONFORM_CFG = path.join(__dirname, "SharedAgyBrokerConform.cfg");
const TRACES_DIR = path.join(__dirname, "generated");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// =============================================================================
// Minimal Traced Broker + Real Fake-ACP Child + Loopback MCP HTTP + UDS IPC
// =============================================================================
class TracedSharedBroker {
	constructor({ cancelGraceMs = 80 } = {}) {
		this.cancelGraceMs = cancelGraceMs;
		this.mcpToken = crypto.randomUUID();
		this.mcpServer = null;
		this.mcpPort = 0;
		this.udsServer = null;
		this.socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-trace-"));
		this.socketPath = path.join(this.socketDir, "b.sock");

		// Physical child process
		this.child = null;
		this.rpcSeq = 1;
		this.pendingRpc = new Map();
		this.startingPromise = null;
		this.bootstrapFlight = null;
		this.bootstrapDoneGen = 0;

		// Abstract TLA+-aligned observable model mirror (updated atomically at exact real transition points!)
		this.brokerPhase = "idle";
		this.closing = false;
		this.gen = 0;
		this.liveAgyGens = new Set();
		this.agyRequested = false;
		this.bootstrapState = "none";
		this.bootstrapLeader = "none";
		this.loadingSessions = new Set();

		this.clients = ["p", "w1"];
		this.cState = { p: "idle", w1: "idle" };
		this.cSid = { p: "none", w1: "none" };
		this.cTargetSid = { p: "none", w1: "none" };
		this.cGen = { p: 0, w1: 0 };
		this.cTurnSeq = { p: 0, w1: 0 };
		this.cWantLoad = { p: false, w1: false };
		this.cToolUsed = { p: false, w1: false };

		this.sess = {
			s1: { owner: "none", gen: 0, state: "free", turnSeq: 0 },
			s2: { owner: "none", gen: 0, state: "free", turnSeq: 0 },
			s3: { owner: "none", gen: 0, state: "free", turnSeq: 0 },
		};
		this.mcp = {
			p: { status: "none", sid: "none", gen: 0, turnSeq: 0 },
			w1: { status: "none", sid: "none", gen: 0, turnSeq: 0 },
		};

		// Runtime helpers
		this.sidToAbstract = new Map();
		this.abstractToReal = new Map();
		this.activePrompts = new Map(); // client -> { sid, gen, cancelTimer, resolveTurn }
		this.onPromptStarted = {};
		this.liveUpdates = { p: [], w1: [] };
		this.suppressedReplays = 0;
		this.lateMcpDropped = 0;
		this.maxLiveAgy = 0;
		this.spawnCount = 0;
		this.toolHandlers = {}; // client -> async (sid, name, signal) => string
		this.trace = [];
		this.coarseTrace = [];

		// Initial state observation (before any action)
		this.trace.push({ state: this.#snapshot() });
		this.coarseTrace.push({ state: this.#coarseSnapshot() });
	}

	#snapshot() {
		return {
			brokerPhase: this.brokerPhase,
			closing: this.closing,
			gen: this.gen,
			liveAgyGens: [...this.liveAgyGens].sort((a, b) => a - b),
			agyRequested: this.agyRequested,
			bootstrapState: this.bootstrapState,
			bootstrapLeader: this.bootstrapLeader,
			loadingSessions: [...this.loadingSessions].sort(),
			cState: { ...this.cState },
			cSid: { ...this.cSid },
			cGen: { ...this.cGen },
			cTurnSeq: { ...this.cTurnSeq },
			sess: {
				s1: { ...this.sess.s1 },
				s2: { ...this.sess.s2 },
				s3: { ...this.sess.s3 },
			},
			mcp: {
				p: { ...this.mcp.p },
				w1: { ...this.mcp.w1 },
			},
		};
	}

	#coarseSnapshot() {
		return {
			brokerPhase: this.brokerPhase,
			gen: this.gen,
			liveAgyGens: [...this.liveAgyGens].sort((a, b) => a - b),
			cState: { ...this.cState },
			cSid: { ...this.cSid },
			sess: {
				s1: { state: this.sess.s1.state, owner: this.sess.s1.owner, "...": 0 },
				s2: { state: this.sess.s2.state, owner: this.sess.s2.owner, "...": 0 },
				s3: { state: this.sess.s3.state, owner: this.sess.s3.owner, "...": 0 },
			},
		};
	}

	#record(action, params, isMilestone = false) {
		const entry = params && params.length > 0
			? { action, params, state: this.#snapshot() }
			: { action, state: this.#snapshot() };
		this.trace.push(entry);
		if (isMilestone) {
			this.coarseTrace.push({ state: this.#coarseSnapshot() });
		}
	}

	#allocAbstractSid(realSid, preferredAbstract = null) {
		if (preferredAbstract && this.sess[preferredAbstract]) {
			this.sidToAbstract.set(realSid, preferredAbstract);
			this.abstractToReal.set(preferredAbstract, realSid);
			return preferredAbstract;
		}
		if (this.sidToAbstract.has(realSid)) return this.sidToAbstract.get(realSid);
		for (const candidate of ["s1", "s2", "s3"]) {
			if (this.sess[candidate].state === "free") {
				this.sidToAbstract.set(realSid, candidate);
				this.abstractToReal.set(candidate, realSid);
				return candidate;
			}
		}
		throw new Error("no free abstract session slot");
	}

	async startIpcAndMcp() {
		// Lightweight UDS IPC server (no agy spawned yet!)
		this.udsServer = net.createServer((sock) => {
			sock.on("data", (d) => sock.write(d));
		});
		this.udsServer.listen(this.socketPath);
		await once(this.udsServer, "listening");

		// Loopback MCP HTTP bridge
		this.mcpServer = http.createServer(async (req, res) => {
			if (req.method !== "POST" || req.url !== "/mcp" || req.headers["x-bridge-token"] !== this.mcpToken) {
				res.writeHead(403).end();
				return;
			}
			const chunks = [];
			for await (const c of req) chunks.push(c);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const realSid = body.params?._meta?.["antigravity.google/conversation_id"];
			const absSid = this.sidToAbstract.get(realSid);
			const owned = absSid ? this.sess[absSid] : null;
			if (!owned || owned.state !== "running" || owned.gen !== this.gen) {
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "UNBOUND_CONVERSATION_ID" }] } }),
				);
				return;
			}
			const client = owned.owner;
			const callGen = this.gen;
			const callTurnSeq = this.cTurnSeq[client];

			// Record McpToolCallStart atomically
			this.mcp[client] = { status: "in_flight", sid: absSid, gen: callGen, turnSeq: callTurnSeq };
			this.cState[client] = "tool_local";
			this.cToolUsed[client] = true;
			this.#record("McpToolCallStart", [client], true);

			const ac = new AbortController();
			const active = this.activePrompts.get(client);
			if (active) active.mcpAbort = ac;

			try {
				const handler = this.toolHandlers[client];
				const text = handler ? await handler(absSid, body.params.name, ac.signal) : "TOOL_OK";

				// Check if call was aborted by cancel (HTTP stayed open!) or crash
				if (this.mcp[client].status === "aborted_http_open") {
					this.lateMcpDropped++;
					this.mcp[client] = { status: "none", sid: "none", gen: 0, turnSeq: 0 };
					this.#record("LateMcpReturn", [client], true);
					res.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "CANCELLED_LATE" }] } }),
					);
					return;
				}
				if (this.cState[client] === "tool_local_orphan") {
					// agy crashed while local tool ran! Finish HTTP quietly; caller handles LocalToolFinishAfterCrash.
					res.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } }),
					);
					return;
				}
				// Normal completion
				this.mcp[client] = { status: "none", sid: "none", gen: 0, turnSeq: 0 };
				this.cState[client] = "running";
				this.#record("McpToolComplete", [client], false);
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } }),
				);
			} catch {
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "TOOL_ERR" }] } }),
				);
			}
		});
		this.mcpServer.listen(0, "127.0.0.1");
		await once(this.mcpServer, "listening");
		this.mcpPort = this.mcpServer.address().port;
	}

	#acpRpc(method, params) {
		const id = this.rpcSeq++;
		return new Promise((resolve, reject) => {
			this.pendingRpc.set(id, { resolve, reject });
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	}

	#acpNotify(method, params) {
		if (this.child && !this.child.killed && this.child.stdin.writable) {
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
		}
	}

	async #ensureConnection() {
		if (this.startingPromise) return this.startingPromise;
		if (this.brokerPhase === "running" && this.child) return this.gen;

		this.brokerPhase = "starting";
		this.#record("BrokerBeginStart", [], false);

		this.startingPromise = (async () => {
			const child = spawn(process.execPath, [FAKE_ACP], { stdio: ["pipe", "pipe", "pipe"] });
			this.child = child;
			this.spawnCount++;
			const myGen = this.gen + 1;
			const rl = readline.createInterface({ input: child.stdout });
			rl.on("line", (line) => {
				if (!line.trim()) return;
				const msg = JSON.parse(line);
				if (msg.id !== undefined) {
					const p = this.pendingRpc.get(msg.id);
					if (p) {
						this.pendingRpc.delete(msg.id);
						if (msg.error) p.reject(new Error(msg.error.message));
						else p.resolve(msg.result);
					}
					return;
				}
				if (msg.method === "session/update") {
					const realSid = msg.params?.sessionId;
					const absSid = this.sidToAbstract.get(realSid);
					if (!absSid) return;
					if (this.loadingSessions.has(absSid)) {
						this.suppressedReplays++;
						return;
					}
					const owned = this.sess[absSid];
					if (!owned || owned.gen !== this.gen || owned.state !== "running") return;
					this.liveUpdates[owned.owner].push(msg.params?.update?.content?.text ?? "");
				}
			});

			child.once("exit", (_code, signal) => {
				if (this.child !== child) return;
				this.child = null;
				for (const p of this.pendingRpc.values()) p.reject(new Error(`acp exited (${signal})`));
				this.pendingRpc.clear();
				if (this.closing || this.brokerPhase === "stopping") {
					this.liveAgyGens.delete(myGen);
					if (this.brokerPhase === "stopping" && this.liveAgyGens.size === 0) {
						this.brokerPhase = this.closing ? "closed" : "idle";
					}
					this.#record("AgyProcessExited", [myGen], true);
					return;
				}
				// Unexpected SIGKILL crash!
				this.liveAgyGens.delete(myGen);
				this.brokerPhase = "idle";
				this.bootstrapState = "none";
				this.bootstrapLeader = "none";
				this.loadingSessions.clear();
				for (const s of ["s1", "s2", "s3"]) {
					if (this.sess[s].state === "tainted") continue;
					if (this.sess[s].gen === myGen && this.sess[s].state === "cancelling") this.sess[s].state = "tainted";
					else if (this.sess[s].gen === myGen && ["reserving", "running"].includes(this.sess[s].state)) this.sess[s].state = "idle";
				}
				for (const c of this.clients) {
					if (this.cState[c] === "tool_local") this.cState[c] = "tool_local_orphan";
					else if (["running", "cancelling", "cancelling_hung", "boot_new", "opening_new", "reopening"].includes(this.cState[c])) this.cState[c] = "idle";
					else if (this.cState[c] === "wait_boot") this.cState[c] = "wait_conn";
					this.cGen[c] = 0;
					this.cToolUsed[c] = false;
					if (this.mcp[c].gen === myGen) this.mcp[c] = { status: "none", sid: "none", gen: 0, turnSeq: 0 };
				}
				this.#record("AgyCrashSigkill", [], true);
			});

			await this.#acpRpc("initialize", { protocolVersion: 1 });
			this.gen = myGen;
			this.liveAgyGens.add(myGen);
			this.maxLiveAgy = Math.max(this.maxLiveAgy, this.liveAgyGens.size);
			this.bootstrapState = "none";
			this.bootstrapLeader = "none";
			this.brokerPhase = "running";
			this.#record("BrokerCompleteStart", [], true);
			return myGen;
		})();

		try {
			return await this.startingPromise;
		} finally {
			this.startingPromise = null;
		}
	}

	async #ensureBootstrap(client, myGen) {
		while (this.bootstrapState !== "done" && this.gen === myGen && this.brokerPhase === "running") {
			if (this.bootstrapFlight) {
				await this.bootstrapFlight.catch(() => {});
				continue;
			}
			this.bootstrapState = "in_progress";
			this.bootstrapLeader = client;
			this.cState[client] = "boot_new";
			this.#record("BootstrapAcquire", [client], false);

			this.bootstrapFlight = (async () => {
				// Perform cold-start probe session/new + session/close to initialize MCP tools/list
				const res = await this.#acpRpc("session/new", {
					cwd: process.cwd(),
					mcpServers: [{ name: "pi-bridge", type: "http", url: `http://127.0.0.1:${this.mcpPort}/mcp`, headers: [{ name: "x-bridge-token", value: this.mcpToken }] }],
				});
				await this.#acpRpc("session/close", { sessionId: res.sessionId });
				this.bootstrapState = "done";
				this.bootstrapLeader = "none";
				this.cState[client] = "wait_boot";
				this.#record("BootstrapSucceed", [client], false);
			})();
			try {
				await this.bootstrapFlight;
			} finally {
				this.bootstrapFlight = null;
			}
		}
	}

	async runTurn(client, { targetSid = "none", wantLoad = false, prompt = "hello", alreadyWaitConn = false }) {
		if (!alreadyWaitConn) {
			this.agyRequested = true;
			this.cTurnSeq[client] += 1;
			this.cTargetSid[client] = targetSid;
			this.cWantLoad[client] = wantLoad;
			this.cToolUsed[client] = false;
			this.cState[client] = "wait_conn";
			this.#record("ClientRequestTurn", [client, targetSid, wantLoad], true);
		}

		const myGen = await this.#ensureConnection();
		this.cState[client] = "wait_boot";
		this.cGen[client] = myGen;
		this.#record("ClientAttachConn", [client], false);

		await this.#ensureBootstrap(client, myGen);

		const mcpServers = [{
			name: "pi-bridge",
			type: "http",
			url: `http://127.0.0.1:${this.mcpPort}/mcp`,
			headers: [{ name: "x-bridge-token", value: this.mcpToken }],
		}];

		let absSid = null;
		const t = this.cTargetSid[client];
		const existing = t !== "none" ? this.sess[t] : null;

		if (existing && existing.owner === client && existing.gen === myGen && existing.state === "idle") {
			// Reuse live session
			absSid = t;
			this.sess[absSid].state = "running";
			this.sess[absSid].turnSeq = this.cTurnSeq[client];
			this.cSid[client] = absSid;
			this.cState[client] = "running";
			this.cTargetSid[client] = "none";
			this.cWantLoad[client] = false;
			this.#record("SessionReuseStart", [client], true);
		} else if (existing && (existing.state === "free" || (existing.owner === client && existing.state === "idle" && existing.gen !== myGen))) {
			// 5-state reserving lock BEFORE await session/resume or session/load!
			absSid = t;
			this.cSid[client] = absSid;
			this.cState[client] = "reopening";
			this.cTargetSid[client] = "none";
			this.sess[absSid] = { owner: client, gen: myGen, state: "reserving", turnSeq: this.cTurnSeq[client] };
			const isLoad = this.cWantLoad[client];
			if (isLoad) this.loadingSessions.add(absSid);
			this.cWantLoad[client] = false;
			this.#record("BeginReopenOrLoad", [client], true);

			const realSid = this.abstractToReal.get(absSid) ?? absSid;
			this.sidToAbstract.set(realSid, absSid);
			this.abstractToReal.set(absSid, realSid);
			await this.#acpRpc(isLoad ? "session/load" : "session/resume", { sessionId: realSid, cwd: process.cwd(), mcpServers });

			this.sess[absSid] = { owner: client, gen: myGen, state: "running", turnSeq: this.cTurnSeq[client] };
			this.cState[client] = "running";
			this.loadingSessions.delete(absSid);
			this.#record("CompleteReopenOrLoad", [client], true);
		} else {
			// Open fresh session (either targetSid="none" or fallback after tainted/owned-by-other)
			const created = await this.#acpRpc("session/new", { cwd: process.cwd(), mcpServers });
			absSid = this.#allocAbstractSid(created.sessionId);
			this.sess[absSid] = { owner: client, gen: myGen, state: "running", turnSeq: this.cTurnSeq[client] };
			this.cSid[client] = absSid;
			this.cState[client] = "running";
			this.cTargetSid[client] = "none";
			this.cWantLoad[client] = false;
			this.#record("OpenFreshSession", [client, absSid], true);
		}

		const realSid = this.abstractToReal.get(absSid);
		const promptState = { absSid, realSid, myGen, settled: false, cancelTimer: null, mcpAbort: null };
		this.activePrompts.set(client, promptState);
		this.onPromptStarted[client]?.();

		return await new Promise((resolve) => {
			promptState.resolveTurn = resolve;
			this.#acpRpc("session/prompt", { sessionId: realSid, prompt: [{ type: "text", text: prompt }] })
				.then((res) => {
					if (promptState.settled) return;
					promptState.settled = true;
					if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
					if (this.sess[absSid].state === "cancelling") {
						this.sess[absSid].state = "idle";
						this.cState[client] = "idle";
						this.cGen[client] = 0;
						this.cToolUsed[client] = false;
						this.#record("CancelSettleQuick", [client], true);
						resolve({ status: "cancelled", sid: absSid, gen: myGen });
					} else if (this.sess[absSid].state === "running") {
						this.sess[absSid].state = "idle";
						this.cState[client] = "idle";
						this.cGen[client] = 0;
						this.cToolUsed[client] = false;
						this.#record("TurnCompleteNormal", [client], true);
						resolve({ status: res.stopReason, sid: absSid, gen: myGen });
					}
				})
				.catch((err) => {
					if (promptState.settled) return;
					promptState.settled = true;
					if (promptState.cancelTimer) clearTimeout(promptState.cancelTimer);
					resolve({ status: "failed", error: err.message, sid: absSid, gen: myGen });
				});
		});
	}

	cancelTurn(client, { expectHung = false } = {}) {
		const ps = this.activePrompts.get(client);
		if (!ps || ps.settled) return;
		const absSid = ps.absSid;
		this.sess[absSid].state = "cancelling";
		this.cState[client] = expectHung ? "cancelling_hung" : "cancelling";
		if (this.mcp[client].status === "in_flight") {
			this.mcp[client] = { ...this.mcp[client], status: "aborted_http_open" };
		}
		this.#record(expectHung ? "ClientCancelTurnHung" : "ClientCancelTurn", [client], true);
		ps.mcpAbort?.abort("turn-cancelled");
		this.#acpNotify("session/cancel", { sessionId: ps.realSid });

		ps.cancelTimer = setTimeout(() => {
			if (ps.settled) return;
			ps.settled = true;
			this.sess[absSid].state = "tainted";
			this.cState[client] = "idle";
			this.cGen[client] = 0;
			this.cToolUsed[client] = false;
			this.#record("CancelTimeout", [client], true);
			ps.resolveTurn({ status: "tainted", sid: absSid, gen: ps.myGen });
		}, this.cancelGraceMs);
	}

	recordDeliverLiveUpdate(client) {
		this.#record("DeliverAcpUpdate", [client, this.gen], false);
	}

	async finishOrphanLocalToolAndResume(client, prompt) {
		if (this.cState[client] !== "tool_local_orphan") {
			throw new Error(`expected tool_local_orphan, got ${this.cState[client]}`);
		}
		this.cTurnSeq[client] += 1;
		this.cTargetSid[client] = this.cSid[client];
		this.cWantLoad[client] = false;
		this.cToolUsed[client] = false;
		this.cState[client] = "wait_conn";
		this.#record("LocalToolFinishAfterCrash", [client], true);
		return await this.runTurn(client, { targetSid: this.cTargetSid[client], prompt, alreadyWaitConn: true });
	}

	killAgySigkill() {
		if (this.child?.pid) {
			this.child.kill("SIGKILL");
		}
	}

	async close() {
		const hadLive = this.liveAgyGens.size > 0;
		this.closing = true;
		this.bootstrapState = "none";
		this.bootstrapLeader = "none";
		this.loadingSessions.clear();
		this.brokerPhase = hadLive ? "stopping" : "closed";
		for (const c of this.clients) {
			if (["wait_conn", "wait_boot", "boot_new", "opening_new", "reopening", "running", "cancelling", "cancelling_hung"].includes(this.cState[c])) {
				this.cState[c] = "done";
			}
			this.cGen[c] = 0;
			this.cToolUsed[c] = false;
			this.mcp[c] = { status: "none", sid: "none", gen: 0, turnSeq: 0 };
		}
		this.#record("ParentRequestClose", [], true);

		if (this.child) {
			const c = this.child;
			const exited = once(c, "exit");
			c.stdin.end();
			setTimeout(() => { if (!c.killed) c.kill("SIGTERM"); }, 100).unref();
			await exited;
		}
		if (this.mcpServer) {
			this.mcpServer.closeAllConnections();
			await new Promise((r) => this.mcpServer.close(r));
		}
		if (this.udsServer) await new Promise((r) => this.udsServer.close(r));
		fs.rmSync(this.socketDir, { recursive: true, force: true });
	}
}

// =============================================================================
// 5 Real Concurrent Scenarios
// =============================================================================
async function runScenarioT1() {
	const b = new TracedSharedBroker();
	await b.startIpcAndMcp();
	const releaseTool = Promise.withResolvers();
	const toolEntered = Promise.withResolvers();
	b.toolHandlers.p = async () => {
		toolEntered.resolve();
		await releaseTool.promise;
		return "SLOW_DONE";
	};
	const pTurn = b.runTurn("p", { prompt: "[call-tool:slow_bash]" });
	await toolEntered.promise;
	// While p is parked in tool_local, w1 runs and completes concurrently!
	const w1Res = await b.runTurn("w1", { prompt: "fast concurrent task" });
	releaseTool.resolve();
	const pRes = await pTurn;
	await b.close();
	return { name: "T1_concurrent_blocking", broker: b, assertOk: w1Res.status === "end_turn" && pRes.status === "end_turn" && b.maxLiveAgy === 1 };
}

async function runScenarioT2() {
	const b = new TracedSharedBroker();
	await b.startIpcAndMcp();
	// p loads persisted s1 (20 replay frames) while w1 streams 10 live updates concurrently!
	const [pRes, w1Res] = await Promise.all([
		b.runTurn("p", { targetSid: "s1", wantLoad: true, prompt: "after load" }),
		(async () => {
			await sleep(5);
			const r = await b.runTurn("w1", { prompt: "[stream-live]" });
			return r;
		})(),
	]);
	const pSawReplay = b.liveUpdates.p.some((t) => t.startsWith("REPLAY_"));
	const w1LiveCount = b.liveUpdates.w1.filter((t) => t.startsWith("LIVE_")).length;
	await b.close();
	return {
		name: "T2_session_load_concurrent",
		broker: b,
		assertOk: !pSawReplay && b.suppressedReplays === 20 && w1LiveCount === 10 && pRes.status === "end_turn" && w1Res.status === "end_turn",
	};
}

async function runScenarioT3() {
	const b = new TracedSharedBroker();
	await b.startIpcAndMcp();
	const toolArrived = Promise.withResolvers();
	const releaseLate = Promise.withResolvers();
	b.toolHandlers.p = async () => {
		toolArrived.resolve();
		// Deliberately ignore abort signal so HTTP returns late after cancel (mirrors agy 1.5.23!)
		await releaseLate.promise;
		return "STALE_LATE_999";
	};
	const pTurn1 = b.runTurn("p", { prompt: "[call-tool:hold_cancel]" });
	const w1Turn = b.runTurn("w1", { prompt: "[stream-live]" });
	await toolArrived.promise;
	b.cancelTurn("p", { expectHung: false });
	const pRes1 = await pTurn1;
	// Start Turn 2 on SAME session while late HTTP result returns!
	b.toolHandlers.p = null;
	const pTurn2 = b.runTurn("p", { targetSid: pRes1.sid, prompt: "fresh turn 2" });
	await sleep(15);
	releaseLate.resolve();
	const [pRes2, w1Res] = await Promise.all([pTurn2, w1Turn]);
	await b.close();
	return {
		name: "T3_cancel_late_mcp",
		broker: b,
		assertOk: pRes1.status === "cancelled" && pRes2.status === "end_turn" && w1Res.status === "end_turn" && b.lateMcpDropped === 1 && b.spawnCount === 1,
	};
}

async function runScenarioT4() {
	const b = new TracedSharedBroker({ cancelGraceMs: 60 });
	await b.startIpcAndMcp();
	const pStarted = Promise.withResolvers();
	b.onPromptStarted.p = () => pStarted.resolve();
	const pTurn1 = b.runTurn("p", { prompt: "[silent-cancel]" });
	const w1Turn = b.runTurn("w1", { prompt: "[stream-live]" });
	await pStarted.promise;
	b.onPromptStarted.p = null;
	b.cancelTurn("p", { expectHung: true });
	const pRes1 = await pTurn1; // settles via CancelTimeout -> tainted!
	const w1Res = await w1Turn; // w1 unaffected on same gen=1!
	// p Turn 2 requests tainted sid -> must fallback to fresh sid!
	const pRes2 = await b.runTurn("p", { targetSid: pRes1.sid, prompt: "after taint fallback" });
	await b.close();
	return {
		name: "T4_cancel_timeout_tainted",
		broker: b,
		assertOk: pRes1.status === "tainted" && w1Res.status === "end_turn" && pRes2.status === "end_turn" && pRes2.sid !== pRes1.sid && b.spawnCount === 1,
	};
}

async function runScenarioT5() {
	const b = new TracedSharedBroker();
	await b.startIpcAndMcp();
	const toolEntered = Promise.withResolvers();
	const releaseTool = Promise.withResolvers();
	b.toolHandlers.p = async () => {
		toolEntered.resolve();
		await releaseTool.promise;
		return "LOCAL_TOOL_RESULT_SURVIVED";
	};
	const pTurn1 = b.runTurn("p", { prompt: "[call-tool:long_local]" });
	await toolEntered.promise;
	// SIGKILL agy while p is running its local tool!
	b.killAgySigkill();
	await pTurn1; // gen=1 prompt fails, but p is in tool_local_orphan!
	await sleep(30);
	releaseTool.resolve();
	await sleep(10);
	b.toolHandlers.p = null;
	// p finishes local tool and resumes on gen=2 CONCURRENTLY with w1! Both share single-flight restart!
	const [pRes2, w1Res] = await Promise.all([
		b.finishOrphanLocalToolAndResume("p", "continue with LOCAL_TOOL_RESULT_SURVIVED"),
		b.runTurn("w1", { prompt: "concurrent recovery" }),
	]);
	await b.close();
	return {
		name: "T5_sigkill_local_tool_recovery",
		broker: b,
		assertOk: pRes2.status === "end_turn" && w1Res.status === "end_turn" && b.gen === 2 && b.maxLiveAgy === 1 && b.spawnCount === 2,
	};
}

// =============================================================================
// Fault-Injected Negative Traces (derived from real traces + concrete faults)
// =============================================================================
function buildFaultTraces(positiveMap) {
	const faults = [];

	// F1: Cancel timeout illegally kills shared agy (violates INV3 & INV5)
	const t4 = structuredClone(positiveMap.T4_cancel_timeout_tainted.trace);
	const idxTimeout = t4.findIndex((e) => e.action === "CancelTimeout");
	t4[idxTimeout].state.liveAgyGens = [];
	t4[idxTimeout].state.brokerPhase = "idle";
	t4[idxTimeout].state.killedSharedAgyOnTimeout = true;
	faults.push({ name: "F1_fault_cancel_timeout_kills_agy", trace: t4.slice(0, idxTimeout + 1), coarse: t4.slice(0, idxTimeout + 1).map(({ state }) => ({ state })) });

	// F2: Late MCP return after cancel leaks into active turn (violates INV6)
	const t3 = structuredClone(positiveMap.T3_cancel_late_mcp.trace);
	const idxLate = t3.findIndex((e) => e.action === "LateMcpReturn");
	t3[idxLate].state.lateMcpAccepted = true;
	faults.push({ name: "F2_fault_late_mcp_accepted", trace: t3.slice(0, idxLate + 1), coarse: t3.slice(0, idxLate + 1).map(({ state }) => ({ state })) });

	// F3: Double-spawn (gen=2 spawned while gen=1 still live -> violates INV1)
	const t5 = structuredClone(positiveMap.T5_sigkill_local_tool_recovery.trace);
	const idxGen2 = t5.findIndex((e) => e.action === "BrokerCompleteStart" && e.state.gen === 2);
	t5[idxGen2].state.liveAgyGens = [1, 2];
	faults.push({ name: "F3_fault_double_spawn_live_agy", trace: t5.slice(0, idxGen2 + 1), coarse: t5.slice(0, idxGen2 + 1).map(({ state }) => ({ state })) });

	// F4: Tainted session illegally resets back to idle (violates Prop_TaintedIrreversible)
	const t4b = structuredClone(positiveMap.T4_cancel_timeout_tainted.trace);
	const idxT4 = t4b.findIndex((e) => e.action === "CancelTimeout");
	const taintedSid = Object.keys(t4b[idxT4].state.sess).find((s) => t4b[idxT4].state.sess[s].state === "tainted");
	const badNext = structuredClone(t4b[idxT4]);
	delete badNext.action;
	delete badNext.params;
	badNext.state.sess[taintedSid].state = "idle";
	const f4Trace = [...t4b.slice(0, idxT4 + 1), badNext];
	faults.push({ name: "F4_fault_tainted_reset_to_idle", trace: f4Trace, coarse: f4Trace.map(({ state }) => ({ state })) });

	// F5: Subtle protocol-step skip (client jumps straight from wait_boot to running WITHOUT BootstrapAcquire/Succeed!)
	const t1 = structuredClone(positiveMap.T1_concurrent_blocking.trace);
	const f5Explicit = t1.filter((e) => e.action !== "BootstrapAcquire" && e.action !== "BootstrapSucceed");
	const f5Coarse = f5Explicit.map(({ state }) => ({ state }));
	faults.push({ name: "F5_fault_bootstrap_gate_skipped", trace: f5Explicit, coarse: f5Coarse });

	return faults;
}

function writeJsonl(filePath, rows) {
	fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function runConform(tracePath, hidden) {
	const t0 = Date.now();
	const r = spawnSync(
		"everystate",
		["conform", "-json", "-hidden", String(hidden), "-config", CONFORM_CFG, "-trace", tracePath, SPEC_TLA],
		{ encoding: "utf8" },
	);
	const ms = Date.now() - t0;
	let parsed = null;
	try { parsed = JSON.parse(r.stdout); } catch {}
	return {
		exitCode: r.status,
		status: parsed?.status ?? "error",
		candidates: parsed?.candidates ?? null,
		matched: parsed?.matched ?? null,
		observations: parsed?.observations ?? null,
		wallMs: ms,
	};
}

// =============================================================================
// Main
// =============================================================================
fs.mkdirSync(TRACES_DIR, { recursive: true });

const scenarios = [
];
for (const fn of [runScenarioT1, runScenarioT2, runScenarioT3, runScenarioT4, runScenarioT5]) {
	if (process.env.DEBUG_TRACE) console.error("START", fn.name);
	const res = await fn();
	if (process.env.DEBUG_TRACE) console.error("DONE", res.name, "assertOk:", res.assertOk);
	scenarios.push(res);
}

const positiveMap = {};
const positiveResults = [];

for (const sc of scenarios) {
	if (!sc.assertOk) {
		console.error(`Scenario runtime assertion failed: ${sc.name}`);
		process.exit(1);
	}
	positiveMap[sc.name] = sc.broker;
	const explicitPath = path.join(TRACES_DIR, `${sc.name}.explicit.jsonl`);
	const coarsePath = path.join(TRACES_DIR, `${sc.name}.coarse.jsonl`);
	writeJsonl(explicitPath, sc.broker.trace);
	writeJsonl(coarsePath, sc.broker.coarseTrace);

	positiveResults.push({
		scenario: sc.name,
		explicitEvents: sc.broker.trace.length,
		coarseEvents: sc.broker.coarseTrace.length,
		explicit_h0: runConform(explicitPath, 0),
		coarse_h0: runConform(coarsePath, 0),
		coarse_h2: runConform(coarsePath, 2),
		coarse_h4: runConform(coarsePath, 4),
	});
}

const faults = buildFaultTraces(positiveMap);
const faultResults = [];
for (const f of faults) {
	const explicitPath = path.join(TRACES_DIR, `${f.name}.explicit.jsonl`);
	const coarsePath = path.join(TRACES_DIR, `${f.name}.coarse.jsonl`);
	writeJsonl(explicitPath, f.trace);
	writeJsonl(coarsePath, f.coarse);

	faultResults.push({
		fault: f.name,
		explicit_h0: runConform(explicitPath, 0),
		coarse_h0: runConform(coarsePath, 0),
		coarse_h2: runConform(coarsePath, 2),
		coarse_h4: runConform(coarsePath, 4),
	});
}

const report = { positiveResults, faultResults };
console.log(JSON.stringify(report, null, 2));

// Hard assertions:
// 1. All 5 positive explicit traces MUST conform at -hidden 0 (exit 0)
for (const p of positiveResults) {
	if (p.explicit_h0.exitCode !== 0) {
		console.error(`Positive trace failed conform at -hidden 0: ${p.scenario}`, p.explicit_h0);
		process.exit(1);
	}
}
// 2. All 5 fault-injected explicit traces MUST fail conform at -hidden 0 (exit != 0)
for (const f of faultResults) {
	if (f.explicit_h0.exitCode === 0) {
		console.error(`Fault trace unexpectedly conformed at -hidden 0: ${f.fault}`, f.explicit_h0);
		process.exit(1);
	}
}
