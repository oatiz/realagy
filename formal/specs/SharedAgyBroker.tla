---- MODULE SharedAgyBroker ----
\* Modular formal specification of the realagy shared-agy embedded Broker,
\* multi-client Pi/Herald topology, physical agy generations, UDS IPC, and MCP HTTP.
\*
\* Models real async await boundaries extracted from:
\*   - research/shared-agy/design.md
\*   - research/shared-agy/prototypes/proto1-agy-mcp-profile.mjs & proto2-shared-lib.mjs
\*   - src/acp/connection.ts, src/acp/driver.ts, src/provider.ts, src/mcp-server.ts, extensions/index.ts
\*   - herald/src/core.ts & herald/src/child.ts

EXTENDS Naturals, FiniteSets, TLC, BrokerTypes

CONSTANTS
    AgyClients,                \* e.g. {"p", "w1"}
    ParentClient,              \* e.g. "p" \in AgyClients
    NonAgyClients,             \* e.g. {"codex"}
    Sessions,                  \* e.g. {"s1", "s2", "s3"}
    PersistedSids,             \* subset of Sessions already persisted on disk (for /fork & resume/load races)
    MaxGen,                    \* e.g. 2
    MaxTurns,                  \* e.g. 2
    \* --- Scenario toggles ---
    EnableIdleShutdown,        \* BOOLEAN: idleShutdownMin > 0
    EnablePendingRestart,      \* BOOLEAN: /realagy settings process-level switch
    EnableClose,               \* BOOLEAN: parent Pi session_shutdown / Broker.close()
    EnableCrash,               \* BOOLEAN: agy SIGKILL mid-turn / during local tool
    EnableCancel,              \* BOOLEAN: turn.cancel + late MCP + cancel timeout
    EnableLoadReplay,          \* BOOLEAN: session/load with replay suppression
    EnablePollEscalation,      \* BOOLEAN: 150s bridge_poll_result escalation
    ParentWaitsOnWorker,       \* BOOLEAN: models Herald parent parked in tool_local awaiting worker
    \* --- Design / Mutation switches (safe defaults in baseline cfg) ---
    UseReservingState,         \* TRUE = 5-state OwnedSessionState ("reserving" before await resume/load)
    AwaitStopBeforeSpawn,      \* TRUE = stopping barrier awaits old agy exit before next spawn
    SingleFlightStart,         \* TRUE = #starting single-flight deduplication
    LoopBootstrapHandoff,      \* TRUE = #bootstrapGate releases & re-elects leader on fail/cancel
    AllowBootstrapStampede,    \* FALSE = only 1 leader runs first session/new before bootstrap done
    NonAgySpawnsAgy,           \* FALSE = INV-2 non-Antigravity clients never spawn agy
    WorkerFallbackSpawn,       \* FALSE = INV-3 managed workers fail closed when broker closed
    KillOnCancelTimeout,       \* FALSE = INV-3/5 cancel timeout taints session, never kills shared agy
    PerSessionLoadSuppress,    \* TRUE = #loadingSessions per-session suppression (vs global #suppressUpdates)
    GlobalTurnLock,            \* FALSE = INV-5 non-global serialization across sessions
    CheckGenFilter,            \* TRUE = INV-6 drop updates/results from stale generations
    EnforceMcpAuthAndCancel,   \* TRUE = INV-6 actively abort in-flight MCP on cancel & reject late returns
    EnforcePollIsolation,      \* TRUE = INV-4 per-client #polls isolation
    CheckCloseDuringStart,     \* TRUE = #startConnection re-checks closing after await deriveAgy
    CancelSettlesOnTimeout,    \* TRUE = cancelTimer settles turn as tainted (FALSE = hangs in cancelling)
    ClearPendingOnSpawn        \* TRUE = BrokerBeginStart clears pendingRestart when snapshotting new config

