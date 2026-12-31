// Derive realagy's private agy executable with a customization-budget patch
// and any enabled context/output patches. The source is read once, patched,
// signed once, verified by SHA-256, and cached without modifying the installed agy.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { inspectExecutable, inspectExecutableHeader, signMacOSBinary, verifyMacAgyPublisher } from "./binary-image.js";
import { AcpAuthError } from "./connection.js";
import { patchAgyContextUnlock } from "./context-unlock.js";
import { patchAgyCustomizationBudget } from "./customization-budget-patch.js";
import { patchAgyMcpOutput } from "./output-patch.js";
import { failedPatchCheck } from "./patch-check.js";
import { type FallbackFailure, type LayoutStep, type PatchFailureStage, patchReport } from "./patch-report.js";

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
	/** Override the private slot for deriveAgy or the parent of verified installation slots. */
	cacheDir?: string;
	log?: (msg: string, data?: unknown) => void;
}

/** Only the caller can classify a failed ACP initialize after cleaning up the child. */
export class AgyInitializeError extends Error {
	override name = "AgyInitializeError";
}

const SHA256 = /^[a-f0-9]{64}$/;
const CACHE_READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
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

async function fileSha256(file: string, flags = fs.constants.O_RDONLY): Promise<string> {
	const handle = await fs.promises.open(file, flags);
	try {
		const hash = crypto.createHash("sha256");
		const buf = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES);
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			hash.update(buf.subarray(0, bytesRead));
		}
		return hash.digest("hex");
	} finally {
		await handle.close();
	}
}

async function readMetadata(file: string, limit: number): Promise<string> {
	const stat = await fs.promises.lstat(file);
	if (!stat.isFile() || stat.size > limit) throw new Error("Invalid agy cache metadata.");
	return fs.promises.readFile(file, { encoding: "utf8", flag: CACHE_READ });
}

async function cachedHash(output: string): Promise<string | undefined> {
	try {
		const expected = (await readMetadata(`${output}.sha256`, 66)).trim();
		const stat = await fs.promises.lstat(output);
		if (!SHA256.test(expected) || !stat.isFile() || (process.platform !== "win32" && !(stat.mode & 0o100))) return undefined;
		return await fileSha256(output, CACHE_READ) === expected ? expected : undefined;
	} catch {
		return undefined;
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
		await fs.promises.rename(temporary, output);
		await fs.promises.writeFile(hashTemporary, `${outputHash}\n`, { mode: 0o600 });
		await fs.promises.rename(hashTemporary, `${output}.sha256`);
		return outputHash;
	} finally {
		await fs.promises.unlink(temporary).catch(() => undefined);
		await fs.promises.unlink(hashTemporary).catch(() => undefined);
	}
}

function patchNames({ contextUnlock, fullMcpOutput }: DeriveAgyOptions): string[] {
	return ["customization-budget", ...(contextUnlock ? [CONTEXT_PATCH] : []), ...(fullMcpOutput ? [OUTPUT_PATCH] : [])];
}

function binaryName(sourceHash: string, patches: string[], format: string): string {
	return `agy-${sourceHash}-${AGY_PATCH_REVISION}-${patches.join("+")}${format === "pe" ? ".exe" : ""}`;
}

class IncompatibleLayout extends Error {
	readonly step: LayoutStep;
	readonly installedVersion?: string;
	constructor(step: LayoutStep, cause: Error, installedVersion?: string) {
		super(step, { cause });
		this.step = step;
		this.installedVersion = installedVersion;
	}
}

function layout<T>(step: LayoutStep, check: () => T, installedVersion?: string): T {
	try {
		return check();
	} catch (cause) {
		if (!(cause instanceof Error) || cause.name !== "Error" || "code" in cause) throw cause;
		throw new IncompatibleLayout(step, cause, installedVersion);
	}
}

