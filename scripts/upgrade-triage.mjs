import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const independent = ["budget", "context", "preview", "serialization"];
const combinations = {
	"full-output": ["preview", "serialization"],
	default: [...independent, "full-output"],
};
const modules = [...independent, ...Object.keys(combinations)];
const conditions = ["system", "base", "probe", "fixtures", "node", "sdk", "pi"];
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sameInput = (a, b) => a.cli === b.cli && a.sha256 === b.sha256;

function readReceipt(root, id, route) {
	const read = name => {
		try { return readFileSync(join(root, id, name)); }
		catch { throw new Error(`${id}: cannot read ${name}`); }
	};
	const parse = (data, name) => {
		try { return JSON.parse(data); }
		catch { throw new Error(`${id}: invalid JSON in ${name}`); }
	};
	const m = parse(read("manifest.json"), "manifest.json");
	assert(`${m.caseId}/${m.revision}` === id && m.route === route && m.modelBudget === 0, `${id}: wrong receipt`);
	assert(Number.isInteger(m.exit) && conditions.every(k => typeof m[k] === "string" && m[k]), `${id}: missing run identity`);
	assert([m.product, m.tests, m.probe, m.fixtures].every(isHash), `${id}: invalid fingerprint`);
	assert(Array.isArray(m.inputs) && m.inputs.length, `${id}: missing inputs`);
	for (const key of ["arm", "cli", "sha256"]) {
		assert(new Set(m.inputs.map(i => i[key])).size === m.inputs.length, `${id}: duplicate input ${key}`);
	}
	const checked = name => {
		const data = read(name);
		assert(createHash("sha256").update(data).digest("hex") === m.sha256[name], `${id}: ${name} digest mismatch`);
		return data.toString("utf8").trim();
	};
	const preflight = checked("preflight.txt").split(/\r?\n/);
	assert(preflight.includes(`preflight OK ${m.base} ${m.node} ${m.mode}`) && preflight.includes(`pi-ai ${m.sdk}`), `${id}: preflight mismatch`);
	assert(m.inputs.length === preflight.filter(l => /^agy-\S+ [a-f0-9]{64}$/.test(l)).length, `${id}: input count mismatch`);
	for (const { arm, cli, sha256 } of m.inputs) {
		assert(typeof arm === "string" && arm && /^agy-[\w.-]+$/.test(cli) && isHash(sha256) &&
			preflight.includes(`${cli} ${sha256}`), `${id}: CLI fingerprint mismatch`);
	}
	checked("run.txt");
	const raw = checked("events.jsonl");
	const events = raw ? raw.split("\n").map(line => parse(line, "events.jsonl")) : [];
	assert(events.every((e, i) => e.caseId === m.caseId && e.seq === i + 1 && m.inputs.some(t => t.arm === e.arm)), `${id}: event identity mismatch`);
	return { m, events };
}

function priorEvidence({ stock, startup }, m, input) {
	function matching(receipt, kind) {
		if (receipt.m.system !== m.system || receipt.m.exit !== 0) return [];
		const pin = receipt.m.inputs.find(i => sameInput(i, input));
		if (!pin) return [];
		return receipt.events.filter(e => e.arm === pin.arm && e.kind === kind && e.facts.version === input.cli.slice(4)).map(e => e.facts);
	}
	const frames = matching(startup, "provider.startup");
	const auth = startup.m.product === m.product && startup.m.tests === m.tests && frames.length === 2 &&
		frames[0].source === input.sha256 && frames[0].attempt === "cold" && frames[1].attempt === "repeat" &&
		frames.every(f => f.profile && f.catalogProxy && f.terminalCount === 1 && f.failure?.includes("ACP_AUTH_REQUIRED"));
	return { stockInit: matching(stock, "stock.initialize").length ? "T02A/r1" : null, authBoundary: auth ? "T01C/r7" : null };
}

