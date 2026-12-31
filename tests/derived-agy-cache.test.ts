import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";

const agentDir = await vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	return mkdtempSync(join(tmpdir(), "realagy-cache-home-"));
});
vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => agentDir }));
afterAll(() => fs.rmSync(agentDir, { recursive: true, force: true }));

const patches = vi.hoisted(() => ({
	fail: false, invalidBinary: false, invalidImage: false, format: "elf", output: vi.fn(), context: vi.fn(),
	verifyPublisher: vi.fn(), sign: vi.fn(), budget: vi.fn(),
}));
vi.mock("../src/acp/binary-image.js", () => ({
	inspectExecutableHeader: () => {
		if (patches.invalidBinary) throw new Error("Unsupported agy binary: expected ELF, PE32+, or 64-bit Mach-O.");
		return { format: patches.format, arch: "x64" };
	},
	inspectExecutable: () => {
		if (patches.invalidBinary || patches.invalidImage) throw new Error("Unsupported agy binary: expected ELF, PE32+, or 64-bit Mach-O.");
		return { format: patches.format, arch: "x64", executable: [] };
	},
	verifyMacAgyPublisher: patches.verifyPublisher,
	signMacOSBinary: patches.sign,
}));
vi.mock("../src/acp/customization-budget-patch.js", () => ({ patchAgyCustomizationBudget: patches.budget.mockImplementation((source: Buffer) => ({
	data: Buffer.concat([source, Buffer.from("+budget")]), offset: 0, layout: "legacy",
})) }));
vi.mock("../src/acp/context-unlock.js", () => ({ patchAgyContextUnlock: (source: Buffer) => {
	patches.context(); return { data: Buffer.concat([source, Buffer.from("+context")]), gates: [] };
} }));
vi.mock("../src/acp/output-patch.js", () => ({ patchAgyMcpOutput: (source: Buffer, unlocked: boolean) => {
	patches.output(unlocked);
	if (patches.fail) throw new Error("unrecognized MCP serializer");
	return { data: Buffer.concat([source, Buffer.from("+complete-mcp")]), offset: 1, target: 2, serialization: [] };
} }));
import { AcpAuthError } from "../src/acp/connection.js";
import { AGY_PATCH_REVISION, AgyInitializeError, deriveAgy, startVerifiedAgy } from "../src/acp/derived-agy.js";
import { withPatchCheck } from "../src/acp/patch-check.js";

const dirs: string[] = [];
const hash = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");
function fixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-cache-revision-")); dirs.push(dir);
	const source = path.join(dir, "source-agy"), cacheDir = path.join(dir, "cache");
	const data = Buffer.from("synthetic agy source"); fs.writeFileSync(source, data);
	return { source, cacheDir, data };
}
afterEach(() => {
	patches.fail = false;
	patches.invalidBinary = false;
	patches.invalidImage = false;
	patches.format = "elf";
	vi.restoreAllMocks();
	vi.clearAllMocks();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("default cache preserves a pending launch across version and option switches", async () => {
	const a = fixture(), b = fixture();
	fs.writeFileSync(b.source, "second installation");
	const options = { fullMcpOutput: true, contextUnlock: true };
	const first = await deriveAgy(a.source, options);
	const expected = fs.readFileSync(first);
	const second = await deriveAgy(b.source, options);
	assert.deepEqual(fs.readFileSync(first), expected, "the first parent still needs its launch path");
	const alternate = await deriveAgy(a.source, { ...options, contextUnlock: false });
	assert.equal(new Set([first, second, alternate]).size, 3);
	assert.equal(await deriveAgy(a.source, options), first);
	assert.equal(patches.output.mock.calls.length, 3, "switching back must be a cache hit");
	for (const file of [first, second, alternate]) {
		assert.equal(fs.readFileSync(`${file}.sha256`, "utf8").trim(), hash(fs.readFileSync(file)));
	}
	assert.deepEqual(fs.readFileSync(a.source), a.data);
	assert.equal(fs.readFileSync(b.source, "utf8"), "second installation");
});

test("concurrent default-cache preparation leaves both launch paths usable", async () => {
	const a = fixture(), b = fixture();
	fs.writeFileSync(b.source, "concurrent installation");
	const [first, second] = await Promise.all([a, b].map(f => deriveAgy(f.source, { fullMcpOutput: true })));
	assert.equal(fs.readFileSync(first, "utf8"), "synthetic agy source+budget+complete-mcp");
	assert.equal(fs.readFileSync(second, "utf8"), "concurrent installation+budget+complete-mcp");
});

test("cache pruning does not claim unrelated agy-prefixed files", async () => {
	const f = fixture();
	fs.mkdirSync(f.cacheDir);
	const unrelated = path.join(f.cacheDir, "agy-1.5.23");
	fs.writeFileSync(unrelated, "not a derivative");
	await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true });
	assert.equal(fs.readFileSync(unrelated, "utf8"), "not a derivative");
});

