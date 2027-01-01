------------------------- MODULE GatewayRequests -------------------------
EXTENDS Naturals, Sequences
CONSTANT Last
VARIABLES phase, epoch, write, chat, writes, creations
vars == <<phase, epoch, write, chat, writes, creations>>
Pending(r) == r \in {"queued", "sent"}
Done(r) == r \in {"ok", "lost", "expired"}

Init == /\ phase = "down" /\ epoch = 0 /\ write = "new" /\ chat = "new"
        /\ writes = <<>> /\ creations = <<>>

Open == /\ phase = "down" /\ epoch < Last /\ phase' = "listener" /\ epoch' = epoch + 1
        /\ UNCHANGED <<write, chat, writes, creations>>
SubmitWrite == /\ phase \in {"listener", "open"} /\ write = "new"
               /\ write' = "sent" /\ writes' = Append(writes, epoch)
               /\ UNCHANGED <<phase, epoch, chat, creations>>
SubmitChat == /\ phase # "closed" /\ chat = "new"
              /\ IF phase = "down" THEN /\ chat' = "queued" /\ UNCHANGED creations
                  ELSE /\ chat' = "sent" /\ creations' = Append(creations, epoch)
              /\ UNCHANGED <<phase, epoch, write, writes>>
Flush == /\ phase = "listener" /\ phase' = "open" /\ UNCHANGED epoch
         /\ IF write = "queued" THEN /\ write' = "sent" /\ writes' = Append(writes, epoch)
             ELSE UNCHANGED <<write, writes>>
         /\ IF chat = "queued" THEN /\ chat' = "sent" /\ creations' = Append(creations, epoch)
             ELSE UNCHANGED <<chat, creations>>

Drop == /\ phase = "open" /\ phase' = "down"
        /\ write' = IF Pending(write) THEN "queued" ELSE write
        /\ chat' = IF Pending(chat) THEN "lost" ELSE chat
        /\ UNCHANGED <<epoch, writes, creations>>
Close == /\ phase # "closed" /\ phase' = "closed"
         /\ write' = IF Pending(write) THEN "lost" ELSE write
         /\ chat' = IF Pending(chat) THEN "lost" ELSE chat
         /\ UNCHANGED <<epoch, writes, creations>>

WriteReply == /\ phase = "open" /\ Len(writes) > 0
              /\ write' = IF write = "sent" THEN "ok" ELSE write
              /\ UNCHANGED <<phase, epoch, chat, writes, creations>>
ChatReply == /\ phase = "open" /\ Len(creations) > 0
             /\ chat' = IF chat = "sent" THEN "ok" ELSE chat
             /\ UNCHANGED <<phase, epoch, write, writes, creations>>
ExpireWrite == /\ phase \in {"down", "open"} /\ write # "new"
               /\ write' = IF Pending(write) THEN "expired" ELSE write
               /\ UNCHANGED <<phase, epoch, chat, writes, creations>>
ExpireChat == /\ phase \in {"down", "open"} /\ chat # "new"
              /\ chat' = IF Pending(chat) THEN "expired" ELSE chat
              /\ UNCHANGED <<phase, epoch, write, writes, creations>>
Stopped == /\ phase = "closed" /\ UNCHANGED vars
Next == Open \/ SubmitWrite \/ SubmitChat \/ Flush \/ Drop \/ Close \/ Stopped
        \/ WriteReply \/ ChatReply \/ ExpireWrite \/ ExpireChat
Spec == Init /\ [][Next]_vars /\ WF_vars(Flush) /\ WF_vars(ExpireWrite) /\ WF_vars(ExpireChat)

OncePerConnection == \A i \in 2..Len(writes) : writes[i-1] < writes[i]
OneCreation == Len(creations) <= 1 /\ (Pending(chat) /\ Len(creations) > 0 => creations[1] = epoch /\ chat = "sent")
Drained == /\ (phase = "closed" => ~Pending(write) /\ ~Pending(chat))
           /\ (phase = "down" => chat # "sent" /\ write # "sent")
           /\ (phase = "open" => /\ chat # "queued" /\ write # "queued"
                                  /\ (write = "sent" => writes[Len(writes)] = epoch)
                                  /\ (chat = "sent" => creations[Len(creations)] = epoch))
Final == [][ /\ (Done(write) => UNCHANGED <<write, writes>>)
             /\ (Done(chat) => UNCHANGED <<chat, creations>>) ]_vars
Settles == (Pending(write) ~> Done(write)) /\ (Pending(chat) ~> Done(chat))
=============================================================================
