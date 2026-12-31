// Minimal executable inspection for the supported agy output patch. Only mapped
// instruction bytes are searched; offsets and addresses stay format-specific.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type BinaryFormat = "elf" | "pe" | "macho";
export type BinaryArch = "x64" | "arm64";
export type ExecutableRegion = { offset: number; vaddr: number; size: number };
export type ExecutableImage = { format: BinaryFormat; arch: BinaryArch; executable: ExecutableRegion[]; versionHint?: string };

const ELF_MACHINE_X64 = 62;
const ELF_MACHINE_ARM64 = 183;
const PE_MACHINE_X64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;
const MACHO_CPU_X64 = 0x01000007;
const MACHO_CPU_ARM64 = 0x0100000c;
const PE_MEM_EXECUTE = 0x20000000;
const LC_SEGMENT_64 = 0x19;

function boundedSize(totalSize: number, offset: number, size: number): boolean {
	return Number.isSafeInteger(offset) && Number.isSafeInteger(size) && offset >= 0 && size >= 0 && offset + size <= totalSize;
}

function bounded(data: Buffer, offset: number, size: number): boolean {
	return boundedSize(data.length, offset, size);
}

function u64(data: Buffer, offset: number): number {
	const value = data.readBigUInt64LE(offset);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsupported agy binary: executable mapping is too large.");
	return Number(value);
}

function parseElfHeader(header: Buffer, fileSize: number): { arch: BinaryArch; phoff: number; phentsize: number; phnum: number } {
	if (header.length < 64 || fileSize < 64 || header[4] !== 2 || header[5] !== 1) {
		throw new Error("Unsupported agy binary: expected a 64-bit little-endian ELF executable.");
	}
	const machine = header.readUInt16LE(18);
	let arch: BinaryArch;
	if (machine === ELF_MACHINE_X64) arch = "x64";
	else if (machine === ELF_MACHINE_ARM64) arch = "arm64";
	else throw new Error(`Unsupported agy ELF machine: ${machine}.`);
	const phoff = u64(header, 32);
	const phentsize = header.readUInt16LE(54);
	const phnum = header.readUInt16LE(56);
	if (phentsize < 56 || !boundedSize(fileSize, phoff, phentsize * phnum)) {
		throw new Error("Invalid agy ELF program header table.");
	}
	return { arch, phoff, phentsize, phnum };
}

function elfImage(data: Buffer): ExecutableImage {
	const { arch, phoff, phentsize, phnum } = parseElfHeader(data, data.length);
	const executable: ExecutableRegion[] = [];
	for (let index = 0; index < phnum; index++) {
		const header = phoff + index * phentsize;
		if (data.readUInt32LE(header) !== 1 || !(data.readUInt32LE(header + 4) & 1)) continue;
		const offset = u64(data, header + 8);
		const vaddr = u64(data, header + 16);
		const size = u64(data, header + 32);
		if (!bounded(data, offset, size)) throw new Error("Invalid agy ELF executable segment.");
		executable.push({ offset, vaddr, size });
	}
	return { format: "elf", arch, executable };
}

function parsePeHeader(header: Buffer, fileSize: number): { arch: BinaryArch; sections: number; optional: number; table: number } {
	if (header.length < 0x40 || fileSize < 0x40) throw new Error("Invalid agy PE header.");
	const pe = header.readUInt32LE(0x3c);
	if (!boundedSize(fileSize, pe, 24) || !bounded(header, pe, 24) || header.toString("ascii", pe, pe + 4) !== "PE\0\0") {
		throw new Error("Invalid agy PE signature.");
	}
	const machine = header.readUInt16LE(pe + 4);
	let arch: BinaryArch;
	if (machine === PE_MACHINE_X64) arch = "x64";
	else if (machine === PE_MACHINE_ARM64) arch = "arm64";
	else throw new Error(`Unsupported agy PE machine: ${machine}.`);
	const sections = header.readUInt16LE(pe + 6);
	const optionalSize = header.readUInt16LE(pe + 20);
	const optional = pe + 24;
	if (optionalSize < 32 || !boundedSize(fileSize, optional, optionalSize) || !bounded(header, optional, 2) || header.readUInt16LE(optional) !== 0x20b) {
		throw new Error("Unsupported agy binary: expected a PE32+ executable.");
	}
	const table = optional + optionalSize;
	if (!boundedSize(fileSize, table, sections * 40)) throw new Error("Invalid agy PE section table.");
	return { arch, sections, optional, table };
}