VARIABLES
    \* Physical Broker & agy backend state
    brokerPhase,               \* BrokerPhases
    closing,                   \* BOOLEAN
    gen,                       \* 0..MaxGen
    liveAgyGens,               \* SUBSET (1..MaxGen)
    workerLocalAgy,            \* 0..Cardinality(AgyClients)
    agyRequested,              \* BOOLEAN (INV-2 witness)
    bootstrapState,            \* BootstrapStates
    bootstrapLeader,           \* AgyClients \cup {"none"}
    pendingRestart,            \* BOOLEAN
    loadingSessions,           \* SUBSET Sessions
    globalSuppress,            \* BOOLEAN (legacy bug switch)
    \* Client states
    cState,                    \* [AgyClients -> ClientStates]
    cSid,                      \* [AgyClients -> Sessions \cup {"none"}]
    cTargetSid,                \* [AgyClients -> Sessions \cup {"none"}]
    cGen,                      \* [AgyClients -> 0..MaxGen]
    cTurnSeq,                  \* [AgyClients -> 0..MaxTurns]
    cWantLoad,                 \* [AgyClients -> BOOLEAN]
    cToolUsed,                 \* [AgyClients -> BOOLEAN]
    nonAgyState,               \* [NonAgyClients -> {"idle", "running", "done"}]
    \* Broker session table & MCP/Poll state
    sess,                      \* [Sessions -> [owner, gen, state, turnSeq]]
    mcp,                       \* [AgyClients -> [status, sid, gen, turnSeq]]
    pollOwner,                 \* [Sessions -> AgyClients \cup {"none"}]
    \* Violation witness flags (must remain FALSE in safe model)
    ownershipClobbered,        \* BOOLEAN (INV-4)
    crossPollLeak,             \* BOOLEAN (INV-4)
    updateDroppedByOtherLoad,  \* BOOLEAN (INV-5)
    killedSharedAgyOnTimeout,  \* BOOLEAN (INV-3 / INV-5)
    staleGenAccepted,          \* BOOLEAN (INV-6)
    lateMcpAccepted,           \* BOOLEAN (INV-6)
    orphanAgyAfterClose,       \* BOOLEAN (C-7 / INV-6)
    bootstrapStampede          \* BOOLEAN (#bootstrapGate serialization violation)

vars == <<
    brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
    bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
    cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
    sess, mcp, pollOwner,
    ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
    staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede
>>

ManagedWorkers == AgyClients \ {ParentClient}

LiveAgyCount == Cardinality(liveAgyGens) + workerLocalAgy

\* Whether any session or client is currently active / reserving / opening on the backend
AnyActiveBackendWork ==
    \/ \E s \in Sessions : sess[s].state \in {"reserving", "running", "cancelling"}
    \/ \E c \in AgyClients : cState[c] \in {"boot_new", "opening_new", "reopening", "running", "tool_local", "cancelling", "cancelling_hung"}

\* Global lock predicate (only active when mutant GlobalTurnLock = TRUE)
GlobalLockFree ==
    ~GlobalTurnLock \/ ~(\E s \in Sessions : sess[s].state \in {"running", "cancelling"})

Init ==
    /\ brokerPhase = "idle"
    /\ closing = FALSE
    /\ gen = 0
    /\ liveAgyGens = {}
    /\ workerLocalAgy = 0
    /\ agyRequested = FALSE
    /\ bootstrapState = "none"
    /\ bootstrapLeader = "none"
    /\ pendingRestart = FALSE
    /\ loadingSessions = {}
    /\ globalSuppress = FALSE
    /\ cState = [c \in AgyClients |-> "idle"]
    /\ cSid = [c \in AgyClients |-> "none"]
    /\ cTargetSid = [c \in AgyClients |-> "none"]
    /\ cGen = [c \in AgyClients |-> 0]
    /\ cTurnSeq = [c \in AgyClients |-> 0]
    /\ cWantLoad = [c \in AgyClients |-> FALSE]
    /\ cToolUsed = [c \in AgyClients |-> FALSE]
    /\ nonAgyState = [n \in NonAgyClients |-> "idle"]
    /\ sess = [s \in Sessions |-> EmptySession]
    /\ mcp = [c \in AgyClients |-> EmptyMcp]
    /\ pollOwner = [s \in Sessions |-> "none"]
    /\ ownershipClobbered = FALSE
    /\ crossPollLeak = FALSE
    /\ updateDroppedByOtherLoad = FALSE
    /\ killedSharedAgyOnTimeout = FALSE
    /\ staleGenAccepted = FALSE
    /\ lateMcpAccepted = FALSE
    /\ orphanAgyAfterClose = FALSE
    /\ bootstrapStampede = FALSE

\* ============================================================================
\* 1. Non-Antigravity Client Actions (INV-2 verification)
\* ============================================================================

NonAgyStart(n) ==
    /\ nonAgyState[n] = "idle"
    /\ nonAgyState' = [nonAgyState EXCEPT ![n] = "running"]
    /\ IF NonAgySpawnsAgy /\ gen < MaxGen /\ brokerPhase = "idle" /\ ~closing THEN
           /\ gen' = gen + 1
           /\ liveAgyGens' = liveAgyGens \cup {gen + 1}
           /\ brokerPhase' = "running"
       ELSE
           UNCHANGED <<gen, liveAgyGens, brokerPhase>>
    /\ UNCHANGED <<closing, workerLocalAgy, agyRequested, bootstrapState, bootstrapLeader,
                   pendingRestart, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

NonAgyFinish(n) ==
    /\ nonAgyState[n] = "running"
    /\ nonAgyState' = [nonAgyState EXCEPT ![n] = "done"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* ============================================================================
\* 2. Client Turn Request & Broker Cold-Start Single-Flight (#starting)
\* ============================================================================

ClientRequestTurn(c, targetSid, wantLoad) ==
    /\ cState[c] = "idle"
    /\ cTurnSeq[c] < MaxTurns
    /\ ~closing
    /\ (targetSid = "none" \/ (targetSid \in Sessions /\ (targetSid \in PersistedSids \/ sess[targetSid].owner = c \/ sess[targetSid].state /= "free")))
    /\ (wantLoad => (EnableLoadReplay /\ targetSid /= "none"))
    /\ agyRequested' = TRUE
    /\ cTurnSeq' = [cTurnSeq EXCEPT ![c] = @ + 1]
    /\ cTargetSid' = [cTargetSid EXCEPT ![c] = targetSid]
    /\ cWantLoad' = [cWantLoad EXCEPT ![c] = wantLoad]
    /\ cToolUsed' = [cToolUsed EXCEPT ![c] = FALSE]
    /\ cState' = [cState EXCEPT ![c] = "wait_conn"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cGen, nonAgyState, sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Broker enters #starting single-flight (await deriveAgy + CatalogProxy + spawn)
BrokerBeginStart ==
    /\ brokerPhase = "idle"
    /\ ~closing
    /\ gen < MaxGen
    /\ \E c \in AgyClients : cState[c] = "wait_conn"
    /\ brokerPhase' = "starting"
    /\ pendingRestart' = IF ClearPendingOnSpawn THEN FALSE ELSE pendingRestart
    /\ UNCHANGED <<closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Mutant action (only when SingleFlightStart = FALSE): second concurrent caller spawns duplicate agy
MutantDuplicateStart(c) ==
    /\ ~SingleFlightStart
    /\ brokerPhase = "starting"
    /\ ~closing
    /\ cState[c] = "wait_conn"
    /\ gen + 1 <= MaxGen
    /\ gen' = gen + 1
    /\ liveAgyGens' = liveAgyGens \cup {gen + 1}
    /\ UNCHANGED <<brokerPhase, closing, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Broker finishes #startConnection (spawn + initialize). Checks closing!
BrokerCompleteStart ==
    /\ brokerPhase = "starting"
    /\ IF closing /\ CheckCloseDuringStart THEN
           /\ brokerPhase' = "closed"
           /\ cState' = [c \in AgyClients |-> IF cState[c] = "wait_conn" THEN "done" ELSE cState[c]]
           /\ cTargetSid' = [c \in AgyClients |-> IF cState[c] = "wait_conn" THEN "none" ELSE cTargetSid[c]]
           /\ cWantLoad' = [c \in AgyClients |-> IF cState[c] = "wait_conn" THEN FALSE ELSE cWantLoad[c]]
           /\ UNCHANGED <<closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                          bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                          cSid, cGen, cTurnSeq, cToolUsed, nonAgyState,
                          sess, mcp, pollOwner,
                          ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                          staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>
       ELSE
           /\ gen < MaxGen
           /\ LET nextGen == gen + 1 IN
              /\ gen' = nextGen
              /\ liveAgyGens' = liveAgyGens \cup {nextGen}
              /\ bootstrapState' = "none"
              /\ bootstrapLeader' = "none"
              /\ IF closing THEN
                     /\ brokerPhase' = "closed"
                     /\ orphanAgyAfterClose' = TRUE
                 ELSE
                     /\ brokerPhase' = "running"
                     /\ UNCHANGED orphanAgyAfterClose
           /\ UNCHANGED <<closing, workerLocalAgy, agyRequested,
                          pendingRestart, loadingSessions, globalSuppress,
                          cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                          sess, mcp, pollOwner,
                          ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                          staleGenAccepted, lateMcpAccepted, bootstrapStampede>>

\* ============================================================================
\* 3. Cold Bootstrap Gate (#bootstrapGate) & Leader Handoff
\* ============================================================================

ClientAttachConn(c) ==
    /\ cState[c] = "wait_conn"
    /\ brokerPhase = "running"
    /\ ~closing
    /\ ~pendingRestart
    /\ cState' = [cState EXCEPT ![c] = "wait_boot"]
    /\ cGen' = [cGen EXCEPT ![c] = gen]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

BootstrapAcquire(c) ==
    /\ cState[c] = "wait_boot"
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ bootstrapState = "none"
    /\ bootstrapState' = "in_progress"
    /\ bootstrapLeader' = c
    /\ cState' = [cState EXCEPT ![c] = "boot_new"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Leader completes cold-start first session/new bootstrap -> opens gate for all concurrent waiters
BootstrapSucceed(c) ==
    /\ cState[c] = "boot_new"
    /\ bootstrapState = "in_progress"
    /\ bootstrapLeader = c
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ bootstrapState' = "done"
    /\ bootstrapLeader' = "none"
    /\ cState' = [cState EXCEPT ![c] = "wait_boot"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Leader fails or cancels during cold bootstrap!
BootstrapFailOrCancel(c) ==
    /\ cState[c] = "boot_new"
    /\ bootstrapState = "in_progress"
    /\ bootstrapLeader = c
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ cState' = [cState EXCEPT ![c] = "idle"]
    /\ cTargetSid' = [cTargetSid EXCEPT ![c] = "none"]
    /\ cWantLoad' = [cWantLoad EXCEPT ![c] = FALSE]
    /\ cGen' = [cGen EXCEPT ![c] = 0]
    /\ IF ~LoopBootstrapHandoff THEN
           UNCHANGED <<bootstrapState, bootstrapLeader, bootstrapStampede>>
       ELSE IF AllowBootstrapStampede THEN
           /\ bootstrapState' = "done"
           /\ bootstrapLeader' = "none"
           /\ bootstrapStampede' = (\E c2 \in AgyClients \ {c} : cState[c2] = "wait_boot")
       ELSE
           /\ bootstrapState' = "none"
           /\ bootstrapLeader' = "none"
           /\ UNCHANGED bootstrapStampede
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTurnSeq, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose>>

\* ============================================================================
\* 4. Post-Bootstrap Session Acquisition: Reuse, Reopen/Load (await split), Fresh
\* ============================================================================

SessionReuseStart(c) ==
    /\ cState[c] = "wait_boot"
    /\ brokerPhase = "running"
    /\ bootstrapState = "done"
    /\ cGen[c] = gen
    /\ GlobalLockFree
    /\ LET s == cTargetSid[c] IN
       /\ s \in Sessions
       /\ sess[s].owner = c
       /\ sess[s].gen = gen
       /\ sess[s].state = "idle"
       /\ sess' = [sess EXCEPT ![s].state = "running", ![s].turnSeq = cTurnSeq[c]]
       /\ cSid' = [cSid EXCEPT ![c] = s]
       /\ cState' = [cState EXCEPT ![c] = "running"]
       /\ cTargetSid' = [cTargetSid EXCEPT ![c] = "none"]
       /\ cWantLoad' = [cWantLoad EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cGen, cTurnSeq, cToolUsed, nonAgyState,
                   mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Step 1 of reopen/load (BEFORE await session/resume or session/load)
BeginReopenOrLoad(c) ==
    /\ cState[c] = "wait_boot"
    /\ brokerPhase = "running"
    /\ bootstrapState = "done"
    /\ cGen[c] = gen
    /\ GlobalLockFree
    /\ LET s == cTargetSid[c] IN
       /\ s \in Sessions
       /\ (s \in PersistedSids \/ (sess[s].owner = c /\ sess[s].gen /= gen))
       /\ (sess[s].state = "free" \/ (sess[s].owner = c /\ sess[s].state = "idle" /\ sess[s].gen /= gen))
       /\ cSid' = [cSid EXCEPT ![c] = s]
       /\ cState' = [cState EXCEPT ![c] = "reopening"]
       /\ cTargetSid' = [cTargetSid EXCEPT ![c] = "none"]
       /\ IF UseReservingState THEN
              sess' = [sess EXCEPT ![s] = [owner |-> c, gen |-> gen, state |-> "reserving", turnSeq |-> cTurnSeq[c]]]
          ELSE
              UNCHANGED sess
       /\ IF cWantLoad[c] THEN
              IF PerSessionLoadSuppress THEN
                  /\ loadingSessions' = loadingSessions \cup {s}
                  /\ UNCHANGED globalSuppress
              ELSE
                  /\ globalSuppress' = TRUE
                  /\ UNCHANGED loadingSessions
          ELSE
              UNCHANGED <<loadingSessions, globalSuppress>>
       /\ cWantLoad' = [cWantLoad EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart,
                   cGen, cTurnSeq, cToolUsed, nonAgyState,
                   mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Step 2 of reopen/load (AFTER await session/resume or session/load completes)
CompleteReopenOrLoad(c) ==
    /\ cState[c] = "reopening"
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ ownershipClobbered' =
              (ownershipClobbered \/ (sess[s].state \in {"running", "cancelling", "reserving"} /\ sess[s].owner /= c))
       /\ sess' = [sess EXCEPT ![s] = [owner |-> c, gen |-> gen, state |-> "running", turnSeq |-> cTurnSeq[c]]]
       /\ cState' = [cState EXCEPT ![c] = "running"]
       /\ loadingSessions' = loadingSessions \ {s}
       /\ globalSuppress' = FALSE
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   mcp, pollOwner,
                   crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

OpenFreshSession(c, sNew) ==
    /\ cState[c] = "wait_boot"
    /\ brokerPhase = "running"
    /\ bootstrapState = "done"
    /\ cGen[c] = gen
    /\ GlobalLockFree
    /\ sNew \in Sessions
    /\ LET t == cTargetSid[c] IN
       \/ t = "none"
       \/ (t \in Sessions /\ (sess[t].state \in {"tainted", "reserving", "running", "cancelling"}
                              \/ (sess[t].owner /= "none" /\ sess[t].owner /= c)))
    /\ sess[sNew].state = "free"
    /\ sess' = [sess EXCEPT ![sNew] = [owner |-> c, gen |-> gen, state |-> "running", turnSeq |-> cTurnSeq[c]]]
    /\ cSid' = [cSid EXCEPT ![c] = sNew]
    /\ cState' = [cState EXCEPT ![c] = "running"]
    /\ cTargetSid' = [cTargetSid EXCEPT ![c] = "none"]
    /\ cWantLoad' = [cWantLoad EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cGen, cTurnSeq, cToolUsed, nonAgyState,
                   mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

PoolExhaustedFallback(c) ==
    /\ cState[c] = "wait_boot"
    /\ brokerPhase = "running"
    /\ bootstrapState = "done"
    /\ cGen[c] = gen
    /\ GlobalLockFree
    /\ \A s \in Sessions : sess[s].state /= "free"
    /\ LET t == cTargetSid[c] IN
       \/ t = "none"
       \/ (t \in Sessions /\ (sess[t].state \in {"tainted", "reserving", "running", "cancelling"}
                              \/ (sess[t].owner /= "none" /\ sess[t].owner /= c)))
    /\ cState' = [cState EXCEPT ![c] = "idle"]
    /\ cTargetSid' = [cTargetSid EXCEPT ![c] = "none"]
    /\ cWantLoad' = [cWantLoad EXCEPT ![c] = FALSE]
    /\ cGen' = [cGen EXCEPT ![c] = 0]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTurnSeq, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* ============================================================================
\* 5. Live ACP Updates (session/load suppression & generation filter)
\* ============================================================================

DeliverAcpUpdate(c, msgGen) ==
    /\ cState[c] = "running"
    /\ msgGen \in 1..MaxGen
    /\ msgGen <= gen
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ IF msgGen /= gen THEN
              IF CheckGenFilter THEN
                  UNCHANGED vars
              ELSE
                  /\ staleGenAccepted' = TRUE
                  /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                                 bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                                 cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                                 sess, mcp, pollOwner,
                                 ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                                 lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>
          ELSE
              /\ brokerPhase = "running"
              /\ IF ~PerSessionLoadSuppress /\ globalSuppress /\ s \notin loadingSessions THEN
                     /\ updateDroppedByOtherLoad' = TRUE
                     /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                                    bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                                    cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                                    sess, mcp, pollOwner,
                                    ownershipClobbered, crossPollLeak, killedSharedAgyOnTimeout,
                                    staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>
                 ELSE
                     UNCHANGED vars

\* ============================================================================
\* 6. MCP Tool Calls, Local Tool Execution, Escalation & bridge_poll_result
\* ============================================================================

McpToolCallStart(c) ==
    /\ cState[c] = "running"
    /\ ~cToolUsed[c]
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ mcp[c].status = "none"
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ sess[s].owner = c
       /\ sess[s].state = "running"
       /\ mcp' = [mcp EXCEPT ![c] = [status |-> "in_flight", sid |-> s, gen |-> gen, turnSeq |-> cTurnSeq[c]]]
       /\ cState' = [cState EXCEPT ![c] = "tool_local"]
       /\ cToolUsed' = [cToolUsed EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, nonAgyState,
                   sess, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

McpToolEscalate(c) ==
    /\ EnablePollEscalation
    /\ cState[c] = "tool_local"
    /\ mcp[c].status = "in_flight"
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ LET s == cSid[c] IN
       /\ pollOwner' = [pollOwner EXCEPT ![s] = c]
       /\ mcp' = [mcp EXCEPT ![c].status = "escalated"]
       /\ cState' = [cState EXCEPT ![c] = "running"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

CrossSessionPollAttempt(caller, handleSid) ==
    /\ EnablePollEscalation
    /\ cState[caller] = "running"
    /\ brokerPhase = "running"
    /\ handleSid \in Sessions
    /\ pollOwner[handleSid] /= "none"
    /\ pollOwner[handleSid] /= caller
    /\ IF EnforcePollIsolation THEN
           UNCHANGED vars
       ELSE
           /\ crossPollLeak' = TRUE
           /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                          bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                          cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                          sess, mcp, pollOwner,
                          ownershipClobbered, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                          staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

McpToolComplete(c) ==
    /\ cState[c] = "tool_local"
    /\ mcp[c].status = "in_flight"
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ (~ParentWaitsOnWorker \/ c /= ParentClient \/ \E w \in ManagedWorkers : cTurnSeq[w] > 0 /\ cState[w] \in {"idle", "done"})
    /\ mcp' = [mcp EXCEPT ![c] = EmptyMcp]
    /\ cState' = [cState EXCEPT ![c] = "running"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

TurnCompleteNormal(c) ==
    /\ cState[c] = "running"
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ sess[s].state = "running"
       /\ sess' = [sess EXCEPT ![s].state = "idle"]
       /\ cState' = [cState EXCEPT ![c] = "idle"]
       /\ cGen' = [cGen EXCEPT ![c] = 0]
       /\ cToolUsed' = [cToolUsed EXCEPT ![c] = FALSE]
       /\ mcp' = [mcp EXCEPT ![c] = IF mcp[c].status = "escalated" THEN EmptyMcp ELSE mcp[c]]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cTurnSeq, cWantLoad, nonAgyState,
                   pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* ============================================================================
\* 7. Cancel, Late MCP HTTP Return, and Cancel Timeout -> tainted (no kill!)
\* ============================================================================

ClientCancelTurn(c) ==
    /\ EnableCancel
    /\ cState[c] \in {"running", "tool_local"}
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ sess[s].state = "running"
       /\ sess' = [sess EXCEPT ![s].state = "cancelling"]
       /\ cState' = [cState EXCEPT ![c] = "cancelling"]
       /\ mcp' = [mcp EXCEPT ![c] =
              IF mcp[c].status = "in_flight"
              THEN [mcp[c] EXCEPT !.status = "aborted_http_open"]
              ELSE IF mcp[c].status = "escalated"
                   THEN EmptyMcp
                   ELSE mcp[c]]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* Client cancels a turn where agy silently ignores session/cancel (requires cancelTimer timeout)
ClientCancelTurnHung(c) ==
    /\ EnableCancel
    /\ cState[c] \in {"running", "tool_local"}
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ sess[s].state = "running"
       /\ sess' = [sess EXCEPT ![s].state = "cancelling"]
       /\ cState' = [cState EXCEPT ![c] = "cancelling_hung"]
       /\ mcp' = [mcp EXCEPT ![c] =
              IF mcp[c].status = "in_flight"
              THEN [mcp[c] EXCEPT !.status = "aborted_http_open"]
              ELSE IF mcp[c].status = "escalated"
                   THEN EmptyMcp
                   ELSE mcp[c]]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

CancelSettleQuick(c) ==
    /\ cState[c] = "cancelling"
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ sess[s].state = "cancelling"
       /\ sess' = [sess EXCEPT ![s].state = "idle"]
       /\ cState' = [cState EXCEPT ![c] = "idle"]
       /\ cGen' = [cGen EXCEPT ![c] = 0]
       /\ cToolUsed' = [cToolUsed EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cTurnSeq, cWantLoad, nonAgyState,
                   mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

CancelTimeout(c) ==
    /\ cState[c] \in {"cancelling", "cancelling_hung"}
    /\ brokerPhase = "running"
    /\ cGen[c] = gen
    /\ CancelSettlesOnTimeout
    /\ LET s == cSid[c] IN
       /\ s \in Sessions
       /\ sess[s].state = "cancelling"
       /\ IF KillOnCancelTimeout THEN
              /\ killedSharedAgyOnTimeout' = TRUE
              /\ liveAgyGens' = liveAgyGens \ {gen}
              /\ brokerPhase' = "idle"
              /\ bootstrapState' = "none"
              /\ bootstrapLeader' = "none"
              /\ loadingSessions' = {}
              /\ globalSuppress' = FALSE
              /\ sess' = [s2 \in Sessions |->
                     IF s2 = s THEN [sess[s2] EXCEPT !.state = "tainted"]
                     ELSE IF sess[s2].gen = gen /\ sess[s2].state \in {"reserving", "running", "cancelling"}
                          THEN [sess[s2] EXCEPT !.state = "idle"]
                          ELSE sess[s2]]
              /\ cState' = [c2 \in AgyClients |->
                     IF cState[c2] \in {"running", "cancelling", "cancelling_hung", "tool_local", "reopening", "boot_new", "opening_new"}
                     THEN "idle"
                     ELSE IF cState[c2] = "wait_boot" THEN "wait_conn"
                     ELSE cState[c2]]
              /\ cGen' = [c2 \in AgyClients |-> 0]
              /\ cToolUsed' = [c2 \in AgyClients |-> FALSE]
          ELSE
              /\ sess' = [sess EXCEPT ![s].state = "tainted"]
              /\ cState' = [cState EXCEPT ![c] = "idle"]
              /\ cGen' = [cGen EXCEPT ![c] = 0]
              /\ cToolUsed' = [cToolUsed EXCEPT ![c] = FALSE]
              /\ UNCHANGED <<brokerPhase, liveAgyGens, bootstrapState, bootstrapLeader,
                             loadingSessions, globalSuppress, killedSharedAgyOnTimeout>>
    /\ UNCHANGED <<closing, gen, workerLocalAgy, agyRequested, pendingRestart,
                   cSid, cTargetSid, cTurnSeq, cWantLoad, nonAgyState,
                   mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

