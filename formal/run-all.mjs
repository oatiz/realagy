#!/usr/bin/env node
// One-click reproducible formal verification runner for formal/.
// Runs ONLY everystate, everystate conform, and Node.js prototypes (zero TLC / Java).
//
// Usage:
//   bun run formal:full   (or: node formal/run-all.mjs)         # full suite (~35-40s)
//   bun run formal:check  (or: node formal/run-all.mjs --fast)  # fast CI slices (~10-13s)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPECS_DIR = path.join(__dirname, "specs");
const MUTANTS_DIR = path.join(__dirname, "configs", "mutants");
const SCALING_DIR = path.join(__dirname, "configs", "scaling");
const EXP_DIR = path.join(__dirname, "configs", "experiments");
const TRACE_DIR = path.join(__dirname, "trace");
const RESULTS_JSON = path.join(__dirname, "last-run-results.json");

const BROKER_SPEC = path.join(SPECS_DIR, "SharedAgyBroker.tla");
const START_SPEC = path.join(SPECS_DIR, "VerifiedAgyStart.tla");
const RETENTION_SPEC = path.join(SPECS_DIR, "SharedAgyRetention.tla");
const fastMode = process.argv.includes("--fast");

const evCheck = spawnSync("everystate", ["--version"], { encoding: "utf8" });
if (evCheck.error || evCheck.status !== 0) {
	console.error("everystate CLI not found on PATH. Install everystate to run formal verification.");
	process.exit(1);
}

let failures = 0;

function runEverystate(spec, cfg, { extraArgs = [], expectCodes = [0], label }) {
	const args = ["-workers", "auto", "-lncheck", "final", "-json", ...extraArgs, "-config", cfg, spec];
	const t0 = Date.now();
	const r = spawnSync("everystate", args, { encoding: "utf8" });
	const wallMs = Date.now() - t0;
	let parsed = null;
	try { parsed = JSON.parse(r.stdout); } catch {}
	const ok = expectCodes.includes(r.status);
	if (!ok) failures++;
	return {
		label,
		spec: path.basename(spec),
		cfg: path.basename(cfg),
		exitCode: r.status,
		expected: expectCodes,
		ok,
		status: parsed?.status ?? "parse-error",
		violated: parsed?.name ?? null,
		distinct: parsed?.distinct ?? null,
		generated: parsed?.generated ?? null,
		depth: parsed?.depth ?? null,
		traceLen: parsed?.trace?.length ?? null,
		actions: parsed?.trace?.map((s) => s.action).filter(Boolean) ?? null,
		wallMs,
	};
}

function runNodeScript(scriptPath, label) {
	const t0 = Date.now();
	const r = spawnSync(process.execPath, [scriptPath], { encoding: "utf8" });
	const wallMs = Date.now() - t0;
	const ok = r.status === 0;
	if (!ok) failures++;
	let parsed = null;
	try { parsed = JSON.parse(r.stdout); } catch {}
	return { label, exitCode: r.status, ok, wallMs, parsed, stderr: r.stderr.trim() || null };
}

console.log("=== shared-agy Formal Verification Suite (everystate) ===");
console.log(`Mode: ${fastMode ? "FAST (--fast)" : "FULL (exhaustive)"}\n`);

