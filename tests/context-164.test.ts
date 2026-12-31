import assert from "node:assert/strict";
import { test, vi } from "vitest";
import selectors from "./fixtures/mcp-limit-selectors-1.6.4.json";
import { patchAgyContextUnlock } from "../src/acp/context-unlock.js";
import { patchMcpSerialization } from "../src/acp/mcp-serialization-patch.js";
import { failedPatchCheck, type PatchCheck } from "../src/acp/patch-check.js";

// The fixture carries actual instruction windows. Supply only the image and Go
// boundaries here. The offline integration run uses both original executables.
type MockText = { format: "macho" | "elf" | "pe"; arch: "arm64" | "x64"; textOff: number; textVa: number };
type MockFunctions = Map<string, { entryOff: number; size: number }>;
let textOverride: (() => MockText) | undefined;
let functionsOverride: ((data: Buffer) => MockFunctions) | undefined;

function defaultFunctions(data: Buffer): MockFunctions {
	return new Map([
		["store.(*Store).AutoCompactWindow", { entryOff: 0, size: 400 }],
		["store.(*Store).ContextWindow", { entryOff: 400, size: 64 }],
		["checkpoint.shouldCheckpoint", { entryOff: 512, size: data.readUInt32LE(508) }],
		["stepcompactor.CompactIfNeeded", { entryOff: stepBase, size: data.length - stepBase }],
		["runtime.morestack_noctxt", { entryOff: 256, size: 16 }],
		["utils.GetCheckpointConfig", { entryOff: 6144, size: 1216 }],
		["chatconverters.(*TrajectoryChatConverter).getMaxTokensForStep", { entryOff: 7424, size: 176 }],
		["serializers.DefaultSerializer.stepToMessage", { entryOff: 7680, size: 3008 }],
	]);
}

function withSymbols<T>(
	overrides: { text?: () => MockText; functions?: (data: Buffer) => MockFunctions },
	run: () => T,
): T {
	textOverride = overrides.text;
	functionsOverride = overrides.functions;
	try {
		return run();
	} finally {
		textOverride = undefined;
		functionsOverride = undefined;
	}
}

vi.mock("../src/acp/go-symbols.js", () => ({
	findGoText: () => (textOverride ? textOverride() : { format: "macho", arch: "arm64", textOff: 0, textVa: 0x100000000 }),
	buildGoFunctions: (data: Buffer) => (functionsOverride ? functionsOverride(data) : defaultFunctions(data)),
}));
vi.mock("../src/acp/binary-image.js", () => ({
	inspectExecutable: (data: Buffer) => ({ format: "macho", arch: "arm64", executable: [{ offset: 0, vaddr: 0x100000000, size: data.length }] }),
}));

const steps = [7424 + 68, 7680 + 1984];
const stepBase = 11000;
const stepReturns = "e0031faae1031faae2031faafdfb7fa9ff431891c0035fd6";
const layouts = [
	{
		version: "1.6.4/1.6.5", size: 5120, exit: 2428, morestack: 5084,
		entry: "900b40f9f14316d13f0210eb899e0054f44318d19dfa3fa99f020091fd2300d1e00f03f9e11303f9644b00b4841440a9244b00b4",
		guard: "620000b4460840f902000014e6031faa660000b4c60c40b902000014e6031faae603062a264900b4034900b4673440f9c74800b4",
		tail: "e08700a9e28f01a9e41700f9e3031eaa71c19e97e08740a9e28f41a9e41740f901fbff17",
	},
	{
		version: "1.6.6/1.6.7", size: 5152, exit: 2456, morestack: 5112,
		entry: "900b40f9f14316d13f0210eb699f0054f44318d19dfa3fa99f020091fd2300d1e00f03f9e11303f9444c00b4841440a9044c00b4",
		guard: "620000b4460840f902000014e6031faa660000b4c60c40b902000014e6031faae603062a064a00b4e34900b4673440f9a74900b4",
		tail: "e08700a9e28f01a9e41700f9e3031eaa6eaa9e97e08740a9e28f41a9e41740f9fafaff1700000000",
	},
];

