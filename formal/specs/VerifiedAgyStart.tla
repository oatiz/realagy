---- MODULE VerifiedAgyStart ----
\* Refine SharedAgyBroker's starting phase for a single generation.
\* Candidate and stable are distinct executables, not distinct session owners.
EXTENDS Naturals, FiniteSets
CONSTANTS WaitForExit, CheckClosing
VARIABLES phase, live, closing, spawnedAfterClose, initialized, promoted
vars == <<phase, live, closing, spawnedAfterClose, initialized, promoted>>

Init ==
    /\ phase = "derive"
    /\ live = {}
    /\ closing = FALSE /\ spawnedAfterClose = FALSE /\ promoted = FALSE
    /\ initialized = "none"

Move(from, to) ==
    /\ phase = from /\ ~closing
    /\ phase' = to
    /\ UNCHANGED <<live, closing, spawnedAfterClose, initialized, promoted>>

Spawn(build) ==
    /\ phase = build /\ (~closing \/ ~CheckClosing)
    /\ phase' = "initialize"
    /\ live' = live \cup {build}
    /\ spawnedAfterClose' = closing
    /\ UNCHANGED <<closing, initialized, promoted>>

Initialize(build) ==
    /\ phase = "initialize" /\ ~closing /\ build \in live
    /\ initialized' = build
    /\ phase' = IF build = "candidate" THEN "publish" ELSE "ready"
    /\ UNCHANGED <<live, closing, spawnedAfterClose, promoted>>

RejectCandidate ==
    /\ phase = "initialize" /\ ~closing /\ "candidate" \in live
    /\ phase' = IF WaitForExit THEN "stopping" ELSE "verifyStable"
    /\ UNCHANGED <<live, closing, spawnedAfterClose, initialized, promoted>>

Exit ==
    /\ phase \in {"stopping", "abort"}
    /\ live' = {}
    /\ phase' = IF phase = "stopping" /\ ~closing THEN "verifyStable" ELSE "done"
    /\ UNCHANGED <<closing, spawnedAfterClose, initialized, promoted>>

Publish ==
    /\ phase = "publish" /\ ~closing
    /\ phase' = "ready"
    /\ promoted' \in BOOLEAN
    /\ UNCHANGED <<live, closing, spawnedAfterClose, initialized>>

Close ==
    /\ ~closing /\ phase # "done"
    /\ closing' = TRUE
    /\ UNCHANGED <<phase, live, spawnedAfterClose, initialized, promoted>>

Drain ==
    /\ closing /\ phase \notin {"abort", "done"}
    /\ phase' = "abort"
    /\ UNCHANGED <<closing, live, spawnedAfterClose, initialized, promoted>>

Progress ==
    \/ Move("derive", "candidate") \/ Move("derive", "verifyStable")
    \/ Move("derive", "abort") \/ Move("initialize", "abort")
    \/ Move("verifyStable", "stable") \/ Move("verifyStable", "abort")
    \/ \E build \in {"candidate", "stable"} : Spawn(build) \/ Initialize(build)
    \/ RejectCandidate \/ Exit \/ Publish \/ Drain

Next == Progress \/ Close \/ (phase = "done" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)
INV1_SingleAgy == Cardinality(live) <= 1
INV_Handshake == (promoted => initialized = "candidate") /\ (phase = "ready" => initialized \in live)
INV_Close == ~spawnedAfterClose /\ (phase = "done" => live = {})
Settles == <>(phase \in {"ready", "done"}) /\ (closing ~> (phase = "done"))
====
