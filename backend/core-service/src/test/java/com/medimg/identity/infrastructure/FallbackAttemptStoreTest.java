package com.medimg.identity.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.RedisConnectionFailureException;

import com.medimg.identity.application.AttemptStore;
import com.medimg.identity.application.AttemptStore.Admitted;
import com.medimg.identity.application.AttemptStore.Blocked;
import com.medimg.identity.application.AttemptStore.Counter;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

class FallbackAttemptStoreTest {

    private static final Duration FIFTEEN = Duration.ofMinutes(15);
    private static final Duration PROBE = Duration.ofSeconds(5);

    /** A primary that behaves like Redis (an in-memory store underneath) until told to throw. */
    private static final class FakePrimary implements AttemptStore {
        final InMemoryAttemptStore real = new InMemoryAttemptStore(1000);
        RuntimeException failure;
        /** When set, an admit of the attempt {@code holdAttempt} waits for this latch (a slow Redis). */
        volatile String holdAttempt;
        final java.util.concurrent.CountDownLatch hold = new java.util.concurrent.CountDownLatch(1);
        /** Counted down when the held admit has reached Redis and starts to wait. */
        final java.util.concurrent.CountDownLatch entered = new java.util.concurrent.CountDownLatch(1);

        private void check() {
            if (failure != null) {
                throw failure;
            }
        }

        @Override
        public Admission admit(List<Counter> counters, String attemptId, Instant now) {
            check();
            if (attemptId.equals(holdAttempt)) {
                entered.countDown();
                try {
                    hold.await();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            return real.admit(counters, attemptId, now);
        }

        @Override
        public List<StartedBlock> fail(List<Counter> counters, String attemptId, Instant now) {
            check();
            return real.fail(counters, attemptId, now);
        }

        @Override
        public void release(List<Counter> counters, String attemptId, Set<String> scopesToClear) {
            check();
            real.release(counters, attemptId, scopesToClear);
        }
    }

    private final Logger logger = (Logger) LoggerFactory.getLogger(FallbackAttemptStore.class);
    private ListAppender<ILoggingEvent> logs;
    private final FakePrimary primary = new FakePrimary();
    private final FallbackAttemptStore store = new FallbackAttemptStore(primary, new InMemoryAttemptStore(1000), PROBE);
    private final Counter counter = new Counter("ACCOUNT_ADDRESS", "throttle:test:" + UUID.randomUUID(), 5, FIFTEEN,
            FIFTEEN);
    private Instant now = Instant.parse("2026-12-03T10:00:00Z");

    @BeforeEach
    void captureLogs() {
        logs = new ListAppender<>();
        logs.start();
        logger.addAppender(logs);
    }

    @AfterEach
    void releaseLogs() {
        logger.detachAppender(logs);
    }

    private void failOnce() {
        String id = UUID.randomUUID().toString();
        assertThat(store.admit(List.of(counter), id, now)).isInstanceOf(Admitted.class);
        store.fail(List.of(counter), id, now);
    }

    @Test
    void whenRedisFailsTheCallIsAnsweredFromMemoryWithOneWarnNamingOnlyTheClass() {
        primary.failure = new RedisConnectionFailureException("Unable to connect to redis-host:6379");

        for (int i = 0; i < 5; i++) {
            failOnce();
        }

        assertThat(store.admit(List.of(counter), "next", now)).isInstanceOf(Blocked.class);
        List<ILoggingEvent> warns = logs.list.stream().filter(e -> e.getLevel() == Level.WARN).toList();
        assertThat(warns).hasSize(1);
        assertThat(warns.get(0).getFormattedMessage())
                .isEqualTo("Sign-in throttle store unreachable, counting in memory (RedisConnectionFailureException)")
                .doesNotContain("redis-host");
        assertThat(warns.get(0).getThrowableProxy()).isNull();
    }

    @Test
    void anyRuntimeExceptionIsHandledTheSameAndNothingEverThrows() {
        primary.failure = new IllegalStateException("OOM command not allowed when used memory > 'maxmemory'");

        failOnce();

        assertThat(logs.list).hasSize(1);
        assertThat(logs.list.get(0).getFormattedMessage()).contains("IllegalStateException")
                .doesNotContain("OOM");
    }

    @Test
    void whenRedisIsBackAfterTheProbeIntervalOneInfoIsLoggedAndRedisIsUsedAgain() {
        primary.failure = new RedisConnectionFailureException("down");
        failOnce();
        primary.failure = null;

        now = now.plus(PROBE).minusMillis(1);
        failOnce();
        assertThat(logs.list.stream().filter(e -> e.getLevel() == Level.INFO)).isEmpty();
        assertThat(primary.real.size()).isZero();

        now = now.plusMillis(1);
        failOnce();
        failOnce();
        assertThat(logs.list.stream().filter(e -> e.getLevel() == Level.INFO)).hasSize(1);
        assertThat(primary.real.size()).isPositive();
        assertThat(logs.list.stream().filter(e -> e.getLevel() == Level.INFO).findFirst().get().getFormattedMessage())
                .isEqualTo("Sign-in throttle store reachable again");
    }

    @Test
    void aBlockStartedInMemoryStaysInForceAfterRecoveryUntilItEnds() {
        primary.failure = new RedisConnectionFailureException("down");
        for (int i = 0; i < 5; i++) {
            failOnce();
        }
        primary.failure = null;
        now = now.plus(Duration.ofMinutes(1));

        assertThat(store.admit(List.of(counter), "x", now)).isEqualTo(new Blocked(Duration.ofMinutes(14)));
        now = now.plus(Duration.ofMinutes(14));
        assertThat(store.admit(List.of(counter), "y", now)).isInstanceOf(Admitted.class);
    }

    @Test
    void failureCountsKeptInMemoryAreDroppedWhenRedisIsBack() {
        primary.failure = new RedisConnectionFailureException("down");
        for (int i = 0; i < 4; i++) {
            failOnce();
        }
        primary.failure = null;
        now = now.plus(PROBE);

        failOnce(); // Redis is back: the 4 failures held in memory are forgotten, this is the first one
        for (int i = 0; i < 3; i++) {
            failOnce();
        }
        assertThat(store.admit(List.of(counter), "z", now)).isInstanceOf(Admitted.class);
    }

    @Test
    void aSlowRedisCallDoesNotHoldUpOtherCallers() throws Exception {
        primary.holdAttempt = "slow";
        Counter other = new Counter("ADDRESS", "throttle:test:" + UUID.randomUUID(), 5, FIFTEEN, FIFTEEN);
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            java.util.concurrent.Future<?> slow = pool.submit(() -> store.admit(List.of(counter), "slow", now));
            assertThat(primary.entered.await(2, java.util.concurrent.TimeUnit.SECONDS)).isTrue(); // it waits in Redis

            java.util.concurrent.Future<AttemptStore.Admission> fast = pool.submit(
                    () -> store.admit(List.of(other), "fast", now));

            assertThat(fast.get(500, java.util.concurrent.TimeUnit.MILLISECONDS)).isInstanceOf(Admitted.class);
            assertThat(slow.isDone()).isFalse();
        } finally {
            primary.hold.countDown();
            pool.shutdown();
        }
    }

