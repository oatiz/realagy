---- MODULE SharedAgyRetention ----
\* Formal model of src/acp/session-retention.ts (sessions + leases SQLite tables)
\* under shared-agy multi-client lifecycle (Parent Pi + short-lived Herald Workers
\* sharing physical agy server_pid generations).
\*
\* Directly models the atomic SQLite BEGIN IMMEDIATE transactions:
\*   - created(id, serverPid)
\*   - acquire(id, serverPid)
\*   - retire(id)
\*   - sweep() Phase 1 (prune dead leases + mark deleting=1)
\*   - sweep() Phase 2 (re-verify no leases + unlink .db + DELETE row)

EXTENDS Naturals, Integers, FiniteSets, TLC

CONSTANTS
    Clients,               \* e.g. {"p", "w1", "w2"}
    ParentClient,          \* e.g. "p"
    Sessions,              \* e.g. {"s1", "s2"}
    AgyGens,               \* e.g. {1, 2} (physical agy server_pid generations)
    TimeMax,               \* e.g. 2 (retention window = 1 tick, representing 7 days)
    AllowCrossAcquire,     \* TRUE to allow another client to acquire an existing session
    \* --- Fault / Design-Mutation switches (safe defaults in baseline cfg) ---
    BrokerCallsCreated,    \* TRUE reproduces the design.md 9.2 bug: Broker calls created() with ParentClient owner
    RecordServerPid,       \* FALSE omits server_pid on leases (NULL), risking deletion while shared agy is alive
    TwoPhaseCheckDeleting, \* FALSE ignores deleting=1 in acquire() between sweep Phase 1 and Phase 2
    PruneIgnoresServerPid  \* TRUE prunes leases when only client PID is dead, ignoring live server_pid

VARIABLES
    clientAlive,           \* [Clients -> BOOLEAN]
    agyAlive,              \* [AgyGens -> BOOLEAN]
    curAgyGen,             \* AgyGens \cup {0}
    clock,                 \* 0..TimeMax
    dbExists,              \* [Sessions -> BOOLEAN]
    dbMtime,               \* [Sessions -> 0..TimeMax]
    agyOpenDbs,            \* [AgyGens -> SUBSET Sessions]
    trueCreator,           \* [Sessions -> Clients \cup {"none"}]
    onlyCreatorUsed,       \* [Sessions -> BOOLEAN]
    clientUsing,           \* [Clients -> SUBSET Sessions]
    clientRetiredAt,       \* [Sessions -> (-1)..TimeMax] (ground truth: when owning client called retire)
    sessionsTbl,           \* [Sessions -> [present, retiredAt, creator, shared, deleting]]
    leases,                \* SUBSET (Sessions \X Clients \X (AgyGens \cup {0}))
    sweepMarked,           \* SUBSET Sessions (between Phase 1 and Phase 2 of sweep)
    reopenedDeleting       \* BOOLEAN: TRUE if acquire() ever succeeded on a deleting/missing DB

vars == <<
    clientAlive, agyAlive, curAgyGen, clock, dbExists, dbMtime, agyOpenDbs,
    trueCreator, onlyCreatorUsed, clientUsing, clientRetiredAt, sessionsTbl, leases, sweepMarked,
    reopenedDeleting
>>

EmptyRow == [present |-> FALSE, retiredAt |-> -1, creator |-> "none", shared |-> FALSE, deleting |-> FALSE]

HasLease(s, L) == \E l \in L : l[1] = s
HasOtherLease(s, owner, L) == \E l \in L : l[1] = s /\ l[2] /= owner

LeaseDead(l) ==
    LET owner == l[2]
        sp    == l[3]
        parentDead == ~clientAlive[owner]
        serverDead == PruneIgnoresServerPid \/ (sp = 0) \/ (~agyAlive[sp])
    IN parentDead /\ serverDead

Init ==
    /\ clientAlive = [c \in Clients |-> TRUE]
    /\ agyAlive = [g \in AgyGens |-> g = 1]
    /\ curAgyGen = 1
    /\ clock = 0
    /\ dbExists = [s \in Sessions |-> FALSE]
    /\ dbMtime = [s \in Sessions |-> 0]
    /\ agyOpenDbs = [g \in AgyGens |-> {}]
    /\ trueCreator = [s \in Sessions |-> "none"]
    /\ onlyCreatorUsed = [s \in Sessions |-> TRUE]
    /\ clientUsing = [c \in Clients |-> {}]
    /\ clientRetiredAt = [s \in Sessions |-> -1]
    /\ sessionsTbl = [s \in Sessions |-> EmptyRow]
    /\ leases = {}
    /\ sweepMarked = {}
    /\ reopenedDeleting = FALSE