test("a source replaced between hashing and the cold read cannot poison the original cache key", async () => {
	const f = fixture();
	const read = fs.promises.readFile;
	const swap = vi.spyOn(fs.promises, "readFile").mockImplementation(async (file, ...args) => {
		if (file === f.source) fs.writeFileSync(f.source, "replacement version");
		return read(file, ...args);
	});
	const options = { fullMcpOutput: true, cacheDir: f.cacheDir };
	await assert.rejects(deriveAgy(f.source, options), /source agy changed/i);
	assert.equal(fs.existsSync(f.cacheDir), false);
	swap.mockRestore();
	fs.writeFileSync(f.source, f.data);
	const recovered = await deriveAgy(f.source, options);
	assert.equal(fs.readFileSync(recovered, "utf8"), "synthetic agy source+budget+complete-mcp");
});

test("an unpinned applyTruncation build must pass publisher verification before it can populate the cache", async () => {
	const f = fixture();
	const options = { cacheDir: f.cacheDir, fullMcpOutput: false, contextUnlock: false };
	const budget = { data: Buffer.from("private derivative"), offset: 0, layout: "applyTruncation" };
	patches.budget.mockReturnValueOnce(budget);
	patches.verifyPublisher.mockRejectedValueOnce(new Error("unverified publisher"));
	await assert.rejects(deriveAgy(f.source, options), /unverified publisher/);
	assert.deepEqual(patches.verifyPublisher.mock.calls[0], [f.data]);
	assert.equal(fs.existsSync(f.cacheDir), false);

	patches.budget.mockReturnValueOnce(budget);
	patches.verifyPublisher.mockResolvedValueOnce(undefined);
	const log = vi.fn();
	const output = await deriveAgy(f.source, { ...options, log });
	assert.equal(log.mock.calls[0][1].sourceVerification, "codesign");
	assert.deepEqual(fs.readFileSync(output), budget.data);
	assert.deepEqual(fs.readFileSync(f.source), f.data);
	assert.equal(await deriveAgy(f.source, options), output);
	assert.equal(patches.verifyPublisher.mock.calls.length, 2);
});

test("verified legacy caches are not reused after the MCP patch revision", async () => {
	const f = fixture(); fs.mkdirSync(f.cacheDir);
	const old = path.join(f.cacheDir, `agy-${hash(f.data)}-v2-context-unlock+full-mcp-output`);
	const obsolete = Buffer.from("validly hashed but obsolete decorator-only derivative");
	fs.writeFileSync(old, obsolete); fs.writeFileSync(`${old}.sha256`, hash(obsolete));
	const output = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: true });
	assert.notEqual(output, old);
	assert.ok(path.basename(output).includes(`-${AGY_PATCH_REVISION}-`));
	assert.equal(fs.readFileSync(output, "utf8"), "synthetic agy source+budget+context+complete-mcp");
	assert.equal(patches.output.mock.calls[0]?.[0], true);
	assert.equal(fs.existsSync(old), false);
	assert.deepEqual(fs.readFileSync(f.source), f.data);
	await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: true });
	assert.equal(patches.output.mock.calls.length, 1, "current verified revision still uses its cache");
	fs.writeFileSync(output, "corrupted derivative");
	await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: true });
	assert.equal(patches.output.mock.calls.length, 2, "corrupt current caches are rebuilt");
});

