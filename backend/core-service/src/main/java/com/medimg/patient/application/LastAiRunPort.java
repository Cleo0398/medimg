package com.medimg.patient.application;

import java.time.Instant;
import java.util.Collection;
import java.util.Map;
import java.util.UUID;

/** Implemented by the prediction module (dependency inversion keeps patient free of prediction). */
public interface LastAiRunPort {

    /** The most recently queued job of each of the given studies; studies that were never run are absent. */
    Map<UUID, LastRun> latestByStudies(Collection<UUID> studyIds);

    /** {@code at} is when the job finished, else when it started, else when it was queued. */
    record LastRun(String status, Instant at, Instant queuedAt) {
    }
}