async function buildDerivative(sourcePath: string, options: DeriveAgyOptions, cacheDir: string, sourceHash?: string, expectedHash?: string) {
	const { fullMcpOutput, contextUnlock = false, log } = options;
	const { header, fileSize } = await readSourceHeader(sourcePath);
	const { format, arch } = layout("executable header", () => inspectExecutableHeader(header, fileSize));
	sourceHash ??= await fileSha256(sourcePath);
	const patches = patchNames(options);
	const output = path.join(cacheDir, binaryName(sourceHash, patches, format));
	let outputSha256 = await cachedHash(output);
	let status: "cached" | "verified" = "cached";
	let installedVersion = VERIFIED_MAC_ARM64.get(sourceHash);
	if (!outputSha256 || (expectedHash && outputSha256 !== expectedHash)) {
		const source = await fs.promises.readFile(sourcePath);
		if (crypto.createHash("sha256").update(source).digest("hex") !== sourceHash) {
			throw new Error("Source agy changed during preparation. Wait for the installation to finish and retry.");
		}
		const image = layout("executable image", () => inspectExecutable(source));
		if (image.format !== format || image.arch !== arch) throw new Error("Source agy changed during preparation.");
		installedVersion ??= image.versionHint;
		const budget = layout("customization-budget", () => patchAgyCustomizationBudget(source), installedVersion);
		const details: Record<string, unknown> = { customizationBudget: budget.offset };
		if (budget.layout === "applyTruncation") {
			const version = VERIFIED_MAC_ARM64.get(sourceHash);
			if (!version) await verifyMacAgyPublisher(source);
			details.sourceVerification = version ? `sha256:${version}` : "codesign";
		}
		let data: Buffer = budget.data;
		if (contextUnlock) {
			const patched = layout(CONTEXT_PATCH, () => patchAgyContextUnlock(data), installedVersion);
			data = patched.data;
			details.context = patched.gates;
		}
		if (fullMcpOutput) {
			const patched = layout(OUTPUT_PATCH, () => patchAgyMcpOutput(data, contextUnlock), installedVersion);
			data = patched.data;
			details.output = { offset: patched.offset, target: patched.target, serialization: patched.serialization };
		}
		await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
		outputSha256 = await write(output, data, image.format === "macho");
		status = "verified";
		log?.("agy-derived", { source: sourcePath, sourceSha256: sourceHash, output, outputSha256, format: image.format, arch: image.arch, patches, ...details });
	}
	return { output, outputSha256, format, status, installedVersion };
}

const inFlight = new Map<string, ReturnType<typeof buildDerivative>>();

function derive(source: string, options: DeriveAgyOptions, cacheDir: string, sourceHash?: string, expectedHash?: string) {
	const key = JSON.stringify([source, cacheDir, patchNames(options), sourceHash, expectedHash]);
	let pending = inFlight.get(key);
	if (!pending) {
		pending = buildDerivative(source, options, cacheDir, sourceHash, expectedHash).finally(() => {
			if (inFlight.get(key) === pending) inFlight.delete(key);
		});
		inFlight.set(key, pending);
	}
	return pending;
}

export async function deriveAgy(sourcePath: string, options: DeriveAgyOptions): Promise<string> {
	const source = path.resolve(sourcePath);
	const selection = `${source}\0${options.fullMcpOutput}\0${options.contextUnlock === true}`;
	const cacheDir = options.cacheDir ?? path.join(CACHE_DIR, crypto.createHash("sha256").update(selection).digest("hex"));
	try {
		const { output } = await derive(source, options, cacheDir);
		await pruneOthers(cacheDir, output, options.log);
		return output;
	} catch (error) {
		throw error instanceof IncompatibleLayout ? error.cause : error;
	}
}

interface StableAgy {
	slot: string;
	revision: string;
	sourceSha256: string;
	outputSha256: string;
	format: string;
	version?: string;
}

function validVersion(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9._+-]{1,128}$/.test(value);
}

async function readStable(dir: string): Promise<StableAgy | undefined> {
	try {
		if (!(await fs.promises.lstat(dir)).isDirectory()) return;
		const record: Partial<StableAgy> | null = JSON.parse(await readMetadata(path.join(dir, "stable.json"), 4096));
		const slot = path.basename(dir);
		if (!record || record.slot !== slot || record.revision !== AGY_PATCH_REVISION
			|| typeof record.sourceSha256 !== "string" || !SHA256.test(record.sourceSha256)
			|| typeof record.outputSha256 !== "string" || !SHA256.test(record.outputSha256)
			|| (record.format !== "elf" && record.format !== "macho" && record.format !== "pe")
			|| (record.version !== undefined && !validVersion(record.version))
			|| Object.keys(record).some(key => !["slot", "revision", "sourceSha256", "outputSha256", "format", "version"].includes(key))) return;
		const { revision, sourceSha256, outputSha256, format, version } = record;
		return { slot, revision, sourceSha256, outputSha256, format, version };
	} catch {
		return undefined;
	}
}