test("MCP output and USER_INPUT context unlocking remain independent", async () => {
	const f = fixture();
	const outputOnly = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: false });
	assert.equal(patches.context.mock.calls.length, 0);
	assert.equal(patches.output.mock.calls[0]?.[0], false);
	assert.equal(fs.readFileSync(outputOnly, "utf8"), "synthetic agy source+budget+complete-mcp");
	const contextOnly = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: false, contextUnlock: true });
	assert.notEqual(outputOnly, contextOnly);
	assert.equal(patches.output.mock.calls.length, 1);
	assert.equal(fs.readFileSync(contextOnly, "utf8"), "synthetic agy source+budget+context");
	const budgetOnly = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: false, contextUnlock: false });
	assert.notEqual(budgetOnly, f.source);
	assert.equal(fs.readFileSync(budgetOnly, "utf8"), "synthetic agy source+budget");
	assert.deepEqual(fs.readFileSync(f.source), f.data);
});

test("unrecognized serialization layouts never publish a partial derivative", async () => {
	const f = fixture(); patches.fail = true;
	await assert.rejects(deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: true }), /unrecognized MCP serializer/);
	assert.equal(fs.existsSync(f.cacheDir), false);
	assert.deepEqual(fs.readFileSync(f.source), f.data);
});

test("warm cache hit hashes source via streaming without calling fs.promises.readFile on sourcePath", async () => {
	const f = fixture();
	const output = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: false });
	assert.equal(patches.output.mock.calls.length, 1);

	const readFileSpy = vi.spyOn(fs.promises, "readFile");
	const warm = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: false });
	assert.equal(warm, output);
	assert.equal(patches.output.mock.calls.length, 1);
	const readPaths = readFileSpy.mock.calls.map((call) => String(call[0]));
	assert.deepEqual(readPaths, [`${output}.sha256`]);
	assert.equal(readPaths.includes(f.source), false);
	readFileSpy.mockRestore();

	// Missing .sha256 invalidates the cache and rebuilds.
	fs.unlinkSync(`${output}.sha256`);
	const rebuiltMissingHash = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: false });
	assert.equal(rebuiltMissingHash, output);
	assert.equal(patches.output.mock.calls.length, 2);

	// Changing the source binary invalidates the cache and derives a new output.
	fs.writeFileSync(f.source, Buffer.from("updated synthetic agy source"));
	const rebuiltSourceChanged = await deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: false });
	assert.notEqual(rebuiltSourceChanged, output);
	assert.equal(patches.output.mock.calls.length, 3);
	assert.equal(fs.existsSync(output), false);
});

test("invalid binaries fail header inspection without reading full source or creating cache", async () => {
	const f = fixture();
	patches.invalidBinary = true;
	const readFileSpy = vi.spyOn(fs.promises, "readFile");
	await assert.rejects(
		deriveAgy(f.source, { cacheDir: f.cacheDir, fullMcpOutput: true, contextUnlock: false }),
		/Unsupported agy binary/,
	);
	assert.equal(readFileSpy.mock.calls.length, 0);
	assert.equal(fs.existsSync(f.cacheDir), false);
});

const live = async (bin: string) => ({ bin, alive: true, serverVersion: "1.6.5" });

function reports(log: ReturnType<typeof vi.fn>) {
	return log.mock.calls.filter(([event]) => event === "agy-patch-report").map(([, detail]) => detail);
}

test("only verified startup reports a candidate, distinguishing fresh checks from cache hits", async () => {
	const { source, cacheDir, data } = fixture();
	const options = { installation: source, cacheDir, fullMcpOutput: false, contextUnlock: true, log: vi.fn() };
	await deriveAgy(source, options);
	assert.deepEqual(reports(options.log), []);
	await startVerifiedAgy(source, options, live);
	await startVerifiedAgy(source, options, live);
	assert.deepEqual(reports(options.log), ["verified", "cached"].map(status => ({
		...(status === "cached" && { installedVersion: "1.6.5" }),
		sourceSha256: hash(data), modules: {
			"customization-budget": status, "context-unlock": status,
			"output-decorator": "disabled", "mcp-serialization": "disabled",
		},
	})));
	assert.equal(patches.budget.mock.calls.length, 2);
	assert.equal(patches.context.mock.calls.length, 2);
	assert.equal(patches.output.mock.calls.length, 0);
});

