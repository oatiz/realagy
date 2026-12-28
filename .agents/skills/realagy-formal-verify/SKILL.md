---
name: realagy-formal-verify
description: Run and maintain realagy's repo-level TLA+ formal proofs, mutation falsification suite, and everystate conform trace checks under formal/. Use when designing, modifying, or reviewing shared-agy Broker, ACP connection/driver lifecycle, MCP routing, cancel/taint isolation, pendingRestart/idleShutdown, Broker.close(), or SessionRetention.
---

# realagy Formal Verification

Use this skill whenever you change state transitions, concurrency locks, lifecycle teardown, MCP routing, or SQLite lease retention in `src/broker/`, `src/acp/`, `src/mcp-server.ts`, `src/provider.ts`, `extensions/index.ts`, or `formal/`.

## Commands

Run ONLY `everystate`, `everystate pcal`, and `everystate conform` (never `tlc` or `tla2tools.jar`).

- Fast regression (~10-13 s; slices + 3-gen + 3-client symmetry + all 21 mutants + JS ownership race + all 10 conform traces):
  `bun run formal:check`
- Full exhaustive check (~35-40 s; adds the 5.9M-state monolithic `SharedAgyBroker.cfg` safety + deadlock + weak-fairness liveness check):
  `bun run formal:full`
- Combined build, unit tests, and fast formal check:
  `bun run check:all`

## Proof Assets Layout

- `formal/specs/BrokerTypes.tla` and `formal/specs/SharedAgyBroker.tla`: Broker, multi-client Pi/Herald, non-Antigravity client, physical `agy` generation, UDS IPC, and MCP HTTP state machine.
- `formal/specs/SharedAgyRetention.tla`: SQLite `sessions` and `leases` two-phase sweep model matching `src/acp/session-retention.ts`.
- `formal/configs/mutants/`: 21 fault-injection configs verifying exit codes 11 (deadlock), 12 (safety), and 13 (liveness).
- `formal/configs/scaling/` and `formal/configs/experiments/`: state-space scaling, symmetry, and dual-candidate design-fork proofs.
- `formal/trace/`: concurrent fake-ACP server, ownership race prototype, traced Broker harness, and `SharedAgyBrokerConform.cfg`.
- `formal/REPORT.md`: full defect log, counterexample traces, and locked architectural decisions.

## Maintenance Rules

1. Split every real `await` boundary into separate TLA+ actions; never collapse async handshakes, `session/resume`, `session/load`, or `conn.stop()` into a single atomic step.
2. Never weaken an invariant (`INV1_SingleAgy` .. `INV6_ExactAttributionFailClosed`, `INV_C8_NoFalseShared`, `INV_NoDeleteWhileAgyOpen`) or temporal property to make broken code pass.
3. For every new safety or liveness invariant, add a corresponding mutant config in `formal/configs/mutants/` and confirm `everystate` rejects it with exit code 11, 12, or 13.
4. Keep `SYMMETRY` strictly on safety-only configs using model values; run all liveness configs without `SYMMETRY`.
5. For `everystate conform`, emit explicit `action`, `params`, and core state snapshots verified with `-hidden 0`; do not rely on `-hidden N > 0` for protocol compliance because hidden steps can mask omitted transitions.
