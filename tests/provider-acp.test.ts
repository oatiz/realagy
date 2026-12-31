// End to end through the real AcpDriver and the fake ACP server: Esc + continue
// (on the first turn, during a pi tool, and mid tool loop), extension tool
// changes, /tree rewinds, and transcripts too large for one prompt.
//
// The failure scenarios from the user's sessions are rebuilt from their
// description (the session logs were not available):
//   01a1afbb            /tree rewind; pi's tool restore activated pi-lens's
//                       situational tools and its next request declared them
//                       in a `<tools>` system message: fresh 160 KB fallback.
//   01a1af56 / 01a1ab97 Esc while a command ran (on the first turn, and in a
//                       multi-step tool loop), then `continue`: fresh fallback.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { test, vi } from "vitest";
import { AcpDriver } from "../src/acp/driver.js";
import { createStreamSimple, failParkedCalls, ToolRoundTrips, type AcpSessions } from "../src/provider.js";
import { toPiModel } from "../src/models.js";
import { TEST_MODELS } from "./helpers/model-fixtures.js";
import { MAX_TRANSCRIPT_BYTES, restoreWarmSessions, WARM_SESSION_ENTRY, type WarmSession } from "../src/transcript.js";

type WireRequest = { id?: number; method: string; params: Record<string, any> };

const LENS_TOOLS = ["lens_symbols", "lens_references", "lens_diagnostics", "lens_rename", "lens_outline"];
const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const system = (tools = ["bash", "read", "pi_lens_activate_tools"]): Message =>
	({ role: "system", content: "Rules", toolsAdded: tools.map(tool), timestamp: 0 }) as unknown as Message;
/** pi's `<tools>` declaration message (agent-loop declareToolChanges). */
const toolsDeclared = (names: string[]): Message =>
	({ role: "system", content: "", toolsAdded: names.map(tool), timestamp: 5 }) as unknown as Message;
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
const toolResult = (id: string, name: string, text: string, isError = false): Message =>
	({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: 3 });
const ctx = (messages: Message[]) => ({ messages }) as unknown as TranscriptContext;