test("invalid executable image does not claim to have checked an enabled patch", async () => {
	const { source, cacheDir, data } = fixture();
	const options = { installation: source, cacheDir, fullMcpOutput: false, contextUnlock: true, log: vi.fn() };
	patches.invalidImage = true;
	await assert.rejects(startVerifiedAgy(source, options, live), /Unsupported agy binary/);
	assert.deepEqual(reports(options.log), [{
		sourceSha256: hash(data), failedStep: "executable image", modules: {
			"customization-budget": "not-checked", "context-unlock": "not-checked",
			"output-decorator": "disabled", "mcp-serialization": "disabled",
		},
	}]);
});

test("layout errors without a fallback report only reached checks and preserve the original error", async () => {
	const { source, cacheDir, data } = fixture();
	const options = { installation: source, cacheDir, fullMcpOutput: true, contextUnlock: true, log: vi.fn() };
	const start = vi.fn(live);
	for (const [mock, failedStep, failedCheck, budget, context, decorator] of [
		[patches.budget, "customization-budget", "applyTruncation", "failed", "not-checked", "not-checked"],
		[patches.context, "context-unlock", "checkpoint-limit", "verified", "failed", "not-checked"],
		[patches.output, "full-mcp-output", "output-decorator", "verified", "verified", "failed"],
	] as const) {
		options.log.mockClear();
		const cause = new Error(`private stderr: ${source}`);
		mock.mockImplementationOnce(() => withPatchCheck(failedCheck, () => { throw cause; }));
		await assert.rejects(startVerifiedAgy(source, options, start), e => e === cause);
		assert.deepEqual(reports(options.log), [{
			sourceSha256: hash(data), failedStep, failedCheck, modules: {
				"customization-budget": budget, "context-unlock": context,
				"output-decorator": decorator, "mcp-serialization": "not-checked",
			},
		}]);
	}
	assert.equal(start.mock.calls.length, 0);
});

async function installed() {
	const f = fixture();
	const options = { installation: `${f.source}-wrapper`, cacheDir: f.cacheDir, fullMcpOutput: true, log: vi.fn() };
	const { bin } = await startVerifiedAgy(f.source, options, live);
	const record = path.join(path.dirname(bin), "stable.json");
	return { ...f, options, bin, record };
}

test.each(["mcp-legacy", "mcp-serializer", "mcp-serialization"] as const)("%s failure confirms the decorator and adds only the check ID to the fallback reason", async (check) => {
	const { source, options, bin } = await installed();
	const upgrade = Buffer.from("upgrade");
	fs.writeFileSync(source, upgrade);
	options.log.mockClear();
	patches.output.mockImplementationOnce(() => withPatchCheck(check, () => {
		throw new Error(`private stderr: ${source}`);
	}));
	assert.equal((await startVerifiedAgy(source, options, live)).bin, bin);
	assert.deepEqual(reports(options.log), [{
		sourceSha256: hash(upgrade), failedStep: "full-mcp-output", failedCheck: check, modules: {
			"customization-budget": "verified", "context-unlock": "disabled",
			"output-decorator": "verified", "mcp-serialization": "failed",
		},
	}]);
	assert.equal(options.log.mock.calls.at(-1)?.[1].reason, `Unsupported full-mcp-output layout (${check})`);
	const logged = JSON.stringify(options.log.mock.calls);
	for (const text of ["private stderr", source, options.installation, options.cacheDir]) assert(!logged.includes(text));
});

test("a wrapper upgrade with an incompatible layout starts the last initialized binary, without a probe", async () => {
	const { source, data, options, bin, record } = await installed();
	const saved = fs.readFileSync(record, "utf8");
	const meta = JSON.parse(saved);
	assert.equal(meta.sourceSha256, hash(data));
	assert.equal(meta.outputSha256, hash(fs.readFileSync(bin)));
	assert.equal(meta.version, "1.6.5");
	if (process.platform !== "win32") assert.equal(fs.statSync(record).mode & 0o777, 0o600);
	assert.equal(options.log.mock.calls.at(-1)?.[0], "agy-promoted");
	fs.unlinkSync(source);
	const next = `${source}-1.6.6`, upgrade = Buffer.from("new native binary");
	fs.writeFileSync(next, upgrade);
	patches.fail = true;
	const start = vi.fn(live);
	const result = await startVerifiedAgy(next, options, start);
	assert.equal(result.bin, bin);
	assert.deepEqual(start.mock.calls, [[bin]]);
	assert.equal(fs.readFileSync(record, "utf8"), saved);
	assert.deepEqual(reports(options.log).at(-1), {
		sourceSha256: hash(upgrade), failedStep: "full-mcp-output", modules: {
			"customization-budget": "verified", "context-unlock": "disabled",
			"output-decorator": "not-checked", "mcp-serialization": "not-checked",
		},
	});
	assert.deepEqual(options.log.mock.calls.at(-1), ["agy-fallback", {
		stage: "patch", reason: "Unsupported full-mcp-output layout", version: "1.6.5",
		sourceSha256: hash(upgrade), stableSourceSha256: hash(data),
	}]);
});

