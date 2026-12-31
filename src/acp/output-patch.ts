// Full MCP output has two gates: the preview decorator and model-input
// serialization. deriveAgy uses patchAgyMcpOutput to bypass both in its private
// executable; patchAgyOutputTruncation below is the decorator-only primitive.
//
// The decorator's conditional "return the original tool" branch becomes an
// unconditional branch to the same target. The serializer patch separately
// preserves non-MCP limits and the selected USER_INPUT policy. Neither changes
// auth, client identity, telemetry, request signing, or session management.
//
// Decorator signatures and symbol-bounded serializer layouts must be uniquely
// recognizable inside executable code. Unknown upgrades fail startup rather
// than patching an unrelated address or silently using an incomplete bypass.

import { inspectExecutable, type ExecutableImage, type ExecutableRegion } from "./binary-image.js";
import { buildGoFunctions, findGoText } from "./go-symbols.js";
import { withPatchCheck } from "./patch-check.js";
import { patchMcpSerialization, type McpSerializationPatchResult } from "./mcp-serialization-patch.js";


interface PatchAdapter {
	prefix: Buffer;
	suffix: Buffer;
	branchOffset: number;
	branchSize: number;
	matchesBranch(data: Buffer, offset: number, region: ExecutableRegion): boolean;
	patch(data: Buffer, offset: number, vaddr: number, executable: readonly ExecutableRegion[]): number;
}

// newOutputTruncationDecorator.func1 (x86-64):
//   test rdx, rdx
//   jle  return_original_tool
//   mov  [rsp+38], rdx
//   mov  eax, 28
// The allocation immediate and following stores make the signature unique.
// The JLE displacement is relocation/version dependent and is a wildcard.
const X64_ADAPTER: PatchAdapter = {
	prefix: Buffer.from([0x48, 0x85, 0xd2, 0x0f, 0x8e]),
	suffix: Buffer.from([0x48, 0x89, 0x54, 0x24, 0x38, 0xb8, 0x28, 0x00, 0x00, 0x00]),
	branchOffset: 3,
	branchSize: 6,
	matchesBranch: () => true,
	patch(data, offset, vaddr, executable) {
		const target = vaddr + 6 + data.readInt32LE(offset + 2);
		assertExecutableTarget(target, executable);
		// JMP rel32 is one byte shorter than JLE rel32. Adjust the displacement
		// and NOP the sixth byte rather than leaving a tail opcode behind.
		data[offset] = 0xe9;
		data.writeInt32LE(target - (vaddr + 5), offset + 1);
		data[offset + 5] = 0x90;
		return target;
	},
};

function arm64BranchDelta(instruction: number): number {
	const immediate = (instruction >>> 5) & 0x7ffff;
	return (immediate & 0x40000 ? immediate - 0x80000 : immediate) * 4;
}

// The same decorator on macOS arm64:
//   cmp x1, #0
//   b.le return_original_tool
//   str x1, [sp, #58]
//   mov x0, #28
// Only the conditional branch becomes B; its target remains unchanged.
const ARM64_ADAPTER: PatchAdapter = {
	prefix: Buffer.from([0x3f, 0x00, 0x00, 0xf1]),
	suffix: Buffer.from([0xe1, 0x2f, 0x00, 0xf9, 0x00, 0x05, 0x80, 0xd2]),
	branchOffset: 4,
	branchSize: 4,
	matchesBranch(data, offset) {
		const instruction = data.readUInt32LE(offset);
		return (instruction & 0xff000010) === 0x54000000 && (instruction & 0xf) === 0xd;
	},
	patch(data, offset, vaddr, executable) {
		const instruction = data.readUInt32LE(offset);
		const target = vaddr + arm64BranchDelta(instruction);
		assertExecutableTarget(target, executable);
		const delta = target - vaddr;
		if (delta % 4 !== 0 || delta < -0x8000000 || delta > 0x7fffffc) {
			throw new Error("Cannot derive full-MCP-output agy: ARM64 branch target is out of range; no bytes were written.");
		}
		data.writeUInt32LE(0x14000000 | ((delta / 4) & 0x03ffffff), offset);
		return target;
	},
};

