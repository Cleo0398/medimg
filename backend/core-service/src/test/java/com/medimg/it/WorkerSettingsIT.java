package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;

/** Pause and resume of the worker queues: who may, what is stored, mirrored to Redis and audited. */
class WorkerSettingsIT extends IntegrationTest {

    @Autowired
    JdbcTemplate jdbc;

    /** Other tests must never run against a paused queue, and the Redis keys follow the rows. */
    @AfterEach
    void resetQueues() {
        jdbc.update("update worker_queue_settings set paused = false, paused_at = null, paused_by = null,"
                + " threads = null, min_free_memory_bytes = null");
        redis.delete(List.of("control:ai", "control:ingest"));
    }

    private Response put(String queue, String token, boolean paused, long version) {
        return put(queue, token, paused, null, version);
    }

    private Response put(String queue, String token, boolean paused, Long minFreeMemoryBytes, long version) {
        return put(queue, token, paused, null, minFreeMemoryBytes, version);
    }

    private Response put(String queue, String token, boolean paused, Integer threads, Long minFreeMemoryBytes,
                         long version) {
        Map<String, Object> body = new java.util.HashMap<>();
        body.put("paused", paused);
        body.put("threads", threads);
        body.put("minFreeMemoryBytes", minFreeMemoryBytes);
        body.put("version", version);
        return call("PUT", "/admin/workers/settings/" + queue, token, body, Map.of());
    }

    private long version(String queue) {
        return get("/admin/workers/settings", login("admin")).body().get(queue).get("version").asLong();
    }

    @Test
    void onlyAdminsReadAndChangeTheSettings() {
        for (String role : List.of("doctor", "tech", "researcher")) {
            String token = login(role);
            assertThat(get("/admin/workers/settings", token).status()).isEqualTo(403);
            assertThat(put("ai", token, true, 0).status()).isEqualTo(403);
        }
        assertThat(get("/admin/workers/settings", null).status()).isEqualTo(401);
        assertThat(put("ai", null, true, 0).status()).isEqualTo(401);
        assertThat(get("/admin/workers/settings", login("admin")).status()).isEqualTo(200);
    }

    @Test
    void everySignedInRoleSeesOnlyTheTwoFlags() {
        for (String role : List.of("admin", "doctor", "tech", "researcher")) {
            Response state = get("/workers/state", login(role));
            assertThat(state.status()).isEqualTo(200);
            List<String> names = new ArrayList<>();
            state.body().propertyNames().forEach(names::add);
            assertThat(names).containsExactlyInAnyOrder("aiPaused", "ingestPaused");
        }
        assertThat(get("/workers/state", null).status()).isEqualTo(401);
    }

    @Test
    void pausingStoresWhoMirrorsToRedisAndAuditsOnce() {
        String admin = login("admin");
        long before = version("ai");
        long audits = auditCount();

        Response paused = put("ai", admin, true, before);

        assertThat(paused.status()).isEqualTo(200);
        assertThat(paused.body().get("paused").asBoolean()).isTrue();
        assertThat(paused.body().get("version").asLong()).isEqualTo(before + 1);
        assertThat(paused.body().get("pausedBy").get("fullName").asString()).isNotBlank();
        assertThat(get("/workers/state", login("doctor")).body().get("aiPaused").asBoolean()).isTrue();
        assertThat(get("/workers/state", login("doctor")).body().get("ingestPaused").asBoolean()).isFalse();
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(redis.opsForValue().get("control:ai"))
                .contains("\"paused\":true").contains("\"version\":" + (before + 1)));
        await().atMost(Duration.ofSeconds(5)).until(() -> auditCount() == audits + 1);
        String detail = jdbc.queryForObject("select detail::text from audit_log where action = 'WORKER_SETTINGS_CHANGED'"
                + " and resource_type = 'WORKER_QUEUE' and resource_id = 'AI' order by id desc limit 1", String.class);
        assertThat(detail).contains("\"paused\"").contains("\"from\": false").contains("\"to\": true");