// 1. Positive Exhaustive Model Checks (Safety + Deadlock + Weak Fairness Liveness)
const positiveSpecs = [
	{ spec: START_SPEC, cfg: path.join(SPECS_DIR, "VerifiedAgyStart.cfg"), label: "Verified startup: candidate, fallback, shutdown" },
	{ spec: RETENTION_SPEC, cfg: path.join(SPECS_DIR, "SharedAgyRetention.cfg"), label: "Retention (2C, 1S, 2G, safety+liveness)" },
	{ spec: RETENTION_SPEC, cfg: path.join(SPECS_DIR, "SharedAgyRetention3Clients.cfg"), label: "Retention (3C, 1S, 2G, safety+liveness)" },
	{ spec: BROKER_SPEC, cfg: path.join(SPECS_DIR, "SharedAgyBroker_HeraldParentWait.cfg"), label: "Broker HeraldParentWait (non-global serial)" },
	{ spec: BROKER_SPEC, cfg: path.join(SCALING_DIR, "Scale_S7_2C_3S_2G_2T_SliceSession.cfg"), label: "Broker Slice 1: Session/Cancel/Load/Poll" },
	{ spec: BROKER_SPEC, cfg: path.join(SCALING_DIR, "Scale_S8_2C_2S_2G_2T_SliceLifecycle.cfg"), label: "Broker Slice 2: Lifecycle/Idle/Restart/Close" },
	{ spec: BROKER_SPEC, cfg: path.join(SCALING_DIR, "Scale_S4_2C_2S_3G_2T_Lifecycle.cfg"), label: "Broker 3-Generation Lifecycle (MaxGen=3)" },
];
if (!fastMode) {
	positiveSpecs.push({
		spec: BROKER_SPEC,
		cfg: path.join(SPECS_DIR, "SharedAgyBroker.cfg"),
		label: "Broker FULL Monolithic (2C+1NonAgy, 3S, 2G, 2T)",
	});
}

const positiveResults = positiveSpecs.map((item) => runEverystate(item.spec, item.cfg, { expectCodes: [0], label: item.label }));

// 2. Mutation Falsification Suite (assert exit code 11, 12, or 13 on EVERY mutant)
const mutantSpecs = [
	{ spec: BROKER_SPEC, cfg: "Broker_M01_INV1_NoSingleFlightStart.cfg", expect: [12], label: "M01 INV-1: No single-flight #starting" },
	{ spec: BROKER_SPEC, cfg: "Broker_M02_INV1_AsDesigned_KillWithoutStopWait.cfg", expect: [12], label: "M02 INV-1 [REAL]: kill() without stopping wait" },
	{ spec: BROKER_SPEC, cfg: "Broker_M03_INV2_NonAgySpawnsAgy.cfg", expect: [12], label: "M03 INV-2: Non-Agy worker spawns agy" },
	{ spec: BROKER_SPEC, cfg: "Broker_M04_INV3_WorkerFallbackSpawn.cfg", expect: [12], label: "M04 INV-3: Worker fallback spawns local agy" },
	{ spec: BROKER_SPEC, cfg: "Broker_M05_INV3_KillOnCancelTimeout.cfg", expect: [12], label: "M05 INV-3/5: Cancel timeout kills shared agy" },
	{ spec: BROKER_SPEC, cfg: "Broker_M06_INV4_AsDesigned_4StateNoReserving.cfg", expect: [12], label: "M06 INV-4 [REAL]: 4-state ownership after await" },
	{ spec: BROKER_SPEC, cfg: "Broker_M07_INV4_CrossSessionPollLeak.cfg", expect: [12], label: "M07 INV-4: Cross-session bridge_poll_result leak" },
	{ spec: BROKER_SPEC, cfg: "Broker_M08_INV5_GlobalLoadSuppress.cfg", expect: [12], label: "M08 INV-5: Global #suppressUpdates drops live frames" },
	{ spec: BROKER_SPEC, cfg: "Broker_M09_INV5_GlobalLockDeadlock.cfg", expect: [11], label: "M09 INV-5: Global turn lock + Herald parent wait" },
	{ spec: BROKER_SPEC, cfg: "Broker_M10_INV6_MissingGenFilter.cfg", expect: [12], label: "M10 INV-6: Missing generation filter" },
	{ spec: BROKER_SPEC, cfg: "Broker_M11_INV6_LateMcpAfterCancel.cfg", expect: [12], label: "M11 INV-6: Late MCP HTTP result after cancel" },
	{ spec: BROKER_SPEC, cfg: "Broker_M12_INV6_AsDesigned_CloseDuringStart.cfg", expect: [12], label: "M12 INV-6 [REAL]: Broker.close() races #starting" },
	{ spec: BROKER_SPEC, cfg: "Broker_M13_Deadlock_BootstrapNoRelease.cfg", expect: [11], label: "M13 Deadlock: #bootstrapGate not released on fail" },
	{ spec: BROKER_SPEC, cfg: "Broker_M14_BootstrapStampede.cfg", expect: [12], label: "M14 Safety: #bootstrapGate broadcast stampede" },
	{ spec: BROKER_SPEC, cfg: "Broker_M15_Liveness_CancelTimeoutHangs.cfg", expect: [13], extraArgs: ["-deadlock"], label: "M15 Liveness: Cancel timeout fails to settle" },
	{ spec: BROKER_SPEC, cfg: "Broker_M16_Liveness_AsDesigned_PendingRestartNotCleared.cfg", expect: [13], extraArgs: ["-deadlock"], label: "M16 Liveness [REAL]: pendingRestart stuck after crash" },
	{ spec: RETENTION_SPEC, cfg: "Retention_M1_BrokerCallsCreated.cfg", expect: [12], label: "M17 C-8 Safety: Broker calls created() -> shared=1" },
	{ spec: RETENTION_SPEC, cfg: "Retention_M2_MissingServerPid.cfg", expect: [12], label: "M18 DB Safety: Missing server_pid deletes live DB" },
	{ spec: RETENTION_SPEC, cfg: "Retention_M3_AcquireIgnoresDeleting.cfg", expect: [12], label: "M19 DB Safety: acquire() ignores deleting=1 tombstone" },
	{ spec: RETENTION_SPEC, cfg: "Retention_M4_PruneIgnoresServerPid.cfg", expect: [12], label: "M20 DB Safety: sweep() prunes lease ignoring server_pid" },
	{ spec: RETENTION_SPEC, cfg: "Retention_M5_BrokerCallsCreated_Liveness.cfg", expect: [13], label: "M21 C-8 Liveness: Broker created() blocks 7d reclaim" },
	{ spec: START_SPEC, cfg: "VerifiedAgyStart_NoExitWait.cfg", expect: [12], label: "M22 INV-1: retry before failed process exits" },
	{ spec: START_SPEC, cfg: "VerifiedAgyStart_NoCloseCheck.cfg", expect: [12], label: "M23 startup: retry after close" },
];

