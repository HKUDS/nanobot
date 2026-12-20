-------------------------- MODULE NativeBridge --------------------------
EXTENDS Sequences, Naturals
CONSTANT Legacy
VARIABLES identified, events, buffered, published, stopped, released
vars == <<identified, events, buffered, published, stopped, released>>

\* One successful ID resolution and an ordered pair of open/ready events.
\* Close can interrupt either stream, including before either starts.
Init == /\ identified = FALSE /\ stopped = FALSE /\ released = FALSE
        /\ events = <<>> /\ buffered = <<>> /\ published = <<>>

Notice ==
    /\ ~stopped /\ Len(events) < 2
    /\ LET ev == IF events = <<>> THEN "open" ELSE "ready" IN
        /\ events' = Append(events, ev)
        /\ buffered' = IF identified \/ Legacy THEN buffered ELSE Append(buffered, ev)
        /\ published' = IF identified THEN Append(published, ev) ELSE published
    /\ UNCHANGED <<identified, stopped, released>>

Identify ==
    /\ ~identified /\ identified' = TRUE
    /\ released' = (stopped /\ ~Legacy)
    /\ published' = IF stopped THEN published ELSE published \o buffered
    /\ buffered' = <<>> /\ UNCHANGED <<events, stopped>>

Close ==
    /\ ~stopped /\ stopped' = TRUE /\ released' = identified
    /\ buffered' = <<>> /\ UNCHANGED <<identified, events, published>>

Done == /\ identified /\ (stopped \/ Len(events) = 2) /\ UNCHANGED vars
Next == Notice \/ Identify \/ Close \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Identify) /\ WF_vars(Notice)
NoOrphan == (identified /\ stopped) <=> released
Ordered == (identified /\ ~stopped) => published = events
ReadyOrReleased == <>(released \/ published = <<"open", "ready">>)
=============================================================================