const originalCheckpoint = {
	size: 384, exit: 320,
	entry: "900b40f9ff6330eb890a0054fe0f1bf8fd831ff8fd2300d1e08705a9e28f06a9050900b4a66040f9c60800b4c600403986080036",
	returns: "e0031faae1031faae2031faafd835ff8fe0745f8c0035fd6",
};
const checkpoint167 = {
	size: 240, exit: 172,
	entry: "900b40f9ff6330ebe9050054fe0f1cf8fd831ff8fd2300d1e08704a9e28f05a9650400b4a66040f9260400b4c6004039e6030036",
	returns: "e0031faae1031faae2031faafd835ff8fe0744f8c0035fd6",
};

function fixture({ size, entry, guard, exit, morestack, tail }: typeof layouts[number], checkpoint = originalCheckpoint) {
	const bytes = Buffer.alloc(stepBase + size);
	bytes.writeUInt32LE(0x97ffff96, 400 + 24); // BL AutoCompactWindow
	bytes.writeUInt32LE(checkpoint.size, 508);
	bytes.set(Buffer.from(checkpoint.entry, "hex"), 512);
	bytes.set(Buffer.from(checkpoint.returns, "hex"), 512 + checkpoint.exit);
	bytes.set(Buffer.from(entry, "hex"), stepBase);
	bytes.set(Buffer.from(guard, "hex"), stepBase + 52);
	bytes.set(Buffer.from(stepReturns + stepReturns, "hex"), stepBase + exit);
	const tailBytes = Buffer.from(tail, "hex");
	tailBytes.writeUInt32LE(encodeBranch(stepBase + morestack + 16, 256, true), 16);
	if (morestack < size) tailBytes.copy(bytes, stepBase + morestack, 0, Math.min(tailBytes.length, size - morestack));
	bytes.set(Buffer.from("04009dd26400a0f27f00046b04009dd26400a0f26330849a", "hex"), 6144 + 272);
	selectors.forEach((v, i) => bytes.set(Buffer.from(v.native, "hex"), steps[i]));
	return bytes;
}

