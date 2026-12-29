// agy 1.5.9 budgets MCP declarations alongside other non-rule customizations.
// A large eager Pi catalog can therefore silently lose tools. Raise that budget
// in the private derivative only; the separate rules budget is untouched.
import { createHash } from "node:crypto";
import { decodeBlTarget } from "./arm64.js";
import { inspectExecutable, type BinaryArch } from "./binary-image.js";
import { buildGoFunctions, findGoText, type GoFunctions } from "./go-symbols.js";

const FUNCTION = "customizations.(*Manager).computeTruncatedCustomizations";
const APPLY_TRUNCATION = "customizations.(*Manager).applyTruncation";
const APPLY_TRUNCATION_SIZE = 1536;
const APPLY_TRUNCATION_SELECTOR_OFFSET = 124;
const APPLY_TRUNCATION_HEAD_HASH = "46273578693d7711f6aa9a1c6fd97eff4d14357eb023d8aae9d34b96beb12439";
const APPLY_TRUNCATION_CALLS = [
	[352, "customizations.NewTokenCustomizationInput"],
	[356, "tokens.ComputeCustomizationBreakdown"],
	[384, "customizations.truncateLeavesFromBreakdownWithExempt"],
] as const;
export const CUSTOMIZATION_BUDGET = 200_000;
const bytes = (hex: string): Buffer => Buffer.from(hex, "hex");
// These include the following rules-budget selector's entry, so an accidental
// match elsewhere or a changed branch target is rejected rather than patched.
const X64 = bytes("4585c97e374885d274064c8b4a08eb034531c94d85c974194d8b89000100004d85c97408458b094885d2eb194885d2eb034885d241b900000000eb094885d241b9204e000074084c8b52086690eb03");
const ARM64 = bytes("ff0000718d010054660000b4c70440f902000014e7031faaa70000b4e78040f9670000b4e70080b904000014e7031faa0200001407c489d2660000b4c80440f9");

function unverifiedApplyTruncation(reason: string): never {
	throw new Error(`Cannot derive customization-budget agy: unverified applyTruncation build (${reason}); no bytes were written.`);
}

function verifyApplyTruncation(body: Buffer, selectorOffset: number, entryOff: number, textSize: number, functions: GoFunctions): void {
	if (selectorOffset !== APPLY_TRUNCATION_SELECTOR_OFFSET) {
		unverifiedApplyTruncation(`expected selector at offset ${APPLY_TRUNCATION_SELECTOR_OFFSET}, found ${selectorOffset}`);
	}
	// Linkers relocate BL instructions. Check those by target and fingerprint
	// all other instructions through the call that consumes the two budgets.
	const native = Buffer.from(body);
	ARM64.copy(native, selectorOffset);
	const hash = createHash("sha256");
	let from = 0;
	for (const [callOffset, symbol] of APPLY_TRUNCATION_CALLS) {
		const callee = functions.get(symbol);
		if (!callee || callee.entryOff + 4 > textSize) unverifiedApplyTruncation(`missing or invalid ${symbol}`);
		const target = decodeBlTarget(entryOff + callOffset, body.readUInt32LE(callOffset));
		if (target !== callee.entryOff) {
			unverifiedApplyTruncation(`BL at offset ${callOffset} does not target ${symbol}`);
		}
		hash.update(native.subarray(from, callOffset));
		from = callOffset + 4;
	}
	if (hash.digest("hex") !== APPLY_TRUNCATION_HEAD_HASH) unverifiedApplyTruncation("budget instructions changed");
}

/** Patch the complete selector, recognizing both native and our exact result. */
export function patchCustomizationBudgetBody(body: Buffer, arch: BinaryArch): { data: Buffer; offset: number } {
	const original = arch === "arm64" ? ARM64 : X64;
	const replacement = Buffer.from(original);
	if (arch === "arm64") {
		// movz/movk x7,200000; b to the following rules selector. The
		// remaining unreachable instructions are kept as verification context.
		replacement.set(bytes("07a881d26700a0f20c000014"), 0);
	} else {
		// Route both the configured and default paths through the raised default.
		replacement[3] = 0xeb;
		replacement.writeUInt32LE(CUSTOMIZATION_BUDGET, 65);
	}
	const matches: number[] = [];
	for (let i = 0; i + original.length <= body.length; i += arch === "arm64" ? 4 : 1) {
		const candidate = body.subarray(i, i + original.length);
		if (candidate.equals(original) || candidate.equals(replacement)) matches.push(i);
	}
	const offset = matches[0];
	if (matches.length !== 1 || offset === undefined) throw new Error(`Cannot derive customization-budget agy: expected one verified ${arch} selector, found ${matches.length}; no bytes were written.`);
	const data = Buffer.from(body);
	replacement.copy(data, offset);
	return { data, offset };
}

export function patchAgyCustomizationBudget(source: Buffer): { data: Buffer; offset: number; layout: "legacy" | "applyTruncation" } {
	const text = findGoText(source);
	const image = inspectExecutable(source);
	const functions = buildGoFunctions(source);
	const legacy = functions.get(FUNCTION);
	const current = functions.get(APPLY_TRUNCATION);
	if (current && (legacy || image.format !== "macho" || image.arch !== "arm64")) {
		throw new Error("Cannot derive customization-budget agy: unverified applyTruncation layout; no bytes were written.");
	}
	const fn = legacy ?? current;
	if (!fn) throw new Error(`Cannot derive customization-budget agy: missing ${FUNCTION}; no bytes were written.`);
	const start = text.textOff + fn.entryOff;
	const region = image.executable.find(({ offset, size }) => offset <= start && start + fn.size <= offset + size);
	if (fn.size <= 0 || !region) {
		throw new Error("Cannot derive customization-budget agy: invalid function range; no bytes were written.");
	}
	if (current && (text.textOff !== region.offset || text.textVa !== region.vaddr
		|| start % 4 !== 0 || (text.textVa + fn.entryOff) % 4 !== 0)) {
		unverifiedApplyTruncation("invalid ARM64 text mapping");
	}
	if (current && fn.size !== APPLY_TRUNCATION_SIZE) {
		unverifiedApplyTruncation(`expected size ${APPLY_TRUNCATION_SIZE}, got ${fn.size}`);
	}
	const body = source.subarray(start, start + fn.size);
	const patch = patchCustomizationBudgetBody(body, image.arch);
	if (current) {
		verifyApplyTruncation(body, patch.offset, fn.entryOff, region.size, functions);
	}
	const data = Buffer.from(source);
	patch.data.copy(data, start);
	return { data, offset: start + patch.offset, layout: current ? "applyTruncation" : "legacy" };
}
