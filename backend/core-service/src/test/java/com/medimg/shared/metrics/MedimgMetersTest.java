package com.medimg.shared.metrics;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.AbstractPlatformTransactionManager;
import org.springframework.transaction.support.DefaultTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

import com.medimg.shared.metrics.MedimgMeters.AiOutcome;
import com.medimg.shared.metrics.MedimgMeters.IngestOutcome;

import io.micrometer.core.instrument.Meter;
import io.micrometer.core.instrument.distribution.HistogramSnapshot;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

class MedimgMetersTest {

    private SimpleMeterRegistry registry;
    private MedimgMeters meters;

    @BeforeEach
    void setUp() {
        registry = new SimpleMeterRegistry();
        meters = new MedimgMeters(registry);
    }

    @Test
    void registeringAModelCreatesEveryOutcomeAtZero() {
        meters.registerModel("lung-nodule", "1.2.0");

        for (String outcome : new String[] {"done", "failed", "cancelled"}) {
            assertThat(registry.get("medimg.ai.jobs.finished")
                    .tags("model", "lung-nodule", "model_version", "1.2.0", "outcome", outcome)
                    .counter().count()).isZero();
        }
    }

    @Test
    void everyStreamHasATrimCounterAtZeroFromTheStart() {
        for (String stream : MedimgMeters.STREAMS) {
            assertThat(registry.get("medimg.stream.trimmed").tag("stream", stream).counter().count()).isZero();
        }
        assertThat(registry.find("medimg.stream.trimmed").counters()).hasSize(MedimgMeters.STREAMS.size());
    }

    @Test
    void trimmedEntriesAreCountedPerStream() {
        meters.streamTrimmed("ai.results", 3);
        meters.streamTrimmed("ai.results", 4);
        meters.streamTrimmed("imaging.jobs", 1);

        assertThat(registry.get("medimg.stream.trimmed").tag("stream", "ai.results").counter().count()).isEqualTo(7);
        assertThat(registry.get("medimg.stream.trimmed").tag("stream", "imaging.jobs").counter().count()).isEqualTo(1);
    }

    @Test
    void aStreamOutsideTheClosedSetIsCountedAsOtherAndNothingIsCountedForNoEntries() {
        meters.streamTrimmed("it.trim.some-uuid", 2);
        meters.streamTrimmed("ai.results", 0);

        assertThat(registry.get("medimg.stream.trimmed").tag("stream", "other").counter().count()).isEqualTo(2);
        assertThat(registry.get("medimg.stream.trimmed").tag("stream", "ai.results").counter().count()).isZero();
    }

    @Test
    void aFinishedAiJobCountsOnceAndRecordsItsDuration() {
        meters.aiJobFinished("m", "1", AiOutcome.DONE, Duration.ofSeconds(12));

        assertThat(registry.get("medimg.ai.jobs.finished").tag("outcome", "done").counter().count()).isEqualTo(1);
        Timer duration = registry.get("medimg.ai.job.duration").tag("outcome", "done").timer();
        assertThat(duration.count()).isEqualTo(1);
        assertThat(duration.totalTime(java.util.concurrent.TimeUnit.SECONDS)).isEqualTo(12);
    }

    @Test
    void aJobWithoutAStartRecordsNoDuration() {
        meters.aiJobFinished("m", "1", AiOutcome.CANCELLED, null);

        assertThat(registry.get("medimg.ai.jobs.finished").tag("outcome", "cancelled").counter().count())
                .isEqualTo(1);
        assertThat(registry.find("medimg.ai.job.duration").timers()).isEmpty();
    }

    @Test
    void theWaitIsRecordedPerModel() {
        meters.aiJobStarted("m", "1", Duration.ofSeconds(3));

        assertThat(registry.get("medimg.ai.job.wait").tags("model", "m", "model_version", "1").timer().count())
                .isEqualTo(1);
    }

    @Test
    void ingestCountsByOutcome() {
        meters.ingestFinished(IngestOutcome.READY, Duration.ofSeconds(4));
        meters.ingestFinished(IngestOutcome.FAILED, null);

        assertThat(registry.get("medimg.ingest.jobs.finished").tag("outcome", "ready").counter().count())
                .isEqualTo(1);
        assertThat(registry.get("medimg.ingest.jobs.finished").tag("outcome", "failed").counter().count())
                .isEqualTo(1);
        assertThat(registry.get("medimg.ingest.duration").tag("outcome", "ready").timer().count()).isEqualTo(1);
        assertThat(registry.find("medimg.ingest.duration").tag("outcome", "failed").timer()).isNull();
    }

