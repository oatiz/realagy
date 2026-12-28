// Broker role resolution, descriptor file lifecycle, socket path generation,
// and stale descriptor pruning. No runtime dependency on AcpConnection or the Pi SDK.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrokerError, type BrokerDescriptor } from "./protocol.js";

export const MAX_POSIX_SOCKET_PATH_BYTES = 96;

const STRICT_POSITIVE_INT_RE = /^[1-9]\d*$/;
const DESCRIPTOR_FILE_RE = /^pid-([1-9]\d*)\.json$/;
const OWNED_SOCKET_DIR_RE = /^(?:realagy-b|rb)-[1-9]\d*-[A-Za-z0-9_-]+$/;

export type BrokerRole =
	| { readonly kind: "parent" }
	| {
			readonly kind: "client";
			readonly descriptorPath: string;
			readonly expectedOwnerPid?: number;
			readonly source: "env-override" | "herald-child";
	  }
	| {
			readonly kind: "invalid-client";
			readonly code: "BROKER_UNAVAILABLE";
			readonly reason: string;
	  };

function expandTilde(filePath: string): string {
	if (filePath === "~") return os.homedir();
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return path.join(os.homedir(), filePath.slice(2));
	}
	return filePath;
}

function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const envDir = env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) return expandTilde(envDir);
	return path.join(os.homedir(), ".pi", "agent");
}

export function brokerDir(agentDir?: string): string {
	return path.join(agentDir ?? resolveAgentDir(process.env), "realagy", "brokers");
}

export function brokerDescriptorPath(ownerPid: number, agentDir?: string): string {
	return path.join(brokerDir(agentDir), `pid-${ownerPid}.json`);
}

/** Deterministic role resolution (design.md Section 5.1):
 *  1. REALAGY_BROKER_FILE (must be absolute) -> client ("env-override")
 *  2. PI_HERALD_CHILD === "1" -> client ("herald-child") using PI_HERALD_OWNER_PID
 *  3. Otherwise -> parent (independent Pi, handoff, or detached coordinator). */
export function resolveBrokerRole(env: NodeJS.ProcessEnv = process.env, agentDir?: string): BrokerRole {
	const overrideRaw = env.REALAGY_BROKER_FILE;
	if (typeof overrideRaw === "string" && overrideRaw.trim().length > 0) {
		const descriptorPath = overrideRaw.trim();
		if (!path.isAbsolute(descriptorPath)) {
			return {
				kind: "invalid-client",
				code: "BROKER_UNAVAILABLE",
				reason: `REALAGY_BROKER_FILE must be an absolute path: ${descriptorPath}`,
			};
		}
		return {
			kind: "client",
			descriptorPath,
			source: "env-override",
		};
	}

	if (env.PI_HERALD_CHILD === "1") {
		const ownerPidRaw = env.PI_HERALD_OWNER_PID?.trim() ?? "";
		if (!STRICT_POSITIVE_INT_RE.test(ownerPidRaw)) {
			return {
				kind: "invalid-client",
				code: "BROKER_UNAVAILABLE",
				reason: ownerPidRaw
					? `Invalid PI_HERALD_OWNER_PID: ${ownerPidRaw}`
					: "Missing PI_HERALD_OWNER_PID for PI_HERALD_CHILD=1",
			};
		}
		const ownerPid = Number(ownerPidRaw);
		if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
			return {
				kind: "invalid-client",
				code: "BROKER_UNAVAILABLE",
				reason: `Invalid PI_HERALD_OWNER_PID: ${ownerPidRaw}`,
			};
		}
		const resolvedAgentDir = agentDir ?? resolveAgentDir(env);
		return {
			kind: "client",
			descriptorPath: brokerDescriptorPath(ownerPid, resolvedAgentDir),
			expectedOwnerPid: ownerPid,
			source: "herald-child",
		};
	}

	return { kind: "parent" };
}

/** Generate a platform-appropriate IPC socket path while keeping POSIX paths
 *  at or below MAX_POSIX_SOCKET_PATH_BYTES (96 bytes, safely under macOS sun_path). */
export function makeBrokerSocketPath(
	pid: number = process.pid,
	opts?: { platform?: NodeJS.Platform; tmpDir?: string; suffix?: string },
): { socketPath: string; cleanupDir?: string } {
	const platform = opts?.platform ?? process.platform;
	const rawSuffix = opts?.suffix ?? crypto.randomBytes(8).toString("hex");

	if (platform === "win32") {
		const suffix16 = rawSuffix.slice(0, 16);
		return { socketPath: `\\\\.\\pipe\\realagy-broker-${pid}-${suffix16}` };
	}

	const suffix8 = rawSuffix.slice(0, 8);
	const baseTmp = opts?.tmpDir ?? os.tmpdir();
	const primaryDir = path.posix.join(baseTmp, `realagy-b-${pid}-${suffix8}`);
	const primarySocket = path.posix.join(primaryDir, "b.sock");
	if (Buffer.byteLength(primarySocket, "utf8") <= MAX_POSIX_SOCKET_PATH_BYTES) {
		return { socketPath: primarySocket, cleanupDir: primaryDir };
	}

	const suffix6 = rawSuffix.slice(0, 6);
	const fallbackDir = path.posix.join("/tmp", `rb-${pid}-${suffix6}`);
	const fallbackSocket = path.posix.join(fallbackDir, "b.sock");
	return { socketPath: fallbackSocket, cleanupDir: fallbackDir };
}