test("identifies the active build after cold and warm starts, without a separate probe", async () => {
	const { source, data, cacheDir } = fixture();
	const options = { installation: source, cacheDir, fullMcpOutput: true, log: vi.fn() };
	const start = vi.fn(live);
	await startVerifiedAgy(source, options, start);
	await startVerifiedAgy(source, options, start);
	assert.equal(start.mock.calls.length, 2);
	const ready = options.log.mock.calls.filter(([event]) => event === "agy-started");
	assert.deepEqual(ready, Array(2).fill(["agy-started", { sourceSha256: hash(data), version: "1.6.5" }]));
	await startVerifiedAgy(source, options, async bin => ({ bin, alive: true, serverVersion: "unsafe\nversion" }));
	assert(!JSON.stringify(options.log.mock.calls).includes("unsafe"));
});

test("a sign-in error from the fallback is not mistaken for a second layout failure", async () => {
	const { source, options } = await installed();
	fs.writeFileSync(source, "upgrade");
	patches.fail = true;
	const auth = new AcpAuthError("private auth response");
	await assert.rejects(startVerifiedAgy(source, options, async () => { throw auth; }), e => e === auth);
	const [event, detail] = options.log.mock.calls.at(-1)!;
	assert.equal(event, "agy-fallback-failed");
	assert.equal(detail.failure, "sign-in");
	assert(!JSON.stringify(detail).includes("private auth response"));
});

test("a failed handshake retries a different source once and does not log stderr", async () => {
	const { source, options, bin, record } = await installed();
	const saved = fs.readFileSync(record, "utf8");
	const cause = new Error("private stderr");
	const handshake = new AgyInitializeError("secret\n".repeat(100), { cause });
	assert.equal(handshake.cause, cause);
	const start = vi.fn(live).mockRejectedValueOnce(handshake);
	await assert.rejects(startVerifiedAgy(source, options, start), e => e === handshake);
	assert.equal(options.log.mock.calls.at(-1)?.[0], "agy-fallback-failed");
	assert.equal(options.log.mock.calls.at(-1)?.[1].failure, "same-build");
	assert.equal(options.log.mock.calls.at(-1)?.[1].stage, "initialize");
	assert.deepEqual(start.mock.calls, [[bin]], "never retry the same source");
	fs.writeFileSync(source, "upgraded");
	start.mockClear().mockRejectedValueOnce(handshake);
	assert.equal((await startVerifiedAgy(source, options, start)).bin, bin);
	const candidate = start.mock.calls[0][0];
	assert.notEqual(candidate, bin);
	assert.deepEqual(start.mock.calls, [[candidate], [bin]]);
	const [event, detail] = options.log.mock.calls.at(-1)!;
	assert.deepEqual(reports(options.log).map(({ modules }) => modules), ["verified", "cached", "verified"].map(status => ({
		"customization-budget": status, "context-unlock": "disabled",
		"output-decorator": status, "mcp-serialization": status,
	})), "the stable retry is not another installed candidate");
	assert.equal(event, "agy-fallback");
	assert.equal(detail.stage, "initialize");
	assert.ok(detail.reason.length < 128);
	assert.doesNotMatch(JSON.stringify(detail), /secret|private stderr/);
	const retryFailure = new AgyInitializeError("old failed");
	start.mockClear().mockRejectedValueOnce(handshake).mockRejectedValueOnce(retryFailure);
	await assert.rejects(startVerifiedAgy(source, options, start), e => e === retryFailure);
	assert.equal(options.log.mock.calls.at(-1)?.[1].failure, "start-failed");
	assert.doesNotMatch(JSON.stringify(options.log.mock.calls), /secret|private stderr|old failed/);
	assert.deepEqual(start.mock.calls, [[candidate], [bin]]);
	assert.equal(fs.readFileSync(record, "utf8"), saved);
});