\* 1. Client creates a new ACP session on current live agy and calls created(s, serverPid)
CreateSession(c, s) ==
    /\ clientAlive[c]
    /\ curAgyGen \in AgyGens
    /\ agyAlive[curAgyGen]
    /\ ~dbExists[s]
    /\ trueCreator[s] = "none"
    /\ LET creatorOwner == IF BrokerCallsCreated THEN ParentClient ELSE c
           sp == IF RecordServerPid THEN curAgyGen ELSE 0
           existing == sessionsTbl[s]
           newRow ==
               IF existing.present THEN existing
               ELSE [
                   present   |-> TRUE,
                   retiredAt |-> -1,
                   creator   |-> creatorOwner,
                   shared    |-> HasOtherLease(s, creatorOwner, leases),
                   deleting  |-> FALSE
               ]
       IN
       /\ dbExists' = [dbExists EXCEPT ![s] = TRUE]
       /\ dbMtime' = [dbMtime EXCEPT ![s] = clock]
       /\ agyOpenDbs' = [agyOpenDbs EXCEPT ![curAgyGen] = @ \cup {s}]
       /\ trueCreator' = [trueCreator EXCEPT ![s] = c]
       /\ onlyCreatorUsed' = [onlyCreatorUsed EXCEPT ![s] = TRUE]
       /\ clientUsing' = [clientUsing EXCEPT ![c] = @ \cup {s}]
       /\ sessionsTbl' = [sessionsTbl EXCEPT ![s] = newRow]
       /\ leases' = leases \cup {<<s, creatorOwner, sp>>}
    /\ UNCHANGED <<clientAlive, agyAlive, curAgyGen, clock, clientRetiredAt, sweepMarked, reopenedDeleting>>

\* 2. Client calls acquire(s, serverPid) before reopening a persisted checkpoint
AcquireSession(c, s) ==
    /\ clientAlive[c]
    /\ curAgyGen \in AgyGens
    /\ agyAlive[curAgyGen]
    /\ trueCreator[s] /= "none"
    /\ (AllowCrossAcquire \/ c = trueCreator[s])
    /\ s \notin clientUsing[c]
    /\ LET row == sessionsTbl[s]
           sp  == IF RecordServerPid THEN curAgyGen ELSE 0
           blocked == TwoPhaseCheckDeleting /\ row.present /\ row.deleting
       IN
       IF blocked THEN
           \* acquire() returns false: caller must not reopen (uses fallback new session)
           UNCHANGED vars
       ELSE
           /\ (dbExists[s] \/ (row.present /\ row.deleting))
           /\ reopenedDeleting' = (reopenedDeleting \/ ~dbExists[s] \/ (row.present /\ row.deleting))
           /\ leases' = leases \cup {<<s, c, sp>>}
           /\ sessionsTbl' =
               IF row.present THEN
                   [sessionsTbl EXCEPT ![s].retiredAt = -1,
                                       ![s].shared = (row.shared \/ (row.creator /= c))]
               ELSE sessionsTbl
           /\ onlyCreatorUsed' = [onlyCreatorUsed EXCEPT ![s] = @ /\ (c = trueCreator[s])]
           /\ clientUsing' = [clientUsing EXCEPT ![c] = @ \cup {s}]
           /\ agyOpenDbs' = [agyOpenDbs EXCEPT ![curAgyGen] = @ \cup {s}]
           /\ dbMtime' = [dbMtime EXCEPT ![s] = clock]
           /\ clientRetiredAt' = [clientRetiredAt EXCEPT ![s] = -1]
           /\ UNCHANGED <<clientAlive, agyAlive, curAgyGen, clock, dbExists, trueCreator, sweepMarked>>

\* 3. Client finishes/replaces a session and calls retire(s)
RetireSession(c, s) ==
    /\ clientAlive[c]
    /\ s \in clientUsing[c]
    /\ clientUsing' = [clientUsing EXCEPT ![c] = @ \ {s}]
    /\ clientRetiredAt' = [clientRetiredAt EXCEPT ![s] = IF @ = -1 THEN clock ELSE @]
    /\ LET row == sessionsTbl[s]
       IN sessionsTbl' =
           IF row.present /\ ~row.shared /\ row.retiredAt = -1
           THEN [sessionsTbl EXCEPT ![s].retiredAt = clock]
           ELSE sessionsTbl
    /\ UNCHANGED <<clientAlive, agyAlive, curAgyGen, clock, dbExists, dbMtime, agyOpenDbs,
                   trueCreator, onlyCreatorUsed, leases, sweepMarked, reopenedDeleting>>

