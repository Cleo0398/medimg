package com.medimg.shared.messaging;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.data.domain.Range;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.connection.stream.Consumer;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.PendingMessage;
import org.springframework.data.redis.connection.stream.ReadOffset;
import org.springframework.data.redis.connection.stream.RecordId;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.data.redis.connection.stream.StreamRecords;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import com.medimg.shared.metrics.MedimgMeters;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

/** The trimmer against a real Redis, with no Spring context: what the commands really do to a stream. */
@Testcontainers
class StreamTrimmerIT {

    @Container
    @SuppressWarnings("resource")
    static final GenericContainer<?> REDIS = new GenericContainer<>("redis:7-alpine").withExposedPorts(6379);

    private static final String HEARTBEATS = "it:worker:";

    private LettuceConnectionFactory factory;
    private StringRedisTemplate redis;
    private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
    private final MutableClock clock = new MutableClock(Instant.parse("2026-12-23T10:00:00Z"));
    private final ListAppender<ILoggingEvent> logs = new ListAppender<>();
    private final Logger logger = (Logger) LoggerFactory.getLogger(StreamTrimmer.class);
    private String jobs;
    private String results;
    private String deadLetters;

    @BeforeEach
    void setUp() {
        factory = new LettuceConnectionFactory(new RedisStandaloneConfiguration(REDIS.getHost(),
                REDIS.getMappedPort(6379)));
        factory.afterPropertiesSet();
        factory.start();
        redis = new StringRedisTemplate(factory);
        String id = UUID.randomUUID().toString();
        jobs = "it.trim." + id + ".jobs";
        results = "it.trim." + id + ".results";
        deadLetters = "it.trim." + id + ".dlq";
        logs.start();
        logger.addAppender(logs);
    }

    @AfterEach
    void tearDown() {
        logger.detachAppender(logs);
        redis.getRequiredConnectionFactory().getConnection().serverCommands().setConfig("maxmemory", "0");
        factory.destroy();
    }

    private StreamTrimmer trimmer(StreamAccess access, Duration orphanAfter, long deadLetterCap) {
        StreamRetentionProperties props = new StreamRetentionProperties(
                new StreamRetentionProperties.Trim(true, Duration.ofSeconds(60), orphanAfter),
                new StreamRetentionProperties.Jobs(50), new StreamRetentionProperties.Results(50),
                new StreamRetentionProperties.DeadLetter(Duration.ofDays(30), deadLetterCap));
        RetainedStreams declared = () -> List.of(
                new RetainedStream(jobs, RetainedStream.Kind.JOBS, HEARTBEATS, null, null),
                RetainedStream.results(results, "core-it"), RetainedStream.deadLetter(deadLetters));
        return new StreamTrimmer(access, List.of(declared), props, clock,
                new MedimgMeters(registry));
    }

    private StreamTrimmer trimmer() {
        return trimmer(new RedisStreamAccess(redis), Duration.ofHours(1), 1000);
    }

    private RecordId add(String stream) {
        return redis.opsForStream().add(stream, Map.of("marker", UUID.randomUUID().toString()));
    }

    private void createGroup(String stream, String group) {
        redis.opsForStream().createGroup(stream, ReadOffset.from("0"), group);
    }

    private List<MapRecord<String, Object, Object>> read(String stream, String group, String consumer, int count) {
        List<MapRecord<String, Object, Object>> records = redis.opsForStream().read(Consumer.from(group, consumer),
                StreamReadOptions.empty().count(count), StreamOffset.create(stream, ReadOffset.lastConsumed()));
        return records == null ? List.of() : records;
    }

    private void acknowledge(String stream, String group, List<MapRecord<String, Object, Object>> records) {
        for (MapRecord<String, Object, Object> record : records) {
            redis.opsForStream().acknowledge(stream, group, record.getId());
        }
    }

    private long length(String stream) {
        Long size = redis.opsForStream().size(stream);
        return size == null ? 0 : size;
    }

    @Test
    void aStreamThatIsReadAndAcknowledgedAsItGoesStaysUnderItsBound() {
        StreamTrimmer trimmer = trimmer();
        createGroup(jobs, "workers");

        for (int i = 1; i <= 250; i++) {
            add(jobs);
            acknowledge(jobs, "workers", read(jobs, "workers", "w1", 10));
            if (i % 10 == 0) {
                trimmer.trimAll();
                assertThat(length(jobs)).isLessThanOrEqualTo(50);
            }
        }
        assertThat(registry.get("medimg.stream.trimmed").tag("stream", "other").counter().count())
                .isGreaterThanOrEqualTo(200);
    }