    @Test
    void aModelOutsideTheSafePatternIsReportedAsOther() {
        meters.aiJobFinished("a@b.com", "10.0.0.1:80", AiOutcome.FAILED, null);
        meters.aiJobFinished("x".repeat(51), "1", AiOutcome.FAILED, null);
        meters.aiJobFinished("", "1", AiOutcome.FAILED, null);

        assertThat(MedimgMeters.safeModel("lung-nodule_v1.2")).isEqualTo("lung-nodule_v1.2");
        assertThat(MedimgMeters.safeModel(null)).isEqualTo("other");
        Set<String> models = registry.find("medimg.ai.jobs.finished").counters().stream()
                .map(c -> c.getId().getTag("model")).collect(Collectors.toSet());
        assertThat(models).containsExactly("other");
        Set<String> versions = registry.find("medimg.ai.jobs.finished").counters().stream()
                .map(c -> c.getId().getTag("model_version")).collect(Collectors.toSet());
        assertThat(versions).containsExactlyInAnyOrder("other", "1");
    }

    @Test
    void everyMeterUsesOnlyAllowedLabelKeysAndAtMostTwelveBuckets() {
        meters.registerModel("m", "1");
        meters.aiJobStarted("m", "1", Duration.ofSeconds(1));
        meters.aiJobFinished("m", "1", AiOutcome.DONE, Duration.ofSeconds(1));
        meters.ingestFinished(IngestOutcome.READY, Duration.ofSeconds(1));
        meters.gauge(MedimgMeters.STREAM_BACKLOG, Map.of("stream", "ai.results", "group", "core", "state", "pending"),
                () -> 1);

        for (Meter meter : registry.getMeters()) {
            meter.getId().getTags().forEach(tag -> assertThat(MedimgMeters.LABEL_KEYS).contains(tag.getKey()));
            if (meter instanceof Timer timer) {
                HistogramSnapshot snapshot = timer.takeSnapshot();
                assertThat(snapshot.histogramCounts().length).isLessThanOrEqualTo(12);
                assertThat(snapshot.percentileValues()).isEmpty();
            }
        }
    }

    /** A transaction manager that does nothing, so that the synchronizations run as they do around a real commit. */
    private static final class NoopTransactionManager extends AbstractPlatformTransactionManager {
        @Override
        protected Object doGetTransaction() {
            return new Object();
        }

        @Override
        protected void doBegin(Object transaction, TransactionDefinition definition) {
        }

        @Override
        protected void doCommit(DefaultTransactionStatus status) {
        }

        @Override
        protected void doRollback(DefaultTransactionStatus status) {
        }
    }

    private final TransactionTemplate transaction = new TransactionTemplate(new NoopTransactionManager());

    private double ingestFinished() {
        return registry.find("medimg.ingest.jobs.finished").counters().stream().mapToDouble(c -> c.count()).sum();
    }

    @Test
    void aCommittedTransactionCountsOnce() {
        transaction.executeWithoutResult(status -> {
            meters.afterCommit(() -> meters.ingestFinished(IngestOutcome.READY, null));
            assertThat(ingestFinished()).isZero(); // not before the commit
        });

        assertThat(ingestFinished()).isEqualTo(1);
    }

    @Test
    void aTransactionMarkedRollbackOnlyCountsNothing() {
        transaction.executeWithoutResult(status -> {
            meters.afterCommit(() -> meters.ingestFinished(IngestOutcome.READY, null));
            status.setRollbackOnly();
        });

        assertThat(ingestFinished()).isZero();
    }

    @Test
    void aTransactionThatThrowsCountsNothing() {
        assertThatThrownBy(() -> transaction.executeWithoutResult(status -> {
            meters.afterCommit(() -> meters.ingestFinished(IngestOutcome.READY, null));
            throw new IllegalStateException("storage down");
        })).isInstanceOf(IllegalStateException.class);

        assertThat(ingestFinished()).isZero();
    }

    @Test
    void withoutATransactionTheActionRunsAtOnce() {
        meters.afterCommit(() -> meters.ingestFinished(IngestOutcome.FAILED, null));

        assertThat(ingestFinished()).isEqualTo(1);
    }

    @Test
    void aGaugeNameOutsideTheMedimgNamespaceIsRejected() {
        assertThatThrownBy(() -> meters.gauge("jvm.memory.used", Map.of(), () -> 1))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void aGaugeLabelOutsideTheAllowListIsRejected() {
        assertThatThrownBy(() -> meters.gauge(MedimgMeters.WORKERS_ALIVE, Map.of("worker_id", "w1"), () -> 1))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void aGaugeReadsItsSupplierEachTime() {
        double[] value = {1};
        meters.gauge(MedimgMeters.OUTBOX_PENDING, Map.of(), () -> value[0]);
        value[0] = 5;

        assertThat(registry.get("medimg.outbox.pending").gauge().value()).isEqualTo(5);
    }
}