test("only a live initialize promotes a warm candidate to replace the previous fallback", async () => {
	const { source, options, record } = await installed();
	const saved = fs.readFileSync(record, "utf8");
	fs.writeFileSync(source, "upgraded");
	const dead = vi.fn(async (bin: string) => ({ bin, alive: false }));
	await assert.rejects(startVerifiedAgy(source, options, dead), /exited/);
	assert.equal(dead.mock.calls.length, 1);
	const candidate = dead.mock.calls[0][0];
	const read = vi.spyOn(fs.promises, "readFile");
	await startVerifiedAgy(source, options, async output => {
		assert.equal(output, candidate);
		assert.equal(fs.readFileSync(record, "utf8"), saved);
		return { alive: true, serverVersion: "1.6.6" };
	});
	assert.ok(!read.mock.calls.some(([file]) => file === source || file === candidate), "warm hit must stream binary hashes");
	fs.writeFileSync(source, "future version");
	patches.invalidBinary = true;
	assert.equal((await startVerifiedAgy(source, options, live)).bin, candidate);
	assert.deepEqual(reports(options.log).at(-1), {
		sourceSha256: hash(Buffer.from("future version")), failedStep: "executable header", modules: {
			"customization-budget": "not-checked", "context-unlock": "disabled",
			"output-decorator": "not-checked", "mcp-serialization": "not-checked",
		},
	});
	assert.equal(options.log.mock.calls.at(-1)?.[1].version, "1.6.5", "the live fallback version takes precedence over the cached label");
});

test("a verified warm launch does not rewrite stable metadata or trust a replaced binary and sidecar", async () => {
	const { source, options, bin, record } = await installed();
	const original = fs.readFileSync(bin);
	const saved = fs.statSync(record).ino;
	assert.equal((await startVerifiedAgy(source, options, live)).bin, bin);
	assert.equal(fs.statSync(record).ino, saved);
	assert.equal(options.log.mock.calls.filter(([event]) => event === "agy-promoted").length, 1);
	const replacement = Buffer.from("replaced");
	fs.writeFileSync(bin, replacement);
	fs.writeFileSync(`${bin}.sha256`, hash(replacement));
	await startVerifiedAgy(source, options, async output => {
		assert.deepEqual(fs.readFileSync(output), original);
		return live(output);
	});
	assert.deepEqual(reports(options.log).map(r => r.modules["customization-budget"]), ["verified", "cached", "verified"]);
});

test("a different logical installation or patch selection cannot use the stable executable", async () => {
	const { source, options } = await installed();
	fs.writeFileSync(source, "different source");
	const start = vi.fn(live);
	for (const change of [{ installation: source }, { fullMcpOutput: false }, { contextUnlock: true }]) {
		const layout = new Error("unsupported selector");
		patches.budget.mockImplementationOnce(() => { throw layout; });
		await assert.rejects(startVerifiedAgy(source, { ...options, ...change }, start), e => e === layout);
		assert.equal(options.log.mock.calls.at(-1)?.[1].failure, "missing");
	}
	assert.equal(start.mock.calls.length, 0);
});

test("an invalid record, stale revision, or a corrupted binary or sidecar cannot authorize a retry", async () => {
	const { source, options, bin, record } = await installed();
	fs.writeFileSync(source, "different source");
	patches.fail = true;
	const start = vi.fn(live);
	const refused = () => assert.rejects(startVerifiedAgy(source, options, start), /unrecognized MCP serializer/);
	const saved = fs.readFileSync(record, "utf8");
	for (const bad of ["{", "null", "x".repeat(8192), ...[
		{ slot: "elsewhere" }, { revision: "v0" }, { sourceSha256: "../evil" }, { output: source },
		{ version: 42 }, { outputSha256: hash(Buffer.from("not the derivative")) },
	].map(change => JSON.stringify({ ...JSON.parse(saved), ...change }))]) {
		fs.writeFileSync(record, bad);
		await refused();
	}
	fs.writeFileSync(record, saved);
	const fake = Buffer.from("not the original derivative");
	fs.writeFileSync(`${bin}.sha256`, hash(fake));
	await refused();
	assert.equal(options.log.mock.calls.at(-1)?.[1].failure, "invalid-cache");
	fs.writeFileSync(bin, fake);
	await refused();
	fs.unlinkSync(record);
	await refused();
	assert.equal(start.mock.calls.length, 0);
});

