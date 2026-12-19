------------------------ MODULE ReviewPublication ------------------------
\* One journaled execution. Excludes process death, I/O errors, and retries
\* (each retry owns a new execution ID). Abort is sticky. A JavaScript
\* continuation and the synchronous SQLite transaction cannot be preempted.
VARIABLES phase, aborted, published
vars == <<phase, aborted, published>>

Init == /\ phase = "provider"
        /\ aborted = FALSE
        /\ published = FALSE

\* runReviewInCheckout: the provider may still return valid JSON after abort.
Cancel == /\ phase \in {"provider", "opening"}
          /\ ~aborted
          /\ aborted' = TRUE
          /\ UNCHANGED <<phase, published>>

Return == /\ phase = "provider"
          /\ phase' = IF aborted THEN "cancelled" ELSE "opening"
          /\ UNCHANGED <<aborted, published>>

Reject == /\ phase = "provider"
          /\ phase' \in {"failed", "timed-out", "cancelled"}
          /\ UNCHANGED <<aborted, published>>

\* persistReviewOutput: recheck after openStateDatabaseForWrite resolves.
Publish == /\ phase = "opening"
           /\ phase' = IF aborted THEN "cancelled" ELSE "completed"
           /\ published' = ~aborted
           /\ UNCHANGED aborted

Done == /\ phase \in {"completed", "cancelled", "failed", "timed-out"}
        /\ UNCHANGED vars

Next == Cancel \/ Return \/ Reject \/ Publish \/ Done
NoCancelledPublication == aborted => ~published
OnlyCompletedReviews == published <=> (phase = "completed")
=============================================================================