LateMcpReturn(c) ==
    /\ mcp[c].status = "aborted_http_open"
    /\ mcp' = [mcp EXCEPT ![c] = EmptyMcp]
    /\ IF EnforceMcpAuthAndCancel THEN
           UNCHANGED lateMcpAccepted
       ELSE
           lateMcpAccepted' = TRUE
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* ============================================================================
\* 8. agy SIGKILL Crash & Local-Tool Continuation Single-Flight Recovery
\* ============================================================================

AgyCrashSigkill ==
    /\ EnableCrash
    /\ brokerPhase = "running"
    /\ gen \in liveAgyGens
    /\ gen < MaxGen
    /\ ~closing
    /\ liveAgyGens' = liveAgyGens \ {gen}
    /\ brokerPhase' = "idle"
    /\ pendingRestart' = IF ClearPendingOnSpawn THEN FALSE ELSE pendingRestart
    /\ bootstrapState' = "none"
    /\ bootstrapLeader' = "none"
    /\ loadingSessions' = {}
    /\ globalSuppress' = FALSE
    /\ sess' = [s \in Sessions |->
           IF sess[s].state = "tainted" THEN sess[s]
           ELSE IF sess[s].gen = gen /\ sess[s].state = "cancelling"
                THEN [sess[s] EXCEPT !.state = "tainted"]
           ELSE IF sess[s].gen = gen /\ sess[s].state \in {"reserving", "running"}
                THEN [sess[s] EXCEPT !.state = "idle"]
           ELSE sess[s]]
    /\ cState' = [c \in AgyClients |->
           IF cState[c] = "tool_local" THEN "tool_local_orphan"
           ELSE IF cState[c] \in {"running", "cancelling", "cancelling_hung", "boot_new", "opening_new", "reopening"} THEN "idle"
           ELSE IF cState[c] = "wait_boot" THEN "wait_conn"
           ELSE cState[c]]
    /\ cTargetSid' = [c \in AgyClients |->
           IF cState[c] \in {"boot_new", "opening_new", "reopening"} THEN "none" ELSE cTargetSid[c]]
    /\ cWantLoad' = [c \in AgyClients |->
           IF cState[c] \in {"boot_new", "opening_new", "reopening"} THEN FALSE ELSE cWantLoad[c]]
    /\ cGen' = [c \in AgyClients |-> 0]
    /\ cToolUsed' = [c \in AgyClients |-> FALSE]
    /\ mcp' = [c \in AgyClients |->
           IF mcp[c].gen = gen THEN EmptyMcp ELSE mcp[c]]
    /\ UNCHANGED <<closing, gen, workerLocalAgy, agyRequested,
                   cSid, cTurnSeq, nonAgyState, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