function peImage(data: Buffer): ExecutableImage {
	const { arch, sections, optional, table } = parsePeHeader(data, data.length);
	const imageBase = u64(data, optional + 24);
	const executable: ExecutableRegion[] = [];
	for (let index = 0; index < sections; index++) {
		const section = table + index * 40;
		if (!(data.readUInt32LE(section + 36) & PE_MEM_EXECUTE)) continue;
		const vaddr = imageBase + data.readUInt32LE(section + 12);
		const size = data.readUInt32LE(section + 16);
		const offset = data.readUInt32LE(section + 20);
		if (!bounded(data, offset, size) || !Number.isSafeInteger(vaddr)) throw new Error("Invalid agy PE executable section.");
		executable.push({ offset, vaddr, size });
	}
	return { format: "pe", arch, executable };
}

function fixedString(data: Buffer, offset: number): string {
	return data.toString("ascii", offset, offset + 16).replace(/\0.*$/s, "");
}

function parseMachoHeader(header: Buffer, fileSize: number): { arch: BinaryArch; commands: number } {
	if (header.length < 32 || fileSize < 32) throw new Error("Invalid agy Mach-O header.");
	const cpu = header.readUInt32LE(4);
	let arch: BinaryArch;
	if (cpu === MACHO_CPU_X64) arch = "x64";
	else if (cpu === MACHO_CPU_ARM64) arch = "arm64";
	else throw new Error(`Unsupported agy Mach-O CPU: ${cpu}.`);
	const commands = header.readUInt32LE(16);
	const commandBytes = header.readUInt32LE(20);
	if (!boundedSize(fileSize, 32, commandBytes)) throw new Error("Invalid agy Mach-O load commands.");
	return { arch, commands };
}

// Display only. The Go module version is "(devel)". Recent agy releases store
// their printable release string in __noptrdata, not the dependency strings in __TEXT.
function agyVersionHint(buildInfo: Buffer, globals: Buffer): string | undefined {
	if (!buildInfo.includes("path\tgoogle3/third_party/jetski/cmd/cli/cli\n")) return undefined;
	const versions = globals.toString("latin1").matchAll(/(?<![\d.])((?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2})\n\0/g);
	const first = versions.next().value?.[1];
	return versions.next().done ? first : undefined;
}

function machoImage(data: Buffer): ExecutableImage {
	const { arch, commands } = parseMachoHeader(data, data.length);
	const executable: ExecutableRegion[] = [];
	const metadata = new Map<string, Buffer>();
	let ambiguous = false;
	let cursor = 32;
	for (let index = 0; index < commands; index++) {
		if (!bounded(data, cursor, 8)) throw new Error("Invalid agy Mach-O load command.");
		const command = data.readUInt32LE(cursor);
		const size = data.readUInt32LE(cursor + 4);
		if (size < 8 || !bounded(data, cursor, size)) throw new Error("Invalid agy Mach-O load command size.");
		if (command === LC_SEGMENT_64) {
			if (size < 72) throw new Error("Invalid agy Mach-O segment.");
			const sectionCount = data.readUInt32LE(cursor + 64);
			if (!bounded(data, cursor + 72, sectionCount * 80)) throw new Error("Invalid agy Mach-O section table.");
			for (let sectionIndex = 0; sectionIndex < sectionCount; sectionIndex++) {
				const section = cursor + 72 + sectionIndex * 80;
				const name = fixedString(data, section);
				const segment = fixedString(data, section + 16);
				if (arch === "arm64" && segment === "__DATA" && fixedString(data, cursor + 8) === segment
					&& (name === "__go_buildinfo" || name === "__noptrdata")) {
					const start = data.readUInt32LE(section + 48);
					const length = Number(data.readBigUInt64LE(section + 40));
					if (metadata.has(name) || section + 80 > cursor + size || !bounded(data, start, length)) ambiguous = true;
					else metadata.set(name, data.subarray(start, start + Math.min(length, 8192)));
				}
				if (name !== "__text" || segment !== "__TEXT") continue;
				const vaddr = u64(data, section + 32);
				const sectionSize = u64(data, section + 40);
				const offset = data.readUInt32LE(section + 48);
				if (!bounded(data, offset, sectionSize)) throw new Error("Invalid agy Mach-O text section.");
				executable.push({ offset, vaddr, size: sectionSize });
			}
		}
		cursor += size;
	}
	const info = metadata.get("__go_buildinfo"), globals = metadata.get("__noptrdata");
	const versionHint = !ambiguous && info && globals ? agyVersionHint(info, globals) : undefined;
	return { format: "macho", arch, executable, ...(versionHint && { versionHint }) };
}