/** Atomically write a broker descriptor with 0700 parent dir and 0600 file mode. */
export function writeBrokerDescriptor(filePath: string, descriptor: BrokerDescriptor): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") {
		fs.chmodSync(dir, 0o700);
	}

	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	const payload = JSON.stringify(descriptor, null, 2);
	try {
		fs.writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
		if (process.platform !== "win32") {
			fs.chmodSync(tempPath, 0o600);
		}
		fs.renameSync(tempPath, filePath);
	} catch (err) {
		try {
			fs.unlinkSync(tempPath);
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw err;
	}
}

function validateDescriptor(raw: unknown, filePath: string): BrokerDescriptor {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new BrokerError("BROKER_UNAVAILABLE", `Malformed broker descriptor at ${filePath}: expected JSON object`);
	}
	const record = raw as Record<string, unknown>;
	if (record.version !== 1) {
		throw new BrokerError(
			"BROKER_UNAVAILABLE",
			`Unsupported broker descriptor version at ${filePath}: ${String(record.version)}`,
		);
	}
	if (typeof record.brokerId !== "string" || record.brokerId.trim().length === 0) {
		throw new BrokerError("BROKER_UNAVAILABLE", `Malformed broker descriptor at ${filePath}: invalid brokerId`);
	}
	if (typeof record.ownerPid !== "number" || !Number.isSafeInteger(record.ownerPid) || record.ownerPid <= 0) {
		throw new BrokerError("BROKER_UNAVAILABLE", `Malformed broker descriptor at ${filePath}: invalid ownerPid`);
	}
	if (typeof record.socketPath !== "string" || record.socketPath.trim().length === 0) {
		throw new BrokerError("BROKER_UNAVAILABLE", `Malformed broker descriptor at ${filePath}: invalid socketPath`);
	}
	if (typeof record.token !== "string" || record.token.length === 0) {
		throw new BrokerError("BROKER_UNAVAILABLE", `Malformed broker descriptor at ${filePath}: invalid token`);
	}
	if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt) || record.createdAt <= 0) {
		throw new BrokerError("BROKER_UNAVAILABLE", `Malformed broker descriptor at ${filePath}: invalid createdAt`);
	}

	return {
		version: 1,
		brokerId: record.brokerId,
		ownerPid: record.ownerPid,
		socketPath: record.socketPath,
		token: record.token,
		createdAt: record.createdAt,
	};
}

/** Read and validate a broker descriptor from disk; throws BrokerError("BROKER_UNAVAILABLE") on any failure. */
export function readBrokerDescriptor(filePath: string): BrokerDescriptor {
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new BrokerError("BROKER_UNAVAILABLE", `Broker descriptor unavailable at ${filePath}: ${detail}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		throw new BrokerError("BROKER_UNAVAILABLE", `Corrupt broker descriptor JSON at ${filePath}: ${detail}`);
	}

	return validateDescriptor(parsed, filePath);
}

/** Remove descriptor file only if its on-disk brokerId matches; idempotent and /reload-safe. */
export function removeBrokerDescriptor(filePath: string, brokerId: string): boolean {
	let existing: BrokerDescriptor;
	try {
		existing = readBrokerDescriptor(filePath);
	} catch {
		return false;
	}
	if (existing.brokerId !== brokerId) return false;
	try {
		fs.unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "EPERM") return true;
		return false;
	}
}

function cleanupOwnedSocketDir(socketPath: string): void {
	if (socketPath.startsWith("\\\\.\\pipe\\")) return;
	const sockDir = path.dirname(socketPath);
	const dirName = path.basename(sockDir);
	if (!OWNED_SOCKET_DIR_RE.test(dirName)) return;
	try {
		fs.rmSync(sockDir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup.
	}
}

/** Remove stale pid-*.json descriptors whose owner PID is dead, plus their owned temp socket dirs. */
export function pruneStaleDescriptors(opts?: {
	agentDir?: string;
	isAlive?: (pid: number) => boolean;
	currentPid?: number;
}): string[] {
	const dir = brokerDir(opts?.agentDir);
	const checkAlive = opts?.isAlive ?? isProcessAlive;
	const currentPid = opts?.currentPid ?? process.pid;

	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return [];
	}

	const removed: string[] = [];
	for (const entry of entries) {
		const match = DESCRIPTOR_FILE_RE.exec(entry);
		if (!match) continue;
		const filePid = Number(match[1]);
		if (filePid === currentPid) continue;

		const filePath = path.join(dir, entry);
		let descriptor: BrokerDescriptor | undefined;
		try {
			descriptor = readBrokerDescriptor(filePath);
		} catch {
			// Corrupt descriptor; fall back to filename PID for liveness check.
		}

		const pidToCheck = descriptor?.ownerPid ?? filePid;
		if (pidToCheck === currentPid) continue;
		if (checkAlive(pidToCheck)) continue;

		try {
			fs.unlinkSync(filePath);
			removed.push(filePath);
		} catch {
			// Already removed or inaccessible.
			continue;
		}

		if (descriptor) {
			cleanupOwnedSocketDir(descriptor.socketPath);
		}
	}

	return removed;
}
