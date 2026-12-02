package com.medimg.prediction.application;

import java.util.UUID;

/**
 * Signals to AI workers outside the job streams. Job messages themselves go through the outbox
 * ({@link JobOutbox}) to {@code ai.jobs.gpu} / {@code ai.jobs.cpu}.
 */
public interface JobQueuePort {

    /** Tells workers to skip this attempt of the job if they receive it. A later attempt is not affected. */
    void markCancelled(UUID jobId, int attempt);

    /** True while a worker reports it is holding this attempt until the machine has enough free memory. */
    boolean isHeldForMemory(UUID jobId, int attempt);
}