LocalToolFinishAfterCrash(c) ==
    /\ cState[c] = "tool_local_orphan"
    /\ IF closing \/ cTurnSeq[c] >= MaxTurns THEN
           /\ cState' = [cState EXCEPT ![c] = "idle"]
           /\ UNCHANGED <<cTurnSeq, cTargetSid, cWantLoad, cToolUsed>>
       ELSE
           /\ cTurnSeq' = [cTurnSeq EXCEPT ![c] = @ + 1]
           /\ cTargetSid' = [cTargetSid EXCEPT ![c] = cSid[c]]
           /\ cWantLoad' = [cWantLoad EXCEPT ![c] = FALSE]
           /\ cToolUsed' = [cToolUsed EXCEPT ![c] = FALSE]
           /\ cState' = [cState EXCEPT ![c] = "wait_conn"]
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cGen, nonAgyState, sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

\* ============================================================================
\* 9. pendingRestart (/realagy settings), idleShutdownMin > 0, and Broker.close()
\* ============================================================================

RequestPendingRestart ==
    /\ EnablePendingRestart
    /\ brokerPhase = "running"
    /\ ~pendingRestart
    /\ ~closing
    /\ gen < MaxGen
    /\ pendingRestart' = TRUE
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

TriggerPendingRestartOrIdle ==
    /\ brokerPhase = "running"
    /\ ~closing
    /\ ~AnyActiveBackendWork
    /\ gen < MaxGen
    /\ (pendingRestart \/ EnableIdleShutdown)
    /\ pendingRestart' = FALSE
    /\ bootstrapState' = "none"
    /\ bootstrapLeader' = "none"
    /\ loadingSessions' = {}
    /\ globalSuppress' = FALSE
    /\ cState' = [c \in AgyClients |-> IF cState[c] = "wait_boot" THEN "wait_conn" ELSE cState[c]]
    /\ cGen' = [c \in AgyClients |-> IF cState[c] = "wait_boot" THEN 0 ELSE cGen[c]]
    /\ IF AwaitStopBeforeSpawn THEN
           brokerPhase' = "stopping"
       ELSE
           brokerPhase' = "idle"
    /\ UNCHANGED <<closing, gen, liveAgyGens, workerLocalAgy, agyRequested,
                   cSid, cTargetSid, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

