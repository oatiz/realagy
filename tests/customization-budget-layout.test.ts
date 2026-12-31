import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { patchAgyCustomizationBudget } from "../src/acp/customization-budget-patch.js";
import type { GoFunction } from "../src/acp/go-symbols.js";
import { failedPatchCheck, type PatchCheck } from "../src/acp/patch-check.js";

const functions = vi.hoisted(() => new Map<string, GoFunction>());
vi.mock("../src/acp/go-symbols.js", () => ({
	findGoText: () => ({ format: "macho", arch: "arm64", textOff: 128, textVa: 0x100000000 }),
	buildGoFunctions: () => functions,
}));
vi.mock("../src/acp/binary-image.js", () => ({
	inspectExecutable: (data: Buffer) => ({ format: "macho", arch: "arm64", executable: [{ offset: 128, vaddr: 0x100000000, size: data.length - 128 }] }),
}));

const apply = "customizations.(*Manager).applyTruncation";
const legacy = "customizations.(*Manager).computeTruncatedCustomizations";
const morestack = "runtime.morestack_noctxt";
const callees = ["customizations.NewTokenCustomizationInput", "tokens.ComputeCustomizationBreakdown", "customizations.truncateLeavesFromBreakdownWithExempt"];
const entryOff = 0x380000;
const start = 128 + entryOff;
const selector = start + 124;
const morestackDelta = -0x300000;
const NOP = 0xd503201f;

const applyHead164 = Buffer.from(
	"900b40f9f18317d13f0210eb892d0054f48319d19dfa3fa99f020091fd2300d1"
	+ "e3b305f9e6632391270180d2df7c81a8df7c81a8df7c81a8df7c81a8e70400d1"
	+ "67ffffb5df7c00a9df7c01a9df7c02a9068040f9660000b4c70440f902000014"
	+ "e7031faaa70000b4e78040f9670000b4e70080b902000014e7031faaff000071"
	+ "8d010054660000b4c70440f902000014e7031faaa70000b4e78040f9670000b4"
	+ "e70080b904000014e7031faa0200001407c489d2660000b4c80440f902000014"
	+ "e8031faaa80000b4088540f9680000b4080180b902000014e8031faae0a705f9"
	+ "e79f02b91f0100718d010054660000b4c60440f902000014e6031faaa60000b4"
	+ "c68440f9660000b4c60080b904000014e6031faa0200001406c489d2e69b02b9"
	+ "e6230091e7a31991380180d2f044c1acd04481acf044c1acd04481ac180700d1"
	+ "78ffffb5f04440add04400adf008c03dd008803de00303aae10304aae20305aa"
	+ "fcfdff97631ef297e09f02f91f2003d5e19b82b9e20300aae3031faae09f82b9"
	+ "7c040094", "hex");

// Real epilogue and stack-split slow path extracted from official macOS arm64 agy 1.6.5-1.6.7.
const applyEpilogue = Buffer.from("fdfb7fa9ff831991c0035fd6", "hex");
const morestackSpill = Buffer.from("fba31391600700a9fbe31391620f00a9fb231491641700a9", "hex");
const morestackReload = Buffer.from("fba31391600740a9fbe31391620f40a9fb231491641740a9", "hex");
const MOV_X3_X30 = 0xaa1e03e3;

const encodeB = (pc: number, target: number): number => (0x14000000 | (((target - pc) / 4) & 0x03ffffff)) >>> 0;
const encodeBl = (pc: number, target: number): number => (0x94000000 | (((target - pc) / 4) & 0x03ffffff)) >>> 0;
const encodeBls = (pc: number, target: number): number => (0x54000009 | ((((target - pc) / 4) & 0x7ffff) << 5)) >>> 0;

interface FixtureOptions {
	targets?: readonly number[];
	slowOff?: number;
	size?: number;
	nopPadding?: number;
	fnEntryOff?: number;
}