function inspect({ m, events }, { arm, cli, sha256 }) {
	const observed = new Map();
	const reasons = new Map();
	let sealed = false;
	for (const { kind, facts } of events.filter(e => e.arm === arm)) {
		assert(!sealed, `${m.revision}: observation after source check`);
		if (kind === "module.input") {
			assert(facts.unchanged === true && facts.sha === sha256, `${m.revision}: source changed`);
			sealed = true;
			continue;
		}
		const { name, sha, bytes, reason } = facts;
		assert(modules.includes(name) && !observed.has(name), `${m.revision}: unknown or duplicate module`);
		if (kind === "module.accept") {
			assert(isHash(sha) && sha !== sha256 && Number.isSafeInteger(bytes) && bytes > 0, `${m.revision}: invalid output`);
			observed.set(name, sha);
		} else {
			assert(kind === "module.reject" && typeof reason === "string" && reason, `${m.revision}: invalid rejection`);
			observed.set(name, "rejected");
			reasons.set(name, reason);
		}
	}
	const missing = modules.filter(k => !observed.has(k));
	if (!sealed) missing.push("source-check");
	const failures = Object.entries(combinations).filter(([k]) => reasons.has(k)).map(([name, deps]) => ({
		name,
		matches: deps.filter(d => reasons.get(d) === reasons.get(name)),
		isolated: sealed && deps.every(d => isHash(observed.get(d))),
	}));
	return { cli, sha256, observed, rejected: independent.filter(k => reasons.has(k)), combinations: failures, missing };
}

function changes(before, after) {
	const delta = { recovered: [], regressed: [], changedOutput: [] };
	for (const name of modules) {
		const a = before.get(name), b = after.get(name);
		if (a === b) continue;
		if (a === "rejected") delta.recovered.push(name);
		else if (b === "rejected") delta.regressed.push(name);
		else delta.changedOutput.push(name);
	}
	return delta;
}

function issue(row, delta) {
	if (row.missing.length) return "incomplete";
	if (row.rejected.length) return "individual-rejection";
	if (row.combinations.length) return "combination-rejection";
	if (!row.known) return "new-input";
	if (!delta) return "unpaired";
	return delta.changedOutput.length ? "review-changed-output" : "local-only";
}

function compare(root, from, to) {
	const left = readReceipt(root, `T03A/${from}`, "local-modules");
	const right = readReceipt(root, `T03A/${to}`, "local-modules");
	const pins = readReceipt(root, "T03C/r5", "local-modules").m;
	assert(pins.exit === 0, "T03C/r5: invalid reference run");
	const history = {
		stock: readReceipt(root, "T02A/r1", "stock-acp"),
		startup: readReceipt(root, "T01C/r7", "provider-offline"),
	};
	const differences = conditions.filter(k => left.m[k] !== right.m[k]);
	const previous = left.m.inputs.map(i => inspect(left, i));
	const omitted = previous.filter(i => !right.m.inputs.some(t => sameInput(t, i))).map(i => i.cli);
	const rows = right.m.inputs.map(input => {
		const { observed, ...current } = inspect(right, input);
		const before = previous.find(t => sameInput(t, input));
		const paired = before && !differences.length && !before.missing.length && !current.missing.length;
		const delta = paired ? changes(before.observed, observed) : null;
		const known = right.m.system === pins.system && pins.inputs.some(i => sameInput(i, input));
		const row = { ...current, known, prior: priorEvidence(history, right.m, input) };
		return { ...row, issue: issue(row, delta), delta };
	});
	const untestedPins = pins.inputs.filter(p => !rows.some(r => r.known && sameInput(r, p))).map(i => i.cli);
	const review = right.m.exit !== 0 || omitted.length > 0 || untestedPins.length > 0 || rows.some(r => r.issue !== "local-only");
	return {
		from, to, fromProduct: left.m.product, toProduct: right.m.product, differences, omitted, untestedPins,
		recordedExit: right.m.exit, rows, review, release: "not-assessed",
	};
}

try {
	const [from, to, ...options] = process.argv.slice(2);
	assert([from, to].every(r => /^r[1-9]\d*$/.test(r)) &&
		(!options.length || (options.length === 2 && options[0] === "--evidence" && options[1])),
		"usage: bun run upgrade:triage r4 r7 [--evidence DIR]");
	const report = compare(options[1] ?? "research/agy-compat/evidence", from, to);
	console.log(JSON.stringify(report));
	if (report.review) process.exitCode = 2;
} catch (error) {
	console.error(`upgrade: ${error instanceof TypeError ? "invalid receipt format" : error.message}`);
	process.exitCode = 1;
}
