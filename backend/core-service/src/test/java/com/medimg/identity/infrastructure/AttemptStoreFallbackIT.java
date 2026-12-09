package com.medimg.identity.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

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
import com.medimg.identity.application.LoginThrottle;
import com.medimg.identity.application.ThrottleKeys;
import com.medimg.identity.application.ThrottleProperties;
import com.medimg.identity.application.ThrottledAttempt;
import com.medimg.shared.web.ApiException;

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

    private String failOnce() {
        String id = UUID.randomUUID().toString();
        store.admit(List.of(counter), id, now);
        store.fail(List.of(counter), id, now);
        return id;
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
        String id = failOnce();

        assertThat(count(Level.INFO)).isEqualTo(1);
        assertThat(inspect.opsForZSet().score(counter.key(), id)).isNotNull();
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

    @Test
    void theThrottleKeepsWorkingOverARealStoreWhileRedisIsPaused() {
        ThrottleProperties.Limit limit = new ThrottleProperties.Limit(5, FIFTEEN, FIFTEEN);
        ThrottleProperties props = new ThrottleProperties(limit, limit, limit, limit, "", Duration.ofMillis(500), PROBE,
                1000);
        LoginThrottle throttle = new LoginThrottle(store, new ThrottleKeys(props), props, event -> { },
                java.time.Clock.fixed(now, java.time.ZoneOffset.UTC));
        REDIS.getDockerClient().pauseContainerCmd(REDIS.getContainerId()).exec();
        String username = "it-" + UUID.randomUUID();

        for (int i = 0; i < 5; i++) {
            try (ThrottledAttempt attempt = throttle.admitLogin(username, "203.0.113.50")) {
                attempt.failed(null, username);
            }
        }

        assertThatThrownBy(() -> throttle.admitLogin(username, "203.0.113.50")).isInstanceOf(ApiException.class)
                .extracting(e -> ((ApiException) e).getStatusCode().value()).isEqualTo(429);
        try (ThrottledAttempt ok = throttle.admitLogin("someone-" + UUID.randomUUID(), "198.51.100.50")) {
            ok.succeeded();
        }
        List<ILoggingEvent> warns = logs.list.stream().filter(e -> e.getLevel() == Level.WARN).toList();
        // one fallback WARN: the class name only and no throwable (a Redis exception message holds host and port)
        assertThat(warns).hasSize(1);
        ILoggingEvent fallback = warns.get(0);
        assertThat(fallback.getThrowableProxy()).isNull();
        assertThat(fallback.getFormattedMessage()).doesNotContain(REDIS.getHost())
                .doesNotContain(String.valueOf(REDIS.getMappedPort(6379)));
    }
}
