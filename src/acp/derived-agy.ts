// Derive realagy's private agy executable with a customization-budget patch
// and any enabled context/output patches. The source is read once, patched,
// signed once, verified by SHA-256, and cached; failures abort startup without
// modifying the installed agy.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { inspectExecutable, inspectExecutableHeader, signMacOSBinary, verifyMacAgyPublisher } from "./binary-image.js";
import { patchAgyContextUnlock } from "./context-unlock.js";
import { patchAgyCustomizationBudget } from "./customization-budget-patch.js";
import { patchAgyMcpOutput } from "./output-patch.js";

const CACHE_DIR = path.join(getAgentDir(), "realagy", "derived-bin");
const CONTEXT_PATCH = "context-unlock";
const OUTPUT_PATCH = "full-mcp-output";
const VERIFIED_MAC_ARM64 = new Map([
	["13582618a5470511c1fdecfb77f725757076785defb807e6803a06413e43f926", "1.6.4"],
	["23261008e761db731c5537785fbd0352fa2b90bef97f63668d7b37a6f9d63b3b", "1.6.5"],
]);
// Bump when patch logic changes: an agy source hash alone cannot invalidate
// a verified but obsolete derivative produced by an earlier realagy version.
export const AGY_PATCH_REVISION = "v4";
export interface DeriveAgyOptions {
	/** Apply the full-MCP-output patch; failure to apply it is an error. */
	fullMcpOutput: boolean;
	/** Apply the context-window and USER_INPUT unlock patch. Default false. */
	contextUnlock?: boolean;
	/** Override a single private cache slot. Production callers share the parent directory, not the slot. */
	cacheDir?: string;
	log?: (msg: string, data?: unknown) => void;
}

const HEADER_READ_BYTES = 64 * 1024;
const FILE_HASH_CHUNK_BYTES = 1024 * 1024;

