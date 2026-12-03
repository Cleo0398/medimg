package com.medimg.identity.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import com.medimg.identity.application.AttemptStore.Admitted;
import com.medimg.identity.application.AttemptStore.Blocked;
import com.medimg.identity.application.AttemptStore.Counter;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

/** The fallback against a real Redis that is paused, unpaused and filled up. Its own container: no Spring context. */
@Testcontainers
class AttemptStoreFallbackIT {

    private static final Duration FIFTEEN = Duration.ofMinutes(15);
    private static final Duration PROBE = Duration.ofSeconds(5);

    @Container
    @SuppressWarnings("resource")
    static final GenericContainer<?> REDIS = new GenericContainer<>("redis:7-alpine").withExposedPorts(6379);

    private final Logger logger = (Logger) LoggerFactory.getLogger(FallbackAttemptStore.class);
    private ListAppender<ILoggingEvent> logs;
    private RedisAttemptStore redis;
    private FallbackAttemptStore store;
    private LettuceConnectionFactory inspectFactory;
    private StringRedisTemplate inspect;
    private final Counter counter = new Counter("ACCOUNT_ADDRESS", "throttle:test:" + UUID.randomUUID(), 5, FIFTEEN,
            FIFTEEN);
    private Instant now = Instant.parse("2026-12-03T10:00:00Z");

    @BeforeEach
    void setUp() {
        logs = new ListAppender<>();
        logs.start();
        logger.addAppender(logs);
        RedisStandaloneConfiguration connection = new RedisStandaloneConfiguration(REDIS.getHost(),
                REDIS.getMappedPort(6379));
        redis = new RedisAttemptStore(connection, false, Duration.ofMillis(500));
        store = new FallbackAttemptStore(redis, new InMemoryAttemptStore(1000), PROBE);
        inspectFactory = new LettuceConnectionFactory(connection);
        inspectFactory.afterPropertiesSet();
        inspectFactory.start();
        inspect = new StringRedisTemplate(inspectFactory);
    }

    @AfterEach
    void tearDown() {
        logger.detachAppender(logs);
        try {
            REDIS.getDockerClient().unpauseContainerCmd(REDIS.getContainerId()).exec();
        } catch (RuntimeException e) {
            // not paused
        }
        inspect.execute((org.springframework.data.redis.core.RedisCallback<Object>) c -> {
            c.serverCommands().setConfig("maxmemory", "0");
            c.serverCommands().flushAll();
            return null;
        });
        store.destroy();
        inspectFactory.destroy();
    }

    private void failOnce() {
        String id = UUID.randomUUID().toString();
        store.admit(List.of(counter), id, now);
        store.fail(List.of(counter), id, now);
    }

    private long count(Level level) {
        return logs.list.stream().filter(e -> e.getLevel() == level).count();
    }

    @Test
    void withRedisUpTheCountsAreInRedis() {
        failOnce();

        assertThat(inspect.hasKey(counter.key())).isTrue();
        assertThat(logs.list).isEmpty();
    }

    @Test
    void withRedisPausedTheCallReturnsQuicklyFromMemoryWithOneWarnAndTheLimitsStillApply() {
        REDIS.getDockerClient().pauseContainerCmd(REDIS.getContainerId()).exec();

        long start = System.nanoTime();
        failOnce();
        assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(3));
        for (int i = 0; i < 4; i++) {
            failOnce();
        }

        assertThat(store.admit(List.of(counter), "x", now)).isInstanceOf(Blocked.class);
        assertThat(count(Level.WARN)).isEqualTo(1);
    }

    @Test
    void whenRedisIsUnpausedTheStoreReturnsToItAfterTheProbeIntervalWithOneInfo() {
        REDIS.getDockerClient().pauseContainerCmd(REDIS.getContainerId()).exec();
        failOnce();
        REDIS.getDockerClient().unpauseContainerCmd(REDIS.getContainerId()).exec();

        now = now.plus(PROBE);
        failOnce();

        assertThat(count(Level.INFO)).isEqualTo(1);
        assertThat(inspect.hasKey(counter.key())).isTrue();
    }

    @Test
    void aFullRedisIsTreatedLikeADownRedis() {
        inspect.execute((org.springframework.data.redis.core.RedisCallback<Object>) c -> {
            c.serverCommands().setConfig("maxmemory", "1");
            c.serverCommands().setConfig("maxmemory-policy", "noeviction");
            return null;
        });

        failOnce();
        assertThat(store.admit(List.of(counter), "x", now)).isInstanceOf(Admitted.class);

        assertThat(count(Level.WARN)).isEqualTo(1);
    }
}
