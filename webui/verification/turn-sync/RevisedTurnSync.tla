------------------------- MODULE RevisedTurnSync -------------------------
EXTENDS TurnSync

CONSTANT IncludeFragments

VARIABLES snapshotIsFragment, probeTurn, bufferedProbe, lateProbe,
          probeProtected, contentLost, lifecycleOnlyPreserved,
          mountedFragmentPreserved, activeSnapshotNotAdopted,
          cacheBeforeNotification, cached, effectsOrder

extraVars == <<snapshotIsFragment, probeTurn, bufferedProbe, lateProbe,
               probeProtected, contentLost, lifecycleOnlyPreserved,
               mountedFragmentPreserved, activeSnapshotNotAdopted,
               cacheBeforeNotification, cached, effectsOrder>>
revisedVars == <<vars, extraVars>>

RevisedInit ==
    /\ Init
    /\ snapshotIsFragment = FALSE
    /\ probeTurn \in Turns
    /\ bufferedProbe = "absent"
    /\ lateProbe = "none"
    /\ probeProtected = FALSE
    /\ contentLost = FALSE
    /\ lifecycleOnlyPreserved = TRUE
    /\ mountedFragmentPreserved = TRUE
    /\ activeSnapshotNotAdopted = TRUE
    /\ cacheBeforeNotification = TRUE
    /\ cached = FALSE
    /\ effectsOrder = <<>>

