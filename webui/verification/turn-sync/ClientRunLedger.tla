------------------------- MODULE ClientRunLedger -------------------------
EXTENDS Naturals, FiniteSets

VARIABLES generation, latest, clock, anonymous, goal,
          ord1, ord2, clk1, clk2, check1, check2,
          role1, phase1, role2, phase2,
          closed, fenced,
          s1, s2, uUsed, lUsed, cUsed, aUsed,
          safe

vars == <<generation, latest, clock, anonymous, goal,
          ord1, ord2, clk1, clk2, check1, check2,
          role1, phase1, role2, phase2,
          closed, fenced,
          s1, s2, uUsed, lUsed, cUsed, aUsed,
          safe>>

OpenTurns == (IF ord1 > 0 THEN {1} ELSE {}) \cup (IF ord2 > 0 THEN {2} ELSE {})

Init ==
    /\ generation = 0 /\ latest = 0 /\ clock = 0 /\ anonymous = FALSE /\ goal = 0
    /\ ord1 = 0 /\ ord2 = 0 /\ clk1 = 0 /\ clk2 = 0 /\ check1 = FALSE /\ check2 = FALSE
    /\ role1 = "none" /\ phase1 = "none" /\ role2 = "none" /\ phase2 = "none"
    /\ closed = {} /\ fenced = {}
    /\ s1 = "new" /\ s2 = "new" /\ uUsed = 0 /\ lUsed = 0 /\ cUsed = FALSE /\ aUsed = FALSE
    /\ safe = [queuedSupp |-> TRUE, unknownSupp |-> TRUE,
               unnamedPending |-> TRUE, reattachUnconfirmed |-> TRUE]

SubmitCandidate1 ==
    /\ s1 = "new" /\ ord1 = 0 /\ 1 \notin closed /\ generation < 6
    /\ generation' = generation + 1
    /\ latest' = 1
    /\ anonymous' = FALSE
    /\ ord1' = IF ord1 = 0 THEN generation + 1 ELSE ord1
    /\ role1' = "candidate"
    /\ phase1' = "queued"
    /\ s1' = "sub"
    /\ UNCHANGED <<clock, goal, ord2, clk1, clk2, check1, check2,
                   role2, phase2, closed, fenced, s2, uUsed, lUsed, cUsed, aUsed, safe>>

Write1 ==
    /\ phase1 = "queued"
    /\ phase1' = "sent"
    /\ UNCHANGED <<generation, latest, clock, anonymous, goal,
                   ord1, ord2, clk1, clk2, check1, check2,
                   role1, role2, phase2, closed, fenced,
                   s1, s2, uUsed, lUsed, cUsed, aUsed, safe>>

Running1 ==
    /\ s1 \in {"new", "sub"} /\ generation < 6
    /\ s1' = "run"
    /\ IF 1 \in closed \cup fenced
       THEN UNCHANGED <<generation, latest, clock, anonymous, goal,
                       ord1, clk1, role1, phase1>>
       ELSE /\ generation' = generation + 1
            /\ latest' = 1
            /\ anonymous' = FALSE
            /\ ord1' = IF ord1 = 0 THEN generation + 1 ELSE ord1
            /\ clk1' = 100
            /\ clock' = 100
            /\ goal' = 1
            /\ role1' = role1
            /\ phase1' = IF role1 = "candidate" THEN "accepted" ELSE phase1
    /\ UNCHANGED <<ord2, clk2, check1, check2, role2, phase2, closed, fenced,
                   s2, uUsed, lUsed, cUsed, aUsed, safe>>