    @Test
    void aFailedReleaseMovesTheNextProbeSoTheNextAdmitDoesNotPayAnotherTimeout() {
        failOnce();
        primary.failure = new RedisConnectionFailureException("down");
        store.release(List.of(counter), "x", Set.of()); // Redis was still believed up: this call fails and switches
        primary.failure = null;

        // the next admit comes right after: it must not probe at once
        assertThat(store.admit(List.of(counter), "next", now)).isInstanceOf(Admitted.class);
        assertThat(logs.list.stream().filter(e -> e.getLevel() == Level.INFO)).isEmpty(); // no probe happened
    }

    @Test
    void aLateRedisSuccessThatWasNotAProbeDoesNotSwitchBackToRedis() throws Exception {
        primary.holdAttempt = "slow";
        Counter other = new Counter("ADDRESS", "throttle:test:" + UUID.randomUUID(), 5, FIFTEEN, FIFTEEN);
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(1);
        try {
            // started while Redis was believed up, and still waiting there
            java.util.concurrent.Future<?> slow = pool.submit(() -> store.admit(List.of(counter), "slow", now));
            assertThat(primary.entered.await(2, java.util.concurrent.TimeUnit.SECONDS)).isTrue();

            primary.failure = new RedisConnectionFailureException("down");
            store.admit(List.of(other), "fails", now); // switches to memory
            primary.failure = null;

            primary.hold.countDown();
            slow.get(2, java.util.concurrent.TimeUnit.SECONDS); // succeeds late, but was no probe

            assertThat(logs.list.stream().filter(e -> e.getLevel() == Level.INFO)).isEmpty();
            store.admit(List.of(other), "next", now); // before the next probe: answered from memory
            assertThat(logs.list.stream().filter(e -> e.getLevel() == Level.INFO)).isEmpty();
        } finally {
            primary.hold.countDown();
            pool.shutdown();
        }
    }
}
