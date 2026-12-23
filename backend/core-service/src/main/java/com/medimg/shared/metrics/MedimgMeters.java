package com.medimg.shared.metrics;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.DoubleSupplier;
import java.util.regex.Pattern;

import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Tags;
import io.micrometer.core.instrument.Timer;

/**
 * The only place that registers the application's own meters. Names, label keys, bucket boundaries and the
 * sanitising of label values are fixed here, so no meter can carry an identifier or an unbounded value.
 */
@Component
public class MedimgMeters {

    public static final String AI_JOBS = "medimg.ai.jobs";
    public static final String AI_JOBS_FINISHED = "medimg.ai.jobs.finished";
    public static final String AI_JOB_WAIT = "medimg.ai.job.wait";
    public static final String AI_JOB_DURATION = "medimg.ai.job.duration";
    public static final String INGEST_JOBS = "medimg.ingest.jobs";
    public static final String INGEST_JOBS_FINISHED = "medimg.ingest.jobs.finished";
    public static final String INGEST_DURATION = "medimg.ingest.duration";
    public static final String STREAM_LENGTH = "medimg.stream.length";
    public static final String STREAM_BACKLOG = "medimg.stream.backlog";
    public static final String STREAM_TRIMMED = "medimg.stream.trimmed";
    public static final String WORKERS_ALIVE = "medimg.workers.alive";
    public static final String OUTBOX_PENDING = "medimg.outbox.pending";
    public static final String WORKERS_PAUSED = "medimg.workers.paused";

    /** The Redis streams of the application; the {@code stream} label of a meter is one of them. */
    public static final List<String> STREAMS = List.of("ai.jobs.cpu", "ai.jobs.gpu", "imaging.jobs", "ai.results",
            "imaging.results", "ai.results.dlq", "imaging.results.dlq");

    /** The label keys a {@code medimg_*} meter may carry; {@code le} is the bucket bound of a histogram. */
    public static final Set<String> LABEL_KEYS =
            Set.of("state", "model", "model_version", "outcome", "stream", "group", "kind", "queue", "le");

    public static final Duration[] AI_WAIT_BUCKETS = seconds(1, 2, 5, 10, 30, 60, 120, 300, 600, 1800);
    public static final Duration[] AI_DURATION_BUCKETS = seconds(1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200);
    public static final Duration[] INGEST_BUCKETS = seconds(1, 2, 5, 10, 30, 60, 120, 300, 600);

    /** How an AI job ended. */
    public enum AiOutcome {
        DONE, FAILED, CANCELLED;

        String label() {
            return name().toLowerCase(java.util.Locale.ROOT);
        }
    }

    /** How the ingest of an upload ended. */
    public enum IngestOutcome {
        READY, FAILED;

        String label() {
            return name().toLowerCase(java.util.Locale.ROOT);
        }
    }

    private static final Pattern SAFE_MODEL = Pattern.compile("[A-Za-z0-9._-]{1,50}");
    private static final String OTHER = "other";

    private final MeterRegistry registry;

    public MedimgMeters(MeterRegistry registry) {
        this.registry = registry;
        STREAMS.forEach(stream -> trimmedCounter(stream));
    }

    /** Counts entries removed from a stream by the trim; a stream the application does not know counts as other. */
    public void streamTrimmed(String stream, long entries) {
        Counter counter = trimmedCounter(STREAMS.contains(stream) ? stream : OTHER);
        if (entries > 0) {
            counter.increment(entries);
        }
    }

    private Counter trimmedCounter(String stream) {
        return Counter.builder(STREAM_TRIMMED).tag("stream", stream).register(registry);
    }

    /** Registers the finished-jobs counters of a model at 0, so they exist before the first job ends. */
    public void registerModel(String code, String version) {
        for (AiOutcome outcome : AiOutcome.values()) {
            finishedCounter(code, version, outcome);
        }
    }

    public void aiJobStarted(String code, String version, Duration wait) {
        Timer.builder(AI_JOB_WAIT).serviceLevelObjectives(AI_WAIT_BUCKETS)
                .tags(modelTags(code, version)).register(registry).record(nonNegative(wait));
    }

    public void aiJobFinished(String code, String version, AiOutcome outcome, Duration durationOrNull) {
        finishedCounter(code, version, outcome).increment();
        if (durationOrNull != null) {
            Timer.builder(AI_JOB_DURATION).serviceLevelObjectives(AI_DURATION_BUCKETS)
                    .tags(modelTags(code, version).and("outcome", outcome.label()))
                    .register(registry).record(nonNegative(durationOrNull));
        }
    }

    public void ingestFinished(IngestOutcome outcome, Duration durationOrNull) {
        Counter.builder(INGEST_JOBS_FINISHED).tag("outcome", outcome.label()).register(registry).increment();
        if (durationOrNull != null) {
            Timer.builder(INGEST_DURATION).serviceLevelObjectives(INGEST_BUCKETS).tag("outcome", outcome.label())
                    .register(registry).record(nonNegative(durationOrNull));
        }
    }

    /** Registers a gauge once; a second call with the same name and labels keeps the first supplier. */
    public void gauge(String name, Map<String, String> labels, DoubleSupplier value) {
        if (!name.startsWith("medimg.")) {
            throw new IllegalArgumentException("A meter of this application is named medimg.*: " + name);
        }
        Tags tags = Tags.empty();
        for (Map.Entry<String, String> label : labels.entrySet()) {
            if (!LABEL_KEYS.contains(label.getKey())) {
                throw new IllegalArgumentException("Label not allowed on a metric: " + label.getKey());
            }
            tags = tags.and(label.getKey(), model(label.getKey(), label.getValue()));
        }
        Gauge.builder(name, value::getAsDouble).tags(tags).register(registry);
    }

    /** Runs {@code action} after the current transaction commits, or at once when there is none. */
    public void afterCommit(Runnable action) {
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    action.run();
                }
            });
        } else {
            action.run();
        }
    }

    /** A model code or version outside the safe pattern is reported as {@code other}. */
    public static String safeModel(String value) {
        return value != null && SAFE_MODEL.matcher(value).matches() ? value : OTHER;
    }

    private Counter finishedCounter(String code, String version, AiOutcome outcome) {
        return Counter.builder(AI_JOBS_FINISHED).tags(modelTags(code, version).and("outcome", outcome.label()))
                .register(registry);
    }

    private static Tags modelTags(String code, String version) {
        return Tags.of("model", safeModel(code), "model_version", safeModel(version));
    }

    private static String model(String key, String value) {
        return key.equals("model") || key.equals("model_version") ? safeModel(value) : value;
    }

    private static Duration nonNegative(Duration value) {
        return value.isNegative() ? Duration.ZERO : value;
    }

    private static Duration[] seconds(long... values) {
        Duration[] out = new Duration[values.length];
        for (int i = 0; i < values.length; i++) {
            out[i] = Duration.ofSeconds(values[i]);
        }
        return out;
    }
}
