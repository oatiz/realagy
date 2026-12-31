// The output decorator is only the first MCP clamp. Both trajectory converters
// also limit each rendered tool result. Preserve USER_INPUT policy and only
// change the tool-result cases (legacy MCP oneof 47, Cortex generic tool 132).
import { buildGoFunctions, findGoText } from "./go-symbols.js";
import { inspectExecutable, type BinaryArch } from "./binary-image.js";
import { withPatchCheck } from "./patch-check.js";

const SERIALIZER = "serializers.DefaultSerializer.stepToMessage";
const LEGACY = "chatconverters.(*TrajectoryChatConverter).getMaxTokensForStep";
const hex = (s: string): Buffer => Buffer.from(s.replace(/\s/g, ""), "hex");
const word = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const words = (...ns: number[]): Buffer => Buffer.concat(ns.map(word));
const NOP_ARM = 0xd503201f;

function fail(message: string): never {
	throw new Error(`Cannot derive full-MCP-output agy: ${message}; no bytes were written.`);
}

// A tiny label assembler for bounded replacements; no code caves, new sections,
// stack layout changes, or additional calls. All branches stay inside the slot.
class Slot {
	bytes: number[] = [];
	labels = new Map<string, number>();
	fixups: Array<{ at: number; label: string; arm?: number }> = [];
	put(b: Buffer): void { this.bytes.push(...b); }
	label(name: string): void { this.labels.set(name, this.bytes.length); }
	jump(op: number, label: string): void {
		this.bytes.push(op, 0); this.fixups.push({ at: this.bytes.length - 2, label });
	}
	branch(op: number, label: string): void {
		this.fixups.push({ at: this.bytes.length, label, arm: op }); this.put(word(op));
	}
	finish(size: number, arm = false): Buffer {
		if (this.bytes.length > size) fail("MCP selector replacement does not fit");
		while (this.bytes.length < size) this.put(arm ? word(NOP_ARM) : hex("90"));
		this.label("end");
		const out = Buffer.from(this.bytes);
		for (const f of this.fixups) {
			const to = this.labels.get(f.label);
			if (to === undefined) fail("unresolved MCP selector branch");
			if (f.arm !== undefined) {
				const delta = to - f.at;
				if (delta % 4 !== 0) fail("unaligned MCP selector branch");
				const b = f.arm === 0x14000000
					? f.arm | ((delta / 4) & 0x03ffffff)
					: f.arm | (((delta / 4) & 0x7ffff) << 5);
				out.writeUInt32LE(b >>> 0, f.at);
			} else {
				const delta = to - f.at - 2;
				if (delta < -128 || delta > 127) fail("MCP selector branch out of range");
				out.writeInt8(delta, f.at + 1);
			}
		}
		return out;
	}
}

const ARM_SERIALIZER_SIZE = 28;
const X64_SERIALIZER = hex("83fa0e750a488bbc2438020000eb1183fa17750431ffeb08488bbc2430020000");
const X64_LEGACY = hex("83f808740583f8137526488b4c2420488b094885c97412488b49780f1f4400004885c974048b09eb0231c94863c9eb05488b4c2408");
const ARM_LEGACY = words(
	0x7100201f, 0x54000060, 0x71004c1f, 0x54000161,
	0xf94017e1, 0xf9400021, 0xb40000a1, 0xf9403c21,
	0xb4000061, 0xb9800021, 0x14000002, 0xaa1f03e1,
	0x93407c22, 0x14000002, 0xf9400be2,
);

// Safe Go ARM64 GP registers: x0..x17 and x19..x26 (excludes platform x18,
// Go REGTMP x27, goroutine g x28, FP x29, LR x30, and SP/XZR x31).
type ArmSerializerRegs = { type: number; ordinary: number; result: number };
const isSafeArm64Reg = (reg: number): boolean => reg >= 0 && reg <= 26 && reg !== 18;
const armCmpWImm = (reg: number, imm12: number): number => (0x7100001f | (imm12 << 10) | (reg << 5)) >>> 0;
const armMovX = (dst: number, src: number): number => (0xaa0003e0 | (src << 16) | dst) >>> 0;
const armCselEq = (dst: number, whenEq: number, whenNe: number): number =>
	(0x9a800000 | (whenNe << 16) | (whenEq << 5) | dst) >>> 0;

function armSerializerOriginal({ type, ordinary, result }: ArmSerializerRegs, unlocked: boolean): Buffer {
	return words(
		armCmpWImm(type, 14),
		unlocked ? 0x54000060 : 0x540000c0,
		armCmpWImm(type, 23),
		0x54000061,
		armMovX(result, 31),
		0x14000002,
		armMovX(result, ordinary),
	);
}

