import assert from "node:assert/strict";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { test, vi } from "vitest";
import { bridgeInputSchema, type BridgeToolInfo } from "../src/bridge-catalog.js";
import { canonicalSchemaHash, type FrozenToolSummary } from "../src/broker/protocol.js";
import type { DriverActivity, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.js";
import { toPiModel } from "../src/models.js";
import { createStreamSimple, ToolRoundTrips, type AcpSessions } from "../src/provider.js";
import {
	classifySessionTools,
	extraToolsBlock,
	toolPolicyPrompt,
	type ExtraToolSpec,
} from "../src/tool-policy.js";
import {
	DELTA_PROMPT,
	freshInput,
	planTurn,
	toolsSignature,
	toolsUpdate,
	warmAfterTurn,
} from "../src/transcript.js";
import { TEST_MODELS } from "./helpers/model-fixtures.js";

function frozenEntry(name: string, parameters?: object): FrozenToolSummary {
	return { name, schemaHash: canonicalSchemaHash(bridgeInputSchema(parameters)) };
}

function tool(name: string) {
	return { name, description: name, parameters: { type: "object", properties: {} } };
}

function ctx(messages: Message[]): TranscriptContext {
	return { messages } as unknown as TranscriptContext;
}

function system(content = "Test system", tools: string[] = ["read", "bash"]): Message {
	return { role: "system", content, toolsAdded: tools.map(tool), timestamp: 1 } as unknown as Message;
}

function toolsAdded(names: string[]): Message {
	return { role: "system", content: "", toolsAdded: names.map(tool), timestamp: 2 } as unknown as Message;
}

function user(content: string): Message {
	return { role: "user", content, timestamp: 1 };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "antigravity-acp",
		provider: "antigravity",
		model: "gemini-3-flash",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 2,
	};
}

class FakeHandle implements TurnHandle {
	id = "turn-1";
	outcome: Promise<TurnOutcome>;
	sessionId: string | undefined;
	#activities: DriverActivity[] = [];
	#wake: Array<() => void> = [];
	#closed = false;
	#resolve!: (outcome: TurnOutcome) => void;

	constructor() {
		this.outcome = new Promise((resolve) => {
			this.#resolve = resolve;
		});
	}