// 1.6.4 newOutputTruncationDecoratorWithMode: the byte count now lives in
// x2. Verify the branch and the complete return of the original tool pair.
const RETURN_TOOL_164 = Buffer.from("e08747a9fd835ff8fe0747f8c0035fd6", "hex");
const ARM64_ADAPTER_164: PatchAdapter = {
	...ARM64_ADAPTER,
	prefix: Buffer.from("027c40935f0000f1", "hex"), // sxtw x2,w0; cmp x2,#0
	suffix: Buffer.from("e22300f9e0077cb2", "hex"), // str x2,[sp,#64]; mov x0,#48
	branchOffset: 8,
	matchesBranch(data, offset, region) {
		if (offset % 4 || !ARM64_ADAPTER.matchesBranch(data, offset, region)) return false;
		const target = offset + arm64BranchDelta(data.readUInt32LE(offset));
		const end = target + RETURN_TOOL_164.length;
		if (target < offset + this.branchSize + this.suffix.length || end > region.offset + region.size
			|| !data.subarray(target, end).equals(RETURN_TOOL_164)) return false;
		const text = findGoText(data);
		const fn = buildGoFunctions(data).get("tooldecorators.newOutputTruncationDecoratorWithMode.func1");
		if (!fn || text.textOff !== region.offset || text.textVa !== region.vaddr || fn.entryOff % 4 || fn.size % 4) return false;
		const start = text.textOff + fn.entryOff;
		return start <= offset - this.branchOffset && end <= start + fn.size && start + fn.size <= region.offset + region.size;
	},
};

export interface OutputPatchResult {
	data: Buffer;
	format: ExecutableImage["format"];
	arch: ExecutableImage["arch"];
	/** File offset of the replaced conditional branch. */
	offset: number;
	/** Original and patched control flow both reach this virtual address. */
	target: number;
}

function assertExecutableTarget(target: number, executable: readonly ExecutableRegion[]): void {
	if (!executable.some((item) => target >= item.vaddr && target < item.vaddr + item.size)) {
		throw new Error("Cannot derive full-MCP-output agy: decorator branch target is outside executable memory; no bytes were written.");
	}
}

function adaptersFor(image: ExecutableImage): PatchAdapter[] {
	if ((image.format === "elf" || image.format === "pe") && image.arch === "x64") return [X64_ADAPTER];
	if (image.format === "macho" && image.arch === "arm64") return [ARM64_ADAPTER, ARM64_ADAPTER_164];
	throw new Error("Cannot derive full-MCP-output agy: supported targets are Windows x64, Linux x64, and macOS arm64; no bytes were written.");
}

function signatureMatches(data: Buffer, image: ExecutableImage, adapter: PatchAdapter): Array<{ offset: number; region: ExecutableRegion }> {
	const matches: Array<{ offset: number; region: ExecutableRegion }> = [];
	for (const region of image.executable) {
		const end = region.offset + region.size;
		let from = region.offset;
		while (from < end) {
			const offset = data.indexOf(adapter.prefix, from);
			const suffixAt = offset + adapter.branchOffset + adapter.branchSize;
			if (offset < 0 || suffixAt + adapter.suffix.length > end) break;
			if (data.subarray(suffixAt, suffixAt + adapter.suffix.length).equals(adapter.suffix)
				&& adapter.matchesBranch(data, offset + adapter.branchOffset, region)) {
				matches.push({ offset, region });
				if (matches.length > 1) return matches;
			}
			from = offset + 1;
		}
	}
	return matches;
}

/** Patch a recognised agy image in memory, preserving the branch target. */
export function patchAgyOutputTruncation(source: Buffer): OutputPatchResult {
	const image = inspectExecutable(source);
	const matches = adaptersFor(image).flatMap(adapter => signatureMatches(source, image, adapter).map(hit => ({ ...hit, adapter })));
	if (matches.length !== 1) {
		throw new Error(`Cannot derive full-MCP-output agy: expected one output-decorator signature, found ${matches.length}. This agy version needs a verified adapter; no bytes were written.`);
	}
	const [{ offset: signatureOffset, region, adapter }] = matches;
	const offset = signatureOffset + adapter.branchOffset;
	const vaddr = region.vaddr + offset - region.offset;
	const data = Buffer.from(source);
	const target = adapter.patch(data, offset, vaddr, image.executable);
	return { data, format: image.format, arch: image.arch, offset, target };
}

/** Complete MCP bypass: decorator plus both native model-input serializers.
 * Apply after context unlocking, and preserve its USER_INPUT decision. */
export function patchAgyMcpOutput(source: Buffer, userInputUnlocked = false): OutputPatchResult & { serialization: McpSerializationPatchResult["gates"] } {
	const decorator = withPatchCheck("output-decorator", () => patchAgyOutputTruncation(source));
	const serialization = withPatchCheck("mcp-serialization", () => patchMcpSerialization(decorator.data, userInputUnlocked));
	return { ...decorator, data: serialization.data, serialization: serialization.gates };
}
