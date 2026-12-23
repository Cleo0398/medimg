package com.medimg.operations.application;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.ToDoubleFunction;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import com.medimg.operations.application.QueuePort.ModelQueue;
import com.medimg.operations.application.ResourcesDtos.QueueDto;
import com.medimg.operations.application.ResourcesDtos.WorkerDto;
import com.medimg.operations.application.StreamStatsPort.GroupStats;
import com.medimg.operations.application.StreamStatsPort.StreamStats;
import com.medimg.shared.metrics.MedimgMeters;

/**
 * The gauges of queues, streams and workers. One reading of the database and one of Redis serve every gauge and every
 * scrape within the refresh interval, so scraping more often costs nothing more. The two sources are read apart: when
 * one fails its gauges report NaN (not 0, which would look like an empty queue) and the other's keep their values.
 * Each failure is logged at most once a minute.
 */
@Component
public class OperationsGauges {

    private static final Logger log = LoggerFactory.getLogger(OperationsGauges.class);

    static final List<String> STREAMS = List.of("ai.jobs.cpu", "ai.jobs.gpu", "imaging.jobs", "ai.results",
            "imaging.results", "ai.results.dlq", "imaging.results.dlq");

    /** The consumer group of each stream that has one; only these appear as backlog series. */
    static final Map<String, String> GROUPS = Map.of("ai.jobs.cpu", "ai-workers", "ai.jobs.gpu", "ai-workers",
            "imaging.jobs", "ingest-workers", "ai.results", "core", "imaging.results", "core-imaging");

    static final List<String> KINDS = List.of("cpu", "gpu", "ingest", "other");

    private static final char SEPARATOR = '\u0000';
    private static final Duration WARN_EVERY = Duration.ofMinutes(1);

    /** What PostgreSQL holds. */
    private record Database(Map<String, long[]> aiByModel, QueueDto ingest, long outboxPending,
                            Set<String> pausedQueues) {
    }

    /** What Redis holds. */
    private record Redis(Map<String, StreamStats> streams, Map<String, Integer> workersByKind) {
    }

    private final QueuePort queues;
    private final WorkerStatusPort workers;
    private final StreamStatsPort streams;
    private final MedimgMeters meters;
    private final Clock clock;
    private final Duration refresh;

    private final Set<String> registered = new HashSet<>();
    private Database database;
    private Redis redis;
    private Instant readAt;
    private Instant databaseWarnedAt;
    private Instant redisWarnedAt;

    OperationsGauges(QueuePort queues, WorkerStatusPort workers, StreamStatsPort streams, MedimgMeters meters,
                     Clock clock, @Value("${app.metrics.gauge-refresh:10s}") Duration refresh) {
        this.queues = queues;
        this.workers = workers;
        this.streams = streams;
        this.meters = meters;
        this.clock = clock;
        this.refresh = refresh;
        registerFixedGauges();
    }

    /** Registers the per-model and per-group series that exist at start-up, so the first scrape lists them. */
    @EventListener(ApplicationReadyEvent.class)
    void readAtStart() {
        refreshIfDue();
    }

    private void registerFixedGauges() {
        for (String state : List.of("waiting", "processing")) {
            fromDatabase(MedimgMeters.INGEST_JOBS, Map.of("state", state),
                    d -> state.equals("waiting") ? d.ingest().waiting() : d.ingest().running());
        }
        for (String stream : STREAMS) {
            fromRedis(MedimgMeters.STREAM_LENGTH, Map.of("stream", stream),
                    r -> r.streams().get(stream) == null ? 0 : r.streams().get(stream).length());
        }
        for (String kind : KINDS) {
            fromRedis(MedimgMeters.WORKERS_ALIVE, Map.of("kind", kind), r -> r.workersByKind().getOrDefault(kind, 0));
        }
        fromDatabase(MedimgMeters.OUTBOX_PENDING, Map.of(), Database::outboxPending);
        for (String queue : List.of("ai", "ingest")) {
            fromDatabase(MedimgMeters.WORKERS_PAUSED, Map.of("queue", queue),
                    d -> d.pausedQueues().contains(queue) ? 1 : 0);
        }
    }

    private void fromDatabase(String name, Map<String, String> labels, ToDoubleFunction<Database> value) {
        meters.gauge(name, labels, () -> {
            Database d = database();
            return d == null ? Double.NaN : value.applyAsDouble(d);
        });
    }

