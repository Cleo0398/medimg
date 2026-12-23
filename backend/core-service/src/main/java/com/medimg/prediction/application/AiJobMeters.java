package com.medimg.prediction.application;

import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import com.medimg.prediction.domain.JobStatus;
import com.medimg.prediction.domain.PredictionJob;
import com.medimg.prediction.infrastructure.AiModelRepository;
import com.medimg.shared.metrics.MedimgMeters;
import com.medimg.shared.metrics.MedimgMeters.AiOutcome;

/**
 * Counts AI jobs as they start and end, once the transaction that changed them has committed. The caller reads
 * {@link #snapshot} before it changes the job and passes it to {@link #changed} after, so a message that did not move
 * the job (a stale or repeated one) counts nothing.
 */
@Component
public class AiJobMeters {

    private static final Logger log = LoggerFactory.getLogger(AiJobMeters.class);

    /** What the job looked like before a change. */
    public record Snapshot(JobStatus status, Instant startedAt) {
    }

    /** The labels of a model; a model never changes its code or version, so they are looked up once. */
    private record ModelLabels(String code, String version) {
    }

    private static final ModelLabels UNKNOWN = new ModelLabels(null, null);

    private final MedimgMeters meters;
    private final AiModelRepository models;
    private final Map<UUID, ModelLabels> labels = new ConcurrentHashMap<>();

    AiJobMeters(MedimgMeters meters, AiModelRepository models) {
        this.meters = meters;
        this.models = models;
    }

    /** Every model has its finished-job counters from the start, at 0. */
    @EventListener(ApplicationReadyEvent.class)
    void registerModels() {
        try {
            models.findAllByOrderByCodeAscVersionAsc().forEach(m -> meters.registerModel(m.getCode(), m.getVersion()));
        } catch (RuntimeException e) {
            log.warn("Could not register the AI job counters of the models", e);
        }
    }

    public Snapshot snapshot(PredictionJob job) {
        return new Snapshot(job.getStatus(), job.getStartedAt());
    }

    /** Records the start (the wait) and the end (the count and the duration) that the change to {@code job} caused. */
    public void changed(PredictionJob job, Snapshot before) {
        boolean started = before.startedAt() == null && job.getStartedAt() != null;
        boolean ended = !before.status().isTerminal() && job.getStatus().isTerminal();
        if (!started && !ended) {
            return;
        }
        ModelLabels model = labelsOf(job.getModelId());
        String code = model.code();
        String version = model.version();
        Duration wait = started ? Duration.between(job.getQueuedAt(), job.getStartedAt()) : null;
        AiOutcome outcome = ended ? outcome(job.getStatus()) : null;
        Duration duration = ended && job.getStartedAt() != null && job.getFinishedAt() != null
                ? Duration.between(job.getStartedAt(), job.getFinishedAt()) : null;
        meters.afterCommit(() -> {
            if (wait != null) {
                meters.aiJobStarted(code, version, wait);
            }
            if (outcome != null) {
                meters.aiJobFinished(code, version, outcome, duration);
            }
        });
    }

    private ModelLabels labelsOf(UUID modelId) {
        ModelLabels known = labels.get(modelId);
        if (known != null) {
            return known;
        }
        ModelLabels found = models.findById(modelId).map(m -> new ModelLabels(m.getCode(), m.getVersion()))
                .orElse(UNKNOWN);
        if (found != UNKNOWN) {
            labels.put(modelId, found);
        }
        return found;
    }

    private static AiOutcome outcome(JobStatus status) {
        return switch (status) {
            case DONE -> AiOutcome.DONE;
            case CANCELLED -> AiOutcome.CANCELLED;
            default -> AiOutcome.FAILED;
        };
    }
}