/** Inspect only the leading executable header bytes (up to 64 KiB) to classify
 *  format and architecture without reading the entire binary into memory. */
export function inspectExecutableHeader(header: Buffer, fileSize: number): { format: BinaryFormat; arch: BinaryArch } {
	if (!Number.isSafeInteger(fileSize) || fileSize < header.length) {
		throw new Error("Invalid agy binary size.");
	}
	if (header.length >= 4 && header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
		return { format: "elf", arch: parseElfHeader(header, fileSize).arch };
	}
	if (header.length >= 2 && header.toString("ascii", 0, 2) === "MZ") {
		return { format: "pe", arch: parsePeHeader(header, fileSize).arch };
	}
	if (header.length >= 4 && header.readUInt32LE(0) === 0xfeedfacf) {
		return { format: "macho", arch: parseMachoHeader(header, fileSize).arch };
	}
	throw new Error("Unsupported agy binary: expected ELF, PE32+, or 64-bit Mach-O.");
}

export function inspectExecutable(data: Buffer): ExecutableImage {
	let image: ExecutableImage;
	if (data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) image = elfImage(data);
	else if (data.length >= 2 && data.toString("ascii", 0, 2) === "MZ") image = peImage(data);
	else if (data.length >= 4 && data.readUInt32LE(0) === 0xfeedfacf) image = machoImage(data);
	else throw new Error("Unsupported agy binary: expected ELF, PE32+, or 64-bit Mach-O.");
	if (image.executable.length === 0) throw new Error("Invalid agy binary: no executable instruction region.");
	return image;
}

// Shared designated requirement from `codesign -d -r-` on the 1.6.4 and 1.6.5 releases.
const AGY_REQUIREMENT = [
	'identifier "cli"', "anchor apple generic",
	"certificate 1[field.1.2.840.113635.100.6.2.6] exists",
	"certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
	'certificate leaf[subject.OU] = "EQHXZ8M8AV"',
].join(" and ");

export async function verifyMacAgyPublisher(source: Buffer): Promise<void> {
	if (process.platform !== "darwin") throw new Error("An unrecognized macOS agy build requires publisher verification on macOS.");
	// Verify the exact bytes read for derivation, not a path an updater can replace.
	const dir = await mkdtemp(path.join(os.tmpdir(), "realagy-source-"));
	try {
		const snapshot = path.join(dir, "agy");
		await writeFile(snapshot, source, { flag: "wx", mode: 0o600 });
		try {
			await execFileAsync("/usr/bin/codesign", ["--verify", "--strict", `-R=${AGY_REQUIREMENT}`, snapshot]);
		} catch {
			throw new Error("Cannot verify the publisher of this macOS agy build. Set AGY_BIN to an official, unmodified agy executable.");
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Re-sign a derived Mach-O executable; required on Apple Silicon after code bytes change. */
export async function signMacOSBinary(file: string): Promise<void> {
	if (process.platform !== "darwin") return;
	try {
		// Apple Silicon requires a valid signature after code bytes change. Ad-hoc
		// signing only makes the local derivative executable; it does not alter agy's
		// client identity or any application-level telemetry/request signatures.
		await execFileAsync("codesign", ["--force", "--sign", "-", file]);
		await execFileAsync("codesign", ["--verify", file]);
	} catch (error) {
		throw new Error(`Cannot sign derived macOS agy: ${error instanceof Error ? error.message : String(error)}`);
	}
}