function armSerializerSlot({ type, ordinary, result }: ArmSerializerRegs, unlocked: boolean): Buffer {
	// x<result> holds the user limit on entry, x<ordinary> the ordinary limit, w<type> the step type.
	return words(
		armCmpWImm(type, 14),
		armCselEq(result, unlocked ? 31 : result, ordinary),
		armCmpWImm(type, 23),
		armCselEq(result, 31, result),
		armCmpWImm(type, 132),
		armCselEq(result, 31, result),
		NOP_ARM,
	);
}

function matchArm64Serializer(body: Buffer, at: number, userInputUnlocked: boolean): Buffer | undefined {
	const compare = body.readUInt32LE(at);
	const merge = body.readUInt32LE(at + ARM_SERIALIZER_SIZE);
	if (((compare & 0xfffffc1f) >>> 0) !== 0x7100381f || ((merge & 0xfffffc1f) >>> 0) !== 0xf100001f) return undefined;
	const type = (compare >>> 5) & 31;
	const result = (merge >>> 5) & 31;
	const patched = body.readUInt32LE(at + 24) === NOP_ARM;
	const ordinary = (body.readUInt32LE(at + (patched ? 4 : 24)) >>> 16) & 31;
	if (!isSafeArm64Reg(type) || !isSafeArm64Reg(ordinary) || !isSafeArm64Reg(result)) return undefined;
	if (type === ordinary || type === result || ordinary === result) return undefined;
	const regs = { type, ordinary, result };
	const replacement = armSerializerSlot(regs, userInputUnlocked);
	const expected = patched ? replacement : armSerializerOriginal(regs, userInputUnlocked);
	return body.subarray(at, at + ARM_SERIALIZER_SIZE).equals(expected) ? replacement : undefined;
}

function x64SerializerSlot(unlocked: boolean): Buffer {
	const s = new Slot();
	if (unlocked) {
		s.put(hex("31ff83fa0e")); s.jump(0x74, "end");
		s.put(hex("83fa17")); s.jump(0x74, "end");
		s.put(hex("81fa84000000")); s.jump(0x74, "end");
		s.put(hex("488bbc2430020000"));
	} else {
		// Subtracting 23 makes both comparisons fit signed imm8. EDX is dead
		// at the merge; RDI alone carries the selected cap to the native test.
		s.put(hex("31ff83ea17")); s.jump(0x74, "end");
		s.put(hex("83fa6d")); s.jump(0x74, "end");
		s.put(hex("488bbc243002000083faf7480f44bc2438020000"));
	}
	return s.finish(X64_SERIALIZER.length);
}

function legacySlot(arch: BinaryArch, unlocked: boolean, userLimitLoad: number): Buffer {
	const s = new Slot();
	if (arch === "arm64") {
		s.put(word(0x7100bc1f)); s.branch(0x54000000, "zero"); // WhichStep == 47
		s.put(word(0x7100201f));
		if (unlocked) {
			s.branch(0x54000000, "zero");
			s.put(word(0x71004c1f)); s.branch(0x54000000, "zero");
		} else {
			// cmp 8; ccmp 19,#Z,ne combines the two native USER_INPUT cases.
			s.put(word(0x7a531804)); s.branch(0x54000001, "ordinary");
			s.put(words(0xf94017e1, 0xf9400021));
			s.branch(0xb4000001, "zero"); // cbz x1
			s.put(word(userLimitLoad)); s.branch(0xb4000001, "zero");
			s.put(word(0xb9800022)); s.branch(0x14000000, "end"); // ldrsw x2,[x1]
		}
		if (unlocked) s.branch(0x14000000, "ordinary");
		s.label("zero"); s.put(word(0xaa1f03e2)); s.branch(0x14000000, "end");
		s.label("ordinary"); s.put(word(0xf9400be2));
		return s.finish(ARM_LEGACY.length, true);
	}
	s.put(hex("83f82f")); s.jump(0x74, "zero");
	s.put(hex("83f808")); s.jump(0x74, unlocked ? "zero" : "user");
	s.put(hex("83f813")); s.jump(unlocked ? 0x74 : 0x75, unlocked ? "zero" : "ordinary");
	if (!unlocked) {
		s.label("user"); s.put(hex("488b4c2420488b094885c9")); s.jump(0x74, "zero");
		s.put(hex("488b49784885c9")); s.jump(0x74, "zero");
		s.put(hex("486309")); s.jump(0xeb, "end"); // load + sign extend directly
	}
	s.label("ordinary"); s.put(hex("488b4c2408")); s.jump(0xeb, "end");
	s.label("zero"); s.put(hex("31c9")); s.jump(0xeb, "end");
	return s.finish(X64_LEGACY.length);
}

