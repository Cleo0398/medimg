package com.medimg.operations.application;

import java.util.List;
import java.util.Set;

import com.medimg.operations.application.ResourcesDtos.QueueDto;

/** Waiting and running work, from the database (the source of truth for jobs and uploads). */
public interface QueuePort {

    QueueDto aiJobs();

    QueueDto ingestJobs();

    /** Waiting and running AI jobs of one model version. */
    record ModelQueue(String model, String version, long waiting, long running) {
    }

    /** Every model version, with zeros for those that have no job waiting or running. */
    List<ModelQueue> aiJobsByModel();

    /** Messages stored for the streams and not published yet. */
    long outboxPending();

    /** The queues ({@code ai}, {@code ingest}) whose workers are paused. */
    Set<String> pausedQueues();
}
