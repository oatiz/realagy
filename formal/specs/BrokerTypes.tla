---- MODULE BrokerTypes ----
\* Shared type domains and helper operators for SharedAgyBroker.tla and sub-models.

EXTENDS Naturals, FiniteSets

BrokerPhases == {"idle", "starting", "running", "stopping", "closed"}

BootstrapStates == {"none", "in_progress", "done"}

ClientStates == {
    "idle",
    "wait_conn",
    "wait_boot",
    "boot_new",
    "opening_new",
    "reopening",
    "running",
    "tool_local",
    "tool_local_orphan",
    "cancelling",
    "cancelling_hung",
    "done"
}

\* States where a client actively holds or executes on a specific sessionId
ClientHoldingSessionStates == {"running", "tool_local", "cancelling", "cancelling_hung"}

\* States representing an in-flight turn that must eventually settle (liveness)
ClientInFlightStates == {
    "wait_conn", "wait_boot", "boot_new", "opening_new",
    "reopening", "running", "cancelling", "cancelling_hung"
}

SessionStates == {"free", "reserving", "idle", "running", "cancelling", "tainted"}

McpStatuses == {"none", "in_flight", "aborted_http_open", "escalated"}

EmptySession == [owner |-> "none", gen |-> 0, state |-> "free", turnSeq |-> 0]

EmptyMcp == [status |-> "none", sid |-> "none", gen |-> 0, turnSeq |-> 0]

====
