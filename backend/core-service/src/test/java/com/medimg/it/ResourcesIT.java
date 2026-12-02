package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;

import tools.jackson.databind.JsonNode;

class ResourcesIT extends IntegrationTest {

    private static final String AI_KEY = "ai:worker:cpu:it-resources-ai";
    private static final String INGEST_KEY = "imaging:worker:it-resources-ingest";

    @Autowired
    JdbcTemplate jdbc;

    @AfterEach
    void removeHeartbeats() {
        redis.delete(AI_KEY);
        redis.delete(INGEST_KEY);
    }

    @Test
    void onlyAdminsSeeTheResources() {
        assertThat(get("/admin/resources", login("doctor")).status()).isEqualTo(403);
        assertThat(get("/admin/resources", login("researcher")).status()).isEqualTo(403);
        assertThat(get("/admin/resources", null).status()).isEqualTo(401);
        assertThat(get("/admin/resources", login("admin")).status()).isEqualTo(200);
    }

    @Test
    void workersAreShownAsTheyReportThemselves() {
        redis.opsForValue().set(AI_KEY, """
                {"workerId":"it-resources-ai","role":"ai","kind":"cpu","stream":"ai.jobs.cpu","state":"busy",
                 "job":{"id":"job-1","startedAt":"2026-12-01T10:00:00+00:00","progress":70,"modelCode":"ct-totalseg"},
                 "cpu":{"usedCores":2.9,"limitCores":3.0},
                 "memory":{"usedBytes":5000000000,"limitBytes":6442450944,"peakBytes":5100000000},
                 "threads":3,"startedAt":"2026-12-01T09:00:00+00:00","reportedAt":"2026-12-01T10:00:05+00:00"}
                """, Duration.ofSeconds(30));
        redis.opsForValue().set(INGEST_KEY, "1", Duration.ofSeconds(30)); // an older worker: alive, no figures

        JsonNode body = get("/admin/resources", login("admin")).body();

        JsonNode ai = worker(body, "it-resources-ai");
        assertThat(ai.get("role").asString()).isEqualTo("ai");
        assertThat(ai.get("state").asString()).isEqualTo("busy");
        assertThat(ai.get("job").get("modelCode").asString()).isEqualTo("ct-totalseg");
        assertThat(ai.get("job").get("progress").asInt()).isEqualTo(70);
        assertThat(ai.get("cpu").get("limitCores").asDouble()).isEqualTo(3.0);
        assertThat(ai.get("memory").get("limitBytes").asLong()).isEqualTo(6_442_450_944L);

        JsonNode ingest = worker(body, "it-resources-ingest");
        assertThat(ingest.get("role").asString()).isEqualTo("ingest");
        assertThat(ingest.get("state").asString()).isEqualTo("unknown");
        assertThat(ingest.get("cpu").get("usedCores").isNull()).isTrue();
        assertThat(ingest.get("heldJobs").size()).isZero();
        assertThat(ingest.get("machineMemory").isNull()).isTrue();
        assertThat(ai.get("heldJobs").size()).isZero();

        // AI workers are listed before ingest workers
        int aiIndex = index(body, "it-resources-ai");
        int ingestIndex = index(body, "it-resources-ingest");
        assertThat(aiIndex).isLessThan(ingestIndex);
    }

    @Test
    void heldJobsAndMachineMemoryPassThrough() {
        redis.opsForValue().set(AI_KEY, """
                {"workerId":"it-resources-ai","role":"ai","kind":"cpu","state":"waitingForMemory",
                 "control":{"version":4,"minFreeMemoryBytes":6442450944},
                 "heldJobs":[{"id":"job-9","modelCode":"ct-totalseg","heldSince":"2026-12-02T10:00:00+00:00"}],
                 "machineMemory":{"availableBytes":2147483648,"totalBytes":16777216000}}
                """, Duration.ofSeconds(30));

        JsonNode ai = worker(get("/admin/resources", login("admin")).body(), "it-resources-ai");

        assertThat(ai.get("state").asString()).isEqualTo("waitingForMemory");
        assertThat(ai.get("minFreeMemoryBytes").asLong()).isEqualTo(6_442_450_944L);
        assertThat(ai.get("heldJobs").get(0).get("id").asString()).isEqualTo("job-9");
        assertThat(ai.get("heldJobs").get(0).get("modelCode").asString()).isEqualTo("ct-totalseg");
        assertThat(ai.get("machineMemory").get("availableBytes").asLong()).isEqualTo(2_147_483_648L);
        assertThat(ai.get("machineMemory").get("totalBytes").asLong()).isEqualTo(16_777_216_000L);
    }

    @Test
    void waitingAndRunningJobsAreCountedFromTheDatabase() {
        String admin = login("admin");
        JsonNode before = get("/admin/resources", admin).body().get("aiJobs");

        Instant queuedAt = Instant.now().minus(1, ChronoUnit.MINUTES).truncatedTo(ChronoUnit.SECONDS);
        String[] series = seriesOfANewCase();
        String waiting = job(series, "QUEUED", queuedAt);
        String running = job(series, "RUNNING", queuedAt.plusSeconds(10));
        try {
            JsonNode after = get("/admin/resources", admin).body().get("aiJobs");
            assertThat(after.get("waiting").asLong()).isEqualTo(before.get("waiting").asLong() + 1);
            assertThat(after.get("running").asLong()).isEqualTo(before.get("running").asLong() + 1);
            assertThat(Instant.parse(after.get("oldestWaitingSince").asString())).isBeforeOrEqualTo(queuedAt);
        } finally {
            jdbc.update("update prediction_job set status = 'CANCELLED', finished_at = now() where id in (?::uuid, ?::uuid)",
                    waiting, running);
        }
    }

    private String[] seriesOfANewCase() {
        String patient = UUID.randomUUID().toString();
        String study = UUID.randomUUID().toString();
        String series = UUID.randomUUID().toString();
        jdbc.update("insert into patient (id, code) values (?::uuid, ?)", patient, "RES-" + patient.substring(0, 8));
        jdbc.update("insert into study (id, patient_id, input_type) values (?::uuid, ?::uuid, 'IMAGE_2D')", study, patient);
        jdbc.update("insert into series (id, study_id) values (?::uuid, ?::uuid)", series, study);
        return new String[] {study, series};
    }

    private String job(String[] series, String status, Instant queuedAt) {
        String id = UUID.randomUUID().toString();
        jdbc.update("""
                insert into prediction_job (id, study_id, series_id, model_id, status, queued_at, started_at)
                values (?::uuid, ?::uuid, ?::uuid, (select id from ai_model where code = 'cxr-multilabel'), ?,
                        ?::timestamptz, case when ? = 'RUNNING' then now() end)
                """, id, series[0], series[1], status, queuedAt.toString(), status);
        return id;
    }

    private static JsonNode worker(JsonNode body, String workerId) {
        for (JsonNode w : body.get("workers")) {
            if (workerId.equals(w.get("workerId").asString())) {
                return w;
            }
        }
        throw new AssertionError("no worker " + workerId + " in " + body);
    }

    private static int index(JsonNode body, String workerId) {
        int i = 0;
        for (JsonNode w : body.get("workers")) {
            if (workerId.equals(w.get("workerId").asString())) {
                return i;
            }
            i++;
        }
        return -1;
    }
}
