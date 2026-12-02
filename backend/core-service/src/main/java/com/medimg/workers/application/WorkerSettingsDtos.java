package com.medimg.workers.application;

import java.time.Instant;

import com.medimg.identity.application.UserRef;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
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

    /**
     * The full new setting of one queue. {@code threads} (AI queue only, null = all cores) is 1 to 64;
     * {@code minFreeMemoryBytes} (AI queue only, null = off) is 0.5 to 64 GB.
     */
    public record UpdateQueueSettings(@NotNull Boolean paused, @Min(1) @Max(64) Integer threads,
                                      @Min(536_870_912L) @Max(68_719_476_736L) Long minFreeMemoryBytes,
                                      @NotNull Long version) {
    }

    /** What every signed-in user may know: whether work waits because a queue is paused. */
    public record WorkersState(boolean aiPaused, boolean ingestPaused) {
    }
}