const mutantResults = mutantSpecs.map((m) =>
	runEverystate(m.spec, path.join(MUTANTS_DIR, m.cfg), {
		extraArgs: m.extraArgs ?? [],
		expectCodes: m.expect,
		label: m.label,
	})
);

// 3. Experiment A: Scaling & Symmetry Benchmarks
const scalingSpecs = [
	{ cfg: "Scale_S1_2C_2S_2G_1T_Full.cfg", label: "S1: 2C+1NonAgy, 2S, 2G, 1T (Full)" },
	{ cfg: "Scale_S2_2C_2S_2G_2T_Full.cfg", label: "S2: 2C+1NonAgy, 2S, 2G, 2T (Full)" },
	{ cfg: "Scale_S5_3C_3S_2G_1T_NoSym.cfg", label: "S5: 3C, 3S, 2G, 1T (No Symmetry)" },
	{ cfg: "Scale_S6_3C_3S_2G_1T_Sym.cfg", label: "S6: 3C, 3S, 2G, 1T (SymWorkers)" },
	{ cfg: "Scale_S6b_3C_3S_2G_1T_SymBoth.cfg", label: "S6b: 3C, 3S, 2G, 1T (SymWorkers+FreeSessions)" },
];
const scalingResults = scalingSpecs.map((s) =>
	runEverystate(BROKER_SPEC, path.join(SCALING_DIR, s.cfg), { expectCodes: [0], label: s.label })
);

// 4. Experiments B & C: Dual-Candidate Comparisons
const experimentSpecs = [
	{ cfg: "ExpB_4State_AsDesigned.cfg", expect: [12], label: "ExpB-1: 4-state OwnedSessionState (as-designed)" },
	{ cfg: "ExpB_5State_Reserving.cfg", expect: [0], label: "ExpB-2: 5-state reserving lock (recommended)" },
	{ cfg: "ExpC1_Bootstrap_NoRelease.cfg", expect: [11], label: "ExpC1-1: #bootstrapGate no release (3C)" },
	{ cfg: "ExpC1_Bootstrap_BroadcastStampede.cfg", expect: [12], label: "ExpC1-2: #bootstrapGate naive broadcast (3C)" },
	{ cfg: "ExpC1_Bootstrap_LoopRecheck.cfg", expect: [0], label: "ExpC1-3: #bootstrapGate loop-recheck (3C, recommended)" },
	{ cfg: "ExpC2_IdleRestart_KillWithoutWait.cfg", expect: [12], label: "ExpC2-1: idle/restart kill() without wait (3G)" },
	{ cfg: "ExpC2_IdleRestart_StalePendingOnCrash.cfg", expect: [13], extraArgs: ["-deadlock"], label: "ExpC2-2: stale pendingRestart on crash (3G)" },
	{ cfg: "ExpC2_IdleRestart_StoppingBarrier.cfg", expect: [0], label: "ExpC2-3: stopping barrier + clear on exit/start (3G, recommended)" },
];
const experimentResults = experimentSpecs.map((e) =>
	runEverystate(BROKER_SPEC, path.join(EXP_DIR, e.cfg), {
		extraArgs: e.extraArgs ?? [],
		expectCodes: e.expect,
		label: e.label,
	})
);

