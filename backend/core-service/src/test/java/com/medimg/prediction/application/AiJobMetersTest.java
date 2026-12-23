package com.medimg.prediction.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;

import com.medimg.prediction.domain.AiModel;
import com.medimg.prediction.domain.PredictionJob;
import com.medimg.prediction.infrastructure.AiModelRepository;
import com.medimg.shared.metrics.MedimgMeters;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

class AiJobMetersTest {

    private static final Instant T0 = Instant.parse("2026-12-01T10:00:00Z");

    private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
    private final AiModelRepository models = mock(AiModelRepository.class);
    private final AiJobMeters meters = new AiJobMeters(new MedimgMeters(registry), models);
    private final UUID modelId = UUID.randomUUID();
    private final PredictionJob job = new PredictionJob(UUID.randomUUID(), UUID.randomUUID(), modelId, "{}", null,
            UUID.randomUUID(), T0);

    AiJobMetersTest() {
        AiModel model = mock(AiModel.class);
        when(model.getCode()).thenReturn("cxr");
        when(model.getVersion()).thenReturn("1.0");
        when(models.findById(modelId)).thenReturn(Optional.of(model));
    }

    private double finished(String outcome) {
        return registry.find("medimg.ai.jobs.finished").tag("outcome", outcome).counters().stream()
                .mapToDouble(c -> c.count()).sum();
    }

    private long timers(String name) {
        return registry.find(name).timers().stream().mapToLong(t -> t.count()).sum();
    }

    private double seconds(String name) {
        return registry.find(name).timers().stream().mapToDouble(t -> t.totalTime(TimeUnit.SECONDS)).sum();
    }

    @Test
    void startingARunRecordsOneWaitFromTheQueueTime() {
        var before = meters.snapshot(job);
        job.markRunning("w1", T0.plusSeconds(7));
        meters.changed(job, before);

        assertThat(timers("medimg.ai.job.wait")).isEqualTo(1);
        assertThat(seconds("medimg.ai.job.wait")).isEqualTo(7);
        assertThat(registry.find("medimg.ai.jobs.finished").counters()).isEmpty();
        assertThat(registry.find("medimg.ai.job.wait").timer().getId().getTag("model")).isEqualTo("cxr");
        assertThat(registry.find("medimg.ai.job.wait").timer().getId().getTag("model_version")).isEqualTo("1.0");
    }

    @Test
    void aProgressMessageBeforeTheStartMessageStillRecordsTheWaitOnce() {
        var first = meters.snapshot(job);
        job.updateProgress(10, T0.plusSeconds(3));
        meters.changed(job, first);
        var second = meters.snapshot(job);
        job.updateProgress(20, T0.plusSeconds(4));
        meters.changed(job, second);

        assertThat(timers("medimg.ai.job.wait")).isEqualTo(1);
        assertThat(seconds("medimg.ai.job.wait")).isEqualTo(3);
    }

    @Test
    void aJobThatIsDoneCountsOnceWithItsDurationAndNoSecondWait() {
        job.markRunning("w1", T0.plusSeconds(5));
        var before = meters.snapshot(job);
        job.complete(T0.plusSeconds(65));
        meters.changed(job, before);

        assertThat(finished("done")).isEqualTo(1);
        assertThat(timers("medimg.ai.job.duration")).isEqualTo(1);
        assertThat(seconds("medimg.ai.job.duration")).isEqualTo(60);
        assertThat(timers("medimg.ai.job.wait")).isZero();
    }

    @Test
    void aRetryableFailureThatGoesBackToTheQueueCountsNothing() {
        job.markRunning("w1", T0.plusSeconds(5));
        var before = meters.snapshot(job);
        job.fail("S3 timeout", true, 3, T0.plusSeconds(20));
        meters.changed(job, before);

        assertThat(registry.find("medimg.ai.jobs.finished").counters()).isEmpty();
        assertThat(registry.find("medimg.ai.job.duration").timers()).isEmpty();
    }

