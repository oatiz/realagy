import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { patchAgyCustomizationBudget } from "../src/acp/customization-budget-patch.js";
import type { GoFunction } from "../src/acp/go-symbols.js";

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
const callees = ["customizations.NewTokenCustomizationInput", "tokens.ComputeCustomizationBreakdown", "customizations.truncateLeavesFromBreakdownWithExempt"];
const entryOff = 0x380000;
const start = 128 + entryOff;
const selector = start + 124;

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

function fixture(targets: readonly number[] = [-1712, -3638544, 4976]) {
	functions.clear();
	functions.set(apply, { entryOff, size: 1536 });
	callees.forEach((name, i) => functions.set(name, { entryOff: entryOff + targets[i], size: 256 }));
	const bytes = Buffer.alloc(start + 0x3000);
	applyHead164.copy(bytes, start);
	return bytes;
}

for (const [version, targets, calls] of [
	["1.6.4", [-1712, -3638544, 4976], []],
	["1.6.5", [-1712, -3641120, 4976], [[356, 0x97f21bdf]]],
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

function rejected(bytes: Buffer, label: string) {
	const before = Buffer.from(bytes);
	assert.throws(() => patchAgyCustomizationBudget(bytes), /Cannot derive customization-budget agy:/, label);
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
	for (const size of [1532, 1540]) {
		const bytes = fixture();
		functions.set(apply, { entryOff, size });
		rejected(bytes, `size ${size}`);
	}
	for (const name of [apply, ...callees]) {
		const bytes = fixture();
		functions.delete(name);
		rejected(bytes, name);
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