test.skipIf(process.platform === "win32")("stable metadata and executables cannot be symlinks", async () => {
	const { source, options, bin, record } = await installed();
	fs.writeFileSync(source, "upgrade");
	patches.fail = true;
	const start = vi.fn(live);
	for (const file of [record, bin, `${bin}.sha256`]) {
		fs.renameSync(file, `${file}.real`);
		fs.symlinkSync(`${file}.real`, file);
		await assert.rejects(startVerifiedAgy(source, options, start), /unrecognized MCP serializer/);
		fs.renameSync(`${file}.real`, file);
	}
	assert.equal(start.mock.calls.length, 0);
});

test("publisher, signing, source race, I/O and non-handshake errors bypass fallback", async () => {
	patches.format = "macho";
	const { source, options } = await installed();
	fs.writeFileSync(source, "new");
	const start = vi.fn(live);
	const failure = new Error("unverified publisher");
	patches.budget.mockReturnValueOnce({ layout: "applyTruncation", data: Buffer.from("patched") });
	patches.verifyPublisher.mockRejectedValueOnce(failure);
	await assert.rejects(startVerifiedAgy(source, options, start), e => e === failure);
	patches.sign.mockRejectedValueOnce(new Error("codesign failed"));
	await assert.rejects(startVerifiedAgy(source, options, start), /codesign failed/);
	const read = fs.promises.readFile;
	const swap = vi.spyOn(fs.promises, "readFile").mockImplementation(async (file, ...args) => {
		if (file === source) fs.writeFileSync(source, "replacement");
		return read(file, ...args);
	});
	await assert.rejects(startVerifiedAgy(source, options, start), /Source agy changed/);
	swap.mockRestore();
	await assert.rejects(startVerifiedAgy(`${source}-missing`, options, start));
	assert.equal(reports(options.log).length, 1, "only the original installation was verified");
	assert.equal(start.mock.calls.length, 0);
	for (const error of [new Error("auth"), new DOMException("cancelled", "AbortError"), new Error("metadata")]) {
		start.mockRejectedValueOnce(error);
		await assert.rejects(startVerifiedAgy(source, options, start), e => e === error);
	}
	assert.equal(start.mock.calls.length, 3);
	assert.ok(!options.log.mock.calls.some(([event]) => event === "agy-fallback"));
});

test("a failed atomic promotion returns the live connection and keeps the previous record", async () => {
	const { source, options, record, bin } = await installed();
	fs.writeFileSync(source, "upgrade");
	const connection = { alive: true };
	const result = await startVerifiedAgy(source, options, async () => {
		vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(new Error("read-only disk"));
		options.log.mockImplementationOnce(() => { throw new Error("log also unavailable"); });
		return connection;
	});
	assert.equal(result, connection);
	assert.ok(!fs.readdirSync(path.dirname(record)).some(name => name.endsWith(".tmp")));
	fs.writeFileSync(source, "next");
	patches.fail = true;
	assert.equal((await startVerifiedAgy(source, options, live)).bin, bin);
});

test("a concurrent upgrade cannot prune a pending launch or be rolled back by its late handshake", async () => {
	const { source, options, record } = await installed();
	fs.writeFileSync(source, "pending");
	await startVerifiedAgy(source, options, async pending => {
		fs.writeFileSync(source, "another upgrade");
		await startVerifiedAgy(source, options, live);
		assert.equal(fs.readFileSync(pending, "utf8"), "pending+budget+complete-mcp");
		assert.equal(fs.readFileSync(`${pending}.sha256`, "utf8").trim(), hash(fs.readFileSync(pending)));
		return live(pending);
	});
	assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).sourceSha256, hash(Buffer.from("another upgrade")));
});