RevisedCaptureWith(fragment, pending, activeId, completions, observed) ==
    /\ readPhase = "requested" /\ connected
    /\ fragment \in BOOLEAN /\ (fragment => IncludeFragments)
    /\ pending \in BOOLEAN
    /\ pending => (anonymous \/ (\E t \in Turns : server[t] = "running"))
    /\ LET done == {t \in Turns : server[t] = "done"}
           seen == {t \in Turns : server[t] # "new"}
           exactActive == IF server[B] = "running" THEN B
                          ELSE IF server[A] = "running" THEN A ELSE None
       IN /\ activeId \in {None, exactActive}
          /\ IF fragment
                THEN /\ completions \subseteq done
                     /\ observed \subseteq seen
                ELSE /\ completions = done
                     /\ observed = seen
    /\ snapshotIsFragment' = fragment
    /\ snapshotPending' = pending
    /\ snapshotCompleted' = completions
    /\ snapshotObserved' = observed
    /\ snapshotActive' = activeId
    /\ readPhase' = "ready"
    /\ lastAction' = "capture-revised-history"
    /\ UNCHANGED <<server, connected, disconnected, wire, open, closed, fenced,
                   latest, clock, generation, anonymous, recoverySeen, requestTurn,
                   requestGeneration, learned, collateral, partialRecoveryPreserved>>
    /\ UNCHANGED <<probeTurn, bufferedProbe, lateProbe, probeProtected,
                   contentLost, lifecycleOnlyPreserved, mountedFragmentPreserved,
                   activeSnapshotNotAdopted, cacheBeforeNotification, cached, effectsOrder>>

RevisedCapture ==
    \E fragment, pending \in BOOLEAN, activeId \in Turns \cup {None},
       completions, observed \in SUBSET Turns :
        RevisedCaptureWith(fragment, pending, activeId, completions, observed)

RevisedStartAnonymousRecovery ==
    /\ connected /\ latest \in Turns
    /\ (\E t \in Turns : server[t] = "running")
    /\ ~anonymous /\ ~recoverySeen
    /\ anonymous' = TRUE
    /\ recoverySeen' = TRUE
    /\ lastAction' = "receive-revised-anonymous-recovery"
    /\ UNCHANGED <<server, connected, disconnected, wire, open, closed, fenced,
                   latest, clock, generation, readPhase, requestTurn,
                   requestGeneration, snapshotCompleted, snapshotActive,
                   snapshotObserved, snapshotPending, learned, collateral, partialRecoveryPreserved>>
    /\ UNCHANGED extraVars

RevisedStartUnnamedClock ==
    /\ connected /\ latest = None /\ open = {} /\ clock = None
    /\ (\E t \in Turns : server[t] = "running")
    /\ ~anonymous /\ ~recoverySeen
    /\ clock' = Unnamed
    /\ generation' = generation + 1
    /\ recoverySeen' = TRUE
    /\ lastAction' = "receive-unnamed-running"
    /\ UNCHANGED <<server, connected, disconnected, wire, open, closed, fenced,
                   latest, anonymous, readPhase, requestTurn, requestGeneration,
                   snapshotCompleted, snapshotActive, snapshotObserved,
                   snapshotPending, learned, collateral, partialRecoveryPreserved>>
    /\ UNCHANGED extraVars

EndUnnamedClock ==
    /\ connected /\ clock = Unnamed /\ latest = None /\ server[B] = "done"
    /\ clock' = None
    /\ anonymous' = FALSE
    /\ lastAction' = "end-unnamed-running"
    /\ UNCHANGED <<server, connected, disconnected, wire, open, closed, fenced,
                   latest, generation, recoverySeen, readPhase, requestTurn,
                   requestGeneration, snapshotCompleted, snapshotActive,
                   snapshotObserved, snapshotPending, learned, collateral,
                   partialRecoveryPreserved>>
    /\ UNCHANGED extraVars

BufferProbe ==
    /\ ~Mounted /\ connected /\ probeTurn \in open
    /\ bufferedProbe = "absent" /\ probeTurn \notin fenced
    /\ bufferedProbe' = "queued"
    /\ lastAction' = "buffer-content-probe"
    /\ UNCHANGED <<server, connected, disconnected, wire, open, closed, fenced,
                   latest, clock, generation, anonymous, recoverySeen, readPhase,
                   requestTurn, requestGeneration, snapshotCompleted, snapshotActive,
                   snapshotObserved, snapshotPending, learned, collateral,
                   partialRecoveryPreserved>>
    /\ UNCHANGED <<snapshotIsFragment, probeTurn, lateProbe, probeProtected,
                   contentLost, lifecycleOnlyPreserved, mountedFragmentPreserved,
                   activeSnapshotNotAdopted, cacheBeforeNotification, cached, effectsOrder>>

ReceiveLateProbe ==
    /\ connected /\ probeTurn \in closed /\ lateProbe = "none"
    /\ lateProbe' = IF probeTurn \in fenced THEN "dropped" ELSE "forwarded"
    /\ contentLost' = (contentLost \/ (probeProtected /\ probeTurn \in fenced))
    /\ lastAction' = "receive-late-content-probe"
    /\ UNCHANGED <<server, connected, disconnected, wire, open, closed, fenced,
                   latest, clock, generation, anonymous, recoverySeen, readPhase,
                   requestTurn, requestGeneration, snapshotCompleted, snapshotActive,
                   snapshotObserved, snapshotPending, learned, collateral,
                   partialRecoveryPreserved>>
    /\ UNCHANGED <<snapshotIsFragment, probeTurn, bufferedProbe, probeProtected,
                   lifecycleOnlyPreserved, mountedFragmentPreserved,
                   activeSnapshotNotAdopted, cacheBeforeNotification, cached, effectsOrder>>

RevisedProcessReconnect(accepted) ==
    /\ readPhase = "ready" /\ connected
    /\ accepted \in BOOLEAN
    /\ LET completed == snapshotCompleted
           represented == latest # None /\ latest \in (completed \cup fenced)
           canApply == open \subseteq (completed \cup fenced) /\
                       ~(clock # None /\ latest = None /\ snapshotPending) /\
                       (generation = requestGeneration \/ represented)
           explicit == requestTurn # None /\ requestTurn \in completed
           idleSnapshot == ~snapshotPending /\ snapshotActive = None
           canCache == (explicit \/ idleSnapshot) /\
                       (requestTurn = None \/ explicit \/ requestTurn \in snapshotObserved) /\
                       canApply
           didCache == IF snapshotIsFragment THEN canApply ELSE canCache
           handoff == Mounted /\ didCache
           lifecyclePath == IF snapshotIsFragment
                            THEN (~Mounted \/ (handoff /\ accepted))
                            ELSE TRUE
           wholeFence == ~snapshotIsFragment /\
                         (IF Mounted THEN handoff ELSE canCache /\ idleSnapshot)
           fullAccept == ~snapshotIsFragment /\
                         (IF Mounted THEN handoff /\ accepted /\ ~snapshotPending /\ canApply
                                     ELSE canCache /\ idleSnapshot)
           settleIds == lifecyclePath \/ wholeFence
           nextReadPhase == IF Mounted /\ ~handoff THEN "owner-ready" ELSE "handled"
           nextOpen == IF settleIds THEN open \ completed ELSE open
           nextClosed == IF settleIds THEN closed \cup completed ELSE closed
           nextFenced == IF wholeFence THEN fenced \cup completed ELSE fenced
           nextClock == IF fullAccept \/ (settleIds /\ latest \in completed)
                        THEN None ELSE clock
           nextAnonymous == IF fullAccept THEN FALSE ELSE anonymous
           nextBuffered == IF wholeFence /\ probeTurn \in completed /\ bufferedProbe = "queued"
                           THEN "pruned" ELSE bufferedProbe
           lifecycleOnly == lifecyclePath /\ ~wholeFence
           order == IF Mounted /\ ~snapshotIsFragment /\ handoff
                    THEN <<"cache", "fence">> \o (IF fullAccept THEN <<"adopt">> ELSE <<>>) \o <<"lifecycle">>
                    ELSE (IF didCache THEN <<"cache">> ELSE <<>>) \o
                         (IF lifecyclePath THEN <<"lifecycle">> ELSE <<>>) \o
                         (IF wholeFence THEN <<"fence">> ELSE <<>>) \o
                         (IF fullAccept THEN <<"adopt">> ELSE <<>>)
           willNotifyIdle == Active /\ nextOpen = {} /\ nextClock = None /\ ~nextAnonymous
       IN /\ open' = nextOpen
          /\ closed' = nextClosed
          /\ fenced' = nextFenced
          /\ clock' = nextClock
          /\ anonymous' = nextAnonymous
          /\ learned' = learned \cup (IF settleIds THEN completed ELSE {})
          /\ collateral' = collateral \cup ((open \ completed) \ nextOpen) \cup
                 (IF latest # None /\ latest \notin completed /\ clock = latest /\ nextClock # clock
                  THEN {latest} ELSE {})
          /\ partialRecoveryPreserved' = (partialRecoveryPreserved /\ (fullAccept \/ ~anonymous \/ nextAnonymous))
          /\ bufferedProbe' = nextBuffered
          /\ contentLost' = (contentLost \/
                 (lifecycleOnly /\ bufferedProbe = "queued" /\ nextBuffered # "queued"))
          /\ probeProtected' = IF wholeFence /\ probeTurn \in completed THEN FALSE
                                ELSE probeProtected \/ (lifecycleOnly /\ probeTurn \in completed)
          /\ lifecycleOnlyPreserved' = (lifecycleOnlyPreserved /\ (~lifecycleOnly \/
                 (nextFenced = fenced /\ nextBuffered = bufferedProbe /\ nextAnonymous = anonymous)))
          /\ mountedFragmentPreserved' = (mountedFragmentPreserved /\ (~(Mounted /\ snapshotIsFragment /\ ~accepted) \/
                 (nextOpen = open /\ nextClosed = closed /\ nextFenced = fenced /\
                  nextClock = clock /\ nextAnonymous = anonymous)))
          /\ activeSnapshotNotAdopted' = (activeSnapshotNotAdopted /\
                 (Mounted \/ snapshotIsFragment \/ idleSnapshot \/ ~fullAccept) /\
                 ~(clock = Unnamed /\ latest = None /\ snapshotPending /\ (didCache \/ fullAccept)))
          /\ cached' = (cached \/ didCache)
          /\ effectsOrder' = order
          /\ cacheBeforeNotification' = (cacheBeforeNotification /\ (~(~Mounted /\ didCache /\ willNotifyIdle) \/
                                           (Len(order) > 0 /\ Head(order) = "cache")))
          /\ readPhase' = nextReadPhase
    /\ lastAction' = "process-reconnect-history"
    /\ UNCHANGED <<server, connected, disconnected, wire, latest, generation,
                   recoverySeen, requestTurn, requestGeneration, snapshotCompleted,
                   snapshotActive, snapshotObserved, snapshotPending,
                   snapshotIsFragment, probeTurn, lateProbe>>