async function readSourceHeader(sourcePath: string): Promise<{ header: Buffer; fileSize: number }> {
	const handle = await fs.promises.open(sourcePath, "r");
	try {
		const { size: fileSize } = await handle.stat();
		const toRead = Math.min(fileSize, HEADER_READ_BYTES);
		const header = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const { bytesRead } = await handle.read(header, offset, toRead - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return { header: header.subarray(0, offset), fileSize };
	} finally {
		await handle.close();
	}
}

async function fileSha256(file: string): Promise<string | undefined> {
	let handle: fs.promises.FileHandle | undefined;
	try {
		handle = await fs.promises.open(file, "r");
		const hash = crypto.createHash("sha256");
		const buf = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES);
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			hash.update(buf.subarray(0, bytesRead));
		}
		return hash.digest("hex");
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function validCache(output: string): Promise<boolean> {
	try {
		const expected = (await fs.promises.readFile(`${output}.sha256`, "utf8")).trim();
		return /^[a-f0-9]{64}$/.test(expected) && await fileSha256(output) === expected;
	} catch {
		return false;
	}
}

const DERIVATIVE_FILE = /^agy-[a-f0-9]{64}-v\d+-(?:customization-budget|context-unlock|full-mcp-output)(?:\+(?:context-unlock|full-mcp-output))*(?:\.exe)?(?:\.sha256)?$/;

/** Only prune artifacts from this slot. Other installations may be about to spawn. */
async function pruneOthers(cacheDir: string, keep: string, log?: DeriveAgyOptions["log"]): Promise<void> {
	const keepName = path.basename(keep);
	let names: string[];
	try {
		names = await fs.promises.readdir(cacheDir);
	} catch {
		return;
	}
	const removed: string[] = [];
	for (const name of names) {
		if (name === keepName || name === `${keepName}.sha256` || !DERIVATIVE_FILE.test(name)) continue;
		try {
			await fs.promises.unlink(path.join(cacheDir, name));
			removed.push(name);
		} catch {
			// Still in use or already gone; a later start retries.
		}
	}
	if (removed.length > 0) log?.("derived-agy-pruned", { removed });
}

async function write(output: string, data: Buffer, macho: boolean): Promise<string> {
	// Same-content racing writers are harmless; rename exposes only a complete
	// executable to other pi processes.
	const temporary = `${output}.${process.pid}.${crypto.randomUUID()}.tmp`;
	const hashTemporary = `${output}.sha256.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await fs.promises.writeFile(temporary, data, { mode: 0o755 });
		await fs.promises.chmod(temporary, 0o755);
		if (macho) await signMacOSBinary(temporary);
		const outputHash = await fileSha256(temporary);
		if (!outputHash) throw new Error("Cannot hash the derived agy executable.");
		await fs.promises.rename(temporary, output);
		await fs.promises.writeFile(hashTemporary, `${outputHash}\n`, { mode: 0o600 });
		await fs.promises.rename(hashTemporary, `${output}.sha256`);
		return outputHash;
	} finally {
		await fs.promises.unlink(temporary).catch(() => undefined);
		await fs.promises.unlink(hashTemporary).catch(() => undefined);
	}
}

async function derive(sourcePath: string, options: DeriveAgyOptions, cacheDir: string): Promise<string> {
	const { fullMcpOutput, contextUnlock = false, log } = options;
	const { header, fileSize } = await readSourceHeader(sourcePath);
	const headerInfo = inspectExecutableHeader(header, fileSize);
	const sourceHash = await fileSha256(sourcePath);
	if (!sourceHash) throw new Error(`Cannot hash source agy executable: ${sourcePath}`);
	const patches = ["customization-budget", ...(contextUnlock ? [CONTEXT_PATCH] : []), ...(fullMcpOutput ? [OUTPUT_PATCH] : [])];
	const output = path.join(cacheDir, `agy-${sourceHash}-${AGY_PATCH_REVISION}-${patches.join("+")}${headerInfo.format === "pe" ? ".exe" : ""}`);
	if (!(await validCache(output))) {
		const source = await fs.promises.readFile(sourcePath);
		if (crypto.createHash("sha256").update(source).digest("hex") !== sourceHash) {
			throw new Error("Source agy changed during preparation. Wait for the installation to finish and retry.");
		}
		const image = inspectExecutable(source);
		const budget = patchAgyCustomizationBudget(source);
		const details: Record<string, unknown> = { customizationBudget: budget.offset };
		if (budget.layout === "applyTruncation") {
			const version = VERIFIED_MAC_ARM64.get(sourceHash);
			if (!version) await verifyMacAgyPublisher(source);
			details.sourceVerification = version ? `sha256:${version}` : "codesign";
		}
		let data: Buffer = budget.data;
		if (contextUnlock) {
			const patched = patchAgyContextUnlock(data);
			data = patched.data;
			details.context = patched.gates;
		}
		if (fullMcpOutput) {
			const patched = patchAgyMcpOutput(data, contextUnlock);
			data = patched.data;
			details.output = { offset: patched.offset, target: patched.target, serialization: patched.serialization };
		}
		await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
		const outputSha256 = await write(output, data, image.format === "macho");
		log?.("agy-derived", { source: sourcePath, sourceSha256: sourceHash, output, outputSha256, format: image.format, arch: image.arch, patches, ...details });
	}
	await pruneOthers(cacheDir, output, log);
	return output;
}

const inFlight = new Map<string, Promise<string>>();

/** Return realagy's verified single derivative of `sourcePath`, deriving it
 *  when agy's bytes or the requested patches changed. */
export function deriveAgy(sourcePath: string, options: DeriveAgyOptions): Promise<string> {
	const source = path.resolve(sourcePath);
	const selection = `${source}\0${options.fullMcpOutput}\0${options.contextUnlock === true}`;
	const cacheDir = options.cacheDir ?? path.join(CACHE_DIR, crypto.createHash("sha256").update(selection).digest("hex"));
	const key = `${selection}\0${cacheDir}`;
	let pending = inFlight.get(key);
	if (!pending) {
		pending = derive(source, options, cacheDir).finally(() => {
			if (inFlight.get(key) === pending) inFlight.delete(key);
		});
		inFlight.set(key, pending);
	}
	return pending;
}
