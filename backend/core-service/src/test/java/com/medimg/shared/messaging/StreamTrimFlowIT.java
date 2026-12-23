package com.medimg.shared.messaging;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.connection.stream.Consumer;
import org.springframework.data.redis.connection.stream.ReadOffset;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;

import com.medimg.shared.metrics.MedimgMeters;
import com.medimg.support.IntegrationTest;
import com.medimg.support.MetricsScrape;

/**
 * The trimmer on the streams of the running application: results that went through core are removed once they have
 * been applied, the jobs and uploads they belong to are done, and the backlog gauge keeps a number.
 */
class StreamTrimFlowIT extends IntegrationTest {

    private static final int BOUND = 3;

    @Autowired
    RedisStreamAccess access;

    @Autowired
    List<RetainedStreams> declared;

    @Autowired
    StreamRetentionProperties props;

    @Autowired
    Clock clock;

    @Autowired
    MedimgMeters meters;

    private StreamTrimmer trimmer(StreamAccess streams, RetainedStream.Kind kind, String onlyStream) {
        StreamRetentionProperties small = new StreamRetentionProperties(
                new StreamRetentionProperties.Trim(true, Duration.ofSeconds(60), props.trim().orphanAfter()),
                new StreamRetentionProperties.Jobs(BOUND), new StreamRetentionProperties.Results(BOUND),
                props.deadLetter());
        RetainedStreams selected = () -> declared.stream().flatMap(d -> d.streams().stream())
                .filter(s -> s.kind() == kind && (onlyStream == null || s.name().equals(onlyStream))).toList();
        return new StreamTrimmer(streams, List.of(selected), small, clock, meters);
    }

    private long length(String stream) {
        Long size = redis.opsForStream().size(stream);
        return size == null ? 0 : size;
    }

    @Test
    void theScheduledTrimIsOffForTheTests() {
        assertThat(props.trim().enabled()).isFalse();
    }

    @Test
    void resultsThatWentThroughCoreAreTrimmedAndNothingIsLostOrDeadLettered() throws Exception {
        String doctor = login("doctor");
        String tech = login("tech");
        StreamTrimmer trimmer = trimmer(access, RetainedStream.Kind.RESULTS, null);
        // the Redis of the tests is shared, and other tests leave dead letters: what counts is that none came
        long deadAi = length("ai.results.dlq");
        long deadImaging = length("imaging.results.dlq");
        for (int i = 0; i < BOUND + 2; i++) {
            completedPrediction(doctor, uploadStudy(doctor, createCase(doctor)), "cxr-multilabel", "[]");
        }
        uploadVolumeStudy(tech, createCase(tech));
        await().atMost(Duration.ofSeconds(10)).until(() -> pending("ai.results", "core") == 0
                && pending("imaging.results", "core-imaging") == 0);

        trimmer.trimAll();

        assertThat(length("ai.results")).isLessThanOrEqualTo(BOUND);
        assertThat(length("imaging.results")).isLessThanOrEqualTo(BOUND);
        assertThat(pending("ai.results", "core")).isZero();
        assertThat(pending("imaging.results", "core-imaging")).isZero();
        assertThat(length("ai.results.dlq")).isEqualTo(deadAi);
        assertThat(length("imaging.results.dlq")).isEqualTo(deadImaging);
    }

    @Test
    void aFailingTrimDoesNotStopTheNextJobAndTheNextPassTrims() throws Exception {
        String doctor = login("doctor");
        StreamAccess failing = new RedisStreamAccess(redis) {
            @Override
            public long trimBelow(String stream, String minId) {
                throw new IllegalStateException("redis is not there");
            }
        };
        for (int i = 0; i < BOUND + 1; i++) {
            completedPrediction(doctor, uploadStudy(doctor, createCase(doctor)), "cxr-multilabel", "[]");
        }
        await().atMost(Duration.ofSeconds(10)).until(() -> pending("ai.results", "core") == 0);

        trimmer(failing, RetainedStream.Kind.RESULTS, "ai.results").trimAll();
        completedPrediction(doctor, uploadStudy(doctor, createCase(doctor)), "cxr-multilabel", "[]");
        await().atMost(Duration.ofSeconds(10)).until(() -> pending("ai.results", "core") == 0);
        trimmer(access, RetainedStream.Kind.RESULTS, "ai.results").trimAll();

        assertThat(length("ai.results")).isLessThanOrEqualTo(BOUND);
    }

    @Test
    void theBacklogGaugeStaysANumberAfterTheHeadOfTheStreamIsTrimmed() {
        String stream = "imaging.jobs";
        String group = "ingest-workers";
        try {
            redis.opsForStream().destroyGroup(stream, group);
        } catch (RuntimeException e) {
            // there was no such group
        }
        redis.opsForStream().createGroup(stream, ReadOffset.latest(), group);
        redis.opsForStream().add(stream, Map.of("primer", UUID.randomUUID().toString()));
        var primed = redis.opsForStream().read(Consumer.from(group, "it-trim-reader"),
                StreamReadOptions.empty().count(1000), StreamOffset.create(stream, ReadOffset.lastConsumed()));
        if (primed != null) {
            primed.forEach(record -> redis.opsForStream().acknowledge(stream, group, record.getId()));
        }
        for (int i = 0; i < BOUND + 5; i++) {
            redis.opsForStream().add(stream, Map.of("probe", UUID.randomUUID().toString()));
        }
        long before = length(stream);

        trimmer(access, RetainedStream.Kind.JOBS, stream).trimAll();

        long after = length(stream);
        assertThat(after).isLessThan(before);
        // every entry that is left came after the group's last read, so all of them are undelivered
        MetricsScrape scrape = await().atMost(Duration.ofSeconds(10)).pollInterval(Duration.ofMillis(300))
                .until(this::scrape, s -> s.valueOrZero("medimg_stream_length", "stream", stream) == after
                        && s.value("medimg_stream_backlog", "stream", stream, "group", group, "state", "undelivered")
                                .map(v -> !v.isNaN()).orElse(false));
        assertThat(scrape.value("medimg_stream_backlog", "stream", stream, "group", group, "state", "undelivered")
                .orElseThrow()).isEqualTo((double) after);
    }

    private long pending(String stream, String group) {
        var summary = redis.opsForStream().pending(stream, group);
        return summary == null ? 0 : summary.getTotalPendingMessages();
    }
}