\* 4. A client process exits (short-lived worker exits while parent & shared agy stay alive, or parent exits)
ClientExit(c) ==
    /\ clientAlive[c]
    /\ clientAlive' = [clientAlive EXCEPT ![c] = FALSE]
    /\ clientUsing' = [clientUsing EXCEPT ![c] = {}]
    /\ UNCHANGED <<agyAlive, curAgyGen, clock, dbExists, dbMtime, agyOpenDbs,
                   trueCreator, onlyCreatorUsed, clientRetiredAt, sessionsTbl, leases, sweepMarked, reopenedDeleting>>

\* 5. Shared agy process exits (and optionally respawns as next generation if available)
AgyExit ==
    /\ curAgyGen \in AgyGens
    /\ agyAlive[curAgyGen]
    /\ agyAlive' = [agyAlive EXCEPT ![curAgyGen] = FALSE]
    /\ agyOpenDbs' = [agyOpenDbs EXCEPT ![curAgyGen] = {}]
    /\ curAgyGen' = 0
    /\ UNCHANGED <<clientAlive, clock, dbExists, dbMtime, trueCreator, onlyCreatorUsed,
                   clientUsing, clientRetiredAt, sessionsTbl, leases, sweepMarked, reopenedDeleting>>

AgyStartNext(g) ==
    /\ curAgyGen = 0
    /\ g \in AgyGens
    /\ ~agyAlive[g]
    \* Only start a strictly newer generation than any previously used open/leased gen
    /\ \A g2 \in AgyGens : g2 >= g => ~agyAlive[g2]
    /\ \A l \in leases : l[3] < g
    /\ \E c \in Clients : clientAlive[c]
    /\ curAgyGen' = g
    /\ agyAlive' = [agyAlive EXCEPT ![g] = TRUE]
    /\ UNCHANGED <<clientAlive, clock, dbExists, dbMtime, agyOpenDbs, trueCreator,
                   onlyCreatorUsed, clientUsing, clientRetiredAt, sessionsTbl, leases, sweepMarked, reopenedDeleting>>

\* 6. Advance coarse clock (models passage of 7-day retention window)
TickClock ==
    /\ clock < TimeMax
    /\ clock' = clock + 1
    /\ UNCHANGED <<clientAlive, agyAlive, curAgyGen, dbExists, dbMtime, agyOpenDbs,
                   trueCreator, onlyCreatorUsed, clientUsing, clientRetiredAt, sessionsTbl, leases, sweepMarked, reopenedDeleting>>

\* 7. sweep() Transaction 1: prune dead leases, find retired candidates <= cutoff, mark deleting=1
SweepPhase1 ==
    /\ clock > 0
    /\ LET cutoff == clock - 1
           survivingLeases == {l \in leases : ~LeaseDead(l)}
           eligible(s) ==
               /\ sessionsTbl[s].present
               /\ sessionsTbl[s].retiredAt >= 0
               /\ sessionsTbl[s].retiredAt <= cutoff
               /\ ~HasLease(s, survivingLeases)
               /\ (sessionsTbl[s].deleting \/ (dbExists[s] /\ dbMtime[s] <= cutoff))
           ready == {s \in Sessions : eligible(s)}
       IN
       /\ (survivingLeases /= leases \/ \E s \in ready : ~sessionsTbl[s].deleting \/ s \notin sweepMarked)
       /\ leases' = survivingLeases
       /\ sessionsTbl' = [s \in Sessions |->
              IF s \in ready /\ ~sessionsTbl[s].deleting
              THEN [sessionsTbl[s] EXCEPT !.deleting = TRUE]
              ELSE sessionsTbl[s]]
       /\ sweepMarked' = sweepMarked \cup ready
    /\ UNCHANGED <<clientAlive, agyAlive, curAgyGen, clock, dbExists, dbMtime, agyOpenDbs,
                   trueCreator, onlyCreatorUsed, clientUsing, clientRetiredAt, reopenedDeleting>>

\* 8. sweep() Transaction 2: re-check deleting=1 & no leases, unlink .db, DELETE sessions row
SweepPhase2(s) ==
    /\ s \in sweepMarked
    /\ LET cutoff == IF clock > 0 THEN clock - 1 ELSE -1
           row == sessionsTbl[s]
           canDelete ==
               /\ row.present
               /\ row.deleting
               /\ ~HasLease(s, leases)
               /\ (~dbExists[s] \/ dbMtime[s] <= cutoff)
       IN
       IF canDelete THEN
           /\ dbExists' = [dbExists EXCEPT ![s] = FALSE]
           /\ sessionsTbl' = [sessionsTbl EXCEPT ![s] = EmptyRow]
           /\ sweepMarked' = sweepMarked \ {s}
       ELSE
           /\ sweepMarked' = sweepMarked \ {s}
           /\ UNCHANGED <<dbExists, sessionsTbl>>
    /\ UNCHANGED <<clientAlive, agyAlive, curAgyGen, clock, dbMtime, agyOpenDbs,
                   trueCreator, onlyCreatorUsed, clientUsing, clientRetiredAt, leases, reopenedDeleting>>

