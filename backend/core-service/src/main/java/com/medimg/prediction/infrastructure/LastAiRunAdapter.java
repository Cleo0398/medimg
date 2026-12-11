package com.medimg.prediction.infrastructure;

import java.time.Instant;
import java.util.Collection;
import java.util.Map;
import java.util.UUID;
import java.util.stream.Collectors;

import org.springframework.stereotype.Component;

import com.medimg.patient.application.LastAiRunPort;
import com.medimg.prediction.domain.PredictionJob;

/** One query whatever the number of studies; it uses the index on a study and its queue time. */
@Component
class LastAiRunAdapter implements LastAiRunPort {

    private final PredictionJobRepository jobs;

    LastAiRunAdapter(PredictionJobRepository jobs) {
        this.jobs = jobs;
    }

    @Override
    public Map<UUID, LastRun> latestByStudies(Collection<UUID> studyIds) {
        if (studyIds.isEmpty()) {
            return Map.of();
        }
        // two jobs queued at the same instant: either may stand for the study
        return jobs.findLatestByStudyIds(studyIds).stream()
                .collect(Collectors.toMap(PredictionJob::getStudyId, LastAiRunAdapter::toRun, (a, b) -> a));
    }

    private static LastRun toRun(PredictionJob j) {
        Instant at = j.getFinishedAt() != null ? j.getFinishedAt()
                : j.getStartedAt() != null ? j.getStartedAt() : j.getQueuedAt();
        return new LastRun(j.getStatus().name(), at, j.getQueuedAt());
    }
}