// 5. Prototype JS Ownership Race (Exp B) + Trace Conformance Suite (Exp D)
const ownershipProto = runNodeScript(path.join(TRACE_DIR, "exp-ownership-race.mjs"), "ExpB JS Prototype: 4-state vs 5-state race");
const conformSuite = runNodeScript(path.join(TRACE_DIR, "traced-broker-harness.mjs"), "ExpD everystate conform: 5 positive + 5 fault traces");

// Print compact summary tables
function printSection(title, rows) {
	console.log(`\n--- ${title} ---`);
	for (const r of rows) {
		const mark = r.ok ? "PASS" : "FAIL";
		const states = r.distinct !== null ? `${r.distinct} distinct` : "-";
		const extra = r.violated ? ` [${r.violated}, len=${r.traceLen}]` : r.traceLen ? ` [len=${r.traceLen}]` : "";
		console.log(`  [${mark}] ${r.label} | exit=${r.exitCode} (${r.status}) | ${states} | ${r.wallMs}ms${extra}`);
	}
}

printSection("1. Positive Exhaustive Verification", positiveResults);
printSection(`2. Mutation Falsification (${mutantResults.length} Mutants)`, mutantResults);
printSection("3. Experiment A: Scaling & Symmetry", scalingResults);
printSection("4. Experiments B & C: Dual-Candidate Checks", experimentResults);
console.log("\n--- 5. Runtime Prototypes & everystate conform ---");
console.log(`  [${ownershipProto.ok ? "PASS" : "FAIL"}] ${ownershipProto.label} | exit=${ownershipProto.exitCode} | ${ownershipProto.wallMs}ms`);
console.log(`  [${conformSuite.ok ? "PASS" : "FAIL"}] ${conformSuite.label} | exit=${conformSuite.exitCode} | ${conformSuite.wallMs}ms`);
if (conformSuite.parsed) {
	for (const p of conformSuite.parsed.positiveResults) {
		console.log(`    POS ${p.scenario}: explicit_h0=exit ${p.explicit_h0.exitCode} (${p.explicit_h0.wallMs}ms, cand=${p.explicit_h0.candidates}) | coarse_h2=exit ${p.coarse_h2.exitCode} | coarse_h4=exit ${p.coarse_h4.exitCode} (${p.coarse_h4.wallMs}ms, cand=${p.coarse_h4.candidates})`);
	}
	for (const f of conformSuite.parsed.faultResults) {
		console.log(`    FLT ${f.fault}: explicit_h0=exit ${f.explicit_h0.exitCode} (${f.explicit_h0.wallMs}ms) | coarse_h2=exit ${f.coarse_h2.exitCode} | coarse_h4=exit ${f.coarse_h4.exitCode}`);
	}
}

const summary = {
	timestamp: new Date().toISOString(),
	mode: fastMode ? "fast" : "full",
	failures,
	positiveResults,
	mutantResults,
	scalingResults,
	experimentResults,
	ownershipProto,
	conformSuite,
};
fs.writeFileSync(RESULTS_JSON, JSON.stringify(summary, null, 2) + "\n");

console.log(`\nTotal failures: ${failures}`);
console.log(`Saved full raw results to: ${path.relative(process.cwd(), RESULTS_JSON)}`);
process.exit(failures === 0 ? 0 : 1);