test.each(layouts)("$version keeps the native window, chooses both no-compaction exits and composes with MCP", (layout) => {
	const input = fixture(layout);
	const { data } = patchAgyContextUnlock(input);
	assert.deepEqual(input, fixture(layout));
	assert.deepEqual(data.subarray(0, 512), input.subarray(0, 512));
	for (const [load, branch, target, width] of [
		[512 + 44, 512 + 48, 512 + 320, 14],
		[stepBase + 72, stepBase + 88, stepBase + layout.exit, 19],
	]) {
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

test.each([0, 16])("1.6.7 checkpoint with %i extra bytes before its guard selects only the existing disabled exit", (padding) => {
	const input = fixture(layouts[1], checkpoint167);
	if (padding) {
		input.copyWithin(512 + 32 + padding, 512 + 32, 512 + checkpoint167.size);
		input.writeUInt32LE(input.readUInt32LE(512 + 8) + (padding / 4) * 32, 512 + 8);
		for (let i = 0; i < padding; i += 4) input.writeUInt32LE(0xd503201f, 512 + 32 + i);
		input.writeUInt32LE(checkpoint167.size + padding, 508);
	}
	const expected = Buffer.from(input.subarray(512, 512 + checkpoint167.size + padding));
	expected.writeUInt32LE(0xaa1f03e6, 44 + padding);
	const before = Buffer.from(input);
	const { data, gates } = patchAgyContextUnlock(input);
	assert.deepEqual(input, before);
	assert.deepEqual(data.subarray(512, 512 + expected.length), expected);
	assert.equal(gates.find(g => g.gate === "auto-checkpoint")?.changed, true);
	const again = patchAgyContextUnlock(data);
	assert.deepEqual(again.data, data);
	assert.equal(again.gates.find(g => g.gate === "auto-checkpoint")?.changed, false);
});

test("checkpoint rejects ambiguous guards, invalid branch targets, stack mismatch and truncated exits", () => {
	const reject = (input: Buffer, reason: string) => {
		const before = Buffer.from(input);
		assert.throws(() => patchAgyContextUnlock(input), /checkpoint\.shouldCheckpoint/, reason);
		assert.deepEqual(input, before);
	};
	for (const offset of [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 172, 176, 180, 184, 188, 192]) {
		const input = fixture(layouts[1], checkpoint167);
		input[512 + offset] ^= 0x20;
		reject(input, `changed instruction at ${offset}`);
	}
	for (const [offset, mask] of [[14, 0x01], [35, 0x01], [43, 0x01], [50, 0x08], [51, 0x01], [190, 0x01]]) {
		const input = fixture(layouts[1], checkpoint167);
		input[512 + offset] ^= mask;
		reject(input, `different frame size, branch condition or flag bit at ${offset}`);
	}
	const unreachable = fixture(layouts[1], checkpoint167);
	unreachable.writeUInt32LE(0x1400000c, 512 + 24);
	reject(unreachable, "jump over an otherwise valid guard");
	const truncated = fixture(layouts[1], checkpoint167);
	truncated.writeUInt32LE(checkpoint167.exit + 20, 508);
	reject(truncated, "return instruction belongs to the next symbol");
	const duplicate = fixture(layouts[1], checkpoint167);
	duplicate.copyWithin(512 + 256, 512, 512 + checkpoint167.size);
	duplicate.writeUInt32LE(512, 508);
	reject(duplicate, "two valid guards in one symbol");
});

test.each(layouts)("$version refuses a mismatched window, threshold, branch or disabled return without modifying the input", (layout) => {
	for (const offset of [
		424, 512 + 44, 512 + 48, 512 + 320, 6144 + 272,
		stepBase + 72, stepBase + 88, stepBase + 92, stepBase + 100, stepBase + layout.exit,
	]) {
		const bytes = fixture(layout);
		bytes[offset] ^= 0x40;
		const before = Buffer.from(bytes);
		assert.throws(() => patchAgyContextUnlock(bytes), /Cannot derive/, `offset ${offset}`);
		assert.deepEqual(bytes, before);
	}
});

test("step compaction rejects unknown sizes and valid instruction windows paired with the wrong size", () => {
	for (const layout of layouts) {
		for (const size of [...layouts.map(l => l.size), 5168]) {
			if (size === layout.size) continue;
			const bytes = fixture({ ...layout, size });
			assert.throws(() => patchAgyContextUnlock(bytes), /stepcompactor\.CompactIfNeeded/);
		}
	}
});

function encodeCbz(reg: number, from: number, target: number): number {
	return (0xb4000000 | ((((target - from) >> 2) & 0x7ffff) << 5) | reg) >>> 0;
}

function encodeBls(from: number, target: number): number {
	return (0x54000009 | ((((target - from) >> 2) & 0x7ffff) << 5)) >>> 0;
}

function encodeBranch(from: number, target: number, link = false): number {
	return ((link ? 0x94000000 : 0x14000000) | (((target - from) >> 2) & 0x03ffffff)) >>> 0;
}

function relocatedStepFixture(opts: {
	size: number;
	morestack: number;
	exit: number;
	earlyExit?: number;
	preNops?: number;
	postNops?: number;
	frame?: number;
	morestackTargetOff?: number;
}) {
	const { size, morestack, exit, preNops = 0, postNops = 0, frame = 0x610, morestackTargetOff = 256 } = opts;
	const earlyExit = opts.earlyExit ?? exit + 24;
	const bytes = fixture({ ...layouts[1], size });
	bytes.fill(0, stepBase, stepBase + size);
	const body = bytes.subarray(stepBase);

	body.writeUInt32LE(0xf9400b90, 0);
	body.writeUInt32LE((0xd10003f1 | ((frame - 0x80) << 10)) >>> 0, 4);
	body.writeUInt32LE(0xeb10023f, 8);
	body.writeUInt32LE(encodeBls(12, morestack), 12);
	body.writeUInt32LE((0xd10003f4 | (frame << 10)) >>> 0, 16);
	body.writeUInt32LE(0xa93ffa9d, 20);
	body.writeUInt32LE(0x9100029f, 24);
	body.writeUInt32LE(0xd10023fd, 28);
	body.writeUInt32LE((0xf90003e0 | (((frame + 8) / 8) << 10)) >>> 0, 32);
	body.writeUInt32LE((0xf90003e1 | (((frame + 16) / 8) << 10)) >>> 0, 36);

	for (let i = 0; i < preNops; i += 4) body.writeUInt32LE(0xd503201f, 40 + i);
	const preGuard = 40 + preNops;
	body.writeUInt32LE(encodeCbz(4, preGuard, earlyExit), preGuard);
	body.writeUInt32LE(0xa9401484, preGuard + 4);
	body.writeUInt32LE(encodeCbz(4, preGuard + 8, earlyExit), preGuard + 8);
	for (let i = 0; i < postNops; i += 4) body.writeUInt32LE(0xd503201f, preGuard + 12 + i);

	const guard = preGuard + 12 + postNops;
	body.set(Buffer.from(layouts[1].guard, "hex").subarray(0, 36), guard);
	body.writeUInt32LE(encodeCbz(6, guard + 36, exit), guard + 36);
	body.writeUInt32LE(encodeCbz(3, guard + 40, exit), guard + 40);
	body.writeUInt32LE(0xf9403467, guard + 44);
	body.writeUInt32LE(encodeCbz(7, guard + 48, exit), guard + 48);

	const writeReturn = (at: number) => {
		body.set(Buffer.from(stepReturns, "hex"), at);
		body.writeUInt32LE((0x910003ff | (frame << 10)) >>> 0, at + 16);
	};
	writeReturn(exit);
	writeReturn(earlyExit);

	body.set(Buffer.from(layouts[1].tail, "hex").subarray(0, 36), morestack);
	body.writeUInt32LE(encodeBranch(stepBase + morestack + 16, morestackTargetOff, true), morestack + 16);
	body.writeUInt32LE(encodeBranch(morestack + 32, 0), morestack + 32);
	return { bytes, guard };
}

test.each([
	{ name: "grown size with 0-byte pad", size: 5168, morestack: 5132, exit: 2472 },
	{ name: "grown size with 4-byte pad and pre-guard NOPs", size: 5168, morestack: 5128, exit: 2472, preNops: 16 },
	{ name: "grown size with 8-byte pad and post-guard NOPs", size: 5168, morestack: 5124, exit: 2480, postNops: 16 },
	{ name: "grown size with 12-byte pad and larger frame", size: 5168, morestack: 5120, exit: 2500, frame: 0x630 },
	{ name: "smaller size with merged early exit", size: 4096, morestack: 4060, exit: 1800, earlyExit: 1800, frame: 0x580 },
])("step compaction relocates across varying sizes and frames: $name", (spec) => {
	const { bytes: input, guard } = relocatedStepFixture({ ...spec, morestackTargetOff: 256 });
	const expected = Buffer.from(input.subarray(stepBase));
	expected.writeUInt32LE(0xaa1f03e6, guard + 20);
	const before = Buffer.from(input);
	const { data, gates } = patchAgyContextUnlock(input);
	assert.deepEqual(input, before);
	assert.deepEqual(data.subarray(stepBase), expected);
	assert.equal(gates.find(g => g.gate === "step-compaction")?.changed, true);
	const again = patchAgyContextUnlock(data);
	assert.deepEqual(again.data, data);
	assert.equal(again.gates.find(g => g.gate === "step-compaction")?.changed, false);
});

test("step compaction rejects malformed frames, bad tails, unreachable guards and duplicates", () => {
	const reject = (input: Buffer, reason: string, overrides?: Parameters<typeof withSymbols>[0]) => {
		const before = Buffer.from(input);
		let caught: unknown;
		withSymbols(overrides ?? {}, () => {
			assert.throws(() => {
				try {
					patchAgyContextUnlock(input);
				} catch (error) {
					caught = error;
					throw error;
				}
			}, /stepcompactor\.CompactIfNeeded/, reason);
		});
		assert.equal(failedPatchCheck(caught), "stepcompactor.CompactIfNeeded", reason);
		assert.deepEqual(input, before);
	};

	const layout = layouts[1];
	const offsets = [
		// prologue + pre-guard + guard (0..100)
		...Array.from({ length: 26 }, (_, i) => i * 4),
		// exit + earlyExit returns
		...Array.from({ length: 12 }, (_, i) => layout.exit + i * 4),
		// morestack save, restore, back-branch (BL opcode tested below)
		layout.morestack, layout.morestack + 4, layout.morestack + 8, layout.morestack + 12,
		layout.morestack + 20, layout.morestack + 24, layout.morestack + 28, layout.morestack + 32,
	];
	for (const offset of offsets) {
		const input = fixture(layout);
		input[stepBase + offset] ^= 0x20;
		reject(input, `changed instruction at ${offset}`);
	}

	// Corrupt BL opcode in morestack tail, and wrong BL target when runtime.morestack_noctxt is known.
	const nonBl = fixture(layout);
	nonBl[stepBase + layout.morestack + 19] ^= 0x40;
	reject(nonBl, "non-BL instruction in morestack stub");

	const wrongBl = relocatedStepFixture({ size: 5152, morestack: 5112, exit: 2456, morestackTargetOff: 260 }).bytes;
	reject(wrongBl, "BL does not target runtime.morestack_noctxt");

	// Frame mismatch, small frame <= 128, branch condition flips, and non-zero trailing padding.
	for (const [offset, mask] of [
		[5, 0x04], [13, 0x01], [17, 0x04], [33, 0x04], [37, 0x04],
		[43, 0x01], [51, 0x01], [91, 0x01], [95, 0x01], [103, 0x01],
		[layout.exit + 18, 0x40], [layout.exit + 17, 0x04],
	]) {
		const input = fixture(layout);
		input[stepBase + offset] ^= mask;
		reject(input, `frame, shift, or branch condition mismatch at ${offset}`);
	}
	reject(relocatedStepFixture({ size: 5152, morestack: 5112, exit: 2456, frame: 0x80 }).bytes, "small frame <= 128");

	const badPad = fixture(layout);
	badPad.writeUInt32LE(0xd503201f, stepBase + layout.morestack + 36);
	reject(badPad, "non-zero trailing alignment padding");
	reject(relocatedStepFixture({ size: 5168, morestack: 5116, exit: 2456 }).bytes, "16 bytes of trailing padding after morestack");
	reject(relocatedStepFixture({ size: 5152, morestack: 5112, exit: 2456, earlyExit: 5112 }).bytes, "early exit overlaps morestack");

	const unalignedSize = fixture({ ...layout, size: 5148 });
	reject(unalignedSize, "non-16-byte-aligned function size");

	reject(fixture(layout), "unaligned function entry offset", {
		functions: (data) => {
			const map = defaultFunctions(data);
			map.set("stepcompactor.CompactIfNeeded", { entryOff: stepBase + 2, size: data.length - stepBase - 2 });
			return map;
		},
	});

	// Unreachable guard (branch over guard inserted between prologue and guard).
	const unreachable = relocatedStepFixture({ size: 5168, morestack: 5128, exit: 2472, postNops: 16 }).bytes;
	unreachable.writeUInt32LE(encodeBranch(52, 120), stepBase + 52);
	reject(unreachable, "jump over an otherwise valid guard");

	// Duplicate full guard converging on the same exit, and duplicate threshold-load prefix.
	const dupGuard = fixture(layout);
	const dupAt = 200;
	dupGuard.set(dupGuard.subarray(stepBase + 52, stepBase + 88), stepBase + dupAt);
	dupGuard.writeUInt32LE(encodeCbz(6, dupAt + 36, layout.exit), stepBase + dupAt + 36);
	dupGuard.writeUInt32LE(encodeCbz(3, dupAt + 40, layout.exit), stepBase + dupAt + 40);
	dupGuard.writeUInt32LE(0xf9403467, stepBase + dupAt + 44);
	dupGuard.writeUInt32LE(encodeCbz(7, dupAt + 48, layout.exit), stepBase + dupAt + 48);
	reject(dupGuard, "two valid guards in one symbol");

	const dupPrefix = fixture(layout);
	dupPrefix.set(dupPrefix.subarray(stepBase + 52, stepBase + 88), stepBase + 300);
	reject(dupPrefix, "duplicate threshold load sequence in one symbol");
});

test("withPatchCheck tags each context-unlock check while preserving original errors", () => {
	const expectCheck = (
		check: PatchCheck,
		pattern: RegExp,
		run: () => void,
	) => {
		let caught: unknown;
		assert.throws(() => {
			try {
				run();
			} catch (error) {
				caught = error;
				throw error;
			}
		}, pattern, check);
		assert.equal(failedPatchCheck(caught), check);
	};

	expectCheck("native-window", /unverified native context window platform/, () => {
		withSymbols({ text: () => ({ format: "elf", arch: "arm64", textOff: 0, textVa: 0x100000000 }) }, () => {
			patchAgyContextUnlock(fixture(layouts[1]));
		});
	});
	expectCheck("native-window", /unverified native context window layout/, () => {
		const bad = fixture(layouts[1]);
		bad[424] ^= 0x40;
		patchAgyContextUnlock(bad);
	});
	expectCheck("checkpoint.shouldCheckpoint", /checkpoint\.shouldCheckpoint/, () => {
		const bad = fixture(layouts[1]);
		bad[512 + 44] ^= 0x40;
		patchAgyContextUnlock(bad);
	});
	expectCheck("stepcompactor.CompactIfNeeded", /stepcompactor\.CompactIfNeeded/, () => {
		const bad = fixture(layouts[1]);
		bad[stepBase + 72] ^= 0x40;
		patchAgyContextUnlock(bad);
	});
	expectCheck("checkpoint-limit", /utils\.GetCheckpointConfig/, () => {
		const bad = fixture(layouts[1]);
		bad[6144 + 272] ^= 0x40;
		patchAgyContextUnlock(bad);
	});
	expectCheck("checkpoint-override", /config\.applyFeatureProviderCheckpointOverrideConfig/, () => {
		const bad = fixture(layouts[1]);
		withSymbols({
			functions: () => new Map([
				["utils.GetCheckpointConfig", { entryOff: 6144, size: 1216 }],
				["config.applyFeatureProviderCheckpointOverrideConfig", { entryOff: 0, size: 256 }],
			]),
		}, () => patchAgyContextUnlock(bad));
	});
	expectCheck("input-legacy", /getMaxTokensForStep/, () => {
		const bad = fixture(layouts[1]);
		bad[steps[0] + selectors[0].selectorOffset] ^= 0x40;
		patchAgyContextUnlock(bad);
	});
	expectCheck("input-serializer", /symbol not found: serializers\.DefaultSerializer\.stepToMessage/, () => {
		withSymbols({
			functions: (data) => {
				const map = defaultFunctions(data);
				map.delete("serializers.DefaultSerializer.stepToMessage");
				return map;
			},
		}, () => patchAgyContextUnlock(fixture(layouts[1])));
	});
	expectCheck("input-serializer", /serializers\.DefaultSerializer\.stepToMessage/, () => {
		const bad = fixture(layouts[1]);
		bad[steps[1] + selectors[1].selectorOffset] ^= 0x40;
		patchAgyContextUnlock(bad);
	});
});