function harness(contextMode?: () => "native" | "pi") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-provider-acp-"));
	const capture = path.join(dir, "requests.ndjson");
	const dbDir = path.join(dir, "conversations");
	fs.mkdirSync(dbDir);
	fs.writeFileSync(capture, "");
	const server = path.resolve("tests/helpers/fake-acp-server.mjs");
	const fake = path.join(dir, "fake-agy");
	if (contextMode) fs.writeFileSync(fake, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} ${JSON.stringify(capture)} "$@"\n`, { mode: 0o755 });
	const driver = new AcpDriver({
		bin: process.execPath,
		...(contextMode ? { deriveBin: async () => fake, noAutoCompaction: () => contextMode() === "pi" } : { binArgs: [server, capture] }),
		extraEnv: { FAKE_ACP_DB_DIR: dbDir, FAKE_ACP_RESUME: "1" },
		conversationsDir: () => dbDir,
	});
	const roundTrips = new ToolRoundTrips(driver);
	driver.onTurnEnd = (outcome) => failParkedCalls(roundTrips, outcome);
	const persisted: WarmSession[] = [];
	const sessions: AcpSessions = { onWarm: (warm) => persisted.push(warm) };
	const stream = createStreamSimple({ entries: [...TEST_MODELS], driver, roundTrips, sessions, contextMode, replayBudgetBytes: () => MAX_TRANSCRIPT_BYTES });
	const model = toPiModel(TEST_MODELS.find((entry) => entry.id === "gemini-3-8-flash")!);
	const wire = () => fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as WireRequest);
	const prompts = () => wire().filter((request) => request.method === "session/prompt").map((request) => ({
		sessionId: request.params.sessionId as string,
		text: (request.params.prompt as Array<{ type: string; text?: string }>).filter((block) => block.type === "text").map((block) => block.text).join("\n"),
		resource: (request.params.prompt as Array<{ type: string; resource?: { uri: string; text: string } }>).find((block) => block.type === "resource")?.resource,
	}));
	const sessionNews = () => wire().filter((request) => request.method === "session/new").length;
	/** One pi request; `onEvent` sees events as they stream (to press Esc). */
	const turn = async (messages: Message[], options: { signal?: AbortSignal; onEvent?: (event: AssistantMessageEvent) => void } = {}) => {
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream(model, ctx(messages), { cwd: process.cwd(), signal: options.signal } as never)) {
			events.push(event);
			options.onEvent?.(event);
		}
		const last = events.at(-1)!;
		const message: AssistantMessage = last.type === "done" ? last.message : last.type === "error" ? last.error : (() => { throw new Error(`no final event: ${last.type}`); })();
		return { events, message, reason: last.type === "done" || last.type === "error" ? last.reason : undefined };
	};
	const waitForPrompts = (count: number) => vi.waitFor(() => assert.equal(prompts().length, count), { timeout: 5000 });
	return { driver, roundTrips, sessions, persisted, turn, prompts, sessionNews, waitForPrompts, dbDir };
}

test("a matching persisted checkpoint resumes with only the new input after an ACP restart", async () => {
	const h = harness();
	try {
		const head = [system(), user("remember this")];
		const first = await h.turn(head);
		const data = { ...h.persisted[0], piSessionId: "pi-a" };
		await h.driver.restart();
		h.sessions.warm = restoreWarmSessions([{ type: "custom", customType: WARM_SESSION_ENTRY, data }], "pi-a").warm;
		const next = await h.turn([...head, first.message, user("new input")]);
		assert.equal(next.reason, "stop");
		assert.deepEqual(h.prompts()[1], { sessionId: "session-1", text: "new input", resource: undefined });
		assert.equal(h.sessionNews(), 1);
	} finally { await h.driver.close(); }
});

test.each(["abandoned branch", "[prompt-failure]"])("a restored checkpoint rejects a native session advanced by %s", async (extra) => {
	const h = harness();
	try {
		const head = [system(), user("first request")];
		const first = await h.turn(head);
		const checkpoint = h.persisted[0]!;
		head.push(first.message);
		const other = await h.turn([...head, user(extra)]);
		assert.equal(other.reason, extra === "[prompt-failure]" ? "error" : "stop");
		assert.equal(h.prompts()[1].sessionId, checkpoint.sessionId);

		h.sessions.warm = checkpoint;
		const selected = [...head, user("branch B")];
		const next = await h.turn(selected);
		const sent = h.prompts()[2];
		assert.notEqual(sent.sessionId, checkpoint.sessionId);
		assert.match(sent.text, /<pi_history>[\s\S]*first request[\s\S]*branch B$/);
		assert.ok(!sent.text.includes(extra));
		await h.turn([...selected, next.message, user("next")]);
		assert.equal(h.prompts()[3].text, "next");
		assert.equal(h.sessionNews(), 2);
	} finally { await h.driver.close(); }
});

test("a failure before delivery retries with a verified delta, not a history replay", async () => {
	const h = harness();
	try {
		const head = [system(), user("first request")];
		const first = await h.turn(head);
		const next = [...head, first.message, user("retry")];
		vi.spyOn(h.driver, "run").mockRejectedValueOnce(new Error("offline before prompt"));
		assert.equal((await h.turn(next)).reason, "error");
		assert.equal((await h.turn(next)).reason, "stop");
		assert.deepEqual(h.prompts()[1], { sessionId: "session-1", text: "retry", resource: undefined });
		assert.equal(h.sessionNews(), 1);
	} finally { await h.driver.close(); }
});

test("ACP max_tokens preserves partial text and reports length to Pi", async () => {
	const h = harness();
	try {
		const { message, reason } = await h.turn([system(), user("Answer [max-tokens]")]);
		assert.equal(reason, "length");
		assert.equal(message.stopReason, "length");
		assert.ok(message.content.some((block) => block.type === "text" && block.text === "OK"));
		assert.equal(h.prompts().length, 1);
	} finally {
		await h.driver.close();
	}
});

test("01a1af56: Esc during a streaming reply on the first turn, then `continue`, reuses the session", async () => {
	const h = harness();
	try {
		const u1 = user("Write the release notes [hang]");
		const esc = new AbortController();
		const first = await h.turn([system(), u1], {
			signal: esc.signal,
			onEvent: (event) => { if (event.type === "text_delta") esc.abort(); },
		});
		assert.equal(first.reason, "aborted");
		assert.equal(first.message.content.find((block) => block.type === "text")?.type === "text" && (first.message.content[0] as { text: string }).text, "partial");
		// The aborted turn left a persisted checkpoint instead of nothing.
		assert.equal(h.persisted.length, 1);
		assert.equal(h.sessions.warm?.sessionId, "session-1");
		assert.equal(h.sessions.warm?.count, 3, "system, prompt, aborted reply");

		const next = await h.turn([system(), u1, first.message, user("continue")]);
		assert.equal(next.reason, "stop");
		const sent = h.prompts().at(-1)!;
		assert.deepEqual(sent, { sessionId: "session-1", text: "continue", resource: undefined }, "only the new message, on the same session");
		assert.equal(h.sessionNews(), 1, "no fresh session");
	} finally {
		await h.driver.close();
	}
});

test("01a1ab97: Esc while pi runs bash, then `continue`, delivers the aborted result to the same session", async () => {
	const h = harness();
	try {
		const u1 = user("Run the build [hang]");
		const esc = new AbortController();
		const first = h.turn([system(), u1], { signal: esc.signal });
		await h.waitForPrompts(1);
		// agy calls pi's bash over the bridge; pi gets a genuine toolUse.
		const parked = h.roundTrips.onToolCall("call-1", "bash", { command: "npm run build" }, new AbortController().signal);
		const toolUse = await first;
		assert.equal(toolUse.reason, "toolUse");
		// The tool boundary is a checkpoint already (memory only).
		assert.equal(h.sessions.warm?.sessionId, "session-1");
		assert.equal(h.persisted.length, 0);

		// Esc while bash runs: the ACP turn is cancelled and its parked call failed.
		esc.abort();
		await assert.rejects(parked, /aborted|ended/);
		assert.equal(h.roundTrips.isPending("call-1"), false);
		await vi.waitFor(() => assert.equal(h.driver.activeHandle, null));

		// pi hands back the aborted tool result with the run's signal aborted.
		const r1 = toolResult("call-1", "bash", "Command aborted", true);
		const aborted = await h.turn([system(), u1, toolUse.message, r1], { signal: esc.signal });
		assert.equal(aborted.reason, "aborted");
		assert.equal(h.prompts().length, 1, "nothing new was sent");
		// The settled turn persisted its checkpoint at the toolUse message.
		assert.equal(h.persisted.length, 1);
		assert.equal(h.persisted[0].count, 3);

		const next = await h.turn([system(), u1, toolUse.message, r1, aborted.message, user("continue")]);
		assert.equal(next.reason, "stop");
		const sent = h.prompts().at(-1)!;
		assert.equal(sent.sessionId, "session-1", "the same session, not a fork or a fresh one");
		assert.equal(sent.resource?.uri, "pi://transcript-delta");
		assert.match(sent.resource!.text, /<pi-tool-result name="bash" id="call-1" error=true>\nCommand aborted/);
		assert.match(sent.resource!.text, /<user>\ncontinue\n<\/user>/);
		assert.ok(!sent.resource!.text.includes("Run the build"), "the session already holds the prompt");
		assert.equal(h.sessionNews(), 1);
	} finally {
		await h.driver.close();
	}
});

test("parallel tool results aggregate and continue on the same ACP session", async () => {
	const h = harness();
	try {
		const u1 = user("Read both files [native-slow:50]");
		const first = h.turn([system(), u1]);
		await h.waitForPrompts(1);
		const parked = h.roundTrips.onToolCall("batch", "parallel", {
			calls: [
				{ name: "read", arguments: { path: "src/a.ts" } },
				{ name: "read", arguments: { path: "src/b.ts" } },
			],
		}, new AbortController().signal);
		const toolUse = await first;
		assert.equal(toolUse.reason, "toolUse");
		assert.deepEqual(
			toolUse.message.content.filter((block) => block.type === "toolCall").map((block) => block.type === "toolCall" && block.id),
			["batch:1", "batch:2"],
		);

		const r1 = toolResult("batch:1", "read", "alpha");
		const r2 = toolResult("batch:2", "read", "beta");
		const second = await h.turn([system(), u1, toolUse.message, r1, r2]);
		assert.equal(second.reason, "stop");
		const aggregate = await parked;
		assert.equal(aggregate.isError, false);
		const text = aggregate.content[0];
		assert.equal(text.type, "text");
		const payload = JSON.parse(text.type === "text" ? text.text : "");
		assert.deepEqual(payload.results.map((result: { content: Array<{ text: string }> }) => result.content[0].text), ["alpha", "beta"]);
		assert.equal(h.prompts().length, 1, "both results resume the existing prompt without a new session/prompt");
		assert.equal(h.sessionNews(), 1);
		assert.equal(h.persisted.at(-1)?.count, 6);

		const next = await h.turn([system(), u1, toolUse.message, r1, r2, second.message, user("next")]);
		assert.equal(next.reason, "stop");
		assert.deepEqual(h.prompts().at(-1), { sessionId: "session-1", text: "next", resource: undefined });
		assert.equal(h.sessionNews(), 1);
	} finally {
		await h.driver.close();
	}
});

test("Esc during the reply after a tool result (multi-step loop) checkpoints the whole loop", async () => {
	const h = harness();
	try {
		const u1 = user("Fix the bug [hang]");
		const esc = new AbortController();
		const first = h.turn([system(), u1], { signal: esc.signal });
		await h.waitForPrompts(1);
		const parked = h.roundTrips.onToolCall("call-1", "read", { path: "src/a.ts" }, new AbortController().signal);
		const toolUse = await first;
		const r1 = toolResult("call-1", "read", "export const a = 1;");
		// pi returns the result: the same ACP turn continues streaming.
		const second = h.turn([system(), u1, toolUse.message, r1], { signal: esc.signal });
		assert.deepEqual(await parked, { content: [{ type: "text", text: "export const a = 1;" }], isError: false });
		esc.abort();
		const aborted = await second;
		assert.equal(aborted.reason, "aborted");
		assert.equal(h.persisted.length, 1);
		assert.equal(h.persisted[0].count, 5, "system, prompt, toolUse, result, aborted reply");

		await h.turn([system(), u1, toolUse.message, r1, aborted.message, user("continue")]);
		assert.deepEqual(h.prompts().at(-1), { sessionId: "session-1", text: "continue", resource: undefined });
		assert.equal(h.sessionNews(), 1);
	} finally {
		await h.driver.close();
	}
});

test("a mid-turn pi_lens_activate_tools keeps the session and the next turn's plain prompt", async () => {
	const h = harness();
	try {
		const u1 = user("Rename the symbol [native-slow:1500]");
		const first = h.turn([system(), u1]);
		await h.waitForPrompts(1);
		const parked = h.roundTrips.onToolCall("call-1", "pi_lens_activate_tools", { tools: LENS_TOOLS }, new AbortController().signal);
		const toolUse = await first;
		const r1 = toolResult("call-1", "pi_lens_activate_tools", `Activated ${LENS_TOOLS.join(", ")}`);
		// pi declares the newly active tools before its next request.
		const loop = [system(), u1, toolUse.message, r1, toolsDeclared(LENS_TOOLS)];
		const done = await h.turn(loop);
		await parked;
		assert.equal(done.reason, "stop");
		assert.match(h.sessions.warm!.tools, /lens_symbols/);

		await h.turn([...loop, done.message, user("now rename it everywhere")]);
		assert.deepEqual(h.prompts().at(-1), { sessionId: "session-1", text: "now rename it everywhere", resource: undefined });
		assert.equal(h.sessionNews(), 1);
	} finally {
		await h.driver.close();
	}
});

test("01a1afbb: /tree rewind rebuilds with pi's restored pi-lens tools declared in a <tools> message", async () => {
	const h = harness();
	try {
		const u1 = user("Explain the module");
		const t1 = await h.turn([system(), u1]);
		const u2 = user("Add tests");
		const t2 = await h.turn([system(), u1, t1.message, u2]);
		assert.equal(h.persisted.length, 2);

		// /tree invalidates the native cache unconditionally. No checkpoint or
		// SQLite fork is consulted for the alternate branch.
		h.sessions.warm = undefined;
		const rewound = await h.turn([system(), u1, t1.message, toolsDeclared(LENS_TOOLS), user("Document it instead")]);
		assert.equal(rewound.reason, "stop");
		const sent = h.prompts().at(-1)!;
		assert.notEqual(sent.sessionId, "session-1");
		assert.equal(h.sessionNews(), 2);
		assert.equal(sent.resource, undefined);
		assert.match(sent.text, /<pi_history>[\s\S]*Explain the module[\s\S]*<\/pi_history>/);
		assert.ok(sent.text.endsWith("Document it instead"));
		assert.ok(!sent.text.includes("Add tests"));
		void t2;
	} finally {
		await h.driver.close();
	}
});

test("switching to agy mid-session sends one bounded replay, then stays warm", async () => {
	const h = harness();
	try {
		const other = {
			role: "assistant", api: "openai-responses", provider: "openai", model: "gpt-5",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop", timestamp: 1,
			content: [{ type: "text", text: `FIRST-MARK\n${"long output line\n".repeat(20_000)}` }],
		};
		const history = [system(), user("Audit the repo"), other as Message, user("Now continue with agy")];
		const events: AssistantMessageEvent[] = [];
		const done = await h.turn(history, { onEvent: (event) => events.push(event) });
		assert.equal(done.reason, "stop");
		const sent = h.prompts();
		assert.equal(sent.length, 1, "one fresh replay, no priming turns");
		assert.ok(Buffer.byteLength(sent[0].text, "utf8") <= MAX_TRANSCRIPT_BYTES);
		assert.match(sent[0].text, /^<pi-system>/);
		assert.match(sent[0].text, /<pi_history>/);
		assert.match(sent[0].text, /omitted/i);
		assert.ok(sent[0].text.endsWith("Now continue with agy"));
		assert.deepEqual(events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" && event.delta), ["OK"]);

		await h.turn([...history, done.message, user("next")]);
		assert.deepEqual(h.prompts().at(-1), { sessionId: "session-1", text: "next", resource: undefined });
	} finally {
		await h.driver.close();
	}
});

test("mid-turn tool model switch (exit_plan_mode) cancels the parked ACP prompt, reconfigures model on the same session, and delivers toolResult delta", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-model-switch-acp-"));
	const capture = path.join(dir, "requests.ndjson");
	const dbDir = path.join(dir, "conversations");
	fs.mkdirSync(dbDir);
	fs.writeFileSync(capture, "");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [path.join(process.cwd(), "tests/helpers/fake-acp-server.mjs"), capture],
		extraEnv: { FAKE_ACP_DB_DIR: dbDir, FAKE_ACP_RESUME: "1" },
	});
	const roundTrips = new ToolRoundTrips(driver);
	driver.onTurnEnd = (outcome) => failParkedCalls(roundTrips, outcome);
	const sessions: AcpSessions = {};
	const stream = createStreamSimple({ entries: [...TEST_MODELS], driver, roundTrips, sessions, replayBudgetBytes: () => MAX_TRANSCRIPT_BYTES });
	const planner = toPiModel(TEST_MODELS.find((entry) => entry.id === "gemini-3-8-flash")!);
	const executor = toPiModel(TEST_MODELS.find((entry) => entry.id === "claude-sonnet-5-5")!);
	const wire = () => fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as WireRequest);

	try {
		const u1 = user("Plan the migration [hang]");
		const step1Events: AssistantMessageEvent[] = [];
		const step1Promise = (async () => {
			for await (const event of stream(planner, ctx([system(["bash", "read", "exit_plan_mode"]), u1]), { cwd: process.cwd(), reasoning: "medium" } as never)) {
				step1Events.push(event);
			}
		})();
		await vi.waitFor(() => assert.equal(wire().filter((r) => r.method === "session/prompt").length, 1), { timeout: 5000 });

		const parked = roundTrips.onToolCall("tc-exit", "exit_plan_mode", { plan: "1. Migrate schema" }, new AbortController().signal);
		await step1Promise;
		const step1Done = step1Events.at(-1)!;
		assert.equal(step1Done.type, "done");
		if (step1Done.type !== "done") throw new Error("expected toolUse");

		const rejection = assert.rejects(parked, /aborted|ended/);
		const r1 = toolResult("tc-exit", "exit_plan_mode", "Plan mode is off: execution now runs on claude-sonnet-5-5:high.");
		const step2Events: AssistantMessageEvent[] = [];
		for await (const event of stream(
			executor,
			ctx([system(["bash", "read", "exit_plan_mode"]), u1, step1Done.message, r1]),
			{ cwd: process.cwd(), reasoning: "high" } as never,
		)) {
			step2Events.push(event);
		}
		await rejection;
		const step2Done = step2Events.at(-1)!;
		assert.equal(step2Done.type, "done");
		if (step2Done.type === "done") assert.equal(step2Done.message.model, "claude-sonnet-5-5");

		const requests = wire();
		const modelConfigs = requests
			.filter((r) => r.method === "session/set_config_option" && r.params.configId === "model")
			.map((r) => ({ sessionId: r.params.sessionId, value: r.params.value }));
		assert.deepEqual(modelConfigs, [
			{ sessionId: "session-1", value: "gemini-3.8-flash-medium" },
			{ sessionId: "session-1", value: "claude-sonnet-5-5-high" },
		]);
		assert.equal(requests.filter((r) => r.method === "session/cancel").length, 1);
		assert.equal(requests.filter((r) => r.method === "session/new").length, 1, "reuses session-1 across model handoff");
		const prompts = requests.filter((r) => r.method === "session/prompt");
		assert.equal(prompts.length, 2);
		const handoff = JSON.stringify(prompts[1].params.prompt);
		assert.equal(handoff.split("Plan mode is off:").length - 1, 1);
		assert.ok(!handoff.includes("Plan the migration"));
	} finally {
		await driver.close();
	}
});

test.skipIf(process.platform === "win32")("Pi mode preserves multibyte history and live input, rebuilding on compaction and on mode changes", async () => {
	let mode: "pi" | "native" = "pi";
	const h = harness(() => mode);
	try {
		const history = `HEAD-${"文".repeat(300_000)}-MIDDLE-${"界".repeat(300_000)}-TAIL`;
		const live = `start-${"🌍".repeat(60_000)}-end`;
		const head = [system(), user(history), user(live)];
		const first = await h.turn(head);
		assert.equal(first.reason, "stop");
		assert.equal(h.persisted[0].contextMode, "pi");
		await h.turn([...head, first.message, user("continue")]);
		const compacted = [system(), user("summary only"), user("after compaction")];
		const next = await h.turn(compacted);
		mode = "native";
		await h.turn([...compacted, next.message, user("native turn")]);
		const prompts = h.prompts();
		assert.equal(prompts.length, 4);
		assert.ok(prompts[0].text.includes(history) && prompts[0].text.endsWith(live));
		assert.equal(prompts[1].sessionId, prompts[0].sessionId);
		assert.ok(prompts[1].text === "continue");
		assert.notEqual(prompts[2].sessionId, prompts[0].sessionId);
		assert.ok(prompts[2].text.includes("summary only") && !prompts[2].text.includes("HEAD-"));
		assert.ok(prompts[3].text.includes("summary only") && prompts[3].text.endsWith("native turn"));
		assert.equal(h.persisted.at(-1)?.contextMode, "native");
	} finally {
		await h.driver.close();
		fs.rmSync(path.dirname(h.dbDir), { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")("Pi mode blocks incomplete replay only when needed, before any more prompts", async () => {
	const h = harness(() => "pi");
	try {
		const big = user("a".repeat(1_150_000));
		const one = await h.turn([system(), big]);
		const two = await h.turn([system(), big, one.message, big]);
		assert.equal(two.reason, "stop");
		const history = [system(), big, one.message, big, two.message, user("continue")];
		const checkpoint = h.sessions.warm!;
		assert.equal((await h.turn(history)).reason, "stop");
		assert.equal(h.prompts().length, 3);
		for (const warm of [checkpoint, undefined]) {
			h.sessions.warm = warm;
			const blocked = await h.turn(history);
			assert.equal(blocked.reason, "error");
			assert.match(blocked.message.errorMessage ?? "", /replay limit/);
			assert.equal(h.prompts().length, 3);
		}
	} finally {
		await h.driver.close();
		fs.rmSync(path.dirname(h.dbDir), { recursive: true, force: true });
	}
});