async function publish(dir: string, record: StableAgy, previous: StableAgy | undefined, connection: { readonly alive: boolean }): Promise<boolean> {
	const temporary = path.join(dir, `${crypto.randomUUID()}.tmp`);
	try {
		await fs.promises.writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
		if (!isDeepStrictEqual(await readStable(dir), previous) || !connection.alive) return false;
		await fs.promises.rename(temporary, path.join(dir, "stable.json"));
		return true;
	} finally {
		await fs.promises.unlink(temporary).catch(() => undefined);
	}
}

/** Initialize the candidate itself. Only a live ACP connection can move the stable pointer. */
export async function startVerifiedAgy<T extends { readonly serverVersion?: string; readonly alive: boolean }>(
	sourcePath: string,
	options: DeriveAgyOptions & { installation: string },
	start: (bin: string) => Promise<T>,
): Promise<T> {
	const patches = patchNames(options);
	const identity = [path.resolve(options.installation), process.platform, process.arch, AGY_PATCH_REVISION, ...patches];
	const slot = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
	const root = options.cacheDir ?? CACHE_DIR;
	const dir = path.join(root, slot);
	const source = path.resolve(sourcePath);
	const sourceSha256 = await fileSha256(source);
	for (const folder of [root, dir]) {
		await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
		if (!(await fs.promises.lstat(folder)).isDirectory()) throw new Error("Invalid agy cache directory.");
	}

	function report(event: string, detail: unknown) {
		try { options.log?.(event, detail); } catch { /* best effort */ }
	}

	async function startLive(bin: string): Promise<T> {
		const connection = await start(bin);
		if (!connection.alive) throw new Error("agy exited before initialize completed.");
		return connection;
	}

	async function fallback(original: unknown, stage: PatchFailureStage, reason: string): Promise<T> {
		const stable = await readStable(dir);
		function unavailable(failure: FallbackFailure, error: unknown): never {
			report("agy-fallback-failed", { stage, failure, sourceSha256, stableSourceSha256: stable?.sourceSha256, version: stable?.version });
			throw error;
		}
		if (!stable) return unavailable("missing", original);
		if (stable.sourceSha256 === sourceSha256) return unavailable("same-build", original);
		const output = path.join(dir, binaryName(stable.sourceSha256, patches, stable.format));
		if (await cachedHash(output) !== stable.outputSha256) return unavailable("invalid-cache", original);
		let connection: T;
		try {
			connection = await startLive(output);
		} catch (error) {
			return unavailable(error instanceof AcpAuthError ? "sign-in" : "start-failed", error);
		}
		const version = validVersion(connection.serverVersion) ? connection.serverVersion : stable.version;
		report("agy-fallback", { stage, reason, version, sourceSha256, stableSourceSha256: stable.sourceSha256 });
		return connection;
	}

	const previous = await readStable(dir);
	const expectedHash = previous?.sourceSha256 === sourceSha256 ? previous.outputSha256 : undefined;
	let candidate;
	try {
		candidate = await derive(source, options, dir, sourceSha256, expectedHash);
	} catch (error) {
		if (!(error instanceof IncompatibleLayout)) throw error;
		const check = failedPatchCheck(error.cause);
		report("agy-patch-report", patchReport(sourceSha256, options, { step: error.step, check }, error.installedVersion));
		const reason = `Unsupported ${error.step} layout`;
		return fallback(error.cause, "patch", check ? `${reason} (${check})` : reason);
	}
	const installedVersion = (previous?.sourceSha256 === sourceSha256 ? previous.version : undefined) ?? candidate.installedVersion;
	report("agy-patch-report", patchReport(sourceSha256, options, candidate.status, installedVersion));
	let connection: T;
	try {
		connection = await startLive(candidate.output);
	} catch (error) {
		if (!(error instanceof AgyInitializeError)) throw error;
		return fallback(error, "initialize", "ACP initialize failed");
	}
	const version = connection.serverVersion;
	const record = {
		slot, revision: AGY_PATCH_REVISION, sourceSha256, outputSha256: candidate.outputSha256,
		format: candidate.format, version: validVersion(version) ? version : undefined,
	};
	report("agy-started", { sourceSha256, version: record.version });
	if (isDeepStrictEqual(previous, record)) return connection;
	try {
		if (await publish(dir, record, previous, connection)) report("agy-promoted", record);
	} catch {
		report("agy-promotion-failed", record);
	}
	return connection;
}
