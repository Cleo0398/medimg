package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.function.Predicate;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.connection.stream.Consumer;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.ReadOffset;
import org.springframework.data.redis.connection.stream.RecordId;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;
import com.medimg.support.MetricsScrape;
import com.medimg.support.StatementCounter;

import tools.jackson.databind.JsonNode;

/** The queue, stream and worker gauges show what the database and Redis hold. */
class OperationsMetricsIT extends IntegrationTest {

    private static final String STREAM = "ai.results.dlq";
    private static final String CPU_KEY = "ai:worker:cpu:it-metrics-cpu";
    private static final String GPU_KEY = "ai:worker:gpu:it-metrics-gpu";
    private static final String INGEST_KEY = "imaging:worker:it-metrics-ingest";

    @Autowired
    JdbcTemplate jdbc;

    @AfterEach
    void clean() {
        redis.delete(CPU_KEY);
        redis.delete(GPU_KEY);
        redis.delete(INGEST_KEY);
        redis.delete(STREAM);
        jdbc.update("update worker_queue_settings set paused = false, paused_at = null where queue = 'INGEST'");
    }

    @Test
    void queueGaugesMatchTheResourcesPage() throws Exception {
        String tech = login("tech");
        String doctor = login("doctor");
        String[] study = uploadStudy(doctor, createCase(doctor));
        post("/predictions", doctor, Map.of("studyId", study[0], "seriesId", study[1], "modelCode", "cxr-multilabel"));
        startVolumeUpload(tech, createCase(tech), "ct.nii.gz", com.medimg.support.TestFiles.gzip(
                com.medimg.support.TestFiles.nifti1()), "application/gzip");

        String admin = login("admin");
        // both sides are read together, again and again, until the queues stand still long enough to agree
        Reading reading = await().atMost(Duration.ofSeconds(15)).pollInterval(Duration.ofMillis(300))
                .until(() -> new Reading(get("/admin/resources", admin).body(), scrape()),
                        r -> agree(r.resources(), r.scrape()));
        MetricsScrape scrape = reading.scrape();
        assertThat(scrape.value("medimg_ai_jobs", "model", "cxr-multilabel", "model_version", "0.1.0-xrv", "state",
                "queued")).isPresent();
    }

