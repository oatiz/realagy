import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import {
	brokerDescriptorPath,
	brokerDir,
	isProcessAlive,
	makeBrokerSocketPath,
	MAX_POSIX_SOCKET_PATH_BYTES,
	pruneStaleDescriptors,
	readBrokerDescriptor,
	removeBrokerDescriptor,
	resolveBrokerRole,
	writeBrokerDescriptor,
} from "../src/broker/discovery.js";
import {
	canonicalSchemaHash,
	isBrokerError,
	parsePiCallToolArgs,
	PI_CALL_TOOL_INFO,
	PI_CALL_TOOL_NAME,
	type BrokerDescriptor,
} from "../src/broker/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "realagy-broker-disc-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function sampleDescriptor(overrides: Partial<BrokerDescriptor> = {}): BrokerDescriptor {
	return {
		version: 1,
		brokerId: "broker-uuid-1",
		ownerPid: 12345,
		socketPath: "/tmp/rb-12345-abcdef/b.sock",
		token: "a".repeat(64),
		createdAt: Date.now(),
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// resolveBrokerRole
// ---------------------------------------------------------------------------

test("resolveBrokerRole defaults to parent for standalone, handoff, and detached sessions", () => {
	assert.deepEqual(resolveBrokerRole({}), { kind: "parent" });
	assert.deepEqual(resolveBrokerRole({ PI_HERALD_CHILD: "0", PI_HERALD_OWNER_PID: "999" }), { kind: "parent" });
	assert.deepEqual(resolveBrokerRole({ REALAGY_BROKER_FILE: "   " }), { kind: "parent" });
});

test("resolveBrokerRole resolves managed Herald child with valid owner PID", () => {
	const agentDir = "/custom/agent-dir";
	const role = resolveBrokerRole(
		{ PI_HERALD_CHILD: "1", PI_HERALD_OWNER_PID: "4242" },
		agentDir,
	);
	assert.deepEqual(role, {
		kind: "client",
		descriptorPath: brokerDescriptorPath(4242, agentDir),
		expectedOwnerPid: 4242,
		source: "herald-child",
	});

	// Falls back to env.PI_CODING_AGENT_DIR when explicit agentDir is omitted.
	const envRole = resolveBrokerRole({
		PI_HERALD_CHILD: "1",
		PI_HERALD_OWNER_PID: "777",
		PI_CODING_AGENT_DIR: "/env/agent",
	});
	assert.deepEqual(envRole, {
		kind: "client",
		descriptorPath: path.join("/env/agent", "realagy", "brokers", "pid-777.json"),
		expectedOwnerPid: 777,
		source: "herald-child",
	});
});

test("resolveBrokerRole fails closed on missing or invalid PI_HERALD_OWNER_PID", () => {
	for (const ownerPid of [undefined, "", "0", "-5", "0123", "12.5", "12abc", "NaN"]) {
		const env: NodeJS.ProcessEnv = { PI_HERALD_CHILD: "1" };
		if (ownerPid !== undefined) env.PI_HERALD_OWNER_PID = ownerPid;
		const role = resolveBrokerRole(env, "/agent");
		assert.equal(role.kind, "invalid-client", `expected invalid-client for ${String(ownerPid)}`);
		if (role.kind === "invalid-client") {
			assert.equal(role.code, "BROKER_UNAVAILABLE");
		}
	}
});

test("resolveBrokerRole handles REALAGY_BROKER_FILE absolute override and rejects relative paths", () => {
	const absPath = path.resolve("/tmp/custom-broker.json");
	const valid = resolveBrokerRole({
		REALAGY_BROKER_FILE: `  ${absPath}  `,
		PI_HERALD_CHILD: "1",
		PI_HERALD_OWNER_PID: "bad",
	});
	assert.deepEqual(valid, {
		kind: "client",
		descriptorPath: absPath,
		source: "env-override",
	});

	const relative = resolveBrokerRole({ REALAGY_BROKER_FILE: "relative/broker.json" });
	assert.equal(relative.kind, "invalid-client");
	if (relative.kind === "invalid-client") {
		assert.equal(relative.code, "BROKER_UNAVAILABLE");
		assert.match(relative.reason, /absolute path/i);
	}
});

// ---------------------------------------------------------------------------
// Descriptor read / write / remove / prune
// ---------------------------------------------------------------------------

test("writeBrokerDescriptor writes atomically with 0700 dir and 0600 file permissions on POSIX", () => {
	const root = makeTempDir();
	const filePath = brokerDescriptorPath(12345, root);
	const desc = sampleDescriptor();

	writeBrokerDescriptor(filePath, desc);
	assert.deepEqual(readBrokerDescriptor(filePath), desc);

	// No stray temp files remain.
	const dir = path.dirname(filePath);
	assert.deepEqual(fs.readdirSync(dir), ["pid-12345.json"]);

	if (process.platform !== "win32") {
		assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
		assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
	}
});

test("readBrokerDescriptor throws BrokerError(BROKER_UNAVAILABLE) for missing, corrupt, or invalid files", () => {
	const root = makeTempDir();
	const missing = path.join(root, "nope.json");
	assert.throws(
		() => readBrokerDescriptor(missing),
		(err) => isBrokerError(err) && err.code === "BROKER_UNAVAILABLE",
	);

	const corrupt = path.join(root, "corrupt.json");
	fs.writeFileSync(corrupt, "{not json", "utf8");
	assert.throws(
		() => readBrokerDescriptor(corrupt),
		(err) => isBrokerError(err) && err.code === "BROKER_UNAVAILABLE",
	);

	const badCases: Array<Record<string, unknown>> = [
		{ ...sampleDescriptor(), version: 2 },
		{ ...sampleDescriptor(), brokerId: "   " },
		{ ...sampleDescriptor(), ownerPid: 0 },
		{ ...sampleDescriptor(), ownerPid: -10 },
		{ ...sampleDescriptor(), ownerPid: 1.5 },
		{ ...sampleDescriptor(), socketPath: "" },
		{ ...sampleDescriptor(), token: "" },
		{ ...sampleDescriptor(), createdAt: 0 },
	];
	for (const [idx, bad] of badCases.entries()) {
		const p = path.join(root, `bad-${idx}.json`);
		fs.writeFileSync(p, JSON.stringify(bad), "utf8");
		assert.throws(
			() => readBrokerDescriptor(p),
			(err) => isBrokerError(err) && err.code === "BROKER_UNAVAILABLE",
			`bad case ${idx} should throw BROKER_UNAVAILABLE`,
		);
	}
});

test("removeBrokerDescriptor removes only when brokerId matches", () => {
	const root = makeTempDir();
	const filePath = brokerDescriptorPath(555, root);
	writeBrokerDescriptor(filePath, sampleDescriptor({ brokerId: "broker-A", ownerPid: 555 }));

	// Mismatch preserves the file (protects a newer /reload broker).
	assert.equal(removeBrokerDescriptor(filePath, "broker-OLD"), false);
	assert.equal(fs.existsSync(filePath), true);

	// Matching brokerId deletes the file; subsequent calls are idempotent.
	assert.equal(removeBrokerDescriptor(filePath, "broker-A"), true);
	assert.equal(fs.existsSync(filePath), false);
	assert.equal(removeBrokerDescriptor(filePath, "broker-A"), false);
});

test("pruneStaleDescriptors removes dead PID descriptors and owned temp socket dirs while keeping live and currentPid", () => {
	const root = makeTempDir();
	const tmpRoot = makeTempDir("realagy-sock-root-");

	const deadSockDir1 = path.join(tmpRoot, "realagy-b-1001-aabbccdd");
	const deadSockDir2 = path.join(tmpRoot, "rb-1002-112233");
	const unrelatedDir = path.join(tmpRoot, "keep-me-dir");
	const liveSockDir = path.join(tmpRoot, "realagy-b-2001-eeeeeeee");
	const selfSockDir = path.join(tmpRoot, `realagy-b-${process.pid}-ffffffff`);
	for (const d of [deadSockDir1, deadSockDir2, unrelatedDir, liveSockDir, selfSockDir]) {
		fs.mkdirSync(d, { recursive: true });
		fs.writeFileSync(path.join(d, "b.sock"), "placeholder");
	}

	const deadFile1 = brokerDescriptorPath(1001, root);
	const deadFile2 = brokerDescriptorPath(1002, root);
	const deadFileUnrelatedSock = brokerDescriptorPath(1003, root);
	const deadCorrupt = brokerDescriptorPath(1004, root);
	const liveFile = brokerDescriptorPath(2001, root);
	const selfFile = brokerDescriptorPath(process.pid, root);

	writeBrokerDescriptor(deadFile1, sampleDescriptor({ ownerPid: 1001, socketPath: path.join(deadSockDir1, "b.sock") }));
	writeBrokerDescriptor(deadFile2, sampleDescriptor({ ownerPid: 1002, socketPath: path.join(deadSockDir2, "b.sock") }));
	writeBrokerDescriptor(
		deadFileUnrelatedSock,
		sampleDescriptor({ ownerPid: 1003, socketPath: path.join(unrelatedDir, "b.sock") }),
	);
	fs.writeFileSync(deadCorrupt, "corrupt-json", "utf8");
	writeBrokerDescriptor(liveFile, sampleDescriptor({ ownerPid: 2001, socketPath: path.join(liveSockDir, "b.sock") }));
	writeBrokerDescriptor(
		selfFile,
		sampleDescriptor({ ownerPid: process.pid, socketPath: path.join(selfSockDir, "b.sock") }),
	);
	fs.writeFileSync(path.join(brokerDir(root), "notes.txt"), "ignore");

	const removed = pruneStaleDescriptors({
		agentDir: root,
		currentPid: process.pid,
		isAlive: (pid) => pid === 2001,
	});

	assert.deepEqual(
		removed.sort(),
		[deadFile1, deadFile2, deadFileUnrelatedSock, deadCorrupt].sort(),
	);
	assert.equal(fs.existsSync(deadFile1), false);
	assert.equal(fs.existsSync(deadFile2), false);
	assert.equal(fs.existsSync(deadFileUnrelatedSock), false);
	assert.equal(fs.existsSync(deadCorrupt), false);
	assert.equal(fs.existsSync(deadSockDir1), false);
	assert.equal(fs.existsSync(deadSockDir2), false);
	// Unrelated directory name is never deleted.
	assert.equal(fs.existsSync(unrelatedDir), true);
	// Live PID, currentPid, and unrelated files are preserved.
	assert.equal(fs.existsSync(liveFile), true);
	assert.equal(fs.existsSync(liveSockDir), true);
	assert.equal(fs.existsSync(selfFile), true);
	assert.equal(fs.existsSync(selfSockDir), true);
	assert.equal(fs.existsSync(path.join(brokerDir(root), "notes.txt")), true);
});

test("isProcessAlive returns true for current process and false for invalid PIDs", () => {
	assert.equal(isProcessAlive(process.pid), true);
	assert.equal(isProcessAlive(0), false);
	assert.equal(isProcessAlive(-1), false);
});

// ---------------------------------------------------------------------------
// makeBrokerSocketPath
// ---------------------------------------------------------------------------

test("makeBrokerSocketPath enforces POSIX <= 96 bytes even with long or multi-byte tmpDir and supports Windows pipes", () => {
	const normal = makeBrokerSocketPath(4321, {
		platform: "darwin",
		tmpDir: "/var/tmp",
		suffix: "0123456789abcdef",
	});
	assert.equal(normal.socketPath, "/var/tmp/realagy-b-4321-01234567/b.sock");
	assert.equal(normal.cleanupDir, "/var/tmp/realagy-b-4321-01234567");
	assert.ok(Buffer.byteLength(normal.socketPath, "utf8") <= MAX_POSIX_SOCKET_PATH_BYTES);

	const longTmpDir = `/var/folders/very/long/nested/directory/path/${"x".repeat(80)}`;
	const fallback = makeBrokerSocketPath(4321, {
		platform: "darwin",
		tmpDir: longTmpDir,
		suffix: "0123456789abcdef",
	});
	assert.equal(fallback.socketPath, "/tmp/rb-4321-012345/b.sock");
	assert.equal(fallback.cleanupDir, "/tmp/rb-4321-012345");
	assert.ok(Buffer.byteLength(fallback.socketPath, "utf8") <= MAX_POSIX_SOCKET_PATH_BYTES);

	// Multi-byte UTF-8 tmpDir whose character count is < 96 but byte length exceeds 96.
	const utf8TmpDir = `/tmp/${"目录".repeat(15)}`;
	const utf8Fallback = makeBrokerSocketPath(4321, {
		platform: "linux",
		tmpDir: utf8TmpDir,
		suffix: "abcdef1234567890",
	});
	assert.ok(Buffer.byteLength(utf8Fallback.socketPath, "utf8") <= MAX_POSIX_SOCKET_PATH_BYTES);
	assert.equal(utf8Fallback.socketPath, "/tmp/rb-4321-abcdef/b.sock");

	const win = makeBrokerSocketPath(9876, {
		platform: "win32",
		suffix: "0123456789abcdef9999",
	});
	assert.equal(win.socketPath, "\\\\.\\pipe\\realagy-broker-9876-0123456789abcdef");
	assert.equal(win.cleanupDir, undefined);
});

// ---------------------------------------------------------------------------
// canonicalSchemaHash & parsePiCallToolArgs
// ---------------------------------------------------------------------------

test("canonicalSchemaHash is 16 lowercase hex chars, key-order independent, array-order sensitive, and ignores undefined keys", () => {
	const hashA = canonicalSchemaHash({
		type: "object",
		required: ["path", "limit"],
		properties: {
			limit: { type: "number", description: "max lines", extra: undefined },
			path: { description: "file path", type: "string" },
		},
		items: [{ z: 1, a: 2 }, { y: true, x: null }],
	});
	const hashB = canonicalSchemaHash({
		items: [{ a: 2, z: 1 }, { x: null, y: true, dropped: undefined }],
		properties: {
			path: { type: "string", description: "file path" },
			limit: { description: "max lines", type: "number" },
		},
		required: ["path", "limit"],
		type: "object",
	});
	assert.match(hashA, /^[0-9a-f]{16}$/);
	assert.equal(hashA, hashB);

	// Array order matters.
	const hashReorderedArray = canonicalSchemaHash({
		type: "object",
		required: ["limit", "path"],
		properties: {
			path: { type: "string", description: "file path" },
			limit: { type: "number", description: "max lines" },
		},
		items: [{ a: 2, z: 1 }, { x: null, y: true }],
	});
	assert.notEqual(hashA, hashReorderedArray);
});

test("parsePiCallToolArgs validates structure, reserved names, and optional arguments", () => {
	assert.equal(PI_CALL_TOOL_INFO.name, PI_CALL_TOOL_NAME);
	assert.match(PI_CALL_TOOL_INFO.description, /<pi-extra-tools>/);
	assert.deepEqual(PI_CALL_TOOL_INFO.parameters.required, ["name"]);
	assert.equal(PI_CALL_TOOL_INFO.parameters.additionalProperties, false);

	assert.deepEqual(parsePiCallToolArgs({ name: "herald_report", arguments: { outcome: "done" } }), {
		ok: true,
		name: "herald_report",
		arguments: { outcome: "done" },
	});
	assert.deepEqual(parsePiCallToolArgs({ name: "herald_report" }), {
		ok: true,
		name: "herald_report",
		arguments: {},
	});
	assert.deepEqual(parsePiCallToolArgs({ name: "herald_report", arguments: undefined }), {
		ok: true,
		name: "herald_report",
		arguments: {},
	});

	// Missing / invalid name.
	for (const bad of [{}, { name: "" }, { name: "   " }, { name: 42 }]) {
		const res = parsePiCallToolArgs(bad as Record<string, unknown>);
		assert.equal(res.ok, false);
	}

	// Reserved names rejected by default.
	for (const reserved of ["pi_call_tool", "parallel", "bridge_poll_result"]) {
		const res = parsePiCallToolArgs({ name: reserved, arguments: {} });
		assert.equal(res.ok, false, `expected ${reserved} to be rejected`);
	}

	// pi_call_tool is always rejected even with custom reservedNames.
	assert.equal(parsePiCallToolArgs({ name: "pi_call_tool" }, []).ok, false);
	assert.equal(parsePiCallToolArgs({ name: "custom_blocked" }, ["custom_blocked"]).ok, false);
	assert.equal(parsePiCallToolArgs({ name: "parallel" }, ["custom_blocked"]).ok, true);

	// Non-object arguments rejected.
	for (const badArgs of [null, [], "str", 123, true]) {
		const res = parsePiCallToolArgs({ name: "read", arguments: badArgs });
		assert.equal(res.ok, false, `expected arguments=${JSON.stringify(badArgs)} to fail`);
	}

	// Unknown top-level properties rejected.
	assert.equal(parsePiCallToolArgs({ name: "read", arguments: {}, extra: true }).ok, false);
});