AgyProcessExited(g) ==
    /\ g \in liveAgyGens
    /\ (brokerPhase = "stopping" \/ (~AwaitStopBeforeSpawn /\ (brokerPhase = "idle" \/ g /= gen)))
    /\ liveAgyGens' = liveAgyGens \ {g}
    /\ IF brokerPhase = "stopping" /\ (liveAgyGens \ {g}) = {} THEN
           brokerPhase' = IF closing THEN "closed" ELSE "idle"
       ELSE
           UNCHANGED brokerPhase
    /\ UNCHANGED <<closing, gen, workerLocalAgy, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cState, cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

ParentRequestClose ==
    /\ EnableClose
    /\ ~closing
    /\ closing' = TRUE
    /\ pendingRestart' = FALSE
    /\ bootstrapState' = "none"
    /\ bootstrapLeader' = "none"
    /\ loadingSessions' = {}
    /\ globalSuppress' = FALSE
    /\ brokerPhase' =
           IF brokerPhase = "idle" /\ liveAgyGens = {} THEN "closed"
           ELSE IF brokerPhase = "running" \/ (brokerPhase = "idle" /\ liveAgyGens /= {}) THEN "stopping"
           ELSE brokerPhase
    /\ cState' = [c \in AgyClients |->
           IF cState[c] = "tool_local" THEN "tool_local_orphan"
           ELSE IF cState[c] \in {"wait_conn", "wait_boot", "boot_new", "opening_new", "reopening", "running", "cancelling", "cancelling_hung"}
                THEN "done"
           ELSE cState[c]]
    /\ cTargetSid' = [c \in AgyClients |-> "none"]
    /\ cWantLoad' = [c \in AgyClients |-> FALSE]
    /\ cGen' = [c \in AgyClients |-> 0]
    /\ cToolUsed' = [c \in AgyClients |-> FALSE]
    /\ mcp' = [c \in AgyClients |-> EmptyMcp]
    /\ sess' = [s \in Sessions |->
           IF sess[s].state = "tainted" THEN sess[s]
           ELSE IF sess[s].state \in {"reserving", "running", "cancelling"}
                THEN [sess[s] EXCEPT !.state = "idle"]
           ELSE sess[s]]
    /\ UNCHANGED <<gen, liveAgyGens, workerLocalAgy, agyRequested,
                   cSid, cTurnSeq, nonAgyState, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