        // the same request on the new version changes nothing and adds no audit row
        assertThat(put("ai", admin, true, before + 1).status()).isEqualTo(200);
        assertThat(version("ai")).isEqualTo(before + 1);
        await().pollDelay(Duration.ofSeconds(1)).atMost(Duration.ofSeconds(5)).until(() -> auditCount() == audits + 1);
    }

    @Test
    void aStaleVersionIsRefusedAndTheRowStaysAsItWas() {
        String admin = login("admin");
        long before = version("ai");

        Response stale = put("ai", admin, true, before + 5);

        assertThat(stale.status()).isEqualTo(409);
        assertThat(version("ai")).isEqualTo(before);
        assertThat(get("/workers/state", admin).body().get("aiPaused").asBoolean()).isFalse();
    }

    @Test
    void aNewerKeyInRedisIsNeverOverwrittenByAnOlderRow() {
        String admin = login("admin");
        String newer = "{\"paused\":false,\"threads\":null,\"minFreeMemoryBytes\":null,\"version\":999999}";
        redis.opsForValue().set("control:ai", newer);

        put("ai", admin, true, version("ai"));

        await().pollDelay(Duration.ofSeconds(1)).atMost(Duration.ofSeconds(5))
                .untilAsserted(() -> assertThat(redis.opsForValue().get("control:ai")).isEqualTo(newer));
    }

    @Test
    void resumingClearsThePauseAndAMissingKeyComesBack() {
        String admin = login("admin");
        put("ai", admin, true, version("ai"));

        Response resumed = put("ai", admin, false, version("ai"));

        assertThat(resumed.body().get("paused").asBoolean()).isFalse();
        assertThat(resumed.body().get("pausedBy").isNull()).isTrue();
        assertThat(resumed.body().get("resumedAt").isNull()).isFalse();

        redis.delete("control:ai");
        await().atMost(Duration.ofSeconds(5)).until(() -> redis.opsForValue().get("control:ai") != null);
        assertThat(redis.opsForValue().get("control:ai")).contains("\"paused\":false");
    }

    @Test
    void aPausedQueueStillAcceptsPredictionsButADisabledModelIsStillRefused() throws Exception {
        String admin = login("admin");
        String tech = login("tech");
        String[] study = uploadStudy(tech, createCase(tech));
        String id = UUID.randomUUID().toString();
        String code = "it-" + id.substring(0, 8);
        jdbc.update("""
                insert into ai_model (id, code, version, name, task, input_types, modality, labels, status)
                values (?::uuid, ?, '1.0', 'IT model', 'CLASSIFICATION_2D', 'IMAGE_2D', null, '["A","B"]', 'ACTIVE')
                """, id, code);
        try {
            put("ai", admin, true, version("ai"));

            Response queued = post("/predictions", tech,
                    Map.of("studyId", study[0], "seriesId", study[1], "modelCode", "cxr-multilabel"));
            assertThat(queued.status()).isEqualTo(202);
            assertThat(queued.body().get("status").asString()).isEqualTo("QUEUED");

            post("/admin/models/" + id + "/disable", admin, null);
            Response refused = post("/predictions", tech,
                    Map.of("studyId", study[0], "seriesId", study[1], "modelCode", code));
            assertThat(refused.status()).isEqualTo(422);
            assertThat(refused.body().get("type").asString()).isEqualTo("/problems/model-disabled");
        } finally {
            jdbc.update("update ai_model set status = 'RETIRED' where code = ?", code);
        }
    }

    @Test
    void ingestRefusesThreadsAndMemoryAndAnUnknownQueueIsNotFound() {
        String admin = login("admin");
        Response ingestThreads = call("PUT", "/admin/workers/settings/ingest", admin,
                Map.of("paused", true, "threads", 2, "version", version("ingest")), Map.of());
        assertThat(ingestThreads.status()).isEqualTo(422);
        Response ingestMemory = call("PUT", "/admin/workers/settings/ingest", admin,
                Map.of("paused", true, "minFreeMemoryBytes", 1073741824L, "version", version("ingest")), Map.of());
        assertThat(ingestMemory.status()).isEqualTo(422);
        assertThat(put("other", admin, true, 0).status()).isEqualTo(404);
        assertThat(get("/workers/state", admin).body().get("aiPaused").asBoolean()).isFalse();
    }

    @Test
    void theMemoryGuardIsBoundedInBytesWithAFieldError() {
        String admin = login("admin");
        long before = version("ai");

        for (long outside : new long[] {536_870_911L, 68_719_476_737L}) {
            Response bad = put("ai", admin, false, outside, before);
            assertThat(bad.status()).isEqualTo(400);
            assertThat(bad.body().toString()).contains("minFreeMemoryBytes");
        }
        assertThat(version("ai")).isEqualTo(before);

        assertThat(put("ai", admin, false, 536_870_912L, before).status()).isEqualTo(200);
        assertThat(put("ai", admin, false, 68_719_476_736L, before + 1).status()).isEqualTo(200);
    }

    @Test
    void theMemoryGuardIsStoredMirroredToRedisAndAuditedWithOnlyItsField() {
        String admin = login("admin");
        long before = version("ai");
        long audits = auditCount();

        Response saved = put("ai", admin, false, 6_442_450_944L, before);

        assertThat(saved.status()).isEqualTo(200);
        assertThat(saved.body().get("minFreeMemoryBytes").asLong()).isEqualTo(6_442_450_944L);
        assertThat(saved.body().get("version").asLong()).isEqualTo(before + 1);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(redis.opsForValue().get("control:ai"))
                .contains("\"minFreeMemoryBytes\":6442450944").contains("\"version\":" + (before + 1)));
        await().atMost(Duration.ofSeconds(5)).until(() -> auditCount() == audits + 1);
        String detail = jdbc.queryForObject("select detail::text from audit_log where action = 'WORKER_SETTINGS_CHANGED'"
                + " and resource_type = 'WORKER_QUEUE' and resource_id = 'AI' order by id desc limit 1", String.class);
        assertThat(detail).contains("minFreeMemoryBytes").contains("6442450944").doesNotContain("\"paused\"");

        // no-op save, then a stale version
        assertThat(put("ai", admin, false, 6_442_450_944L, before + 1).status()).isEqualTo(200);
        assertThat(version("ai")).isEqualTo(before + 1);
        assertThat(put("ai", admin, false, 1_073_741_824L, before).status()).isEqualTo(409);
        await().pollDelay(Duration.ofSeconds(1)).atMost(Duration.ofSeconds(5)).until(() -> auditCount() == audits + 1);

        // a non-admin may not
        assertThat(put("ai", login("doctor"), false, 1_073_741_824L, before + 1).status()).isEqualTo(403);
    }

    @Test
    void threadsAreBoundedWithAFieldErrorStoredMirroredAndAuditedFromTo() {
        String admin = login("admin");
        long before = version("ai");
        long audits = auditCount();

        for (int outside : new int[] {0, 65}) {
            Response bad = put("ai", admin, false, outside, null, before);
            assertThat(bad.status()).isEqualTo(400);
            assertThat(bad.body().toString()).contains("threads");
        }
        assertThat(version("ai")).isEqualTo(before);

        assertThat(put("ai", admin, false, 1, null, before).status()).isEqualTo(200);
        Response saved = put("ai", admin, false, 64, null, before + 1);
        assertThat(saved.status()).isEqualTo(200);
        assertThat(saved.body().get("threads").asInt()).isEqualTo(64);
        assertThat(saved.body().get("version").asLong()).isEqualTo(before + 2);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(redis.opsForValue().get("control:ai"))
                .contains("\"threads\":64").contains("\"version\":" + (before + 2)));
        await().atMost(Duration.ofSeconds(5)).until(() -> auditCount() == audits + 2);
        String detail = jdbc.queryForObject("select detail::text from audit_log where action = 'WORKER_SETTINGS_CHANGED'"
                + " and resource_type = 'WORKER_QUEUE' and resource_id = 'AI' order by id desc limit 1", String.class);
        assertThat(detail).contains("threads").contains("\"from\": 1").contains("\"to\": 64")
                .doesNotContain("\"paused\"");

        // clearing is a change back to all cores
        Response cleared = put("ai", admin, false, null, null, before + 2);
        assertThat(cleared.status()).isEqualTo(200);
        assertThat(cleared.body().get("threads").isNull()).isTrue();
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(redis.opsForValue().get("control:ai"))
                .contains("\"threads\":null"));

        // no-op save, stale version, non-admin
        long audited = auditCount();
        assertThat(put("ai", admin, false, null, null, before + 3).status()).isEqualTo(200);
        assertThat(version("ai")).isEqualTo(before + 3);
        assertThat(put("ai", admin, false, 2, null, before).status()).isEqualTo(409);
        assertThat(put("ai", login("doctor"), false, 2, null, before + 3).status()).isEqualTo(403);
        await().pollDelay(Duration.ofSeconds(1)).atMost(Duration.ofSeconds(5)).until(() -> auditCount() == audited);
    }

    private long auditCount() {
        Long n = jdbc.queryForObject("select count(*) from audit_log where action = 'WORKER_SETTINGS_CHANGED'"
                + " and resource_id = 'AI'", Long.class);
        return n == null ? 0 : n;
    }
}