    @Test
    void whatAGroupHasNotReadOrNotAcknowledgedSurvivesAndTheLagStaysANumber() {
        StreamTrimmer trimmer = trimmer();
        createGroup(jobs, "slow");
        createGroup(jobs, "fast");
        for (int i = 0; i < 180; i++) {
            add(jobs);
        }
        List<MapRecord<String, Object, Object>> held = read(jobs, "slow", "w1", 120);
        acknowledge(jobs, "slow", held.subList(0, 30));
        acknowledge(jobs, "fast", read(jobs, "fast", "w2", 1000));

        trimmer.trimAll();

        assertThat(length(jobs)).isEqualTo(150);
        List<PendingMessage> pending = new ArrayList<>();
        redis.opsForStream().pending(jobs, "slow", Range.unbounded(), 1000).forEach(pending::add);
        assertThat(pending).hasSize(90);
        for (PendingMessage message : pending) {
            assertThat(redis.opsForStream().range(jobs, Range.closed(message.getId().getValue(),
                    message.getId().getValue()))).as("an entry pending to a consumer").hasSize(1);
        }
        List<StreamAccess.Group> groups = new RedisStreamAccess(redis).groups(jobs);
        assertThat(groups).extracting(StreamAccess.Group::name).containsExactlyInAnyOrder("slow", "fast");
        assertThat(lag(jobs, "slow")).as("lag of the group that is behind").isEqualTo(60);
        assertThat(lag(jobs, "fast")).as("lag of the group that has read everything").isZero();
        assertThat(read(jobs, "slow", "w1", 100)).as("entries never delivered to the group").hasSize(60);
        assertThat(lag(jobs, "slow")).as("lag once the group has read the rest").isZero();
    }

    @Test
    void aStreamWithoutAGroupIsNotTrimmed() {
        for (int i = 0; i < 250; i++) {
            add(jobs);
        }

        trimmer().trimAll();

        assertThat(length(jobs)).isEqualTo(250);
    }

    @Test
    void theEntriesOfAStoppedWorkerAreReleasedAndThenTrimmedWhileAPausedWorkerKeepsItsOwn() {
        StreamTrimmer trimmer = trimmer(new RedisStreamAccess(redis), Duration.ofSeconds(1), 1000);
        createGroup(jobs, "workers");
        for (int i = 0; i < 70; i++) {
            add(jobs);
        }
        read(jobs, "workers", "paused", 3);
        read(jobs, "workers", "gone", 3);
        acknowledge(jobs, "workers", read(jobs, "workers", "live", 10));
        redis.opsForValue().set(HEARTBEATS + "paused", "{}");
        redis.opsForValue().set(HEARTBEATS + "live", "{}");

        trimmer.trimAll();
        sleep(1300);
        clock.advance(Duration.ofSeconds(2));
        trimmer.trimAll();

        List<StreamAccess.Consumer> consumers = new RedisStreamAccess(redis).consumers(jobs, "workers");
        assertThat(consumers).extracting(StreamAccess.Consumer::name).containsExactlyInAnyOrder("paused", "live");
        assertThat(consumers).filteredOn(c -> c.name().equals("paused")).singleElement()
                .satisfies(c -> assertThat(c.pending()).isEqualTo(3));
        assertThat(logs.list).filteredOn(e -> e.getLevel() == Level.WARN).singleElement()
                .satisfies(e -> assertThat(e.getFormattedMessage())
                        .isEqualTo("Released 3 entries of " + jobs + " left pending by 1 stopped consumers of workers"));
    }

    @Test
    void aDeadLetterStreamLosesWhatIsOlderThanItsAgeAndWhatIsBeyondItsCap() {
        long now = redis.execute((org.springframework.data.redis.core.RedisCallback<Long>) c -> c.serverCommands()
                .time(java.util.concurrent.TimeUnit.MILLISECONDS));
        long old = now - Duration.ofDays(31).toMillis();
        for (int i = 0; i < 3; i++) {
            redis.opsForStream().add(StreamRecords.newRecord().in(deadLetters).withId(RecordId.of(old + i + "-0"))
                    .ofMap(Map.of("marker", UUID.randomUUID().toString())));
        }
        for (int i = 0; i < 5; i++) {
            add(deadLetters);
        }

        trimmer(new RedisStreamAccess(redis), Duration.ofHours(1), 3).trimAll();

        assertThat(length(deadLetters)).isEqualTo(3);
        assertThat(logs.list).filteredOn(e -> e.getLevel() == Level.WARN).singleElement().satisfies(e -> {
            assertThat(e.getFormattedMessage()).contains(deadLetters).contains("2 oldest entries removed");
        });
    }