WorkerUnavailableFallback(c) ==
    /\ c \in ManagedWorkers
    /\ closing
    /\ cState[c] = "idle"
    /\ cState' = [cState EXCEPT ![c] = "done"]
    /\ IF WorkerFallbackSpawn THEN
           workerLocalAgy' = workerLocalAgy + 1
       ELSE
           UNCHANGED workerLocalAgy
    /\ UNCHANGED <<brokerPhase, closing, gen, liveAgyGens, agyRequested,
                   bootstrapState, bootstrapLeader, pendingRestart, loadingSessions, globalSuppress,
                   cSid, cTargetSid, cGen, cTurnSeq, cWantLoad, cToolUsed, nonAgyState,
                   sess, mcp, pollOwner,
                   ownershipClobbered, crossPollLeak, updateDroppedByOtherLoad, killedSharedAgyOnTimeout,
                   staleGenAccepted, lateMcpAccepted, orphanAgyAfterClose, bootstrapStampede>>

TerminalIdle ==
    /\ brokerPhase \in {"idle", "running", "closed"}
    /\ ~pendingRestart
    /\ (closing => brokerPhase = "closed")
    /\ \A c \in AgyClients : cState[c] \in {"idle", "done"}
    /\ \A c \in AgyClients : mcp[c].status = "none"
    /\ \A n \in NonAgyClients : nonAgyState[n] \in {"idle", "done"}
    /\ UNCHANGED vars

