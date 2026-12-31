import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "vitest";
import { patchMcpLimitBody, patchMcpSerialization } from "../src/acp/mcp-serialization-patch.js";
import { failedPatchCheck, type PatchCheck } from "../src/acp/patch-check.js";
import type { BinaryArch } from "../src/acp/binary-image.js";
import { machoArm64Binary } from "./fixtures/arm64-go.js";

type Vector = { platform: string; arch: BinaryArch; kind: "serializer" | "legacy"; selectorOffset: number; selectorSize: number; native: string; contextUnlocked: string };
const vectors = ["1.5.9", "1.6.4"].flatMap((version) =>
	JSON.parse(fs.readFileSync(new URL(`./fixtures/mcp-limit-selectors-${version}.json`, import.meta.url), "utf8")) as Vector[]);

// Execute the emitted selector instructions, not a restatement of its intended
// decision table. This keeps tests portable without executing foreign binaries.
function executeX64(code: Buffer, type: number, legacy: boolean, config: boolean): number {
	let pc = 0, eax = type, edx = type, rcx = 0, rdi = 0, equal = false;
	for (let steps = 0; pc < code.length && steps < 100; steps++) {
		const starts = (h: string) => code.subarray(pc, pc + h.length / 2).toString("hex") === h;
		if (starts("90")) pc++;
		else if (starts("31ff")) { rdi = 0; pc += 2; }
		else if (starts("31c9")) { rcx = 0; pc += 2; }
		else if (starts("83ea")) { edx = (edx - code.readInt8(pc + 2)) | 0; equal = edx === 0; pc += 3; }
		else if (starts("83fa") || starts("83f8")) { equal = (code[pc + 1] === 0xfa ? edx : eax) === code.readInt8(pc + 2); pc += 3; }
		else if (starts("81fa")) { equal = edx === code.readInt32LE(pc + 2); pc += 6; }
		else if ([0x74, 0x75, 0xeb].includes(code[pc]!)) {
			const jump = code[pc] === 0xeb || (code[pc] === 0x74 ? equal : !equal);
			pc += 2 + (jump ? code.readInt8(pc + 1) : 0);
		} else if (starts("488bbc24")) { rdi = code.readUInt32LE(pc + 4) === 0x238 ? 65536 : 16384; pc += 8; }
		else if (starts("480f44bc24")) { if (equal) rdi = code.readUInt32LE(pc + 5) === 0x238 ? 65536 : 16384; pc += 9; }
		else if (starts("488b4c24")) { rcx = code[pc + 4] === 0x20 ? 100 : 16384; pc += 5; }
		else if (starts("488b09")) { rcx = config ? 200 : 0; pc += 3; }
		else if (starts("4885c9")) { equal = rcx === 0; pc += 3; }
		else if (starts("488b4978")) { rcx = config ? 300 : 0; pc += 4; }
		else if (starts("486309")) { assert.equal(rcx, 300); rcx = 65536; pc += 3; }
		else assert.fail(`Unexpected x64 instruction at ${pc}: ${code.subarray(pc).toString("hex")}`);
	}
	assert.equal(pc, code.length, "branches must merge at the native instruction after the slot");
	return legacy ? rcx : rdi;
}

type ArmRoles = { type: number; ordinary: number; result: number };
const LEGACY_SYM = "chatconverters.(*TrajectoryChatConverter).getMaxTokensForStep";
const SERIALIZER_SYM = "serializers.DefaultSerializer.stepToMessage";
const u32 = (...words: number[]): Buffer => {
	const buf = Buffer.alloc(words.length * 4);
	words.forEach((w, i) => buf.writeUInt32LE(w >>> 0, i * 4));
	return buf;
};
const cmpW = (reg: number, imm: number) => (0x7100001f | (imm << 10) | (reg << 5)) >>> 0;
const cmpX0 = (reg: number) => (0xf100001f | (reg << 5)) >>> 0;
const movX = (dst: number, src: number) => (0xaa0003e0 | (src << 16) | dst) >>> 0;
const cselEq = (dst: number, eq: number, ne: number) => (0x9a800000 | (ne << 16) | (eq << 5) | dst) >>> 0;