RevisedProcessOwner(accepted) ==
    /\ Mounted /\ readPhase \in {"ready", "owner-ready"} /\ connected
    /\ accepted \in BOOLEAN
    /\ LET completed == snapshotCompleted
           represented == latest # None /\ latest \in (completed \cup fenced)
           canApply == open \subseteq (completed \cup fenced) /\
                       ~(clock # None /\ latest = None /\ snapshotPending) /\
                       (generation = requestGeneration \/ represented)
           lifecyclePath == snapshotIsFragment /\ accepted
           wholeFence == ~snapshotIsFragment
           fullAccept == ~snapshotIsFragment /\ accepted /\ ~snapshotPending /\ canApply
           settleIds == lifecyclePath \/ wholeFence
           nextOpen == IF settleIds THEN open \ completed ELSE open
           nextClosed == IF settleIds THEN closed \cup completed ELSE closed
           nextFenced == IF wholeFence THEN fenced \cup completed ELSE fenced
           nextClock == IF fullAccept \/ (settleIds /\ latest \in completed)
                        THEN None ELSE clock
           nextAnonymous == IF fullAccept THEN FALSE ELSE anonymous
           nextBuffered == IF wholeFence /\ probeTurn \in completed /\ bufferedProbe = "queued"
                           THEN "pruned" ELSE bufferedProbe
           lifecycleOnly == lifecyclePath /\ ~wholeFence
           order == <<"cache">> \o
                    (IF lifecyclePath THEN <<"lifecycle">> ELSE <<>>) \o
                    (IF wholeFence THEN <<"fence">> ELSE <<>>) \o
                    (IF fullAccept THEN <<"adopt">> ELSE <<>>)
       IN /\ open' = nextOpen
          /\ closed' = nextClosed
          /\ fenced' = nextFenced
          /\ clock' = nextClock
          /\ anonymous' = nextAnonymous
          /\ learned' = learned \cup (IF settleIds THEN completed ELSE {})
          /\ collateral' = collateral \cup ((open \ completed) \ nextOpen) \cup
                 (IF latest # None /\ latest \notin completed /\ clock = latest /\ nextClock # clock
                  THEN {latest} ELSE {})
          /\ partialRecoveryPreserved' = (partialRecoveryPreserved /\ (fullAccept \/ ~anonymous \/ nextAnonymous))
          /\ bufferedProbe' = nextBuffered
          /\ contentLost' = (contentLost \/
                 (lifecycleOnly /\ bufferedProbe = "queued" /\ nextBuffered # "queued"))
          /\ probeProtected' = IF wholeFence /\ probeTurn \in completed THEN FALSE
                                ELSE probeProtected \/ (lifecycleOnly /\ probeTurn \in completed)
          /\ lifecycleOnlyPreserved' = (lifecycleOnlyPreserved /\ (~lifecycleOnly \/
                 (nextFenced = fenced /\ nextBuffered = bufferedProbe /\ nextAnonymous = anonymous)))
          /\ mountedFragmentPreserved' = (mountedFragmentPreserved /\ (~(Mounted /\ snapshotIsFragment /\ ~accepted) \/
                 (nextOpen = open /\ nextClosed = closed /\ nextFenced = fenced /\
                  nextClock = clock /\ nextAnonymous = anonymous)))
          /\ activeSnapshotNotAdopted' = (activeSnapshotNotAdopted /\
                 ~(clock = Unnamed /\ latest = None /\ snapshotPending /\ fullAccept))
          /\ cached' = TRUE
          /\ effectsOrder' = order
          /\ cacheBeforeNotification' = cacheBeforeNotification
          /\ readPhase' = "handled"
    /\ lastAction' = "process-owner-history"
    /\ UNCHANGED <<server, connected, disconnected, wire, latest, generation,
                   recoverySeen, requestTurn, requestGeneration, snapshotCompleted,
                   snapshotActive, snapshotObserved, snapshotPending,
                   snapshotIsFragment, probeTurn, lateProbe>>