Next ==
    \/ \E n \in NonAgyClients : NonAgyStart(n) \/ NonAgyFinish(n)
    \/ \E c \in AgyClients, t \in (Sessions \cup {"none"}), wl \in BOOLEAN : ClientRequestTurn(c, t, wl)
    \/ BrokerBeginStart
    \/ \E c \in AgyClients : MutantDuplicateStart(c)
    \/ BrokerCompleteStart
    \/ \E c \in AgyClients : ClientAttachConn(c)
    \/ \E c \in AgyClients : BootstrapAcquire(c)
    \/ \E c \in AgyClients : BootstrapSucceed(c)
    \/ \E c \in AgyClients : BootstrapFailOrCancel(c)
    \/ \E c \in AgyClients : SessionReuseStart(c)
    \/ \E c \in AgyClients : BeginReopenOrLoad(c)
    \/ \E c \in AgyClients : CompleteReopenOrLoad(c)
    \/ \E c \in AgyClients, s \in Sessions : OpenFreshSession(c, s)
    \/ \E c \in AgyClients : PoolExhaustedFallback(c)
    \/ \E c \in AgyClients, g \in 1..MaxGen : DeliverAcpUpdate(c, g)
    \/ \E c \in AgyClients : McpToolCallStart(c)
    \/ \E c \in AgyClients : McpToolEscalate(c)
    \/ \E c \in AgyClients, s \in Sessions : CrossSessionPollAttempt(c, s)
    \/ \E c \in AgyClients : McpToolComplete(c)
    \/ \E c \in AgyClients : TurnCompleteNormal(c)
    \/ \E c \in AgyClients : ClientCancelTurn(c)
    \/ \E c \in AgyClients : ClientCancelTurnHung(c)
    \/ \E c \in AgyClients : CancelSettleQuick(c)
    \/ \E c \in AgyClients : CancelTimeout(c)
    \/ \E c \in AgyClients : LateMcpReturn(c)
    \/ AgyCrashSigkill
    \/ \E c \in AgyClients : LocalToolFinishAfterCrash(c)
    \/ RequestPendingRestart
    \/ TriggerPendingRestartOrIdle
    \/ \E g \in 1..MaxGen : AgyProcessExited(g)
    \/ ParentRequestClose
    \/ \E c \in ManagedWorkers : WorkerUnavailableFallback(c)
    \/ TerminalIdle