    @Test
    void aStreamThatDoesNotExistIsSkippedWithoutAWarningWhileTheOthersAreTrimmed() {
        createGroup(results, "core");
        for (int i = 0; i < 80; i++) {
            add(results);
        }
        acknowledge(results, "core", read(results, "core", "core-it", 1000));

        trimmer().trimAll();

        assertThat(length(results)).isZero();
        assertThat(logs.list).filteredOn(e -> e.getLevel().isGreaterOrEqual(Level.WARN)).isEmpty();
    }

    @Test
    void twoTrimmersAtOnceLoseNothingThatIsUnreadOrPending() throws Exception {
        createGroup(jobs, "workers");
        for (int i = 0; i < 160; i++) {
            add(jobs);
        }
        List<MapRecord<String, Object, Object>> first = read(jobs, "workers", "w1", 60);
        acknowledge(jobs, "workers", first.subList(0, 40));
        StreamTrimmer one = trimmer();
        StreamTrimmer other = trimmer();
        ExecutorService pool = Executors.newFixedThreadPool(2);
        CountDownLatch go = new CountDownLatch(1);
        try {
            List<Future<?>> done = new ArrayList<>();
            for (StreamTrimmer t : List.of(one, other)) {
                done.add(pool.submit(() -> {
                    go.await();
                    t.trimAll();
                    return null;
                }));
            }
            go.countDown();
            for (Future<?> f : done) {
                f.get();
            }
        } finally {
            pool.shutdownNow();
        }

        assertThat(redis.opsForStream().pending(jobs, "workers").getTotalPendingMessages()).isEqualTo(20);
        assertThat(read(jobs, "workers", "w1", 1000)).hasSize(100);
        assertThat(length(jobs)).isEqualTo(120);
    }

    @Test
    void theTrimStillRunsWhenRedisRefusesWrites() {
        createGroup(jobs, "workers");
        String payload = "x".repeat(1000);
        for (int i = 0; i < 400; i++) {
            redis.opsForStream().add(jobs, Map.of("payload", payload));
        }
        acknowledge(jobs, "workers", read(jobs, "workers", "w1", 1000));
        long used = usedMemory();
        redis.getRequiredConnectionFactory().getConnection().serverCommands()
                .setConfig("maxmemory-policy", "noeviction");
        redis.getRequiredConnectionFactory().getConnection().serverCommands()
                .setConfig("maxmemory", Long.toString(used - 64 * 1024));
        assertThatThrownBy(() -> add(jobs)).as("a write is refused while Redis is full").isNotNull();

        trimmer().trimAll();

        assertThat(length(jobs)).isZero();
        redis.getRequiredConnectionFactory().getConnection().serverCommands().setConfig("maxmemory", "0");
        assertThat(add(jobs)).isNotNull();
    }

    /** The lag Redis reports for a group; -1 when it is unknown. */
    @SuppressWarnings("rawtypes")
    private long lag(String stream, String group) {
        DefaultRedisScript<List> script = new DefaultRedisScript<>("""
                #!lua flags=no-writes
                local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
                for _, g in ipairs(groups) do
                    for i = 1, #g do if g[i] == false then g[i] = -1 end end
                end
                return groups
                """, List.class);
        List<?> reply = redis.execute(script, List.of(stream));
        for (Object entry : reply) {
            List<?> fields = (List<?>) entry;
            if (group.equals(field(fields, "name"))) {
                return Long.parseLong(field(fields, "lag"));
            }
        }
        throw new IllegalStateException("no such group");
    }

    private static String field(List<?> fields, String name) {
        for (int i = 0; i + 1 < fields.size(); i += 2) {
            if (name.equals(text(fields.get(i)))) {
                return text(fields.get(i + 1));
            }
        }
        return null;
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes ? new String(bytes, java.nio.charset.StandardCharsets.UTF_8)
                : String.valueOf(value);
    }

    private long usedMemory() {
        String info = redis.execute((org.springframework.data.redis.core.RedisCallback<String>) c -> c.serverCommands()
                .info("memory").getProperty("used_memory"));
        return Long.parseLong(info);
    }

    private static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        }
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
}