\* Terminal idle step so exhaustive deadlock check distinguishes genuine deadlocks from completed runs
TerminalIdle ==
    /\ clock = TimeMax
    /\ sweepMarked = {}
    /\ \A c \in Clients : ~clientAlive[c]
    /\ \A g \in AgyGens : ~agyAlive[g]
    /\ LET cutoff == clock - 1
           survivingLeases == {l \in leases : ~LeaseDead(l)}
       IN
       /\ survivingLeases = leases
       /\ \A s \in Sessions : ~(
            sessionsTbl[s].present
            /\ sessionsTbl[s].retiredAt >= 0
            /\ sessionsTbl[s].retiredAt <= cutoff
            /\ ~HasLease(s, survivingLeases)
            /\ dbExists[s]
            /\ dbMtime[s] <= cutoff
          )
    /\ UNCHANGED vars

Next ==
    \/ \E c \in Clients, s \in Sessions : CreateSession(c, s)
    \/ \E c \in Clients, s \in Sessions : AcquireSession(c, s)
    \/ \E c \in Clients, s \in Sessions : RetireSession(c, s)
    \/ \E c \in Clients : ClientExit(c)
    \/ AgyExit
    \/ \E g \in AgyGens : AgyStartNext(g)
    \/ TickClock
    \/ SweepPhase1
    \/ \E s \in Sessions : SweepPhase2(s)
    \/ TerminalIdle

Fairness ==
    /\ WF_vars(SweepPhase1)
    /\ \A s \in Sessions : WF_vars(SweepPhase2(s))

Spec == Init /\ [][Next]_vars /\ Fairness

\* ============================================================================
\* Safety Invariants & Temporal Properties
\* ============================================================================

TypeOK ==
    /\ clock \in 0..TimeMax
    /\ curAgyGen \in (AgyGens \cup {0})
    /\ sweepMarked \subseteq Sessions

\* Safety 1: Never delete a DB while any live Pi process is actively using it
INV_NoDeleteWhileClientAlive ==
    \A c \in Clients, s \in Sessions :
        (clientAlive[c] /\ s \in clientUsing[c]) => dbExists[s]

\* Safety 2: Never delete a DB while a live shared agy process (server_pid) still holds it open
INV_NoDeleteWhileAgyOpen ==
    \A g \in AgyGens, s \in Sessions :
        (agyAlive[g] /\ s \in agyOpenDbs[g]) => dbExists[s]

\* Safety 3: A deleting=1 tombstone can never be reopened by acquire()
INV_NoReopenDeleting == ~reopenedDeleting

\* Safety 4 (C-8): A session created and only ever used by its owning client is NEVER mis-marked shared=1
INV_C8_NoFalseShared ==
    \A s \in Sessions :
        (sessionsTbl[s].present /\ onlyCreatorUsed[s]) => ~sessionsTbl[s].shared

\* Action Property: deleting=1 is irreversible until the sessions row is removed
Prop_DeletingMonotonic ==
    [][\A s \in Sessions :
        (sessionsTbl[s].present /\ sessionsTbl[s].deleting) =>
            (~sessionsTbl'[s].present \/ sessionsTbl'[s].deleting)]_vars

\* Liveness (C-8 reclaimability): Once a single-owner session is retired, its owner and all
\* agy processes that used it have exited, and time has advanced past the 7-day window,
\* sweep eventually removes the DB file.
Prop_C8_EventuallyReclaimed ==
    \A s \in Sessions :
        (
            /\ dbExists[s]
            /\ onlyCreatorUsed[s]
            /\ trueCreator[s] /= "none"
            /\ clientRetiredAt[s] >= 0
            /\ clock > clientRetiredAt[s]
            /\ dbMtime[s] < clock
            /\ \A c \in Clients : ~clientAlive[c]
            /\ \A g \in AgyGens : ~agyAlive[g]
        ) ~> (~dbExists[s])

\* Liveness: Every sweep Phase 1 mark eventually completes Phase 2
Prop_SweepCompletes ==
    \A s \in Sessions : (s \in sweepMarked) ~> (s \notin sweepMarked)

====