Fairness ==
    /\ WF_vars(BrokerBeginStart)
    /\ WF_vars(BrokerCompleteStart)
    /\ WF_vars(TriggerPendingRestartOrIdle)
    /\ (ParentWaitsOnWorker => \A w \in ManagedWorkers : WF_vars(ClientRequestTurn(w, "none", FALSE)))
    /\ \A g \in 1..MaxGen : WF_vars(AgyProcessExited(g))
    /\ \A n \in NonAgyClients : WF_vars(NonAgyFinish(n))
    /\ \A c \in AgyClients :
           /\ WF_vars(ClientAttachConn(c))
           /\ WF_vars(BootstrapAcquire(c))
           /\ WF_vars(BootstrapSucceed(c))
           /\ WF_vars(SessionReuseStart(c))
           /\ WF_vars(BeginReopenOrLoad(c))
           /\ WF_vars(CompleteReopenOrLoad(c))
           /\ WF_vars(\E s \in Sessions : OpenFreshSession(c, s))
           /\ WF_vars(PoolExhaustedFallback(c))
           /\ WF_vars(McpToolComplete(c))
           /\ WF_vars(TurnCompleteNormal(c))
           /\ WF_vars(CancelSettleQuick(c))
           /\ WF_vars(CancelTimeout(c))
           /\ WF_vars(LateMcpReturn(c))
           /\ WF_vars(LocalToolFinishAfterCrash(c))

Spec == Init /\ [][Next]_vars /\ Fairness

SymWorkers == Permutations(ManagedWorkers)
SymWorkersAndFreeSessions == Permutations(ManagedWorkers) \cup Permutations(Sessions \ PersistedSids)

\* ============================================================================
\* Safety Invariants (INV-1 through INV-6) & Temporal Properties
\* ============================================================================

TypeOK ==
    /\ brokerPhase \in BrokerPhases
    /\ bootstrapState \in BootstrapStates
    /\ gen \in 0..MaxGen
    /\ liveAgyGens \subseteq (1..MaxGen)
    /\ \A c \in AgyClients : cState[c] \in ClientStates
    /\ \A s \in Sessions : sess[s].state \in SessionStates
    /\ \A c \in AgyClients : mcp[c].status \in McpStatuses

INV1_SingleAgy ==
    /\ LiveAgyCount <= 1
    /\ workerLocalAgy = 0

INV2_ZeroBackendIdle ==
    (~agyRequested) => (LiveAgyCount = 0 /\ brokerPhase \in {"idle", "closed"})

INV3_NoImplicitFallback ==
    /\ workerLocalAgy = 0
    /\ ~killedSharedAgyOnTimeout
    /\ ~bootstrapStampede

INV4_SessionAndPollIsolation ==
    /\ ~ownershipClobbered
    /\ ~crossPollLeak
    /\ \A c1, c2 \in AgyClients :
           (c1 /= c2 /\ cState[c1] \in ClientHoldingSessionStates /\ cState[c2] \in ClientHoldingSessionStates
            /\ cSid[c1] /= "none")
           => cSid[c1] /= cSid[c2]

INV5_NonGlobalSerial ==
    /\ ~updateDroppedByOtherLoad
    /\ ~killedSharedAgyOnTimeout

INV6_ExactAttributionFailClosed ==
    /\ ~staleGenAccepted
    /\ ~lateMcpAccepted
    /\ ~orphanAgyAfterClose
    /\ (brokerPhase = "closed" => LiveAgyCount = 0)

Prop_GenMonotonic ==
    [][gen' >= gen]_vars

Prop_TaintedIrreversible ==
    [][\A s \in Sessions : sess[s].state = "tainted" => sess'[s].state = "tainted"]_vars

Prop_AllInFlightSettle ==
    /\ \A c \in AgyClients : (cState[c] \in ClientInFlightStates) ~> (cState[c] \in {"idle", "tool_local", "done"})
    /\ \A c \in AgyClients : (mcp[c].status \in {"in_flight", "aborted_http_open"}) ~> (mcp[c].status \notin {"in_flight", "aborted_http_open"})
    /\ (pendingRestart ~> (~pendingRestart \/ brokerPhase = "closed"))
    /\ (closing ~> (brokerPhase = "closed"))

====