RevisedProcess == \E accepted \in BOOLEAN : RevisedProcessReconnect(accepted) \/ RevisedProcessOwner(accepted)

RevisedNext ==
    \/ ((\/ \E t \in Turns : Start(t)
         \/ \E t \in Turns : Finish(t)
         \/ Disconnect \/ Reconnect \/ Receive
         \/ EndAnonymousRecovery)
        /\ UNCHANGED extraVars)
    \/ RevisedStartAnonymousRecovery
    \/ RevisedStartUnnamedClock
    \/ EndUnnamedClock
    \/ RevisedCapture
    \/ RevisedProcess
    \/ BufferProbe
    \/ ReceiveLateProbe

RevisedSpec == RevisedInit /\ [][RevisedNext]_revisedVars
RevisedFairSpec == RevisedSpec /\ WF_revisedVars(Reconnect /\ UNCHANGED extraVars) /\
                   WF_revisedVars(Receive /\ UNCHANGED extraVars) /\
                   WF_revisedVars(RevisedCapture) /\ WF_revisedVars(RevisedProcess)

RevisedTypeOK ==
    /\ TypeOK
    /\ IncludeFragments \in BOOLEAN /\ snapshotIsFragment \in BOOLEAN
    /\ probeTurn \in Turns
    /\ bufferedProbe \in {"absent", "queued", "pruned"}
    /\ lateProbe \in {"none", "forwarded", "dropped"}
    /\ probeProtected \in BOOLEAN /\ contentLost \in BOOLEAN
    /\ lifecycleOnlyPreserved \in BOOLEAN /\ mountedFragmentPreserved \in BOOLEAN
    /\ activeSnapshotNotAdopted \in BOOLEAN /\ cacheBeforeNotification \in BOOLEAN
    /\ cached \in BOOLEAN
    /\ effectsOrder \in Seq({"cache", "lifecycle", "fence", "adopt"})

LifecycleOnlyPreservesContentAndRecovery == lifecycleOnlyPreserved /\ ~contentLost
MountedFragmentRequiresAcceptance == mountedFragmentPreserved
ActiveUnmountedSnapshotIsNotAdopted == activeSnapshotNotAdopted
CachePrecedesIdleNotification == cacheBeforeNotification

=============================================================================