Completed1 ==
    /\ s1 = "run"
    /\ s1' = "done"
    /\ IF 1 \in fenced
       THEN UNCHANGED <<clock, anonymous, goal, ord1, clk1, check1, role1, phase1, closed>>
       ELSE /\ closed' = closed \cup {1}
            /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE /\ role1' = "none" /\ phase1' = "none"
            /\ clock' = IF latest = 0 \/ latest = 1 THEN 0 ELSE clock
            /\ anonymous' = IF latest = 0 \/ latest = 1 THEN FALSE ELSE anonymous
            /\ goal' = IF latest # 0 /\ latest # 1 THEN goal ELSE 3
    /\ UNCHANGED <<generation, latest, ord2, clk2, check2, role2, phase2, fenced,
                   s2, uUsed, lUsed, cUsed, aUsed, safe>>

SubmitCandidate2 ==
    /\ s2 = "new" /\ ord2 = 0 /\ 2 \notin closed /\ (s1 # "new" \/ uUsed = 1) /\ generation < 6
    /\ generation' = generation + 1
    /\ latest' = 2
    /\ anonymous' = FALSE
    /\ ord2' = IF ord2 = 0 THEN generation + 1 ELSE ord2
    /\ role2' = "candidate"
    /\ phase2' = "queued"
    /\ s2' = "sub"
    /\ UNCHANGED <<clock, goal, ord1, clk1, clk2, check1, check2,
                   role1, phase1, closed, fenced, s1, uUsed, lUsed, cUsed, aUsed, safe>>

SubmitSupplement2 ==
    /\ s2 = "new" /\ ord2 = 0 /\ 2 \notin closed /\ (s1 # "new" \/ uUsed = 1)
    /\ role2' = "supplement"
    /\ phase2' = "queued"
    /\ s2' = "sub"
    /\ UNCHANGED <<generation, latest, clock, anonymous, goal,
                   ord1, ord2, clk1, clk2, check1, check2,
                   role1, phase1, closed, fenced, s1, uUsed, lUsed, cUsed, aUsed, safe>>

Write2 ==
    /\ phase2 = "queued"
    /\ phase2' = "sent"
    /\ UNCHANGED <<generation, latest, clock, anonymous, goal,
                   ord1, ord2, clk1, clk2, check1, check2,
                   role1, phase1, role2, closed, fenced,
                   s1, s2, uUsed, lUsed, cUsed, aUsed, safe>>

Running2 ==
    /\ s2 = "sub" /\ role2 = "candidate" /\ generation < 6
    /\ s2' = "run"
    /\ IF 2 \in closed \cup fenced
       THEN UNCHANGED <<generation, latest, clock, anonymous, goal,
                       ord2, clk2, role2, phase2>>
       ELSE /\ generation' = generation + 1
            /\ latest' = 2
            /\ anonymous' = FALSE
            /\ ord2' = IF ord2 = 0 THEN generation + 1 ELSE ord2
            /\ clk2' = 200
            /\ clock' = 200
            /\ goal' = 2
            /\ role2' = role2
            /\ phase2' = "accepted"
    /\ UNCHANGED <<ord1, clk1, check1, check2, role1, phase1, closed, fenced,
                   s1, uUsed, lUsed, cUsed, aUsed, safe>>

Completed2 ==
    /\ s2 = "run"
    /\ s2' = "done"
    /\ IF 2 \in fenced
       THEN UNCHANGED <<clock, anonymous, goal, ord2, clk2, check2, role2, phase2, closed>>
       ELSE /\ closed' = closed \cup {2}
            /\ ord2' = 0 /\ clk2' = 0 /\ check2' = FALSE /\ role2' = "none" /\ phase2' = "none"
            /\ clock' = IF latest = 0 \/ latest = 2 THEN 0 ELSE clock
            /\ anonymous' = IF latest = 0 \/ latest = 2 THEN FALSE ELSE anonymous
            /\ goal' = IF latest # 0 /\ latest # 2 THEN goal ELSE 3
    /\ UNCHANGED <<generation, latest, ord1, clk1, check1, role1, phase1, fenced,
                   s1, uUsed, lUsed, cUsed, aUsed, safe>>

Absorb2Into1 ==
    /\ s2 = "sub" /\ (latest = 1 \/ generation < 6)
    /\ s2' = "done"
    /\ IF 2 \in fenced
       THEN UNCHANGED <<generation, latest, clock, anonymous,
                       ord1, ord2, clk1, clk2, check1, check2, role1, phase1, role2, phase2>>
       ELSE IF 1 \in closed \cup fenced
            THEN IF role2 = "candidate"
                 THEN /\ ord2' = 0 /\ clk2' = 0 /\ check2' = FALSE
                      /\ role2' = "none" /\ phase2' = "none"
                      /\ latest' = IF latest = 2 THEN (IF ord1 > 0 THEN 1 ELSE 0) ELSE latest
                      /\ clock' = IF latest = 2 THEN (IF ord1 > 0 THEN clk1 ELSE 0) ELSE clock
                      /\ UNCHANGED <<generation, anonymous, ord1, clk1, check1, role1, phase1>>
                 ELSE /\ role2' = IF role2 = "supplement" THEN "none" ELSE role2
                      /\ phase2' = IF role2 = "supplement" THEN "none" ELSE phase2
                      /\ UNCHANGED <<generation, latest, clock, anonymous,
                                     ord1, ord2, clk1, clk2, check1, check2, role1, phase1>>
            ELSE /\ IF role2 = "candidate"
                    THEN ord2' = 0 /\ clk2' = 0 /\ check2' = FALSE /\ role2' = "none" /\ phase2' = "none"
                    ELSE /\ ord2' = ord2 /\ clk2' = clk2 /\ check2' = check2
                         /\ role2' = IF role2 = "supplement" THEN "none" ELSE role2
                         /\ phase2' = IF role2 = "supplement" THEN "none" ELSE phase2
                 /\ IF latest # 1
                    THEN /\ generation' = generation + 1
                         /\ latest' = 1
                         /\ anonymous' = FALSE
                         /\ ord1' = IF ord1 = 0 THEN generation + 1 ELSE ord1
                    ELSE UNCHANGED <<generation, latest, anonymous, ord1>>
                 /\ clk1' = 100
                 /\ clock' = 100
                 /\ UNCHANGED <<check1, role1, phase1>>
    /\ UNCHANGED <<goal, closed, fenced, s1, uUsed, lUsed, cUsed, aUsed, safe>>

Reject2 ==
    /\ s2 = "sub"
    /\ s2' = "done"
    /\ IF 2 \in closed \cup fenced
       THEN UNCHANGED <<latest, clock, ord2, clk2, check2, role2, phase2>>
       ELSE /\ ord2' = 0 /\ clk2' = 0 /\ check2' = FALSE /\ role2' = "none" /\ phase2' = "none"
            /\ latest' = IF latest = 2 THEN (IF ord1 > 0 THEN 1 ELSE 0) ELSE latest
            /\ clock' = IF latest = 2 THEN (IF ord1 > 0 THEN clk1 ELSE 0) ELSE clock
    /\ UNCHANGED <<generation, anonymous, goal, ord1, clk1, check1, role1, phase1,
                   closed, fenced, s1, uUsed, lUsed, cUsed, aUsed, safe>>

UnnamedRunning ==
    /\ uUsed = 0 /\ s1 = "new" /\ s2 = "new" /\ generation < 6
    /\ uUsed' = 1
    /\ generation' = generation + 1
    /\ latest' = 0
    /\ clock' = 50
    /\ UNCHANGED <<anonymous, goal, ord1, ord2, clk1, clk2, check1, check2,
                   role1, phase1, role2, phase2, closed, fenced,
                   s1, s2, lUsed, cUsed, aUsed, safe>>

UnnamedIdle ==
    /\ uUsed = 1
    /\ uUsed' = 2
    /\ clock' = IF latest = 0 THEN 0 ELSE clock
    /\ anonymous' = IF latest = 0 THEN FALSE ELSE anonymous
    /\ UNCHANGED <<generation, latest, goal, ord1, ord2, clk1, clk2, check1, check2,
                   role1, phase1, role2, phase2, closed, fenced,
                   s1, s2, lUsed, cUsed, aUsed, safe>>

TransportLost ==
    /\ lUsed = 0 /\ (s1 # "new" \/ s2 # "new")
    /\ lUsed' = 1
    /\ check1' = (ord1 > 0 /\ (role1 = "none" \/ phase1 = "accepted"))
    /\ check2' = (ord2 > 0 /\ (role2 = "none" \/ phase2 = "accepted"))
    /\ phase1' = IF phase1 = "sent" THEN "unknown" ELSE phase1
    /\ phase2' = IF phase2 = "sent" THEN "unknown" ELSE phase2
    /\ UNCHANGED <<generation, latest, clock, anonymous, goal,
                   ord1, ord2, clk1, clk2, role1, role2, closed, fenced,
                   s1, s2, uUsed, cUsed, aUsed, safe>>

ReattachNone ==
    /\ lUsed = 1
    /\ lUsed' = 2
    /\ LET r1 == check1
           r2 == check2
           retired == (IF r1 THEN {1} ELSE {}) \cup (IF r2 THEN {2} ELSE {})
       IN /\ closed' = closed \cup retired
          /\ ord1' = IF r1 THEN 0 ELSE ord1
          /\ clk1' = IF r1 THEN 0 ELSE clk1
          /\ role1' = IF r1 THEN "none" ELSE role1
          /\ phase1' = IF r1 THEN "none" ELSE phase1
          /\ ord2' = IF r2 THEN 0 ELSE ord2
          /\ clk2' = IF r2 THEN 0 ELSE clk2
          /\ role2' = IF r2 THEN "none" ELSE role2
          /\ phase2' = IF r2 THEN "none" ELSE phase2
          /\ check1' = FALSE /\ check2' = FALSE
          /\ clock' = IF latest \in retired THEN 0 ELSE clock
          /\ safe' = [safe EXCEPT !.reattachUnconfirmed = @ /\
                (~(ord1 > 0 /\ phase1 \in {"queued", "sent", "unknown"}) \/ ~r1) /\
                (~(ord2 > 0 /\ phase2 \in {"queued", "sent", "unknown"}) \/ ~r2)]
    /\ UNCHANGED <<generation, latest, anonymous, goal, fenced,
                   s1, s2, uUsed, cUsed, aUsed>>

Reattach1 ==
    /\ ord1 > 0 /\ lUsed = 1
    /\ lUsed' = 2
    /\ LET r2 == check2
           retired == IF r2 THEN {2} ELSE {}
       IN /\ closed' = closed \cup retired
          /\ ord2' = IF r2 THEN 0 ELSE ord2
          /\ clk2' = IF r2 THEN 0 ELSE clk2
          /\ role2' = IF r2 THEN "none" ELSE role2
          /\ phase2' = IF r2 THEN "none" ELSE phase2
          /\ check1' = FALSE /\ check2' = FALSE
          /\ clock' = IF latest \in retired THEN 0 ELSE clock
          /\ safe' = [safe EXCEPT !.reattachUnconfirmed = @ /\
                (~(ord2 > 0 /\ phase2 \in {"queued", "sent", "unknown"}) \/ ~r2)]
    /\ UNCHANGED <<generation, latest, anonymous, goal, ord1, clk1, role1, phase1, fenced,
                   s1, s2, uUsed, cUsed, aUsed>>

Lifecycle1 ==
    /\ s1 = "run" /\ 1 \notin closed
    /\ s1' = "done"
    /\ closed' = closed \cup {1}
    /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE /\ role1' = "none" /\ phase1' = "none"
    /\ clock' = IF latest = 1 THEN 0 ELSE clock
    /\ UNCHANGED <<generation, latest, anonymous, goal,
                   ord2, clk2, check2, role2, phase2, fenced,
                   s2, uUsed, lUsed, cUsed, aUsed, safe>>

Fence1 ==
    /\ ~cUsed /\ s1 \in {"run", "done"} /\ 1 \notin fenced
    /\ cUsed' = TRUE
    /\ closed' = closed \cup {1}
    /\ fenced' = fenced \cup {1}
    /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE /\ role1' = "none" /\ phase1' = "none"
    /\ clock' = IF latest = 1 THEN 0 ELSE clock
    /\ UNCHANGED <<generation, latest, anonymous, goal,
                   ord2, clk2, check2, role2, phase2,
                   s1, s2, uUsed, lUsed, aUsed, safe>>

CanonicalPending1 ==
    /\ ~cUsed /\ (s1 # "new" \/ uUsed = 1)
    /\ cUsed' = TRUE
    /\ LET closed1 == closed \cup {1}
           fenced1 == fenced \cup {1}
           clock1 == IF latest = 1 THEN 0 ELSE clock
           accepted == (ord2 = 0 \/ 2 \in fenced1) /\ ~(clock1 # 0 /\ latest = 0)
           nextClock == IF accepted THEN 0 ELSE clock1
       IN /\ closed' = closed1
          /\ fenced' = fenced1
          /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE /\ role1' = "none" /\ phase1' = "none"
          /\ clock' = nextClock
          /\ anonymous' = IF accepted THEN FALSE ELSE anonymous
          /\ safe' = [safe EXCEPT
                !.unnamedPending = @ /\ (~(clock = 50 /\ latest = 0) \/ (~accepted /\ nextClock = 50))]
    /\ UNCHANGED <<generation, latest, goal, ord2, clk2, check2, role2, phase2,
                   s1, s2, uUsed, lUsed, aUsed>>

CanonicalIdle1Unobserved ==
    /\ ~cUsed /\ (s1 # "new" \/ uUsed = 1)
    /\ cUsed' = TRUE
    /\ LET closed1 == closed \cup {1}
           fenced1 == fenced \cup {1}
           clock1 == IF latest = 1 THEN 0 ELSE clock
           accepted == ord2 = 0 \/ 2 \in fenced1
           settleSupp2 == accepted /\ role2 = "supplement" /\ phase2 = "unknown"
           nextRole2 == IF settleSupp2 THEN "none" ELSE role2
           nextPhase2 == IF settleSupp2 THEN "none" ELSE phase2
           nextClock == IF accepted THEN 0 ELSE clock1
       IN /\ closed' = closed1
          /\ fenced' = fenced1
          /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE /\ role1' = "none" /\ phase1' = "none"
          /\ role2' = nextRole2
          /\ phase2' = nextPhase2
          /\ clock' = nextClock
          /\ anonymous' = IF accepted THEN FALSE ELSE anonymous
          /\ safe' = [safe EXCEPT
                !.queuedSupp = @ /\ (~(role2 = "supplement" /\ phase2 = "queued") \/ nextPhase2 = "queued"),
                !.unknownSupp = @ /\ (~(accepted /\ role2 = "supplement" /\ phase2 = "unknown") \/ nextPhase2 = "none")]
    /\ UNCHANGED <<generation, latest, goal, ord2, clk2, check2,
                   s1, s2, uUsed, lUsed, aUsed>>

CanonicalIdle1Observed2 ==
    /\ ~cUsed /\ s2 # "new"
    /\ cUsed' = TRUE
    /\ LET closed1 == closed \cup {1}
           fenced1 == fenced \cup {1}
           clock1 == IF latest = 1 THEN 0 ELSE clock
           accepted == ord2 = 0 \/ 2 \in fenced1
           settleSupp2 == accepted /\ role2 = "supplement"
           nextRole2 == IF settleSupp2 THEN "none" ELSE role2
           nextPhase2 == IF settleSupp2 THEN "none" ELSE phase2
           nextClock == IF accepted THEN 0 ELSE clock1
       IN /\ closed' = closed1
          /\ fenced' = fenced1
          /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE /\ role1' = "none" /\ phase1' = "none"
          /\ role2' = nextRole2
          /\ phase2' = nextPhase2
          /\ clock' = nextClock
          /\ anonymous' = IF accepted THEN FALSE ELSE anonymous
          /\ safe' = [safe EXCEPT
                !.unknownSupp = @ /\ (~(accepted /\ role2 = "supplement" /\ phase2 = "unknown") \/ nextPhase2 = "none")]
    /\ UNCHANGED <<generation, latest, goal, ord2, clk2, check2,
                   s1, s2, uUsed, lUsed, aUsed>>

LateActivity1 ==
    /\ 1 \in closed /\ ~aUsed
    /\ aUsed' = TRUE
    /\ UNCHANGED <<generation, latest, clock, anonymous, goal,
                   ord1, ord2, clk1, clk2, check1, check2,
                   role1, phase1, role2, phase2, closed, fenced,
                   s1, s2, uUsed, lUsed, cUsed, safe>>

LocalStop ==
    /\ ~cUsed /\ (ord1 > 0 \/ ord2 > 0 \/ clock > 0)
    /\ cUsed' = TRUE
    /\ closed' = closed \cup OpenTurns \cup (IF latest # 0 THEN {latest} ELSE {})
    /\ ord1' = 0 /\ clk1' = 0 /\ check1' = FALSE
    /\ role1' = IF ord1 > 0 THEN "none" ELSE role1
    /\ phase1' = IF ord1 > 0 THEN "none" ELSE phase1
    /\ ord2' = 0 /\ clk2' = 0 /\ check2' = FALSE
    /\ role2' = IF ord2 > 0 THEN "none" ELSE role2
    /\ phase2' = IF ord2 > 0 THEN "none" ELSE phase2
    /\ latest' = 0 /\ anonymous' = FALSE /\ clock' = 0
    /\ UNCHANGED <<generation, goal, fenced, s1, s2, uUsed, lUsed, aUsed, safe>>

Next ==
    \/ SubmitCandidate1 \/ Write1 \/ Running1 \/ Completed1
    \/ SubmitCandidate2 \/ SubmitSupplement2 \/ Write2 \/ Running2 \/ Completed2
    \/ Absorb2Into1 \/ Reject2
    \/ UnnamedRunning \/ UnnamedIdle
    \/ TransportLost \/ ReattachNone \/ Reattach1
    \/ Lifecycle1 \/ Fence1
    \/ CanonicalPending1 \/ CanonicalIdle1Unobserved \/ CanonicalIdle1Observed2
    \/ LateActivity1 \/ LocalStop

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ generation \in 0..6 /\ latest \in {0, 1, 2} /\ clock \in {0, 50, 100, 200}
    /\ anonymous \in BOOLEAN /\ goal \in {0, 1, 2, 3}
    /\ ord1 \in 0..6 /\ ord2 \in 0..6 /\ clk1 \in {0, 100} /\ clk2 \in {0, 200}
    /\ check1 \in BOOLEAN /\ check2 \in BOOLEAN
    /\ role1 \in {"none", "candidate"} /\ phase1 \in {"none", "queued", "sent", "unknown", "accepted"}
    /\ role2 \in {"none", "candidate", "supplement"} /\ phase2 \in {"none", "queued", "sent", "unknown", "accepted"}
    /\ closed \subseteq {1, 2} /\ fenced \subseteq {1, 2}
    /\ s1 \in {"new", "sub", "run", "done"} /\ s2 \in {"new", "sub", "run", "done"}
    /\ uUsed \in 0..2 /\ lUsed \in 0..2 /\ cUsed \in BOOLEAN /\ aUsed \in BOOLEAN

FencedImpliesClosed == fenced \subseteq closed /\ closed \cap OpenTurns = {}
QueuedSupplementSurvivesUnobservedCanonical == safe.queuedSupp
UnknownSupplementSettlesOnIdleCanonical == safe.unknownSupp
UnnamedClockBlocksPendingCanonical == safe.unnamedPending
ReattachPreservesUnconfirmedSends == safe.reattachUnconfirmed

=============================================================================