function fixture(targetsOrOptions: readonly number[] | FixtureOptions = [-1712, -3638544, 4976]) {
	const opts: FixtureOptions = Array.isArray(targetsOrOptions)
		? { targets: targetsOrOptions }
		: (targetsOrOptions as FixtureOptions);
	const targets = opts.targets ?? [-1712, -3638544, 4976];
	const nopPadding = opts.nopPadding ?? 0;
	const slowOff = opts.slowOff ?? 1468 + nopPadding;
	const size = opts.size ?? Math.ceil((slowOff + 60) / 16) * 16;
	const fnEntryOff = opts.fnEntryOff ?? entryOff;
	const fnStart = 128 + fnEntryOff;
	functions.clear();
	functions.set(apply, { entryOff: fnEntryOff, size });
	callees.forEach((name, i) => functions.set(name, { entryOff: fnEntryOff + targets[i]!, size: 256 }));
	functions.set(morestack, { entryOff: fnEntryOff + morestackDelta, size: 16 });
	const bytes = Buffer.alloc(fnStart + Math.max(0x3000, size + 0x1000));
	applyHead164.copy(bytes, fnStart, 0, 32);
	for (let pos = 32; pos < 32 + nopPadding; pos += 4) bytes.writeUInt32LE(NOP, fnStart + pos);
	applyHead164.copy(bytes, fnStart + 32 + nopPadding, 32);
	bytes.writeUInt32LE(encodeBls(12, slowOff), fnStart + 12);
	if (nopPadding > 0) {
		for (const [i, rel] of ([352, 356, 384] as const).entries()) {
			bytes.writeUInt32LE(encodeBl(fnEntryOff + rel + nopPadding, fnEntryOff + targets[i]!), fnStart + rel + nopPadding);
		}
	}
	applyEpilogue.copy(bytes, fnStart + slowOff - applyEpilogue.length);
	morestackSpill.copy(bytes, fnStart + slowOff);
	bytes.writeUInt32LE(MOV_X3_X30, fnStart + slowOff + 24);
	bytes.writeUInt32LE(encodeBl(fnEntryOff + slowOff + 28, fnEntryOff + morestackDelta), fnStart + slowOff + 28);
	morestackReload.copy(bytes, fnStart + slowOff + 32);
	bytes.writeUInt32LE(encodeB(slowOff + 56, 0), fnStart + slowOff + 56);
	return bytes;
}

for (const [version, targets, calls] of [
	["1.6.4", [-1712, -3638544, 4976], []],
	["1.6.5", [-1712, -3641120, 4976], [[356, 0x97f21bdf]]],
	["1.6.7", [-1696, -3658144, 5008], [[352, 0x97fffe00], [356, 0x97f20b3f], [384, 0x94000484]]],
	["relinked", [-2048, 8192, -4096], [[352, 0x97fffda8], [356, 0x940007a7], [384, 0x97fffba0]]],
] as const) {
	test(`${version} changes only the non-rules selector and accepts repeat application`, () => {
		const bytes = fixture(targets);
		for (const [offset, word] of calls) bytes.writeUInt32LE(word, start + offset);
		const before = Buffer.from(bytes);
		const patched = patchAgyCustomizationBudget(bytes);
		assert.deepEqual(bytes, before);
		assert.equal(patched.layout, "applyTruncation");
		assert.equal(patched.offset, selector);
		before.set(Buffer.from("07a881d26700a0f20c000014", "hex"), selector);
		assert.deepEqual(patched.data, before);
		assert.deepEqual(patchAgyCustomizationBudget(patched.data).data, before);
	});
}

test("the legacy budget selector needs no applyTruncation call sites", () => {
	const bytes = fixture();
	functions.clear();
	functions.set(legacy, { entryOff: entryOff + 124, size: 64 });
	const patched = patchAgyCustomizationBudget(bytes);
	assert.equal(patched.layout, "legacy");
	assert.equal(patched.offset, selector);
	assert.deepEqual(patchAgyCustomizationBudget(patched.data).data, patched.data);
});

function rejected(bytes: Buffer, label: string, expectedCheck: PatchCheck = "applyTruncation", pattern = /Cannot derive customization-budget agy:/) {
	const before = Buffer.from(bytes);
	let caught: unknown;
	assert.throws(() => {
		try {
			patchAgyCustomizationBudget(bytes);
		} catch (error) {
			caught = error;
			throw error;
		}
	}, pattern, label);
	assert.ok(caught instanceof Error, label);
	assert.equal(caught.constructor, Error, label);
	assert.equal(caught.name, "Error", label);
	assert.equal(caught.cause, undefined, label);
	assert.equal(failedPatchCheck(caught), expectedCheck, label);
	assert.deepEqual(bytes, before, label);
}

test("rejects changes near the selector or in call arguments", () => {
	for (const offset of [124 + 68, 340, 380]) {
		const bytes = fixture();
		bytes[start + offset] ^= 0x40;
		rejected(bytes, `instruction ${offset}`);
	}
});

test("rejects changed function bounds, missing symbols and conflicting budget layouts", () => {
	for (const size of [1532, 1540, 1520, 1552, 416]) {
		const bytes = fixture();
		functions.set(apply, { entryOff, size });
		rejected(bytes, `size ${size}`);
	}
	{
		const bytes = fixture({ fnEntryOff: entryOff + 4 });
		rejected(bytes, "unaligned entryOff");
	}
	for (const name of [apply, ...callees, morestack]) {
		const bytes = fixture();
		functions.delete(name);
		rejected(bytes, name, name === apply ? "budget-selector" : "applyTruncation");
	}
	const bytes = fixture();
	functions.set(legacy, { entryOff: 0, size: 256 });
	rejected(bytes, "both budget functions");
});