    @Test
    void streamLengthAndBacklogFollowAddReadAndAcknowledge() {
        String stream = "imaging.jobs";
        String group = "ingest-workers";
        try {
            redis.opsForStream().destroyGroup(stream, group);
        } catch (RuntimeException e) {
            // there was no such group
        }
        redis.opsForStream().createGroup(stream, ReadOffset.latest(), group);
        // A group that has never read has no count of the entries it read, and Redis reports its lag as unknown once
        // an entry arrives. Reading the primer gives the group its count, and moves its last delivered id past every
        // entry that other tests deleted.
        redis.opsForStream().add(stream, Map.of("primer", UUID.randomUUID().toString()));
        var primed = redis.opsForStream().read(Consumer.from(group, "it-metrics-reader"),
                StreamReadOptions.empty().count(1000), StreamOffset.create(stream, ReadOffset.lastConsumed()));
        if (primed != null && !primed.isEmpty()) {
            redis.opsForStream().acknowledge(stream, group,
                    primed.stream().map(MapRecord::getId).toArray(RecordId[]::new));
        }
        // an earlier test may have changed the stream within the last refresh interval, and its readings stay cached
        // for that long: the baseline is a reading that agrees with Redis and has a known backlog
        MetricsScrape before = awaitScrape(s -> s.valueOrZero("medimg_stream_length", "stream", stream)
                == redis.opsForStream().size(stream)
                && s.value("medimg_stream_backlog", "stream", stream, "group", group, "state", "undelivered")
                        .map(v -> !v.isNaN()).orElse(false)
                && s.value("medimg_stream_backlog", "stream", stream, "group", group, "state", "pending")
                        .isPresent());
        double length = before.valueOrZero("medimg_stream_length", "stream", stream);
        double undelivered = before.valueOrZero("medimg_stream_backlog", "stream", stream, "group", group, "state",
                "undelivered");
        double pending = before.valueOrZero("medimg_stream_backlog", "stream", stream, "group", group, "state",
                "pending");

        RecordId id = redis.opsForStream().add(stream, Map.of("probe", UUID.randomUUID().toString()));
        // other tests may publish to the stream meanwhile; every new entry is undelivered, so the two move together
        MetricsScrape added = awaitScrape(s -> s.valueOrZero("medimg_stream_length", "stream", stream) > length);
        assertThat(added.valueOrZero("medimg_stream_backlog", "stream", stream, "group", group, "state",
                "undelivered") - undelivered)
                .isEqualTo(added.valueOrZero("medimg_stream_length", "stream", stream) - length);

        redis.opsForStream().read(Consumer.from(group, "it-metrics-reader"), StreamReadOptions.empty().count(1000),
                StreamOffset.create(stream, ReadOffset.lastConsumed()));
        MetricsScrape read = awaitScrape(s -> s.valueOrZero("medimg_stream_backlog", "stream", stream, "group",
                group, "state", "pending") > pending);
        // the read took everything that was there, so only entries added since can still be undelivered
        assertThat(read.valueOrZero("medimg_stream_backlog", "stream", stream, "group", group, "state",
                "undelivered")).isLessThanOrEqualTo(read.valueOrZero("medimg_stream_length", "stream", stream)
                        - added.valueOrZero("medimg_stream_length", "stream", stream));
        double pendingAfterRead = read.valueOrZero("medimg_stream_backlog", "stream", stream, "group", group,
                "state", "pending");

        redis.opsForStream().acknowledge(stream, group, id);
        MetricsScrape acknowledged = awaitScrape(s -> s.valueOrZero("medimg_stream_backlog", "stream", stream,
                "group", group, "state", "pending") < pendingAfterRead);
        assertThat(acknowledged.valueOrZero("medimg_stream_backlog", "stream", stream, "group", group, "state",
                "pending")).isEqualTo(pendingAfterRead - 1);
    }

    @Test
    void anUnknownLagMakesOnlyTheBacklogNaN() {
        String stream = "imaging.jobs";
        String group = "ingest-workers";
        RecordId first = redis.opsForStream().add(stream, Map.of("probe", UUID.randomUUID().toString()));
        RecordId middle = redis.opsForStream().add(stream, Map.of("probe", UUID.randomUUID().toString()));
        RecordId last = redis.opsForStream().add(stream, Map.of("probe", UUID.randomUUID().toString()));
        try {
            // a group created at an id in the middle of the stream has no known lag
            try {
                redis.opsForStream().destroyGroup(stream, group);
            } catch (RuntimeException e) {
                // there was no such group
            }
            redis.opsForStream().createGroup(stream, ReadOffset.from(middle.getValue()), group);

            MetricsScrape scrape = awaitScrape(s -> s.value("medimg_stream_backlog", "stream", stream, "group", group,
                    "state", "undelivered").map(v -> v.isNaN()).orElse(false));

            assertThat(scrape.valueOrZero("medimg_stream_length", "stream", stream)).isGreaterThanOrEqualTo(3);
            assertThat(scrape.value("medimg_stream_length", "stream", stream).orElseThrow()).isNotNaN();
            assertThat(scrape.value("medimg_workers_alive", "kind", "cpu").orElseThrow()).isNotNaN();
            assertThat(scrape.value("medimg_stream_backlog", "stream", stream, "group", group, "state", "pending")
                    .orElseThrow()).isNotNaN();
        } finally {
            redis.opsForStream().delete(stream, last, middle, first);
            try {
                redis.opsForStream().destroyGroup(stream, group);
            } catch (RuntimeException e) {
                // already gone
            }
            redis.opsForStream().createGroup(stream, ReadOffset.latest(), group);
        }
    }