    private void fromRedis(String name, Map<String, String> labels, ToDoubleFunction<Redis> value) {
        meters.gauge(name, labels, () -> {
            Redis r = redis();
            return r == null ? Double.NaN : value.applyAsDouble(r);
        });
    }

    private synchronized Database database() {
        refreshIfDue();
        return database;
    }

    private synchronized Redis redis() {
        refreshIfDue();
        return redis;
    }

    private synchronized void refreshIfDue() {
        Instant now = clock.instant();
        if (readAt != null && now.isBefore(readAt.plus(refresh))) {
            return;
        }
        readAt = now;
        try {
            database = readDatabase();
            registerModelSeries(database);
        } catch (RuntimeException e) {
            database = null;
            if (databaseWarnedAt == null || !now.isBefore(databaseWarnedAt.plus(WARN_EVERY))) {
                databaseWarnedAt = now;
                log.warn("Could not read the queues from PostgreSQL for the metrics: {}", e.toString());
            }
        }
        try {
            redis = readRedis();
            registerBacklogSeries(redis);
        } catch (RuntimeException e) {
            redis = null;
            if (redisWarnedAt == null || !now.isBefore(redisWarnedAt.plus(WARN_EVERY))) {
                redisWarnedAt = now;
                log.warn("Could not read the streams and workers from Redis for the metrics: {}", e.toString());
            }
        }
    }

    private Database readDatabase() {
        Map<String, long[]> aiByModel = new HashMap<>();
        for (ModelQueue q : queues.aiJobsByModel()) {
            aiByModel.put(key(q.model(), q.version()), new long[] {q.waiting(), q.running()});
        }
        return new Database(aiByModel, queues.ingestJobs(), queues.outboxPending(), queues.pausedQueues());
    }

    private Redis readRedis() {
        Map<String, StreamStats> byStream = new HashMap<>();
        for (StreamStats s : streams.read(STREAMS)) {
            byStream.put(s.stream(), s);
        }
        Map<String, Integer> byKind = new HashMap<>();
        for (WorkerDto w : workers.aliveWorkers()) {
            byKind.merge(kindOf(w), 1, Integer::sum);
        }
        return new Redis(byStream, byKind);
    }

    /** Each model has its series from the first reading that lists it, zeros included. */
    private void registerModelSeries(Database d) {
        for (String modelKey : d.aiByModel().keySet()) {
            String model = modelKey.substring(0, modelKey.indexOf(SEPARATOR));
            String version = modelKey.substring(modelKey.indexOf(SEPARATOR) + 1);
            for (String state : List.of("queued", "running")) {
                if (registered.add("ai|" + modelKey + "|" + state)) {
                    fromDatabase(MedimgMeters.AI_JOBS, Map.of("state", state, "model", model, "model_version", version),
                            now -> {
                                long[] counts = now.aiByModel().get(modelKey);
                                return counts == null ? 0 : counts[state.equals("queued") ? 0 : 1];
                            });
                }
            }
        }
    }

    /** A stream has backlog series once it has the consumer group that is expected on it. */
    private void registerBacklogSeries(Redis r) {
        for (Map.Entry<String, String> expected : GROUPS.entrySet()) {
            String stream = expected.getKey();
            String group = expected.getValue();
            StreamStats stats = r.streams().get(stream);
            if (stats == null || stats.groups().stream().noneMatch(g -> group.equals(g.group()))) {
                continue;
            }
            for (String state : List.of("undelivered", "pending")) {
                if (registered.add("backlog|" + stream + "|" + group + "|" + state)) {
                    fromRedis(MedimgMeters.STREAM_BACKLOG, Map.of("stream", stream, "group", group, "state", state),
                            now -> {
                                GroupStats g = groupOf(now, stream, group);
                                if (g == null) {
                                    return Double.NaN;
                                }
                                return state.equals("pending") ? g.pending() : g.lag() == null ? Double.NaN : g.lag();
                            });
                }
            }
        }
    }

    private static GroupStats groupOf(Redis r, String stream, String group) {
        StreamStats stats = r.streams().get(stream);
        return stats == null ? null : stats.groups().stream().filter(g -> group.equals(g.group())).findFirst()
                .orElse(null);
    }

    private static String kindOf(WorkerDto worker) {
        if ("ingest".equals(worker.role())) {
            return "ingest";
        }
        if ("ai".equals(worker.role()) && ("cpu".equals(worker.kind()) || "gpu".equals(worker.kind()))) {
            return worker.kind();
        }
        return "other";
    }

    private static String key(String model, String version) {
        return model + SEPARATOR + version;
    }
}