const armSerializerBody = ({ type, ordinary, result }: ArmRoles, unlocked: boolean, padBefore = 8, padAfter = 4): Buffer =>
	Buffer.concat([
		Buffer.alloc(padBefore),
		u32(cmpW(type, 14), unlocked ? 0x54000060 : 0x540000c0, cmpW(type, 23), 0x54000061, movX(result, 31), 0x14000002, movX(result, ordinary), cmpX0(result)),
		Buffer.alloc(padAfter),
	]);

const armPatchedSerializerBody = ({ type, ordinary, result }: ArmRoles, unlocked: boolean): Buffer =>
	u32(cmpW(type, 14), cselEq(result, unlocked ? 31 : result, ordinary), cmpW(type, 23), cselEq(result, 31, result), cmpW(type, 132), cselEq(result, 31, result), 0xd503201f, cmpX0(result));

function executeArm(code: Buffer, type: number, vector: Pick<Vector, "platform" | "kind">, config: boolean, roles?: ArmRoles): number {
	const modern = vector.platform === "macOS 1.6.4";
	const regs = Array.from({ length: 32 }, (_, i) => -100 - i);
	const target = roles ?? (modern ? { type: 8, ordinary: 5, result: 6 } : { type: 5, ordinary: 3, result: 4 });
	if (vector.kind === "legacy") {
		regs[0] = type;
	} else {
		regs[target.ordinary] = 16384;
		regs[target.result] = 65536;
		regs[target.type] = type;
	}
	const initial = [...regs];
	const reg = (r: number) => r === 31 ? 0 : regs[r]!;
	let pc = 0, equal = false;
	for (let steps = 0; pc < code.length && steps < 100; steps++) {
		const ins = code.readUInt32LE(pc), rd = ins & 31;
		const imm19 = ((ins >>> 5) & 0x7ffff) << 13 >> 13;
		if ((ins & 0xffc0001f) >>> 0 === 0x7100001f) { equal = reg((ins >>> 5) & 31) === ((ins >>> 10) & 0xfff); pc += 4; }
		else if (ins === 0x7a531804) { equal = equal || regs[0] === 19; pc += 4; }
		else if ((ins & 0xff000010) >>> 0 === 0x54000000) { pc += ((ins & 15) === 0 ? equal : !equal) ? imm19 * 4 : 4; }
		else if ((ins & 0xff000000) >>> 0 === 0xb4000000) { pc += reg(rd) === 0 ? imm19 * 4 : 4; }
		else if ((ins & 0xfc000000) >>> 0 === 0x14000000) { pc += ((ins & 0x3ffffff) << 6 >> 6) * 4; }
		else if ((ins & 0xffe0fc00) >>> 0 === 0x9a800000) { regs[rd] = reg(equal ? (ins >>> 5) & 31 : (ins >>> 16) & 31); pc += 4; }
		else if ((ins & 0xffffffe0) >>> 0 === 0xaa1f03e0) { regs[rd] = 0; pc += 4; }
		else if (ins === 0xf94017e1) { regs[1] = 100; pc += 4; }
		else if (ins === 0xf9400021) { regs[1] = config ? 200 : 0; pc += 4; }
		else if (ins === (modern ? 0xf9404021 : 0xf9403c21)) { regs[1] = config ? 300 : 0; pc += 4; }
		else if (ins === 0xb9800022) { assert.equal(regs[1], 300); regs[2] = 65536; pc += 4; }
		else if (ins === 0xf9400be2) { regs[2] = 16384; pc += 4; }
		else if (ins === 0xd503201f) pc += 4;
		else assert.fail(`Unexpected arm64 instruction at ${pc}: ${ins.toString(16)}`);
	}
	assert.equal(pc, code.length);
	if (vector.kind === "serializer") {
		for (let i = 0; i < 32; i++) if (i !== target.result) assert.equal(regs[i], initial[i], `clobbered x${i}`);
	}
	return regs[vector.kind === "legacy" ? 2 : target.result]!;
}

