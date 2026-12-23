package com.medimg.prediction.application;

import java.time.Clock;
import java.time.Instant;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import com.medimg.prediction.application.PredictionDtos.PredictionChanged;
import com.medimg.prediction.domain.AiModel;
import com.medimg.prediction.domain.JobStatus;
import com.medimg.prediction.domain.PredictionJob;
import com.medimg.prediction.infrastructure.AiModelRepository;
import com.medimg.prediction.infrastructure.PredictionJobRepository;
import com.medimg.workers.application.PauseState;
import com.medimg.workers.application.WorkerControl;
import com.medimg.workers.application.WorkerQueue;

/**
 * Fails jobs whose worker went silent: RUNNING too long → retryable failure (the retry is dispatched through the
 * outbox); QUEUED too long (no worker took it) → failure, and a dispatch that was never published is dropped.
 * <p>
 * Time the AI queue is paused does not count as waiting: nothing fails while it is paused, and the wait is measured
 * from the last resume. RUNNING jobs are checked as always (a worker that crashed during a pause is still found).
 */
@Component
class JobWatchdog {

    private static final Logger log = LoggerFactory.getLogger(JobWatchdog.class);

    private final PredictionJobRepository jobs;
    private final AiModelRepository models;
    private final JobOutbox outbox;
    private final ResultHandler results;
    private final AiJobMeters meters;
    private final PredictionProperties props;
    private final TransactionTemplate tx;
    private final ApplicationEventPublisher events;
    private final Clock clock;
    private final WorkerControl control;
    private final JobQueuePort queue;

    JobWatchdog(PredictionJobRepository jobs, AiModelRepository models, JobOutbox outbox, ResultHandler results,
                AiJobMeters meters, PredictionProperties props, TransactionTemplate tx, ApplicationEventPublisher events, Clock clock, WorkerControl control,
                JobQueuePort queue) {
        this.jobs = jobs;
        this.models = models;
        this.outbox = outbox;
        this.results = results;
        this.meters = meters;
        this.props = props;
        this.tx = tx;
        this.events = events;
        this.clock = clock;
        this.control = control;
        this.queue = queue;
    }

    @Scheduled(fixedDelay = 30_000, initialDelay = 30_000)
    void watchdog() {
        Instant now = clock.instant();
        for (PredictionJob job : jobs.findByStatusAndStartedAtBefore(JobStatus.RUNNING, now.minus(props.timeout2d()))) {
            AiModel model = models.findById(job.getModelId()).orElse(null);
            var timeout = model != null && model.is3d() ? props.timeout3d() : props.timeout2d();
            if (job.getStartedAt().isBefore(now.minus(timeout))) {
                log.warn("Job {} attempt {} exceeded {} on worker {}", job.getId(), job.getAttempt(), timeout, job.getWorkerId());
                results.timeout(job, "Worker did not finish within " + timeout.toMinutes() + " min");
            }
        }
        PauseState ai = control.pauseState(WorkerQueue.AI);
        if (ai.paused()) {
            return;
        }
        for (PredictionJob job : jobs.findByStatusAndQueuedAtBefore(JobStatus.QUEUED, now.minus(props.queuedTimeout()))) {
            if (ai.waitingSince(job.getQueuedAt()).plus(props.queuedTimeout()).isAfter(now)) {
                continue;
            }
            failQueued(job, now);
        }
    }

    /**
     * Fails a job nobody started. If a worker is holding it for lack of free memory (its marker exists), the failure
     * says so. The attempt's cancel flag is set after the commit either way: the attempt is dead, and a worker that
     * still holds or receives it must drop it.
     */
    private void failQueued(PredictionJob job, Instant now) {
        int attempt = job.getAttempt();
        boolean held = isHeldForMemory(job);
        boolean[] failed = {false};
        tx.executeWithoutResult(s -> jobs.findById(job.getId())
                .filter(j -> j.getStatus() == JobStatus.QUEUED && j.getAttempt() == attempt)
                .ifPresent(j -> {
                    int minutes = (int) props.queuedTimeout().toMinutes();
                    AiJobMeters.Snapshot before = meters.snapshot(j);
                    j.fail(held ? JobFailureReason.notEnoughMemory(minutes)
                            : "No AI worker picked up the job within " + minutes + " min", false, props.maxAttempts(), now);
                    outbox.discardPending(j.getId());
                    meters.changed(j, before);
                    events.publishEvent(new PredictionChanged(j.getId(), j.getStatus().name(), j.getProgress()));
                    failed[0] = true;
                }));
        if (failed[0]) {
            try {
                queue.markCancelled(job.getId(), attempt);
            } catch (RuntimeException e) {
                log.warn("Could not set the cancel flag of job {} attempt {}", job.getId(), attempt, e);
            }
        }
    }

    /** A Redis error counts as not held: the job still fails, with the general reason. */
    private boolean isHeldForMemory(PredictionJob job) {
        try {
            return queue.isHeldForMemory(job.getId(), job.getAttempt());
        } catch (RuntimeException e) {
            log.warn("Could not tell whether job {} attempt {} is held for memory", job.getId(), job.getAttempt(), e);
            return false;
        }
    }
}