test("rejects a different target or a non-linking branch at each call site", () => {
	for (const offset of [352, 356, 384]) {
		for (const mask of [1, 0x80000000]) {
			const bytes = fixture();
			bytes.writeUInt32LE((applyHead164.readUInt32LE(offset) ^ mask) >>> 0, start + offset);
			rejected(bytes, `call ${offset}, mask ${mask}`);
		}
	}
});

for (const [label, slowOff, size] of [
	["+8 (0B alignment pad)", 1476, 1536],
	["+20 (4B alignment pad)", 1488, 1552],
	["+32 (8B alignment pad)", 1500, 1568],
	["+12 (12B alignment pad)", 1480, 1552],
	["-64 (shrunk tail)", 1404, 1472],
] as const) {
	test(`accepts valid relocated tail ${label} and remains idempotent`, () => {
		const bytes = fixture({ slowOff, size });
		const before = Buffer.from(bytes);
		const patched = patchAgyCustomizationBudget(bytes);
		assert.deepEqual(bytes, before);
		assert.equal(patched.layout, "applyTruncation");
		assert.equal(patched.offset, selector);
		before.set(Buffer.from("07a881d26700a0f20c000014", "hex"), selector);
		assert.deepEqual(patched.data, before);
		assert.deepEqual(patchAgyCustomizationBudget(patched.data).data, before);
	});
}

for (const nopPadding of [4, 16] as const) {
	test(`accepts selector shifted by +${nopPadding} bytes of post-prologue NOPs with anchored calls`, () => {
		const bytes = fixture({ nopPadding });
		const before = Buffer.from(bytes);
		const patched = patchAgyCustomizationBudget(bytes);
		assert.deepEqual(bytes, before);
		assert.equal(patched.layout, "applyTruncation");
		assert.equal(patched.offset, selector + nopPadding);
		before.set(Buffer.from("07a881d26700a0f20c000014", "hex"), selector + nopPadding);
		assert.deepEqual(patched.data, before);
		assert.deepEqual(patchAgyCustomizationBudget(patched.data).data, before);
	});
}


test("relocation still requires an intact selector, rule budget, calls, and stack-split path", () => {
	const tooEarly = fixture();
	tooEarly.copyWithin(start + 108, start + 124, start + 388);
	tooEarly.fill(0, start + 372, start + 388);
	rejected(tooEarly, "selector before budget setup");
	for (const offset of [12, 32, 124 + 68 + 16, 340 + 16, 352 + 16, 380 + 16]) {
		const shifted = fixture({ nopPadding: 16 });
		shifted[start + offset] ^= 1;
		rejected(shifted, `changed shifted instruction at ${offset}`);
	}
	const stale = fixture({ slowOff: 1500 });
	stale.writeUInt32LE(encodeBls(12, 1468), start + 12);
	rejected(stale, "branch still targets previous tail");
	for (let offset = 1456; offset < 1536; offset += 4) {
		const bytes = fixture();
		bytes[start + offset] ^= 1;
		rejected(bytes, `changed return, slow path or alignment padding at ${offset}`);
	}
});

test("errors distinguish selector failures from invalid applyTruncation layouts", () => {
	const legacyInvalidRange = fixture();
	functions.clear();
	functions.set(legacy, { entryOff: entryOff + 124, size: 0 });
	rejected(legacyInvalidRange, "legacy invalid range", "budget-selector", /invalid function range/);

	const legacyMissingSelector = fixture();
	legacyMissingSelector.fill(0, selector, selector + 64);
	functions.clear();
	functions.set(legacy, { entryOff: entryOff + 124, size: 64 });
	rejected(legacyMissingSelector, "legacy missing selector", "budget-selector", /expected one verified arm64 selector, found 0/);

	const currentMissingSelector = fixture();
	currentMissingSelector.fill(0, selector, selector + 64);
	rejected(currentMissingSelector, "applyTruncation missing selector", "budget-selector", /expected one verified arm64 selector, found 0/);

	const currentDuplicateSelector = fixture();
	currentDuplicateSelector.subarray(selector, selector + 64).copy(currentDuplicateSelector, start + 400);
	rejected(currentDuplicateSelector, "applyTruncation duplicate selector", "budget-selector", /expected one verified arm64 selector, found 2/);

	const currentInvalidRange = fixture();
	functions.set(apply, { entryOff, size: 0 });
	rejected(currentInvalidRange, "applyTruncation invalid range", "applyTruncation", /invalid function range/);

	const currentBadMapping = fixture({ fnEntryOff: entryOff + 2 });
	rejected(currentBadMapping, "applyTruncation invalid ARM64 text mapping", "applyTruncation", /invalid ARM64 text mapping/);
});