	async next(): Promise<DriverActivity | null> {
		if (this.#activities.length > 0) return this.#activities.shift()!;
		if (this.#closed) return null;
		await new Promise<void>((resolve) => this.#wake.push(resolve));
		return this.next();
	}

	pushExternal(activity: DriverActivity): void {
		this.#activities.push(activity.type === "bridge_call" ? { ...activity, sessionId: this.sessionId } : activity);
		this.#wake.shift()?.();
	}

	complete(outcome: TurnOutcome = { status: "OK", response: "", aborted: false }): void {
		this.#closed = true;
		this.#resolve(outcome);
		for (const wake of this.#wake.splice(0)) wake();
	}
}

/** Driver without `outdated`: mirrors BrokerClientDriver where dynamic tool
 *  changes never trigger a process respawn. */
class BrokerLikeDriver implements TurnDriver {
	activeHandle: TurnHandle | null = null;
	onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
	requests: DriverTurnRequest[] = [];
	cancels: string[] = [];
	reentries = 0;

	async run(request: DriverTurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		const handle = new FakeHandle();
		this.activeHandle = handle;
		handle.sessionId = request.conversationId ?? `acp-broker-${this.requests.length}`;
		return handle;
	}

	reentry(): TurnHandle | null {
		this.reentries++;
		return this.activeHandle;
	}

	kickIdle(): void {}

	async cancelActive(reason: string): Promise<void> {
		const active = this.activeHandle;
		if (!(active instanceof FakeHandle)) return;
		this.cancels.push(reason);
		const outcome = { status: "OK", response: "", aborted: true } as const;
		active.complete(outcome);
		this.onTurnEnd?.(outcome);
	}

	async close(): Promise<void> {
		this.activeHandle = null;
	}
}

async function collect(stream: ReturnType<typeof createAssistantMessageEventStream>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

// ---------------------------------------------------------------------------
// 1. classifySessionTools
// ---------------------------------------------------------------------------

test("classifySessionTools splits exact matches to direct, missing and schema-mismatched tools to extra, deduplicates, and excludes UNBRIDGED_TOOLS", () => {
	const readSchema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
	const readSchemaReordered = { required: ["path"], properties: { path: { type: "string" } }, type: "object" };
	const heraldParentSchema = { type: "object", properties: { action: { type: "string", enum: ["spawn", "status"] } }, required: ["action"] };
	const heraldWorkerSchema = { type: "object", properties: { action: { type: "string", enum: ["spawn", "status", "abort"] }, task: { type: "string" } }, required: ["action", "task"] };
	const webSearchSchema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
	const heraldReportSchema = { type: "object", properties: { outcome: { type: "string" }, summary: { type: "string" } }, required: ["outcome", "summary"] };

	const frozen: FrozenToolSummary[] = [
		frozenEntry("read", readSchema),
		frozenEntry("herald", heraldParentSchema),
	];

	const active: BridgeToolInfo[] = [
		{ name: "read", description: "Read a file", parameters: readSchemaReordered },
		{ name: "read", description: "Duplicate read", parameters: { type: "object", properties: { changed: { type: "boolean" } } } },
		{ name: "herald", description: "Delegate with extended schema", parameters: heraldWorkerSchema },
		{ name: "herald_report", description: "Submit final worker report", parameters: heraldReportSchema },
		{ name: "web_search", description: "Search the web", parameters: webSearchSchema },
		{ name: "bridge_poll_result", description: "Internal poll helper" },
		{ name: "antigravity", description: "Recursive agy tool" },
		{ name: "AskAntigravity", description: "Recursive agy tool" },
	];

	const split = classifySessionTools(active, frozen);

	assert.deepEqual(split.direct, ["read"]);
	assert.deepEqual(
		split.extra.map((t) => t.name),
		["herald", "herald_report", "web_search"],
	);
	assert.equal(split.extra[0]?.description, "Delegate with extended schema");
	assert.deepEqual(split.extra[0]?.inputSchema, bridgeInputSchema(heraldWorkerSchema));
	assert.equal(split.extra[1]?.description, "Submit final worker report");
	assert.deepEqual(split.extra[1]?.inputSchema, bridgeInputSchema(heraldReportSchema));
	assert.deepEqual(split.extra[2]?.inputSchema, bridgeInputSchema(webSearchSchema));
});

// ---------------------------------------------------------------------------
// 2. extraToolsBlock & toolPolicyPrompt
// ---------------------------------------------------------------------------

test("extraToolsBlock renders compact deterministic instructions and returns empty string when empty", () => {
	assert.equal(extraToolsBlock([]), "");

	const extras: ExtraToolSpec[] = [
		{
			name: "herald_report",
			description: "  Submit final\n  worker   report.  ",
			inputSchema: { type: "object", properties: { outcome: { type: "string" } }, required: ["outcome"] },
		},
		{
			name: "web_search",
			inputSchema: { type: "object", properties: { query: { type: "string" } } },
		},
	];

	const block = extraToolsBlock(extras);
	assert.equal(block, extraToolsBlock(extras), "rendering must be deterministic");
	assert.ok(block.startsWith("<pi-extra-tools>\n"));
	assert.ok(block.endsWith("\n</pi-extra-tools>"));
	assert.match(block, /mcp_pi-bridge_pi_call_tool\(\{ name, arguments \}\)/);
	assert.ok(block.includes("- herald_report: Submit final worker report. | parameters: {\"type\":\"object\",\"properties\":{\"outcome\":{\"type\":\"string\"}},\"required\":[\"outcome\"]}"));
	assert.ok(block.includes("- web_search | parameters: {\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\"}}}"));
});

test("toolPolicyPrompt includes extraToolsBlock when non-empty and stays byte-identical when empty or omitted", () => {
	for (const profile of [false, true]) {
		const base = toolPolicyPrompt(["read", "bash"], { profile, helpers: ["parallel", "bridge_poll_result"], instructions: "Stay concise." });
		const withEmpty = toolPolicyPrompt(["read", "bash"], { profile, helpers: ["parallel", "bridge_poll_result"], instructions: "Stay concise.", extraTools: [] });
		assert.equal(withEmpty, base);

		const emptyBase = toolPolicyPrompt([], { profile });
		const emptyWithEmpty = toolPolicyPrompt([], { profile, extraTools: [] });
		assert.equal(emptyWithEmpty, emptyBase);
	}

	const extra: ExtraToolSpec[] = [
		{
			name: "web_search",
			description: "Search the web",
			inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		},
	];
	const withExtra = toolPolicyPrompt(["read", "bash"], {
		profile: true,
		helpers: ["parallel", "pi_call_tool", "bridge_poll_result"],
		instructions: "Follow rules.",
		extraTools: extra,
	});
	assert.ok(withExtra);
	assert.ok(withExtra.includes(extraToolsBlock(extra)));
	assert.ok(withExtra.indexOf("<pi-extra-tools>") < withExtra.indexOf("<user-instructions>"), "user instructions stay last");
});

// ---------------------------------------------------------------------------
// 3. freshInput, toolsUpdate, planTurn, toolsSignature
// ---------------------------------------------------------------------------

test("freshInput, toolsUpdate, and planTurn carry extraToolsText and detect schema-only extra-tool changes", () => {
	const webSearchExtra = extraToolsBlock([
		{ name: "web_search", description: "Search web", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
	]);
	const heraldV1Extra = extraToolsBlock([
		{ name: "herald", description: "Herald v1", inputSchema: { type: "object", properties: { task: { type: "string" } } } },
	]);
	const heraldV2Extra = extraToolsBlock([
		{ name: "herald", description: "Herald v2", inputSchema: { type: "object", properties: { task: { type: "string" }, budget: { type: "number" } } } },
	]);

	// toolsUpdate backward-compatible when omitted/empty, appends <pi-extra-tools> when present
	assert.equal(
		toolsUpdate("bash,read"),
		"<pi-tools-update>\nThe active pi tools are now: bash, read. Call only these pi tools.\n</pi-tools-update>",
	);
	assert.equal(toolsUpdate("bash,read", ""), toolsUpdate("bash,read"));
	assert.equal(
		toolsUpdate("bash,read,web_search", webSearchExtra),
		`<pi-tools-update>\nThe active pi tools are now: bash, read, web_search. Call only these pi tools.\n${webSearchExtra}\n</pi-tools-update>`,
	);

	// freshInput with system message nests <pi-extra-tools> inside <pi-tools>
	const freshWithSys = freshInput(ctx([system("Sys", ["read", "web_search"]), user("hi")]), undefined, webSearchExtra);
	assert.ok(
		freshWithSys.prompt.includes(
			`<pi-tools>\nThe active pi tools are: read, web_search. Call only these pi tools.\n${webSearchExtra}\n</pi-tools>`,
		),
	);

	// freshInput without system message includes <pi-extra-tools> as its own block
	const freshNoSys = freshInput(ctx([user("hi")]), undefined, webSearchExtra);
	assert.equal(freshNoSys.prompt, `${webSearchExtra}\n\nhi`);

	// freshInput without extraToolsText stays unchanged
	assert.equal(freshInput(ctx([user("hi")])).prompt, "hi");

	// planTurn warm delta: unchanged tools & unchanged extraToolsText => plain user turn (no <pi-tools-update>)
	const turn1 = [system("Sys", ["read", "herald"]), user("step 1")];
	const warm1 = warmAfterTurn(ctx(turn1), assistant("done 1"), "s1", "/w", heraldV1Extra);
	assert.equal(warm1.tools, toolsSignature(ctx(turn1), heraldV1Extra));

	const samePlan = planTurn(ctx([...turn1, assistant("done 1"), user("step 2")]), "/w", warm1, undefined, heraldV1Extra);
	assert.equal(samePlan.kind, "warm");
	if (samePlan.kind !== "warm") return;
	assert.equal(samePlan.input.prompt, "step 2");
	assert.equal(samePlan.input.contextBlock, undefined);
	assert.ok(samePlan.fallback.prompt.includes(heraldV1Extra), "warm fallback preserves <pi-extra-tools>");

	// planTurn warm delta: same active tool names, but extraToolsText schema changed => emits <pi-tools-update> with new <pi-extra-tools>
	const schemaChangedPlan = planTurn(
		ctx([...turn1, assistant("done 1"), user("step 2")]),
		"/w",
		warm1,
		undefined,
		heraldV2Extra,
	);
	assert.equal(schemaChangedPlan.kind, "warm");
	if (schemaChangedPlan.kind !== "warm") return;
	assert.equal(schemaChangedPlan.input.prompt, DELTA_PROMPT);
	assert.ok(schemaChangedPlan.input.contextBlock);
	assert.ok(schemaChangedPlan.input.contextBlock.text.includes("<pi-tools-update>"));
	assert.ok(schemaChangedPlan.input.contextBlock.text.includes("The active pi tools are now: herald, read. Call only these pi tools."));
	assert.ok(schemaChangedPlan.input.contextBlock.text.includes(heraldV2Extra));
	assert.ok(!schemaChangedPlan.input.contextBlock.text.includes("|extra:"), "internal signature suffix must never leak into tool list");

	// toolsSignature stays exact-compatible with toolsKey when extraToolsText is empty/omitted
	assert.equal(toolsSignature(ctx(turn1)), "herald,read");
	assert.equal(toolsSignature(ctx(turn1), ""), "herald,read");
});

// ---------------------------------------------------------------------------
// 4. createStreamSimple with extraToolsPrompt, piSessionId, and no outdated()
// ---------------------------------------------------------------------------

test("createStreamSimple forwards piSessionId and delivers mid-turn <pi-tools-update> + <pi-extra-tools> without cancelling/respawning", async () => {
	const driver = new BrokerLikeDriver();
	const roundTrips = new ToolRoundTrips(driver);
	const sessions: AcpSessions = {};
	const model = toPiModel(TEST_MODELS[0]);

	const webSearchExtra = extraToolsBlock([
		{
			name: "web_search",
			description: "Search the web",
			inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		},
	]);

	let dynamicExtra: string | undefined;
	const streamSimple = createStreamSimple({
		entries: [...TEST_MODELS],
		driver,
		roundTrips,
		sessions,
		piSessionId: () => "pi-session-42",
		extraToolsPrompt: () => dynamicExtra,
	});

	// Turn 1: starts with [read, web_enable], no extra tools yet
	const turn1Messages: Message[] = [system("Test system", ["read", "web_enable"]), user("search for news")];
	const stream1 = collect(streamSimple(model, ctx(turn1Messages), { cwd: "/w" } as never));

	await vi.waitFor(() => assert.ok(driver.activeHandle));
	assert.equal(driver.requests.length, 1);
	assert.equal(driver.requests[0]?.piSessionId, "pi-session-42");

	// Model invokes web_enable through MCP bridge, parking the turn
	const ac1 = new AbortController();
	const mcpCall1 = roundTrips.onToolCall("call-1", "web_enable", {}, ac1.signal);
	const events1 = await stream1;
	const done1 = events1.at(-1);
	assert.equal(done1?.type, "done");
	if (done1?.type !== "done") return;
	assert.equal(done1.message.stopReason, "toolUse");
	assert.equal(sessions.warm?.tools, "read,web_enable");

	// Pi runs web_enable, which dynamically activates web_search (not in frozen catalog)
	dynamicExtra = webSearchExtra;
	const toolResult1: Message = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "web_enable",
		content: [{ type: "text", text: "web_search enabled" }],
		isError: false,
		timestamp: 3,
	};
	const turn2Messages: Message[] = [...turn1Messages, done1.message, toolResult1, toolsAdded(["web_search"])];

	const stream2 = collect(streamSimple(model, ctx(turn2Messages), { cwd: "/w" } as never));

	// Verify tool result resolves with <pi-tools-update> + <pi-extra-tools> preface,
	// and the parked turn is reentered with ZERO cancels or respawns!
	const mcpResult1 = await mcpCall1;
	assert.equal(driver.cancels.length, 0, "must not cancel parked turn on dynamic tool activation");
	assert.equal(driver.requests.length, 1, "must not respawn or start a new driver turn");
	assert.equal(driver.reentries, 1, "must reenter the live parked turn");
	const resultText1 = mcpResult1.content[0]?.type === "text" ? mcpResult1.content[0].text : "";
	assert.ok(resultText1.includes("<pi-tools-update>"));
	assert.ok(resultText1.includes("The active pi tools are now: read, web_enable, web_search. Call only these pi tools."));
	assert.ok(resultText1.includes(webSearchExtra));
	assert.ok(resultText1.includes("web_search enabled"));

	// Now model makes a second tool call (via unpacked web_search) without further tool changes
	const ac2 = new AbortController();
	const mcpCall2 = roundTrips.onToolCall("call-2", "web_search", { query: "pi" }, ac2.signal);
	const events2 = await stream2;
	const done2 = events2.at(-1);
	assert.equal(done2?.type, "done");
	if (done2?.type !== "done") return;
	assert.equal(done2.message.stopReason, "toolUse");

	const toolResult2: Message = {
		role: "toolResult",
		toolCallId: "call-2",
		toolName: "web_search",
		content: [{ type: "text", text: "search result" }],
		isError: false,
		timestamp: 4,
	};
	const turn3Messages: Message[] = [...turn2Messages, done2.message, toolResult2];
	const stream3 = collect(streamSimple(model, ctx(turn3Messages), { cwd: "/w" } as never));

	const mcpResult2 = await mcpCall2;
	const resultText2 = mcpResult2.content[0]?.type === "text" ? mcpResult2.content[0].text : "";
	assert.ok(!resultText2.includes("<pi-tools-update>"), "unchanged tools must not re-emit <pi-tools-update>");
	assert.equal(resultText2, "search result");

	// Finish the parked turn
	const handle = driver.activeHandle as FakeHandle;
	handle.pushExternal({ type: "text", delta: "All done" });
	handle.complete({ status: "OK", response: "All done", aborted: false, conversationId: handle.sessionId });
	const events3 = await stream3;
	const done3 = events3.at(-1);
	assert.equal(done3?.type, "done");
	assert.equal(driver.cancels.length, 0);
	assert.equal(driver.requests.length, 1);
	assert.equal(driver.reentries, 2);
	assert.equal(sessions.warm?.tools, toolsSignature(ctx(turn3Messages), webSearchExtra));
});

test("createStreamSimple omits piSessionId from DriverTurnRequest when deps.piSessionId is absent or returns undefined", async () => {
	for (const piSessionId of [undefined, () => undefined]) {
		const driver = new BrokerLikeDriver();
		const streamSimple = createStreamSimple({
			entries: [...TEST_MODELS],
			driver,
			roundTrips: new ToolRoundTrips(driver),
			piSessionId,
		});
		const collecting = collect(streamSimple(toPiModel(TEST_MODELS[0]), ctx([system(), user("hi")])));
		await vi.waitFor(() => assert.ok(driver.activeHandle));
		assert.equal("piSessionId" in driver.requests[0]!, false);
		(driver.activeHandle as FakeHandle).complete();
		await collecting;
	}
});
