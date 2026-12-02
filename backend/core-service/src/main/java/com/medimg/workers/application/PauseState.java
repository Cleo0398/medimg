package com.medimg.workers.application;

import java.time.Instant;

/**
 * Whether a queue is paused and when it was last resumed. Work that waited during a pause must not count that time
 * as waiting too long, so timeouts start from {@link #waitingSince}.
 */
public record PauseState(boolean paused, Instant resumedAt) {

    /** The later of {@code queuedOrUpdatedAt} and the last resume: the moment the work could start waiting for a worker. */
    public Instant waitingSince(Instant queuedOrUpdatedAt) {
        return resumedAt != null && resumedAt.isAfter(queuedOrUpdatedAt) ? resumedAt : queuedOrUpdatedAt;
    }
}