    @Test
    void workersAreCountedByKind() {
        MetricsScrape before = scrape();
        redis.opsForValue().set(CPU_KEY, "{\"workerId\":\"it-metrics-cpu\",\"role\":\"ai\",\"kind\":\"cpu\"}",
                Duration.ofSeconds(60));
        redis.opsForValue().set(GPU_KEY, "{\"workerId\":\"it-metrics-gpu\",\"role\":\"ai\",\"kind\":\"gpu\"}",
                Duration.ofSeconds(60));
        redis.opsForValue().set(INGEST_KEY, "1", Duration.ofSeconds(60));

        MetricsScrape after = awaitScrape(s -> s.valueOrZero("medimg_workers_alive", "kind", "cpu")
                > before.valueOrZero("medimg_workers_alive", "kind", "cpu"));

        assertThat(after.valueOrZero("medimg_workers_alive", "kind", "gpu"))
                .isGreaterThan(before.valueOrZero("medimg_workers_alive", "kind", "gpu"));
        assertThat(after.valueOrZero("medimg_workers_alive", "kind", "ingest"))
                .isGreaterThan(before.valueOrZero("medimg_workers_alive", "kind", "ingest"));
    }

    @Test
    void anUnpublishedOutboxRowAndAPausedQueueShow() {
        jdbc.update("update worker_queue_settings set paused = true, paused_at = now() where queue = 'INGEST'");
        UUID aggregate = UUID.randomUUID();
        jdbc.update("""
                insert into outbox_message (type, aggregate_id, payload, available_at, created_at, attempts)
                values ('IT_PROBE', ?, '{}', now() + interval '1 hour', now(), 0)
                """, aggregate);
        try {
            MetricsScrape scrape = awaitScrape(s -> s.valueOrZero("medimg_workers_paused", "queue", "ingest") == 1);

            assertThat(scrape.valueOrZero("medimg_outbox_pending")).isGreaterThanOrEqualTo(1);
            assertThat(scrape.valueOrZero("medimg_workers_paused", "queue", "ai")).isZero();
        } finally {
            jdbc.update("delete from outbox_message where aggregate_id = ?", aggregate);
        }
    }

    @Test
    void twoScrapesWithinTheRefreshWindowReadTheDatabaseOnce() throws Exception {
        awaitScrape(s -> true);
        Thread.sleep(1100); // longer than the refresh interval of the tests (1 s), so the next scrape reads again

        StatementCounter.startOnAllThreads();
        try {
            scrape();
            scrape();
        } finally {
            StatementCounter.stop();
        }

        long pausedReads = StatementCounter.executedSql().stream().filter(s -> s.contains("lower(queue)")).count();
        assertThat(pausedReads).isEqualTo(1);
    }

    private record Reading(JsonNode resources, MetricsScrape scrape) {
    }

    private static boolean agree(JsonNode resources, MetricsScrape scrape) {
        double queued = scrape.find("medimg_ai_jobs", "state", "queued").stream()
                .mapToDouble(MetricsScrape.Sample::value).sum();
        double running = scrape.find("medimg_ai_jobs", "state", "running").stream()
                .mapToDouble(MetricsScrape.Sample::value).sum();
        return scrape.valueOrZero("medimg_ingest_jobs", "state", "waiting") == resources.get("ingestJobs").get("waiting").asDouble()
                && scrape.valueOrZero("medimg_ingest_jobs", "state", "processing")
                        == resources.get("ingestJobs").get("running").asDouble()
                && queued == resources.get("aiJobs").get("waiting").asDouble()
                && running == resources.get("aiJobs").get("running").asDouble();
    }

    private MetricsScrape awaitScrape(Predicate<MetricsScrape> condition) {
        return await().atMost(Duration.ofSeconds(10)).pollInterval(Duration.ofMillis(300)).until(this::scrape,
                condition);
    }
}
