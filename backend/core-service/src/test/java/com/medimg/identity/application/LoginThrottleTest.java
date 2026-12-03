package com.medimg.identity.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpHeaders;

import com.medimg.identity.infrastructure.InMemoryAttemptStore;
import com.medimg.shared.audit.AuditEvent;
import com.medimg.shared.audit.AuditEvent.Outcome;
import com.medimg.shared.web.ApiException;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

class LoginThrottleTest {

    private static final Duration FIFTEEN = Duration.ofMinutes(15);

    /** A clock moved by hand. */
    private static final class MutableClock extends Clock {
        Instant now = Instant.parse("2026-12-03T10:00:00Z");

        @Override
        public ZoneOffset getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(java.time.ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }
    }

    private final MutableClock clock = new MutableClock();
    private final List<Object> events = new ArrayList<>();
    private final Logger logger = (Logger) LoggerFactory.getLogger(LoginThrottle.class);
    private ListAppender<ILoggingEvent> logs;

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

    private static ThrottleProperties props(ThrottleProperties.Limit a, ThrottleProperties.Limit b,
                                            ThrottleProperties.Limit c, ThrottleProperties.Limit p) {
        return new ThrottleProperties(a, b, c, p, "", Duration.ofMillis(500), Duration.ofSeconds(5), 1000);
    }

    private static ThrottleProperties.Limit limit(int n, Duration block) {
        return new ThrottleProperties.Limit(n, FIFTEEN, block);
    }

    private LoginThrottle throttle(ThrottleProperties props) {
        return new LoginThrottle(new InMemoryAttemptStore(1000), new ThrottleKeys(props), props, events::add, clock);
    }

    private LoginThrottle defaults() {
        return throttle(props(limit(5, FIFTEEN), limit(20, FIFTEEN), limit(20, FIFTEEN), limit(5, FIFTEEN)));
    }

    private void failLogin(LoginThrottle t, String username, String address) {
        try (ThrottledAttempt attempt = t.admitLogin(username, address)) {
            attempt.failed(null, username);
        }
    }

    private static ApiException refused(Runnable action) {
        return (ApiException) catchThrowable(action);
    }

    private static Throwable catchThrowable(Runnable action) {
        try {
            action.run();
        } catch (Throwable e) {
            return e;
        }
        throw new AssertionError("expected the call to be refused");
    }

    private static long retryAfter(ApiException e) {
        return (Long) e.getBody().getProperties().get("retryAfterSeconds");
    }

