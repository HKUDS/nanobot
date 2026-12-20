------------------------- MODULE GatewayRequests -------------------------
EXTENDS Naturals, Sequences
CONSTANT Last
VARIABLES phase, epoch, write, audio, writes, uploads
vars == <<phase, epoch, write, audio, writes, uploads>>
Pending(r) == r \in {"queued", "sent"}
Done(r) == r \in {"ok", "lost", "expired"}

Init == /\ phase = "down" /\ epoch = 0 /\ write = "new" /\ audio = "new"
        /\ writes = <<>> /\ uploads = <<>>

\* A synchronous open observer can submit before GatewayRequests.opened().
Open == /\ phase = "down" /\ epoch < Last /\ phase' = "listener" /\ epoch' = epoch + 1
        /\ UNCHANGED <<write, audio, writes, uploads>>
SubmitWrite == /\ phase \in {"listener", "open"} /\ write = "new"
               /\ write' = "sent" /\ writes' = Append(writes, epoch)
               /\ UNCHANGED <<phase, epoch, audio, uploads>>
SubmitAudio == /\ phase # "closed" /\ audio = "new"
               /\ IF phase = "down" THEN /\ audio' = "queued" /\ UNCHANGED uploads
                   ELSE /\ audio' = "sent" /\ uploads' = Append(uploads, epoch)
               /\ UNCHANGED <<phase, epoch, write, writes>>
Flush == /\ phase = "listener" /\ phase' = "open" /\ UNCHANGED epoch
         /\ IF write = "queued" THEN /\ write' = "sent" /\ writes' = Append(writes, epoch)
             ELSE UNCHANGED <<write, writes>>
         /\ IF audio = "queued" THEN /\ audio' = "sent" /\ uploads' = Append(uploads, epoch)
             ELSE UNCHANGED <<audio, uploads>>

Drop == /\ phase = "open" /\ phase' = "down"
        /\ write' = IF Pending(write) THEN "queued" ELSE write
        /\ audio' = IF Pending(audio) THEN "lost" ELSE audio
        /\ UNCHANGED <<epoch, writes, uploads>>
Close == /\ phase # "closed" /\ phase' = "closed"
         /\ write' = IF Pending(write) THEN "lost" ELSE write
         /\ audio' = IF Pending(audio) THEN "lost" ELSE audio
         /\ UNCHANGED <<epoch, writes, uploads>>

\* Timers and replies can still arrive after settlement. IDs never repeat.
WriteReply == /\ phase = "open" /\ Len(writes) > 0
              /\ write' = IF write = "sent" THEN "ok" ELSE write
              /\ UNCHANGED <<phase, epoch, audio, writes, uploads>>
AudioReply == /\ phase = "open" /\ Len(uploads) > 0
              /\ audio' = IF audio = "sent" THEN "ok" ELSE audio
              /\ UNCHANGED <<phase, epoch, write, writes, uploads>>
ExpireWrite == /\ phase \in {"down", "open"} /\ write # "new"
               /\ write' = IF Pending(write) THEN "expired" ELSE write
               /\ UNCHANGED <<phase, epoch, audio, writes, uploads>>
ExpireAudio == /\ phase \in {"down", "open"} /\ audio # "new"
               /\ audio' = IF Pending(audio) THEN "expired" ELSE audio
               /\ UNCHANGED <<phase, epoch, write, writes, uploads>>
Stopped == /\ phase = "closed" /\ UNCHANGED vars
Next == Open \/ SubmitWrite \/ SubmitAudio \/ Flush \/ Drop \/ Close \/ Stopped
        \/ WriteReply \/ AudioReply \/ ExpireWrite \/ ExpireAudio
Spec == Init /\ [][Next]_vars /\ WF_vars(Flush) /\ WF_vars(ExpireWrite) /\ WF_vars(ExpireAudio)

OncePerConnection == \A i \in 2..Len(writes) : writes[i-1] < writes[i]
OneUpload == Len(uploads) <= 1 /\ (Pending(audio) /\ Len(uploads) > 0 => uploads[1] = epoch /\ audio = "sent")
Drained == /\ (phase = "closed" => ~Pending(write) /\ ~Pending(audio))
           /\ (phase = "down" => audio # "sent" /\ write # "sent")
           /\ (phase = "open" => /\ audio # "queued" /\ write # "queued"
                                  /\ (write = "sent" => writes[Len(writes)] = epoch)
                                  /\ (audio = "sent" => uploads[Len(uploads)] = epoch))
Final == [][ /\ (Done(write) => UNCHANGED <<write, writes>>)
             /\ (Done(audio) => UNCHANGED <<audio, uploads>>) ]_vars
Settles == (Pending(write) ~> Done(write)) /\ (Pending(audio) ~> Done(audio))
=============================================================================
