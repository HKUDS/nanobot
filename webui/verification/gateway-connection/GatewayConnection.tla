------------------------ MODULE GatewayConnection ------------------------
EXTENDS Naturals
CONSTANTS Last, Legacy
VARIABLES epoch, owner, phase, timers, auth, sockets, request, queued, replayed, stopped
vars == <<epoch, owner, phase, timers, auth, sockets, request, queued, replayed, stopped>>

\* Start with the first dial. epoch counts attempts; owner is the identity
\* captured by the last callback allowed to change connection state.
Init == /\ epoch = 1 /\ owner = 1 /\ phase = "dial" /\ sockets = {1}
        /\ timers = {} /\ auth = {} /\ request = 0 /\ queued = FALSE
        /\ replayed = FALSE /\ stopped = FALSE

StartRetry(manual) ==
    /\ epoch < Last
    /\ epoch' = epoch + 1 /\ owner' = epoch'
    /\ phase' = IF manual THEN "refresh" ELSE "delay"
    /\ timers' = IF manual THEN timers ELSE timers \cup {epoch'}
    /\ auth' = IF manual THEN auth \cup {epoch'} ELSE auth
    /\ request' = IF Legacy /\ manual THEN request ELSE 0
    /\ UNCHANGED <<queued, replayed, stopped>>

RetryNow == /\ phase \in {"closing", "dial", "delay", "refresh"}
            /\ StartRetry(TRUE) /\ UNCHANGED sockets
Drop == /\ phase \in {"dial", "open", "closing"}
        /\ StartRetry(FALSE) /\ sockets' = sockets \ {epoch}
Close == /\ ~stopped /\ stopped' = TRUE /\ phase' = "closed" /\ request' = 0 /\ owner' = 0
         /\ UNCHANGED <<epoch, timers, auth, sockets, queued, replayed>>

\* Canceled timers and credential requests may still finish, in any order.
Timer(i) ==
    /\ i \in timers /\ timers' = timers \ {i}
    /\ IF i = owner THEN /\ phase' = "refresh" /\ owner' = i
                          /\ auth' = auth \cup {i}
                    ELSE UNCHANGED <<phase, owner, auth>>
    /\ UNCHANGED <<epoch, sockets, request, queued, replayed, stopped>>
Authenticated(i) ==
    /\ i \in auth /\ auth' = auth \ {i}
    /\ IF i = owner THEN /\ phase' = "dial" /\ owner' = i
                          /\ sockets' = sockets \cup {i}
                    ELSE UNCHANGED <<phase, owner, sockets>>
    /\ UNCHANGED <<epoch, timers, request, queued, replayed, stopped>>

\* Even a retired socket can still deliver callbacks. Open flushes the queue.
Opened(i) ==
    /\ i \in sockets /\ (phase = "dial" \/ i # owner)
    /\ IF i = owner THEN /\ phase' = "open" /\ owner' = i
                          /\ replayed' = (replayed \/ queued) /\ queued' = FALSE
                    ELSE UNCHANGED <<owner, phase, replayed, queued>>
    /\ UNCHANGED <<epoch, timers, auth, sockets, request, stopped>>
Closing == /\ phase = "open" /\ epoch < Last /\ phase' = "closing"
           /\ UNCHANGED <<epoch, owner, timers, auth, sockets, request, queued, replayed, stopped>>
Submit == /\ phase = "open" /\ request = 0 /\ request' = epoch
          /\ UNCHANGED <<epoch, owner, phase, timers, auth, sockets, queued, replayed, stopped>>
\* /stop while already closing, or a synchronous write failure while open.
FailedStop == /\ phase \in {"closing", "open"} /\ ~queued
              /\ queued' = Legacy
              /\ UNCHANGED <<epoch, owner, phase, timers, auth, sockets, request, replayed, stopped>>

Tick == Timer(epoch)
Refresh == Authenticated(epoch)
Open == Opened(epoch)
FinishClose == /\ phase = "closing" /\ Drop
Next == \/ RetryNow \/ Drop \/ Close \/ Closing \/ Submit \/ FailedStop
        \/ \E i \in 1..Last : Timer(i) \/ Authenticated(i) \/ Opened(i)
        \/ /\ phase \in {"open", "closed"} /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Refresh)
             /\ WF_vars(Open) /\ WF_vars(FinishClose)
NoReplay == ~replayed
RequestsScoped == request = 0 \/ (request = epoch /\ phase \in {"open", "closing"})
ClosedStaysClosed == stopped => (phase = "closed" /\ owner = 0)
SingleOwner == /\ (~stopped => owner = epoch)
               /\ (phase = "refresh" => owner \in auth \ (timers \cup sockets))
               /\ (phase = "delay" => owner \in timers \ (auth \cup sockets))
               /\ (phase \in {"dial", "open", "closing"} => owner \in sockets \ (timers \cup auth))
EventuallySettled == <>[](phase \in {"open", "closed"})
=============================================================================
