import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "vitest";

const script = fileURLToPath(new URL("../scripts/upgrade-triage.mjs", import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const inputs = ["1.0", "2.0"].map((version, i) => ({ arm: i ? "C" : "B", cli: `agy-${version}`, sha256: sha(version) }));
const modules = ["budget", "context", "preview", "serialization", "full-output", "default"];
type Row = { arm: string; kind: string; facts: Record<string, unknown> };
let root: string;

function observations(sources = inputs): Row[] {
	return sources.flatMap(({ arm, sha256 }) => [
		...modules.map(name => ({ arm, kind: "module.accept", facts: { name, bytes: 100, sha: sha(arm + name) } })),
		{ arm, kind: "module.input", facts: { unchanged: true, sha: sha256 } },
	]);
}

function archive(id: string, route: string, rows: Row[], overrides: { inputs?: typeof inputs; product?: string; probe?: string; exit?: number } = {}) {
	const [caseId, revision] = id.split("/");
	const dir = path.join(root, id);
	fs.mkdirSync(dir, { recursive: true });
	const files = {
		"preflight.txt": [...(overrides.inputs ?? inputs).map(i => `${i.cli} ${i.sha256}`), "pi-ai 1", "preflight OK base v22 candidate"].join("\n"),
		"run.txt": "private fixture log",
		"events.jsonl": rows.map((row, i) => JSON.stringify({ caseId, seq: i + 1, ...row })).join("\n"),
	};
	for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
	fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
		caseId, revision, route, mode: "candidate", inputs, modelBudget: 0, exit: 0, base: "base", node: "v22", sdk: "1",
		pi: "1", system: "test", product: sha("product"), tests: sha("tests"), probe: sha("probe"), fixtures: sha("fixtures"),
		sha256: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha(data)])), ...overrides,
	}));
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "realagy-triage-"));
	archive("T03C/r5", "local-modules", []);
	archive("T02A/r1", "stock-acp", inputs.map(i => ({ arm: i.arm, kind: "stock.initialize", facts: { version: i.cli.slice(4) } })));
	archive("T01C/r7", "provider-offline", inputs.flatMap(i => ["cold", "repeat"].map(attempt => ({
		arm: i.arm, kind: "provider.startup", facts: {
			attempt, version: i.cli.slice(4), profile: true, catalogProxy: true, terminalCount: 1,
			failure: "ACP_AUTH_REQUIRED", source: attempt === "cold" ? i.sha256 : undefined,
		},
	}))));
	archive("T03A/r1", "local-modules", observations());
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(status: number, revision = "r2") {
	const p = spawnSync(process.execPath, [script, "r1", revision, "--evidence", root], { cwd: root, encoding: "utf8", timeout: 5000 });
	assert.equal(p.status, status, p.stderr || p.stdout);
	if (status === 1) {
		assert.equal(p.stdout, "");
		assert.match(p.stderr, /^upgrade: /);
		assert(!p.stderr.includes("private fixture log"));
		return;
	}
	const result = JSON.parse(p.stdout);
	assert.equal(result.release, "not-assessed");
	assert.equal(result.review, status === 2);
	return result;
}

test("matches by input identity, not row position, and scopes prior startup evidence to the same tree", () => {
	archive("T03A/r2", "local-modules", observations(), { inputs: [...inputs].reverse(), product: sha("new tree") });
	const { rows } = run(0);
	assert.equal(rows[0].cli, "agy-2.0");
	assert.deepEqual(rows[0].prior, { stockInit: "T02A/r1", authBoundary: null });
	assert.deepEqual(rows[0].delta, { recovered: [], regressed: [], changedOutput: [] });
});

test("reports recovered modules and prior evidence without certifying the release", () => {
	const earlier = observations();
	earlier[0] = { arm: "B", kind: "module.reject", facts: { name: "budget", reason: "unsupported" } };
	archive("T03A/r1", "local-modules", earlier, { exit: 1 });
	archive("T03A/r2", "local-modules", observations());
	const [old] = run(0).rows;
	assert.deepEqual(old.delta.recovered, ["budget"]);
	assert.deepEqual(old.prior, { stockInit: "T02A/r1", authBoundary: "T01C/r7" });
});

test("a replacement with the same name cannot inherit the pinned CLI's evidence", () => {
	const replaced = [inputs[0], { ...inputs[1], sha256: sha("new build") }];
	archive("T03A/r2", "local-modules", observations(replaced), { inputs: replaced });
	const report = run(2);
	assert.deepEqual(report.omitted, ["agy-2.0"]);
	assert.deepEqual(report.untestedPins, ["agy-2.0"]);
	assert.equal(report.rows[1].issue, "new-input");
	assert.equal(report.rows[1].delta, null);
	assert.deepEqual(report.rows[1].prior, { stockInit: null, authBoundary: null });
});

test("does not trust exit zero or count a related combination failure as another independent failure", () => {
	const events = observations();
	for (const row of events) {
		if (row.arm === "B" && ["context", "default"].includes(String(row.facts.name))) {
			row.kind = "module.reject";
			row.facts = { name: row.facts.name, reason: "same failure" };
		}
	}
	archive("T03A/r2", "local-modules", events.filter(e => e.arm === "B"));
	const [old, untested] = run(2).rows;
	assert.deepEqual(old.rejected, ["context"]);
	assert.deepEqual(old.combinations, [{ name: "default", matches: ["context"], isolated: false }]);
	assert.deepEqual(old.delta.regressed, ["context", "default"]);
	assert.equal(untested.issue, "incomplete");
	assert.deepEqual(untested.missing, [...modules, "source-check"]);
	assert.equal(untested.delta, null);
});

test("flags a combination-only failure and a changed output without printing the failure text", () => {
	const events = observations();
	events[0].facts.sha = sha("different output");
	const combination = events.find(e => e.arm === "C" && e.facts.name === "default")!;
	combination.kind = "module.reject";
	combination.facts = { name: "default", reason: "private fixture log" };
	archive("T03A/r2", "local-modules", events);
	const report = run(2);
	assert.deepEqual(report.rows[0].delta.changedOutput, ["budget"]);
	assert.equal(report.rows[1].issue, "combination-rejection");
	assert.equal(report.rows[1].combinations[0].isolated, true);
	assert(!JSON.stringify(report).includes("private fixture log"));
});

test("requires a new comparison when the probe changes", () => {
	archive("T03A/r2", "local-modules", observations(), { probe: sha("new probe") });
	const report = run(2);
	assert.deepEqual(report.differences, ["probe"]);
	assert.equal(report.rows[0].delta, null);
});

test("distinguishes a missing source check from malformed or missing files", () => {
	archive("T03A/r2", "local-modules", observations().slice(0, -1));
	assert.deepEqual(run(2).rows[1].missing, ["source-check"]);
	fs.appendFileSync(path.join(root, "T03A/r2/events.jsonl"), "\n");
	run(1);
	run(1, "r3");
	run(1, "../r1");
});

test("rejects duplicate module records even when the file digest matches", () => {
	const events = observations();
	archive("T03A/r2", "local-modules", [events[0], ...events]);
	run(1);
});

test("rejects a changed source even when the recorded inputs and all six module outputs look valid", () => {
	const events = observations();
	events.at(-1)!.facts.unchanged = false;
	archive("T03A/r2", "local-modules", events);
	run(1);
});
