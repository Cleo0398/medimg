package com.medimg.operations.application;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import org.junit.jupiter.api.Test;

import com.medimg.operations.application.QueuePort.ModelQueue;
import com.medimg.operations.application.ResourcesDtos.QueueDto;
import com.medimg.operations.application.ResourcesDtos.WorkerDto;
import com.medimg.operations.application.StreamStatsPort.GroupStats;
import com.medimg.operations.application.StreamStatsPort.StreamStats;
import com.medimg.shared.metrics.MedimgMeters;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

class OperationsGaugesTest {

    private static final Instant START = Instant.parse("2026-12-01T10:00:00Z");

    private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
    private final MutableClock clock = new MutableClock(START);
    private final FakeQueues queues = new FakeQueues();
    private final FakeWorkers workers = new FakeWorkers();
    private final FakeStreams streams = new FakeStreams();
    private final OperationsGauges gauges = new OperationsGauges(queues, workers, streams,
            new MedimgMeters(registry), clock, Duration.ofSeconds(10));

    @Test
    void everyModelHasASeriesWithZerosIncluded() {
        queues.models = List.of(new ModelQueue("cxr", "1", 2, 1), new ModelQueue("ct", "2", 0, 0));
        gauges.readAtStart();

        assertThat(gauge("medimg.ai.jobs", "model", "cxr", "model_version", "1", "state", "queued")).isEqualTo(2);
        assertThat(gauge("medimg.ai.jobs", "model", "cxr", "model_version", "1", "state", "running")).isEqualTo(1);
        assertThat(gauge("medimg.ai.jobs", "model", "ct", "model_version", "2", "state", "queued")).isZero();
    }

    @Test
    void ingestAndOutboxAndPausedFollowTheReading() {
        queues.ingest = new QueueDto(3, 1, null);
        queues.outbox = 7;
        queues.paused = Set.of("ingest");

        assertThat(gauge("medimg.ingest.jobs", "state", "waiting")).isEqualTo(3);
        assertThat(gauge("medimg.ingest.jobs", "state", "processing")).isEqualTo(1);
        assertThat(gauge("medimg.outbox.pending")).isEqualTo(7);
        assertThat(gauge("medimg.workers.paused", "queue", "ingest")).isEqualTo(1);
        assertThat(gauge("medimg.workers.paused", "queue", "ai")).isZero();
    }

    @Test
    void theStreamsAreTheFiveAndTheTwoDeadLetterOnes() {
        streams.stats.add(new StreamStats("ai.jobs.cpu", 4, List.of()));

        assertThat(gauge("medimg.stream.length", "stream", "ai.jobs.cpu")).isEqualTo(4);
        assertThat(gauge("medimg.stream.length", "stream", "ai.results.dlq")).isZero();
        assertThat(registry.find("medimg.stream.length").gauges()).hasSize(7);
    }

    @Test
    void aGroupHasUndeliveredAndPendingAndANilLagIsNaN() {
        streams.stats.add(new StreamStats("ai.jobs.cpu", 5, List.of(new GroupStats("ai-workers", 3L, 2))));
        streams.stats.add(new StreamStats("ai.results", 5, List.of(new GroupStats("core", null, 0))));
        gauges.readAtStart();

        assertThat(gauge("medimg.stream.backlog", "stream", "ai.jobs.cpu", "group", "ai-workers", "state",
                "undelivered")).isEqualTo(3);
        assertThat(gauge("medimg.stream.backlog", "stream", "ai.jobs.cpu", "group", "ai-workers", "state", "pending"))
                .isEqualTo(2);
        assertThat(gauge("medimg.stream.backlog", "stream", "ai.results", "group", "core", "state", "undelivered"))
                .isNaN();
    }

    @Test
    void aMissingStreamHasLengthZeroAndNoBacklogSeries() {
        gauges.readAtStart();

        assertThat(gauge("medimg.stream.length", "stream", "imaging.jobs")).isZero();
        assertThat(registry.find("medimg.stream.backlog").gauges()).isEmpty();
    }

    @Test
    void aGroupNobodyExpectsGetsNoSeries() {
        streams.stats.add(new StreamStats("ai.jobs.cpu", 1, List.of(new GroupStats("some-other-group", 1L, 1))));
        gauges.readAtStart();

        assertThat(registry.find("medimg.stream.backlog").gauges()).isEmpty();
    }

    @Test
    void workersAreCountedByKind() {
        workers.alive = List.of(worker("ai", "cpu"), worker("ai", "cpu"), worker("ai", "gpu"), worker("ingest", null),
                worker("ai", "tpu"), worker("other", null));

        assertThat(gauge("medimg.workers.alive", "kind", "cpu")).isEqualTo(2);
        assertThat(gauge("medimg.workers.alive", "kind", "gpu")).isEqualTo(1);
        assertThat(gauge("medimg.workers.alive", "kind", "ingest")).isEqualTo(1);
        assertThat(gauge("medimg.workers.alive", "kind", "other")).isEqualTo(2);
    }

