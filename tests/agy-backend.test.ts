import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterAll, test, vi } from "vitest";
import { AcpDriver } from "../src/acp/driver.js";
import { AgyBroker } from "../src/broker/broker.js";

const agentDir = await vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	return mkdtempSync(join(tmpdir(), "realagy-startup-"));
});
vi.mock("@earendil-works/pi-coding-agent", async (original) => ({ ...await original<object>(), getAgentDir: () => agentDir }));
vi.mock("../src/acp/binary-image.js", () => ({
	inspectExecutableHeader: () => ({ format: "elf", arch: "x64" }),
	inspectExecutable: () => ({ format: "elf", arch: "x64" }),
}));
vi.mock("../src/acp/customization-budget-patch.js", () => ({
	patchAgyCustomizationBudget: (data: Buffer) => ({ data, offset: 0, layout: "legacy" }),
}));
afterAll(() => fs.rmSync(agentDir, { recursive: true, force: true }));

async function stableBackend() {
	const dir = fs.mkdtempSync(path.join(agentDir, "install-"));
	const bin = path.join(dir, "agy");
	const fakeServer = path.resolve("tests/helpers/fake-acp-concurrent.mjs");
	fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeServer)} "$@"\n`, { mode: 0o755 });
	const options = {
		bin, fullMcpOutput: false, noAutoCompaction: false, agentProfile: false, getInitialTools: () => [],
		extraEnv: { FAKE_ACP_CAPTURE: path.join(dir, "requests.ndjson") }, defaultCwd: dir,
	};
	const first = new AgyBroker(options);
	try {
		assert.ok((await first.preloadCatalog()).length > 0);
	} finally { await first.close(); }
	const events: string[] = [];
	const log = (event: string) => events.push(event);
	return { dir, options: { ...options, log }, events };
}

function installCandidate(bin: string, response: object) {
	fs.writeFileSync(bin, `#!/usr/bin/env node
process.stdin.once("data", frame => {
  const { id } = JSON.parse(String(frame));
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...${JSON.stringify(response)} }));
});
setInterval(() => {}, 10000);
`);
}

const posix = test.skipIf(process.platform === "win32");
posix("a rejected ACP version exits before the broker retries its stable backend in the same startup", async () => {
	const { options, events } = await stableBackend();
	installCandidate(options.bin, { result: { protocolVersion: 2 } });
	const broker = new AgyBroker(options);
	try {
		assert.ok((await broker.preloadCatalog()).length > 0);
		assert.equal(broker.getStats().spawnCount, 2);
		assert.equal(broker.getStats().maxLiveAgy, 1);
		assert.equal(events.filter(event => event === "agy-fallback").length, 1);
		assert.ok(events.indexOf("exit") < events.lastIndexOf("broker-spawn-agy"));
	} finally { await broker.close(); }
});

posix("the standalone driver can reuse a stable broker build, but an auth error cannot cause rollback", async () => {
	const { dir, options, events } = await stableBackend();
	installCandidate(options.bin, { result: {} });
	const driver = new AcpDriver(options);
	try {
		assert.ok((await driver.listModels(dir)).length > 0);
		assert.equal(events.filter(event => event === "agy-fallback").length, 1);
	} finally { await driver.close(); }
	events.length = 0;
	installCandidate(options.bin, { error: { code: -32000, message: "Auth required" } });
	const broker = new AgyBroker(options);
	try {
		await assert.rejects(broker.preloadCatalog(), /sign-in required/i);
		assert.equal(broker.getStats().spawnCount, 1);
		assert.ok(!events.includes("agy-fallback"));
	} finally { await broker.close(); }
});

posix("closing the broker during candidate initialization never launches a fallback", async () => {
	const { options, events } = await stableBackend();
	fs.writeFileSync(options.bin, "#!/usr/bin/env node\nsetInterval(() => {}, 10000);\n");
	let spawned!: () => void;
	const started = new Promise<void>(resolve => { spawned = resolve; });
	const broker = new AgyBroker({ ...options, log(event) {
		options.log(event);
		if (event === "broker-spawn-agy") spawned();
	} });
	try {
		const loading = broker.preloadCatalog();
		await Promise.race([started, loading]);
		const rejected = assert.rejects(loading, /shutting down/i);
		await broker.close();
		await rejected;
		assert.equal(broker.getStats().spawnCount, 1);
		assert.equal(broker.getStats().liveAgyPid, null);
		assert.ok(!events.includes("agy-fallback"));
	} finally { await broker.close(); }
});
