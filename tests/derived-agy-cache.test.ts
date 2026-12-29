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

const patches = vi.hoisted(() => ({ fail: false, invalidBinary: false, output: vi.fn(), context: vi.fn(), verifyPublisher: vi.fn(), budget: vi.fn() }));
vi.mock("../src/acp/binary-image.js", () => ({
	inspectExecutableHeader: () => {
		if (patches.invalidBinary) throw new Error("Unsupported agy binary: expected ELF, PE32+, or 64-bit Mach-O.");
		return { format: "elf", arch: "x64" };
	},
	inspectExecutable: () => {
		if (patches.invalidBinary) throw new Error("Unsupported agy binary: expected ELF, PE32+, or 64-bit Mach-O.");
		return { format: "elf", arch: "x64", executable: [] };
	},
	verifyMacAgyPublisher: patches.verifyPublisher,
	signMacOSBinary: vi.fn(),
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
import { AGY_PATCH_REVISION, deriveAgy } from "../src/acp/derived-agy.js";

const dirs: string[] = [];
const hash = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");
function fixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-cache-revision-")); dirs.push(dir);
	const source = path.join(dir, "source-agy"), cacheDir = path.join(dir, "cache");
	const data = Buffer.from("synthetic agy source"); fs.writeFileSync(source, data);
	return { source, cacheDir, data };
}
afterEach(() => { patches.fail = false; patches.invalidBinary = false; vi.restoreAllMocks(); vi.clearAllMocks(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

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
