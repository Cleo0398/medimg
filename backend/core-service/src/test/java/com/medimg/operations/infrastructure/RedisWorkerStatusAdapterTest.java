package com.medimg.operations.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

import java.time.Instant;

import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;

import com.medimg.operations.application.ResourcesDtos.WorkerDto;

import tools.jackson.databind.json.JsonMapper;

class RedisWorkerStatusAdapterTest {

    private final RedisWorkerStatusAdapter adapter =
            new RedisWorkerStatusAdapter(mock(StringRedisTemplate.class), JsonMapper.builder().build());

    @Test
    void readsTheStatusABusyAiWorkerReports() {
        WorkerDto w = adapter.parse("ai:worker:cpu:abc123", """
                {"workerId":"abc123","role":"ai","kind":"cpu","stream":"ai.jobs.cpu","state":"busy",
                 "job":{"id":"j1","startedAt":"2026-12-01T10:00:00+00:00","progress":40,"modelCode":"ct-totalseg"},
                 "cpu":{"usedCores":2.75,"limitCores":3.0},
                 "memory":{"usedBytes":4294967296,"limitBytes":6442450944,"peakBytes":5368709120},
                 "threads":3,"startedAt":"2026-12-01T09:00:00+00:00","reportedAt":"2026-12-01T10:00:05+00:00"}
                """);

        assertThat(w.workerId()).isEqualTo("abc123");
        assertThat(w.state()).isEqualTo("busy");
        assertThat(w.job().id()).isEqualTo("j1");
        assertThat(w.job().modelCode()).isEqualTo("ct-totalseg");
        assertThat(w.job().progress()).isEqualTo(40);
        assertThat(w.job().startedAt()).isEqualTo(Instant.parse("2026-12-01T10:00:00Z"));
        assertThat(w.cpu().usedCores()).isEqualTo(2.75);
        assertThat(w.cpu().limitCores()).isEqualTo(3.0);
        assertThat(w.memory().limitBytes()).isEqualTo(6_442_450_944L);
        assertThat(w.memory().peakBytes()).isEqualTo(5_368_709_120L);
        assertThat(w.threads()).isEqualTo(3);
        assertThat(w.reportedAt()).isEqualTo(Instant.parse("2026-12-01T10:00:05Z"));
    }

    @Test
    void readsTheMemoryGuardFieldsOfAnAiWorker() {
        WorkerDto w = adapter.parse("ai:worker:cpu:abc123", """
                {"workerId":"abc123","role":"ai","kind":"cpu","state":"waitingForMemory",
                 "control":{"version":4,"minFreeMemoryBytes":6442450944},
                 "heldJobs":[{"id":"j1","modelCode":"ct-totalseg","heldSince":"2026-12-02T10:00:00+00:00"},
                             {"id":"j2","modelCode":"ct-totalseg","heldSince":"2026-12-02T10:01:00+00:00"}],
                 "machineMemory":{"availableBytes":2147483648,"totalBytes":16777216000}}
                """);

        assertThat(w.state()).isEqualTo("waitingForMemory");
        assertThat(w.minFreeMemoryBytes()).isEqualTo(6_442_450_944L);
        assertThat(w.heldJobs()).hasSize(2);
        assertThat(w.heldJobs().getFirst().id()).isEqualTo("j1");
        assertThat(w.heldJobs().getFirst().modelCode()).isEqualTo("ct-totalseg");
        assertThat(w.heldJobs().getFirst().heldSince()).isEqualTo(Instant.parse("2026-12-02T10:00:00Z"));
        assertThat(w.machineMemory().availableBytes()).isEqualTo(2_147_483_648L);
        assertThat(w.machineMemory().totalBytes()).isEqualTo(16_777_216_000L);
    }

    @Test
    void anOlderStatusWithoutTheMemoryGuardFieldsGivesNoHeldJobsAndNulls() {
        WorkerDto w = adapter.parse("ai:worker:cpu:abc123", """
                {"workerId":"abc123","role":"ai","kind":"cpu","state":"idle","job":null}
                """);

        assertThat(w.heldJobs()).isEmpty();
        assertThat(w.minFreeMemoryBytes()).isNull();
        assertThat(w.machineMemory()).isNull();
        assertThat(adapter.parse("ai:worker:cpu:x", "1").heldJobs()).isEmpty();
    }

    @Test
    void aWorkerThatCannotReadItsMemoryReportsNullAndTheGuardMayBeOff() {
        WorkerDto w = adapter.parse("imaging:worker:i1", """
                {"workerId":"i1","role":"ingest","state":"idle","control":{"version":1,"minFreeMemoryBytes":null},
                 "heldJobs":[],"machineMemory":null}
                """);

        assertThat(w.heldJobs()).isEmpty();
        assertThat(w.minFreeMemoryBytes()).isNull();
        assertThat(w.machineMemory()).isNull();
    }

    @Test
    void unknownFiguresStayNull() {
        WorkerDto w = adapter.parse("imaging:worker:i1", """
                {"workerId":"i1","role":"ingest","kind":null,"state":"idle","job":null,
                 "cpu":{"usedCores":null,"limitCores":null},
                 "memory":{"usedBytes":null,"limitBytes":null,"peakBytes":null},"threads":null}
                """);

        assertThat(w.role()).isEqualTo("ingest");
        assertThat(w.kind()).isNull();
        assertThat(w.job()).isNull();
        assertThat(w.cpu().usedCores()).isNull();
        assertThat(w.memory().usedBytes()).isNull();
        assertThat(w.threads()).isNull();
    }

    @Test
    void anOlderWorkerThatOnlyBeatsIsAliveWithUnknownState() {
        WorkerDto ai = adapter.parse("ai:worker:gpu:g1", "1");
        assertThat(ai.workerId()).isEqualTo("g1");
        assertThat(ai.role()).isEqualTo("ai");
        assertThat(ai.kind()).isEqualTo("gpu");
        assertThat(ai.state()).isEqualTo("unknown");
        assertThat(ai.cpu().limitCores()).isNull();

        WorkerDto ingest = adapter.parse("imaging:worker:i9", "not json {");
        assertThat(ingest.role()).isEqualTo("ingest");
        assertThat(ingest.kind()).isNull();
        assertThat(ingest.state()).isEqualTo("unknown");
    }

    @Test
    void badTimestampsAreDroppedNotFatal() {
        WorkerDto w = adapter.parse("ai:worker:cpu:x", """
                {"state":"idle","startedAt":"yesterday","reportedAt":42}
                """);
        assertThat(w.workerId()).isEqualTo("x");
        assertThat(w.startedAt()).isNull();
        assertThat(w.reportedAt()).isNull();
    }
}