    @Test
    void oneReadingServesEveryGaugeWithinTheRefreshInterval() {
        gauge("medimg.outbox.pending");
        gauge("medimg.workers.alive", "kind", "cpu");
        gauge("medimg.stream.length", "stream", "ai.jobs.cpu");
        clock.advance(Duration.ofSeconds(9));
        gauge("medimg.outbox.pending");

        assertThat(queues.outboxReads).isEqualTo(1);
        assertThat(workers.reads).isEqualTo(1);
        assertThat(streams.reads).isEqualTo(1);

        clock.advance(Duration.ofSeconds(2));
        queues.outbox = 9;

        assertThat(gauge("medimg.outbox.pending")).isEqualTo(9);
        assertThat(queues.outboxReads).isEqualTo(2);
    }

    @Test
    void aFailedReadReportsNaNAndTheNextIntervalReadsAgain() {
        queues.failing = true;

        assertThat(gauge("medimg.outbox.pending")).isNaN();
        assertThat(gauge("medimg.ingest.jobs", "state", "waiting")).isNaN();
        assertThat(queues.ingestReads).isEqualTo(1); // within the interval, no second attempt

        queues.failing = false;
        queues.outbox = 4;
        clock.advance(Duration.ofSeconds(11));

        assertThat(gauge("medimg.outbox.pending")).isEqualTo(4);
    }

    @Test
    void aRedisFailureLeavesTheDatabaseGaugesAlone() {
        queues.outbox = 7;
        queues.ingest = new QueueDto(3, 1, null);
        queues.models = List.of(new ModelQueue("cxr", "1", 2, 1));
        gauges.readAtStart();
        streams.failing = true;
        workers.failing = true;
        clock.advance(Duration.ofSeconds(11));

        assertThat(gauge("medimg.outbox.pending")).isEqualTo(7);
        assertThat(gauge("medimg.ingest.jobs", "state", "waiting")).isEqualTo(3);
        assertThat(gauge("medimg.ai.jobs", "model", "cxr", "model_version", "1", "state", "queued")).isEqualTo(2);
        assertThat(gauge("medimg.workers.paused", "queue", "ai")).isZero();
        assertThat(gauge("medimg.stream.length", "stream", "ai.jobs.cpu")).isNaN();
        assertThat(gauge("medimg.workers.alive", "kind", "cpu")).isNaN();
    }

    @Test
    void aDatabaseFailureLeavesTheRedisGaugesAlone() {
        streams.stats.add(new StreamStats("ai.jobs.cpu", 4, List.of()));
        workers.alive = List.of(worker("ai", "cpu"));
        queues.failing = true;

        assertThat(gauge("medimg.stream.length", "stream", "ai.jobs.cpu")).isEqualTo(4);
        assertThat(gauge("medimg.workers.alive", "kind", "cpu")).isEqualTo(1);
        assertThat(gauge("medimg.outbox.pending")).isNaN();
    }

    @Test
    void eachSourceIsReadAgainAfterItsOwnFailure() {
        streams.failing = true;
        assertThat(gauge("medimg.stream.length", "stream", "ai.jobs.cpu")).isNaN();

        streams.failing = false;
        streams.stats.add(new StreamStats("ai.jobs.cpu", 9, List.of()));
        clock.advance(Duration.ofSeconds(11));

        assertThat(gauge("medimg.stream.length", "stream", "ai.jobs.cpu")).isEqualTo(9);
    }

    private double gauge(String name, String... tags) {
        return registry.get(name).tags(tags).gauge().value();
    }

    private static WorkerDto worker(String role, String kind) {
        return new WorkerDto("w", role, kind, null, "idle", null, null, null, null, null, null, List.of(), null, null);
    }

    private static final class MutableClock extends Clock {
        private Instant now;

        MutableClock(Instant now) {
            this.now = now;
        }

        void advance(Duration by) {
            now = now.plus(by);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }
    }

    private static final class FakeQueues implements QueuePort {
        List<ModelQueue> models = List.of();
        QueueDto ingest = new QueueDto(0, 0, null);
        long outbox;
        Set<String> paused = Set.of();
        boolean failing;
        int ingestReads;
        int outboxReads;

        @Override
        public QueueDto aiJobs() {
            return new QueueDto(0, 0, null);
        }

        @Override
        public QueueDto ingestJobs() {
            ingestReads++;
            if (failing) {
                throw new IllegalStateException("database down");
            }
            return ingest;
        }

        @Override
        public List<ModelQueue> aiJobsByModel() {
            return models;
        }

        @Override
        public long outboxPending() {
            outboxReads++;
            return outbox;
        }

        @Override
        public Set<String> pausedQueues() {
            return paused;
        }
    }

    private static final class FakeWorkers implements WorkerStatusPort {
        List<WorkerDto> alive = List.of();
        int reads;
        boolean failing;

        @Override
        public List<WorkerDto> aliveWorkers() {
            reads++;
            if (failing) {
                throw new IllegalStateException("redis down");
            }
            return alive;
        }
    }

    private static final class FakeStreams implements StreamStatsPort {
        final List<StreamStats> stats = new ArrayList<>();
        int reads;
        boolean failing;

        @Override
        public List<StreamStats> read(List<String> names) {
            reads++;
            if (failing) {
                throw new IllegalStateException("redis down");
            }
            return stats;
        }
    }
}