    @Test
    void theSixthSignInFromOneAddressIsRefusedWith429AndTheWaitInSeconds() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 5; i++) {
            failLogin(t, "doctor", "203.0.113.7");
        }

        ApiException refusal = refused(() -> t.admitLogin("Doctor", "203.0.113.7"));

        assertThat(refusal.getStatusCode().value()).isEqualTo(429);
        assertThat(retryAfter(refusal)).isEqualTo(900);
        assertThat(refusal.getHeaders().getFirst(HttpHeaders.RETRY_AFTER)).isEqualTo("900");
    }

    @Test
    void theWaitIsRoundedUpToWholeSecondsAndNeverBelowOne() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 5; i++) {
            failLogin(t, "doctor", "203.0.113.7");
        }
        clock.now = clock.now.plus(FIFTEEN).minusMillis(1);

        assertThat(retryAfter(refused(() -> t.admitLogin("doctor", "203.0.113.7")))).isEqualTo(1);
        clock.now = clock.now.minusMillis(1500);
        assertThat(retryAfter(refused(() -> t.admitLogin("doctor", "203.0.113.7")))).isEqualTo(2);
    }

    @Test
    void anotherAddressIsNotHeldByTheAccountAddressCounter() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 5; i++) {
            failLogin(t, "doctor", "203.0.113.7");
        }

        t.admitLogin("doctor", "198.51.100.9").close();
    }

    @Test
    void anAddressThatFailedTwentyTimesOnManyAccountsIsRefusedForAnyAccount() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 20; i++) {
            failLogin(t, "user" + (i % 5), "203.0.113.7");
        }

        refused(() -> t.admitLogin("someone-else", "203.0.113.7"));
        t.admitLogin("someone-else", "198.51.100.9").close();
    }

    @Test
    void anAccountThatFailedTwentyTimesFromManyAddressesIsRefusedFromAnyAddress() {
        LoginThrottle t = defaults();
        for (int address = 1; address <= 4; address++) {
            for (int i = 0; i < 5; i++) {
                failLogin(t, "doctor", "203.0.113." + address);
            }
        }

        refused(() -> t.admitLogin("doctor", "198.51.100.200"));
    }

    @Test
    void oneAddressAloneCannotTripTheAccountCounter() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 5; i++) {
            failLogin(t, "doctor", "203.0.113.7");
        }
        for (int i = 0; i < 5; i++) {
            refused(() -> t.admitLogin("doctor", "203.0.113.7"));
        }

        // counter C holds only 5 of its 20: another address signs in to the same account
        t.admitLogin("doctor", "198.51.100.9").close();
    }

    @Test
    void whenSeveralCountersBlockTheLongestRemainingTimeIsSent() {
        // A (account + address) blocks for 10 min, B (address) for 30 min: B started later but lasts longer
        LoginThrottle t = throttle(props(limit(2, Duration.ofMinutes(10)), limit(3, Duration.ofMinutes(30)),
                limit(100, FIFTEEN), limit(5, FIFTEEN)));
        failLogin(t, "u", "203.0.113.7");
        failLogin(t, "u", "203.0.113.7"); // A blocks (10 min); B holds 2
        failLogin(t, "v", "203.0.113.7"); // B reaches 3 and blocks (30 min)

        assertThat(retryAfter(refused(() -> t.admitLogin("u", "203.0.113.7")))).isEqualTo(1800);
        clock.now = clock.now.plus(Duration.ofMinutes(5));
        assertThat(retryAfter(refused(() -> t.admitLogin("u", "203.0.113.7")))).isEqualTo(1500);
        clock.now = clock.now.plus(Duration.ofMinutes(6)); // A has ended, B has not
        assertThat(retryAfter(refused(() -> t.admitLogin("u", "203.0.113.7")))).isEqualTo(1140);
    }

    @Test
    void anAttemptBeyondTheLimitInFlightGets429WithOneSecondAndWritesNothing() {
        LoginThrottle t = defaults();
        List<ThrottledAttempt> inFlight = new ArrayList<>();
        for (int i = 0; i < 5; i++) {
            inFlight.add(t.admitLogin("doctor", "203.0.113.7"));
        }

        ApiException busy = refused(() -> t.admitLogin("doctor", "203.0.113.7"));

        assertThat(retryAfter(busy)).isEqualTo(1);
        assertThat(events).isEmpty();
        assertThat(logs.list).isEmpty();
        inFlight.forEach(ThrottledAttempt::close);
        t.admitLogin("doctor", "203.0.113.7").close();
    }

    @Test
    void theFifthFailureStartsABlockWithOneAuditEventAndOneWarnWithoutPersonalData() {
        LoginThrottle t = defaults();
        String username = "Dr-" + UUID.randomUUID();
        String address = "203.0.113.7";
        UUID userId = UUID.randomUUID();
        for (int i = 0; i < 4; i++) {
            failLogin(t, username, address);
        }
        assertThat(events).isEmpty();

        try (ThrottledAttempt attempt = t.admitLogin(username, address)) {
            attempt.failed(userId, username);
        }

        assertThat(events).hasSize(1);
        AuditEvent event = (AuditEvent) events.get(0);
        assertThat(event.action()).isEqualTo("LOGIN_THROTTLED");
        assertThat(event.outcome()).isEqualTo(Outcome.FAILURE);
        assertThat(event.username()).isEqualTo(username);
        assertThat(event.userId()).isEqualTo(userId);
        assertThat(event.detail()).containsEntry("scope", "ACCOUNT_ADDRESS").containsEntry("failures", 5)
                .containsEntry("blockSeconds", 900L);
        assertThat(logs.list).hasSize(1);
        ILoggingEvent line = logs.list.get(0);
        assertThat(line.getFormattedMessage())
                .isEqualTo("Sign-in throttle: block started (scope=ACCOUNT_ADDRESS, failures=5, blockSeconds=900)");
        assertThat(line.getFormattedMessage()).doesNotContain(username).doesNotContain(address);
        assertThat(line.getThrowableProxy()).isNull();
    }

    @Test
    void oneFailureThatStartsTwoBlocksWritesTwoEventsAndTwoLines() {
        LoginThrottle t = defaults();
        for (int address = 1; address <= 4; address++) {
            for (int i = 0; i < (address == 4 ? 4 : 5); i++) {
                failLogin(t, "doctor", "203.0.113." + address);
            }
        }
        events.clear();
        logs.list.clear();

        failLogin(t, "doctor", "203.0.113.4"); // 5th on A from address 4 and 20th on the account

        assertThat(events).extracting(e -> ((AuditEvent) e).detail().get("scope"))
                .containsExactlyInAnyOrder("ACCOUNT_ADDRESS", "ACCOUNT");
        assertThat(logs.list).hasSize(2);
    }

    @Test
    void aSuccessfulSignInClearsTheAccountCountersButNotTheAddressCounter() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 4; i++) {
            failLogin(t, "doctor", "203.0.113.7");
        }
        try (ThrottledAttempt attempt = t.admitLogin("doctor", "203.0.113.7")) {
            attempt.succeeded();
        }

        for (int i = 0; i < 5; i++) {
            failLogin(t, "doctor", "203.0.113.7"); // A restarted at zero: five 401s, then block
        }
        refused(() -> t.admitLogin("doctor", "203.0.113.7"));
        assertThat(events).hasSize(1);
    }

    @Test
    void aSuccessDoesNotResetTheAddressCount() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 19; i++) {
            failLogin(t, "user" + i, "203.0.113.7");
        }
        try (ThrottledAttempt attempt = t.admitLogin("demo", "203.0.113.7")) {
            attempt.succeeded();
        }

        failLogin(t, "other", "203.0.113.7"); // the 20th: the success between did not clear B

        refused(() -> t.admitLogin("demo", "203.0.113.7"));
    }

    @Test
    void anAttemptClosedWithoutAnOutcomeDoesNotCount() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 10; i++) {
            t.admitLogin("doctor", "203.0.113.7").close();
        }

        t.admitLogin("doctor", "203.0.113.7").close();
        assertThat(events).isEmpty();
    }

    @Test
    void thePasswordChangeCounterIsPerUserAndSeparateFromSignIn() {
        LoginThrottle t = defaults();
        UUID user = UUID.randomUUID();
        for (int i = 0; i < 5; i++) {
            try (ThrottledAttempt attempt = t.admitPasswordChange(user)) {
                attempt.failed(user, "doctor");
            }
        }

        refused(() -> t.admitPasswordChange(user));
        t.admitPasswordChange(UUID.randomUUID()).close();
        t.admitLogin("doctor", "203.0.113.7").close();
        assertThat(events).hasSize(1);
        assertThat(((AuditEvent) events.get(0)).detail()).containsEntry("scope", "PASSWORD_CHANGE");

        // and the other way round: sign-in blocks do not touch the password change counter
        UUID other = UUID.randomUUID();
        for (int i = 0; i < 5; i++) {
            failLogin(t, "nurse", "203.0.113.8");
        }
        t.admitPasswordChange(other).close();
    }

    @Test
    void aSuccessfulPasswordChangeClearsItsCounter() {
        LoginThrottle t = defaults();
        UUID user = UUID.randomUUID();
        for (int i = 0; i < 4; i++) {
            try (ThrottledAttempt attempt = t.admitPasswordChange(user)) {
                attempt.failed(user, "doctor");
            }
        }
        try (ThrottledAttempt attempt = t.admitPasswordChange(user)) {
            attempt.succeeded();
        }

        for (int i = 0; i < 4; i++) {
            try (ThrottledAttempt attempt = t.admitPasswordChange(user)) {
                attempt.failed(user, "doctor");
            }
        }
        t.admitPasswordChange(user).close();
    }

    @Test
    void aRefusalIsA429ApiException() {
        LoginThrottle t = defaults();
        for (int i = 0; i < 5; i++) {
            failLogin(t, "doctor", "203.0.113.7");
        }

        assertThatThrownBy(() -> t.admitLogin("doctor", "203.0.113.7")).isInstanceOf(ApiException.class);
    }
}
