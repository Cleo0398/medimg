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
        jdbc.update("update worker_queue_settings set paused = false, paused_at = null, paused_by = null");
        redis.delete(List.of("control:ai", "control:ingest"));
    }

    private Response put(String queue, String token, boolean paused, long version) {
        Map<String, Object> body = new java.util.HashMap<>();
        body.put("paused", paused);
        body.put("threads", null);
        body.put("minFreeMemoryBytes", null);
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
    void threadsAndMemoryAreRefusedAndAnUnknownQueueIsNotFound() {
        String admin = login("admin");
        Response threads = call("PUT", "/admin/workers/settings/ai", admin,
                Map.of("paused", true, "threads", 2, "version", version("ai")), Map.of());
        assertThat(threads.status()).isEqualTo(422);
        Response ingestMemory = call("PUT", "/admin/workers/settings/ingest", admin,
                Map.of("paused", true, "minFreeMemoryBytes", 1073741824L, "version", version("ingest")), Map.of());
        assertThat(ingestMemory.status()).isEqualTo(422);
        assertThat(put("other", admin, true, 0).status()).isEqualTo(404);
        assertThat(get("/workers/state", admin).body().get("aiPaused").asBoolean()).isFalse();
    }

    private long auditCount() {
        Long n = jdbc.queryForObject("select count(*) from audit_log where action = 'WORKER_SETTINGS_CHANGED'"
                + " and resource_id = 'AI'", Long.class);
        return n == null ? 0 : n;
    }
}
