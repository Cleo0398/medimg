package com.medimg.workers.application;

import java.time.Instant;

import com.medimg.identity.application.UserRef;

import jakarta.validation.constraints.NotNull;

/** Requests and views of the worker queue settings. */
public final class WorkerSettingsDtos {

    private WorkerSettingsDtos() {
    }

    /** One queue as an admin sees it; {@code version} is sent back with an update. */
    public record QueueSettingsDto(String queue, boolean paused, Instant pausedAt, UserRef pausedBy, Instant resumedAt,
                                   Integer threads, Long minFreeMemoryBytes, long version, Instant updatedAt) {
    }

    public record WorkerSettingsDto(QueueSettingsDto ai, QueueSettingsDto ingest) {
    }

    /** The full new setting of one queue. {@code threads} and {@code minFreeMemoryBytes} must be null for now. */
    public record UpdateQueueSettings(@NotNull Boolean paused, Integer threads, Long minFreeMemoryBytes,
                                      @NotNull Long version) {
    }

    /** What every signed-in user may know: whether work waits because a queue is paused. */
    public record WorkersState(boolean aiPaused, boolean ingestPaused) {
    }
}
