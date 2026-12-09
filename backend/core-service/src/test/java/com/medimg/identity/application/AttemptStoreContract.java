package com.medimg.identity.application;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.identity.application.AttemptStore.Admitted;
import com.medimg.identity.application.AttemptStore.Blocked;
import com.medimg.identity.application.AttemptStore.Busy;
import com.medimg.identity.application.AttemptStore.Counter;
import com.medimg.identity.application.AttemptStore.StartedBlock;

/**
 * The rules every {@link AttemptStore} keeps. Subclasses supply the store; the clock is {@link #now}, moved by hand
 * (block ends are values, so a real Redis with real TTLs behaves the same).
 */
public abstract class AttemptStoreContract {

    protected static final Duration FIFTEEN = Duration.ofMinutes(15);

    protected Instant now = Instant.parse("2026-12-03T10:00:00Z");

    protected abstract AttemptStore store();

    private final String run = UUID.randomUUID().toString().substring(0, 8);

    protected Counter counter(String scope, String name, int limit, Duration block) {
        return new Counter(scope, "throttle:test:" + run + ":" + name, limit, FIFTEEN, block);
    }

    private List<Counter> accountAddressOnly() {
        return List.of(counter("ACCOUNT_ADDRESS", "a", 5, FIFTEEN));
    }

    private static String id() {
        return UUID.randomUUID().toString();
    }

    /** Admit and fail one attempt; returns the blocks it started. */
    private List<StartedBlock> failOnce(List<Counter> counters) {
        String attempt = id();
        assertThat(store().admit(counters, attempt, now)).isInstanceOf(Admitted.class);
        return store().fail(counters, attempt, now);
    }

    @Test
    void theFifthFailureStartsOneBlockAndTheNextAttemptIsRefusedWithoutLengthening() {
        List<Counter> counters = accountAddressOnly();
        for (int i = 0; i < 4; i++) {
            assertThat(failOnce(counters)).isEmpty();
        }

        assertThat(failOnce(counters)).containsExactly(new StartedBlock("ACCOUNT_ADDRESS", 5, FIFTEEN));
        assertThat(store().admit(counters, id(), now)).isEqualTo(new Blocked(FIFTEEN));
        for (int i = 0; i < 10; i++) {
            assertThat(store().admit(counters, id(), now)).isEqualTo(new Blocked(FIFTEEN));
        }
        now = now.plus(Duration.ofMinutes(1));
        assertThat(store().admit(counters, id(), now)).isEqualTo(new Blocked(Duration.ofMinutes(14)));

        now = now.plus(Duration.ofMinutes(14));
        assertThat(store().admit(counters, id(), now)).isInstanceOf(Admitted.class);
    }

    @Test
    void afterTheBlockTheCountStartsFromZero() {
        List<Counter> counters = accountAddressOnly();
        for (int i = 0; i < 5; i++) {
            failOnce(counters);
        }
        now = now.plus(FIFTEEN);

        for (int i = 0; i < 4; i++) {
            assertThat(failOnce(counters)).isEmpty();
        }
        assertThat(store().admit(counters, id(), now)).isInstanceOf(Admitted.class);
    }

    @Test
    void failuresOlderThanTheWindowStopCounting() {
        List<Counter> counters = accountAddressOnly();
        for (int i = 0; i < 4; i++) {
            failOnce(counters);
        }
        now = now.plus(FIFTEEN).plusMillis(1);

        for (int i = 0; i < 4; i++) {
            assertThat(failOnce(counters)).isEmpty();
        }
    }

    @Test
    void aReleasedAttemptDoesNotCount() {
        List<Counter> counters = accountAddressOnly();
        for (int i = 0; i < 4; i++) {
            failOnce(counters);
        }
        String successful = id();
        assertThat(store().admit(counters, successful, now)).isInstanceOf(Admitted.class);
        store().release(counters, successful, Set.of());

        String next = id();
        assertThat(store().admit(counters, next, now)).isInstanceOf(Admitted.class);
        assertThat(store().fail(counters, next, now)).hasSize(1);
    }

    @Test
    void releasingWithClearDeletesThoseCountersAndKeepsTheOthers() {
        Counter a = counter("ACCOUNT_ADDRESS", "ca", 5, FIFTEEN);
        Counter b = counter("ADDRESS", "cb", 4, FIFTEEN);
        List<Counter> counters = List.of(a, b);
        for (int i = 0; i < 3; i++) {
            assertThat(failOnce(counters)).isEmpty();
        }
        String success = id();
        assertThat(store().admit(counters, success, now)).isInstanceOf(Admitted.class);
        store().release(counters, success, Set.of("ACCOUNT_ADDRESS"));

        // B still holds its 3 failures: the next one is its 4th. A was cleared: it holds 1.
        assertThat(failOnce(counters)).containsExactly(new StartedBlock("ADDRESS", 4, FIFTEEN));
    }

    @Test
    void moreAttemptsInFlightThanTheLimitAreBusyUntilOneIsReleased() {
        List<Counter> counters = accountAddressOnly();
        String first = id();
        for (int i = 0; i < 5; i++) {
            assertThat(store().admit(counters, i == 0 ? first : id(), now)).isInstanceOf(Admitted.class);
        }

        assertThat(store().admit(counters, id(), now)).isInstanceOf(Busy.class);
        store().release(counters, first, Set.of());
        assertThat(store().admit(counters, id(), now)).isInstanceOf(Admitted.class);
    }

    @Test
    void whenTwoCountersAreBlockedTheLongestRemainingTimeIsAnswered() {
        Counter x = counter("ADDRESS", "x", 1, Duration.ofMinutes(15));
        Counter y = counter("ACCOUNT", "y", 1, Duration.ofMinutes(30));
        failOnce(List.of(y));
        now = now.plus(Duration.ofMinutes(10));
        failOnce(List.of(x));

        // x has 15 min left, y has 20 min left.
        assertThat(store().admit(List.of(x, y), id(), now)).isEqualTo(new Blocked(Duration.ofMinutes(20)));
    }

    @Test
    void aFailureOnABlockedCounterAddsNothingAndAFailureCountsOnlyOnce() {
        List<Counter> counters = accountAddressOnly();
        for (int i = 0; i < 4; i++) {
            failOnce(counters);
        }
        String last = id();
        assertThat(store().admit(counters, last, now)).isInstanceOf(Admitted.class);
        assertThat(store().fail(counters, last, now)).hasSize(1);
        assertThat(store().fail(counters, last, now)).isEmpty();

        now = now.plus(Duration.ofMinutes(1));
        assertThat(store().fail(counters, id(), now)).isEmpty();
        assertThat(store().admit(counters, id(), now)).isEqualTo(new Blocked(Duration.ofMinutes(14)));
    }
}
