import assert from "node:assert/strict";
import { test, vi } from "vitest";
import selectors from "./fixtures/mcp-limit-selectors-1.6.4.json";
import { patchAgyContextUnlock } from "../src/acp/context-unlock.js";
import { patchMcpSerialization } from "../src/acp/mcp-serialization-patch.js";

// The fixture carries actual instruction windows. Supply only the image and Go
// boundaries here. The offline integration run uses both original executables.
vi.mock("../src/acp/go-symbols.js", () => ({
	findGoText: () => ({ format: "macho", arch: "arm64", textOff: 0, textVa: 0x100000000 }),
	buildGoFunctions: () => new Map([
		["store.(*Store).AutoCompactWindow", { entryOff: 0, size: 400 }],
		["store.(*Store).ContextWindow", { entryOff: 400, size: 64 }],
		["checkpoint.shouldCheckpoint", { entryOff: 512, size: 384 }],
		["stepcompactor.CompactIfNeeded", { entryOff: 1024, size: 5120 }],
		["utils.GetCheckpointConfig", { entryOff: 6144, size: 1216 }],
		["chatconverters.(*TrajectoryChatConverter).getMaxTokensForStep", { entryOff: 7424, size: 176 }],
		["serializers.DefaultSerializer.stepToMessage", { entryOff: 7680, size: 3008 }],
	]),
}));
vi.mock("../src/acp/binary-image.js", () => ({
	inspectExecutable: () => ({ format: "macho", arch: "arm64", executable: [{ offset: 0, vaddr: 0x100000000, size: 11000 }] }),
}));

const steps = [7424 + 68, 7680 + 1984];
function fixture() {
	const bytes = Buffer.alloc(11000);
	bytes.writeUInt32LE(0x97ffff96, 400 + 24); // BL AutoCompactWindow
	bytes.set(Buffer.from("050900b4a66040f9c60800b4c600403986080036", "hex"), 512 + 32);
	bytes.set(Buffer.from("e0031faae1031faae2031faafd835ff8fe0745f8c0035fd6", "hex"), 512 + 320);
	bytes.set(Buffer.from("620000b4460840f902000014e6031faa660000b4c60c40b902000014e6031faae603062a264900b4034900b4673440f9c74800b4", "hex"), 1024 + 52);
	bytes.set(Buffer.from("e0031faae1031faae2031faafdfb7fa9ff431891c0035fd6", "hex"), 1024 + 2428);
	bytes.set(Buffer.from("04009dd26400a0f27f00046b04009dd26400a0f26330849a", "hex"), 6144 + 272);
	selectors.forEach((v, i) => bytes.set(Buffer.from(v.native, "hex"), steps[i]));
	return bytes;
}

test("1.6.4 keeps the native window, chooses both no-compaction exits and composes with MCP", () => {
	const input = fixture();
	const { data } = patchAgyContextUnlock(input);
	assert.deepEqual(input, fixture());
	assert.deepEqual(data.subarray(0, 512), input.subarray(0, 512));
	for (const [load, branch, target, width] of [[512 + 44, 512 + 48, 512 + 320, 14], [1024 + 72, 1024 + 88, 1024 + 2428, 19]]) {
		assert.equal(data.readUInt32LE(load), 0xaa1f03e6); // x6 = 0
		const op = data.readUInt32LE(branch);
		assert.equal(op, input.readUInt32LE(branch));
		assert.equal(branch + 4 * ((op >>> 5) & ((1 << width) - 1)), target);
		assert.deepEqual(data.subarray(target, target + 24), input.subarray(target, target + 24));
	}
	for (const [i, vector] of selectors.entries()) {
		assert.equal(data.toString("hex", steps[i], steps[i] + vector.native.length / 2), vector.contextUnlocked);
	}
	assert.deepEqual(patchAgyContextUnlock(data).data, data);
	assert.equal(patchMcpSerialization(data, true).gates.length, 2);
	assert.throws(() => patchMcpSerialization(data, false));
});

test("1.6.4 refuses a mismatched window, threshold, branch or disabled return without modifying the input", () => {
	for (const offset of [424, 512 + 44, 512 + 48, 512 + 320, 1024 + 72, 1024 + 88, 1024 + 2428, 6144 + 272]) {
		const bytes = fixture();
		bytes[offset] ^= 0x40;
		const before = Buffer.from(bytes);
		assert.throws(() => patchAgyContextUnlock(bytes), /Cannot derive/, `offset ${offset}`);
		assert.deepEqual(bytes, before);
	}
});