    @Test
    void theFinalFailureCountsOnceWithADuration() {
        job.markRunning("w1", T0.plusSeconds(5));
        var before = meters.snapshot(job);
        job.fail("bad input", false, 3, T0.plusSeconds(25));
        meters.changed(job, before);

        assertThat(finished("failed")).isEqualTo(1);
        assertThat(seconds("medimg.ai.job.duration")).isEqualTo(20);
    }

    @Test
    void aJobFailedBeforeItStartedCountsWithoutADuration() {
        var before = meters.snapshot(job);
        job.fail("No AI worker picked up the job", false, 3, T0.plusSeconds(1800));
        meters.changed(job, before);

        assertThat(finished("failed")).isEqualTo(1);
        assertThat(registry.find("medimg.ai.job.duration").timers()).isEmpty();
    }

    @Test
    void cancellingAQueuedJobCountsOneCancelAndNoDuration() {
        var before = meters.snapshot(job);
        job.cancel(T0.plusSeconds(9));
        meters.changed(job, before);

        assertThat(finished("cancelled")).isEqualTo(1);
        assertThat(registry.find("medimg.ai.job.duration").timers()).isEmpty();
        assertThat(timers("medimg.ai.job.wait")).isZero();
    }

    @Test
    void cancellingARunningJobCountsItsDuration() {
        job.markRunning("w1", T0.plusSeconds(5));
        var before = meters.snapshot(job);
        job.cancel(T0.plusSeconds(15));
        meters.changed(job, before);

        assertThat(finished("cancelled")).isEqualTo(1);
        assertThat(seconds("medimg.ai.job.duration")).isEqualTo(10);
    }

    @Test
    void anUnchangedFinishedJobCountsNothing() {
        job.markRunning("w1", T0.plusSeconds(5));
        job.complete(T0.plusSeconds(65));
        var before = meters.snapshot(job);
        meters.changed(job, before);

        assertThat(registry.getMeters()).noneMatch(meter -> meter.getId().getName().startsWith("medimg.ai"));
    }

    @Test
    void anUnknownModelIsReportedAsOther() {
        PredictionJob orphan = new PredictionJob(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), "{}", null,
                UUID.randomUUID(), T0);
        when(models.findById(orphan.getModelId())).thenReturn(Optional.empty());
        var before = meters.snapshot(orphan);
        orphan.cancel(T0.plusSeconds(1));
        meters.changed(orphan, before);

        var counter = registry.find("medimg.ai.jobs.finished").tag("outcome", "cancelled").counter();
        assertThat(counter.getId().getTag("model")).isEqualTo("other");
        assertThat(counter.getId().getTag("model_version")).isEqualTo("other");
    }

    @Test
    void aModelIsLookedUpOnlyOncePerId() {
        for (int i = 0; i < 3; i++) {
            PredictionJob next = new PredictionJob(UUID.randomUUID(), UUID.randomUUID(), modelId, "{}", null,
                    UUID.randomUUID(), T0);
            var before = meters.snapshot(next);
            next.cancel(T0.plusSeconds(1));
            meters.changed(next, before);
        }

        verify(models, times(1)).findById(modelId);
        assertThat(finished("cancelled")).isEqualTo(3);
    }

    @Test
    void everyKnownModelStartsWithItsCountersAtZero() {
        AiModel model = mock(AiModel.class);
        when(model.getCode()).thenReturn("ct");
        when(model.getVersion()).thenReturn("2.0");
        when(models.findAllByOrderByCodeAscVersionAsc()).thenReturn(List.of(model));

        meters.registerModels();

        for (String outcome : new String[] {"done", "failed", "cancelled"}) {
            assertThat(registry.get("medimg.ai.jobs.finished").tags("model", "ct", "model_version", "2.0", "outcome",
                    outcome).counter().count()).isZero();
        }
    }

    @Test
    void aFailedModelListDoesNotStopTheStart() {
        when(models.findAllByOrderByCodeAscVersionAsc()).thenThrow(new IllegalStateException("database down"));

        meters.registerModels();

        assertThat(registry.getMeters()).noneMatch(meter -> meter.getId().getName().startsWith("medimg.ai"));
    }
}