for (const vector of vectors) {
	for (const unlocked of [false, true]) {
		test(`${vector.platform} ${vector.kind}: MCP alone is uncapped, user unlock=${unlocked}`, () => {
			const before = Buffer.from(unlocked ? vector.contextUnlocked : vector.native, "hex");
			const original = Buffer.from(before);
			const patched = patchMcpLimitBody(before, vector.arch, vector.kind, unlocked);
			assert.deepEqual(before, original);
			assert.equal(patched.offset, vector.selectorOffset);
			const end = patched.offset + vector.selectorSize;
			assert.deepEqual(patched.data.subarray(0, patched.offset), before.subarray(0, patched.offset));
			assert.deepEqual(patched.data.subarray(end), before.subarray(end));
			assert.deepEqual(patchMcpLimitBody(patched.data, vector.arch, vector.kind, unlocked).data, patched.data);
			const code = patched.data.subarray(patched.offset, end);
			for (const config of [false, true]) for (let type = 0; type < 512; type++) {
				const user = vector.kind === "legacy" ? type === 8 || type === 19 : type === 14;
				const exempt = vector.kind === "legacy" ? type === 47 : type === 23 || type === 132;
				const expected = exempt || (user && (unlocked || (vector.kind === "legacy" && !config))) ? 0 : user ? 65536 : 16384;
				const actual = vector.arch === "arm64" ? executeArm(code, type, vector, config) : executeX64(code, type, vector.kind === "legacy", config);
				assert.equal(actual, expected, `step ${type}, config=${config}`);
			}
		});
	}
}

test("unknown, ambiguous, mismatched-policy, and truncated selectors fail closed", () => {
	for (const v of vectors) {
		const original = Buffer.from(v.native, "hex");
		assert.throws(() => patchMcpLimitBody(Buffer.alloc(100), v.arch, v.kind, false), /found 0/);
		assert.throws(() => patchMcpLimitBody(Buffer.concat([original, original]), v.arch, v.kind, false), /found 2/);
		assert.throws(() => patchMcpLimitBody(original, v.arch, v.kind, true), /found 0/);
		assert.throws(() => patchMcpLimitBody(original.subarray(0, v.selectorOffset + v.selectorSize), v.arch, v.kind, false), /found 0/);
		assert.deepEqual(original, Buffer.from(v.native, "hex"));
	}
	for (const kind of ["legacy", "serializer"] as const) {
		const mixed = vectors.filter((v) => v.arch === "arm64" && v.kind === kind).map((v) => Buffer.from(v.native, "hex"));
		assert.throws(() => patchMcpLimitBody(Buffer.concat(mixed), "arm64", kind, false), /found 2/);
	}
	assert.throws(() => patchMcpSerialization(Buffer.alloc(100)), /expected ELF/);
});

test("arm64 serializer preserves exact emitted bytes for 1.5.9 and 1.6.4", () => {
	const expected: Record<string, [string, string]> = {
		"macos-arm64": [
			"bf3800718400839abf5c0071e403849abf100271e403849a1f2003d5",
			"bf380071e403839abf5c0071e403849abf100271e403849a1f2003d5",
		],
		"macOS 1.6.4": [
			"1f390071c600859a1f5d0071e603869a1f110271e603869a1f2003d5",
			"1f390071e603859a1f5d0071e603869a1f110271e603869a1f2003d5",
		],
	};
	for (const v of vectors.filter((item) => item.arch === "arm64" && item.kind === "serializer")) {
		for (const unlocked of [false, true]) {
			const before = Buffer.from(unlocked ? v.contextUnlocked : v.native, "hex");
			const patched = patchMcpLimitBody(before, "arm64", "serializer", unlocked);
			const slot = patched.data.subarray(patched.offset, patched.offset + v.selectorSize).toString("hex");
			assert.equal(slot, expected[v.platform]![unlocked ? 1 : 0]);
		}
	}
});

