package com.medimg.patient.application;

import java.net.URI;
import java.time.Instant;
import java.util.UUID;

/**
 * {@code sample} is null unless the case is a sample case. {@code latestStudy} is null for a case without studies,
 * {@code lastAiRun} for a case whose studies were never run.
 */
public record PatientDto(UUID id, String code, Short birthYear, String sex, String note, long studyCount, Instant createdAt,
                         Sample sample, LatestStudy latestStudy, LastAiRun lastAiRun) {

    public record Sample(String title, String description, String source) {
    }

    /** {@code thumbnailUrl} is null when the study has no thumbnail (a CT volume, for one). */
    public record LatestStudy(String modality, String bodyPart, URI thumbnailUrl) {
    }

    /** The case's most recently queued job: its status and when it last changed. */
    public record LastAiRun(String status, Instant at) {
    }
}