function limitLayout(arch: BinaryArch, kind: "serializer" | "legacy", userInputUnlocked: boolean, modern: boolean) {
	if (kind === "serializer") {
		const original = Buffer.from(X64_SERIALIZER);
		if (userInputUnlocked) original.set(hex("31ff909090909090"), 5);
		return { original, replacement: x64SerializerSlot(userInputUnlocked), merge: hex("4885ff") };
	}
	const original = Buffer.from(arch === "arm64" ? ARM_LEGACY : X64_LEGACY);
	// The legacy user-limit pointer moved from +120 to +128. Match and emit
	// the same load, including when context unlocking is disabled.
	const userLimitLoad = modern ? 0xf9404021 : 0xf9403c21;
	if (modern && arch === "arm64") original.writeUInt32LE(userLimitLoad, 28);
	if (userInputUnlocked) {
		if (arch === "arm64") original.set(words(0xaa1f03e2, 0x1400000a), 16);
		else original.set(hex("31c0e927000000"), 10);
	}
	// Require the native merge instruction too. A coincidental byte sequence
	// elsewhere in a function must not be accepted as a valid selector.
	return {
		original,
		replacement: legacySlot(arch, userInputUnlocked, userLimitLoad),
		merge: arch === "arm64" ? word(0xaa0203e0) : hex("4889c8"),
	};
}

/** Require one slot across all supported layouts, not one per layout. */
export function patchMcpLimitBody(body: Buffer, arch: BinaryArch, kind: "serializer" | "legacy", userInputUnlocked: boolean): { data: Buffer; offset: number } {
	const matches = new Map<number, Buffer>();
	if (arch === "arm64" && kind === "serializer") {
		for (let at = 0; at + ARM_SERIALIZER_SIZE + 4 <= body.length; at += 4) {
			const replacement = matchArm64Serializer(body, at, userInputUnlocked);
			if (replacement) matches.set(at, replacement);
		}
	} else {
		for (const modern of arch === "arm64" ? [false, true] : [false]) {
			const { original, replacement, merge } = limitLayout(arch, kind, userInputUnlocked, modern);
			for (let at = 0; at + original.length + merge.length <= body.length; at += arch === "arm64" ? 4 : 1) {
				if (!body.subarray(at + original.length, at + original.length + merge.length).equals(merge)) continue;
				const slot = body.subarray(at, at + original.length);
				// Both unlocked legacy layouts produce the same bytes at the same offset.
				if (slot.equals(original) || slot.equals(replacement)) matches.set(at, replacement);
			}
		}
	}
	const match = matches.entries().next().value;
	if (matches.size !== 1 || !match) fail(`${kind} MCP limit selector: expected one verified ${arch} layout, found ${matches.size}`);
	const [offset, replacement] = match;
	const data = Buffer.from(body);
	replacement.copy(data, offset);
	return { data, offset };
}

export interface McpSerializationPatchResult {
	data: Buffer;
	gates: Array<{ function: string; offset: number }>;
}

/** Resolve only verified Go functions; never scan unrelated executable bytes. */
export function patchMcpSerialization(source: Buffer, userInputUnlocked = false): McpSerializationPatchResult {
	const text = findGoText(source);
	const functions = buildGoFunctions(source);
	const image = inspectExecutable(source);
	const data = Buffer.from(source);
	const gates: McpSerializationPatchResult["gates"] = [];
	for (const [name, kind, check] of [
		[LEGACY, "legacy", "mcp-legacy"],
		[SERIALIZER, "serializer", "mcp-serializer"],
	] as const) {
		withPatchCheck(check, () => {
			const fn = functions.get(name);
			if (!fn) {
				if (kind === "legacy" && functions.has(SERIALIZER)) return;
				fail(`required MCP serializer symbol not found: ${name}`);
			}
			const offset = text.textOff + fn.entryOff;
			if (fn.size <= 0 || offset < 0 || offset + fn.size > data.length
				|| (text.arch === "arm64" && (offset % 4 !== 0 || fn.size % 4 !== 0))) {
				fail(`invalid function range: ${name}`);
			}
			if (!image.executable.some((region) => offset >= region.offset && offset + fn.size <= region.offset + region.size)) {
				fail(`MCP serializer function is outside executable code: ${name}`);
			}
			const patched = patchMcpLimitBody(data.subarray(offset, offset + fn.size), text.arch, kind, userInputUnlocked);
			patched.data.copy(data, offset);
			gates.push({ function: name, offset: offset + patched.offset });
		});
	}
	return { data, gates };
}