test("arm64 serializer derives plausible safe GP register roles and passes execution oracle", () => {
	const cases: Array<{ roles: ArmRoles; padBefore: number; padAfter: number }> = [
		{ roles: { type: 0, ordinary: 1, result: 2 }, padBefore: 0, padAfter: 0 },
		{ roles: { type: 9, ordinary: 10, result: 11 }, padBefore: 12, padAfter: 8 },
		{ roles: { type: 16, ordinary: 17, result: 19 }, padBefore: 4, padAfter: 4 },
		{ roles: { type: 26, ordinary: 25, result: 24 }, padBefore: 8, padAfter: 12 },
		{ roles: { type: 2, ordinary: 12, result: 0 }, padBefore: 16, padAfter: 0 },
	];
	for (const { roles, padBefore, padAfter } of cases) {
		for (const unlocked of [false, true]) {
			const before = armSerializerBody(roles, unlocked, padBefore, padAfter);
			const snapshot = Buffer.from(before);
			const patched = patchMcpLimitBody(before, "arm64", "serializer", unlocked);
			assert.deepEqual(before, snapshot);
			assert.equal(patched.offset, padBefore);
			assert.deepEqual(patched.data.subarray(0, padBefore), before.subarray(0, padBefore));
			assert.deepEqual(patched.data.subarray(padBefore + 28), before.subarray(padBefore + 28));
			const code = patched.data.subarray(padBefore, padBefore + 28);
			assert.deepEqual(code, armPatchedSerializerBody(roles, unlocked).subarray(0, 28));
			assert.deepEqual(patchMcpLimitBody(patched.data, "arm64", "serializer", unlocked), patched);
			assert.throws(() => patchMcpLimitBody(patched.data, "arm64", "serializer", !unlocked), /found 0/);
			for (let type = 0; type < 512; type++) {
				const expected = type === 23 || type === 132 || (type === 14 && unlocked) ? 0 : type === 14 ? 65536 : 16384;
				assert.equal(executeArm(code, type, { platform: "arm64-custom", kind: "serializer" }, false, roles), expected, `step ${type}`);
			}
		}
	}
});

test("arm64 serializer rejects unsafe, aliased, inconsistent, mutated, unaligned, and ambiguous layouts", () => {
	const reject = (body: Buffer, unlocked = false, pattern = /found 0/) => {
		const snapshot = Buffer.from(body);
		assert.throws(() => patchMcpLimitBody(body, "arm64", "serializer", unlocked), pattern);
		assert.deepEqual(body, snapshot);
	};
	const roles: ArmRoles = { type: 9, ordinary: 10, result: 11 };

	for (const bad of [18, 27, 28, 29, 30, 31]) {
		for (const candidate of [
			{ type: bad, ordinary: 10, result: 11 },
			{ type: 9, ordinary: bad, result: 11 },
			{ type: 9, ordinary: 10, result: bad },
		]) {
			for (const unlocked of [false, true]) {
				reject(armSerializerBody(candidate, unlocked), unlocked);
				reject(armPatchedSerializerBody(candidate, unlocked), unlocked);
			}
		}
	}

	for (const aliased of [
		{ type: 9, ordinary: 9, result: 11 },
		{ type: 9, ordinary: 10, result: 9 },
		{ type: 9, ordinary: 11, result: 11 },
	]) {
		for (const unlocked of [false, true]) {
			reject(armSerializerBody(aliased, unlocked), unlocked);
			reject(armPatchedSerializerBody(aliased, unlocked), unlocked);
		}
	}

	for (const unlocked of [false, true]) {
		// Only the ordinary limit register occurs once. Changing that field can
		// produce another valid allocation. All other one-bit changes must fail.
		for (const [slot, ordinaryAt] of [
			[armSerializerBody(roles, unlocked, 0, 0), 24],
			[armPatchedSerializerBody(roles, unlocked), 4],
		] as const) {
			for (let bit = 0; bit < slot.length * 8; bit++) {
				if (bit >= ordinaryAt * 8 + 16 && bit < ordinaryAt * 8 + 21) continue;
				const changed = Buffer.from(slot);
				changed[bit >> 3] ^= 1 << (bit & 7);
				reject(changed, unlocked);
			}
		}
	}

	reject(armSerializerBody(roles, false, 0, 0).subarray(0, 31));
	reject(armSerializerBody(roles, false, 0, 0).subarray(0, 28));
	reject(Buffer.concat([Buffer.alloc(2), armSerializerBody(roles, false, 0, 2)]));

	const other: ArmRoles = { type: 13, ordinary: 14, result: 15 };
	reject(Buffer.concat([armSerializerBody(roles, false), armSerializerBody(other, false)]), false, /found 2/);
	reject(Buffer.concat([armSerializerBody(roles, false), armPatchedSerializerBody(roles, false)]), false, /found 2/);
	reject(Buffer.concat([armSerializerBody(roles, true), armPatchedSerializerBody(other, true)]), true, /found 2/);
});

test("serialization errors identify the affected Go function without changing the source", () => {
	const legacy164 = vectors.find((v) => v.platform === "macOS 1.6.4" && v.kind === "legacy")!;
	const legacyNative = Buffer.from(legacy164.native, "hex");
	const legacyUnlocked = Buffer.from(legacy164.contextUnlocked, "hex");
	const customRoles: ArmRoles = { type: 10, ordinary: 11, result: 12 };
	const serNative = armSerializerBody(customRoles, false);
	const serUnlocked = armSerializerBody(customRoles, true);

	const expectCheck = (source: Buffer, unlocked: boolean, check: PatchCheck | undefined, message: RegExp) => {
		const snapshot = Buffer.from(source);
		let caught: unknown;
		try {
			patchMcpSerialization(source, unlocked);
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof Error, "expected patchMcpSerialization to throw");
		assert.match(caught.message, message);
		assert.equal(failedPatchCheck(caught), check);
		assert.deepEqual(source, snapshot);
	};

	for (const [unlocked, legBody, serBody] of [[false, legacyNative, serNative], [true, legacyUnlocked, serUnlocked]] as const) {
		const bin = machoArm64Binary([
			{ name: LEGACY_SYM, entryOff: 0, size: legBody.length, body: legBody },
			{ name: SERIALIZER_SYM, entryOff: 0x80, size: serBody.length, body: serBody },
		]);
		const patched = patchMcpSerialization(bin, unlocked);
		assert.equal(patched.gates.length, 2);
		assert.deepEqual(patchMcpSerialization(patched.data, unlocked).data, patched.data);
	}
	const serializerOnly = machoArm64Binary([{ name: SERIALIZER_SYM, entryOff: 0x40, size: serNative.length, body: serNative }]);
	assert.deepEqual(patchMcpSerialization(serializerOnly, false).gates, [{ function: SERIALIZER_SYM, offset: 0x240 + 8 }]);

	expectCheck(machoArm64Binary([{ name: "runtime.main", entryOff: 0, size: 16 }]), false, "mcp-legacy", /symbol not found/);
	expectCheck(machoArm64Binary([{ name: LEGACY_SYM, entryOff: 0, size: legacyNative.length, body: legacyNative }]), false, "mcp-serializer", /symbol not found/);

	const validSer = { name: SERIALIZER_SYM, entryOff: 0x80, size: serNative.length, body: serNative };
	expectCheck(machoArm64Binary([{ name: LEGACY_SYM, entryOff: 0, size: 0 }, validSer]), false, "mcp-legacy", /invalid function range/);
	expectCheck(machoArm64Binary([{ name: LEGACY_SYM, entryOff: 0x100000, size: 0x40 }, validSer]), false, "mcp-legacy", /invalid function range/);
	expectCheck(machoArm64Binary([{ name: LEGACY_SYM, entryOff: 2, size: legacyNative.length }, validSer]), false, "mcp-legacy", /invalid function range/);
	expectCheck(machoArm64Binary([{ name: LEGACY_SYM, entryOff: 0x200, size: 0x40 }, validSer]), false, "mcp-legacy", /outside executable code/);
	expectCheck(machoArm64Binary([{ name: LEGACY_SYM, entryOff: 0, size: 0x60 }, validSer]), false, "mcp-legacy", /found 0/);

	const validLeg = { name: LEGACY_SYM, entryOff: 0, size: legacyNative.length, body: legacyNative };
	expectCheck(machoArm64Binary([validLeg, { name: SERIALIZER_SYM, entryOff: 0x80, size: 0 }]), false, "mcp-serializer", /invalid function range/);
	expectCheck(machoArm64Binary([validLeg, { name: SERIALIZER_SYM, entryOff: 0x100000, size: 0x40 }]), false, "mcp-serializer", /invalid function range/);
	expectCheck(machoArm64Binary([validLeg, { name: SERIALIZER_SYM, entryOff: 0x82, size: serNative.length }]), false, "mcp-serializer", /invalid function range/);
	expectCheck(machoArm64Binary([validLeg, { name: SERIALIZER_SYM, entryOff: 0x200, size: 0x40 }]), false, "mcp-serializer", /outside executable code/);
	expectCheck(machoArm64Binary([validLeg, { name: SERIALIZER_SYM, entryOff: 0x80, size: serUnlocked.length, body: serUnlocked }]), false, "mcp-serializer", /found 0/);

	expectCheck(Buffer.alloc(100), false, undefined, /expected ELF/);
});
