package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.RepeatedTest;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;

import com.medimg.identity.application.AttemptStore;
import com.medimg.identity.infrastructure.FallbackAttemptStore;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import tools.jackson.databind.JsonNode;

/** Sign-in throttling with the production limits (5 per account and address, 20 per address, 20 per account). */
class SignInThrottleIT extends ThrottleITSupport {

    private static final String X = "203.0.113.10";
    private static final String Y = "203.0.113.11";
    private static final String Z = "203.0.113.12";

    @Autowired
    List<AttemptStore> stores;

    private record Account(String username, String password) {
    }

    private Account account() {
        String username = uniqueUsername("thr");
        String password = freshPassword();
        createActiveUserWithPassword(username, password, "DOCTOR");
        return new Account(username, password);
    }

    @Test
    void theOnlyStoreBeanIsTheFallbackStore() {
        assertThat(stores).hasSize(1);
        assertThat(stores.get(0)).isInstanceOf(FallbackAttemptStore.class);
    }

    // criterion 1
    @Test
    void afterFiveWrongPasswordsEvenTheRightOneGets429AndNoToken() {
        Account a = account();
        failTimes(5, a.username(), X);

        Attempt refused = signIn(a.username(), a.password(), X);

        assertThat(refused.status()).isEqualTo(429);
        assertThat(refused.body().has("accessToken")).isFalse();
    }

    // criterion 2
    @Test
    void anUnknownUserAndALockedAccountAreRefusedWithTheSameAnswerAsARealOne() {
        Account real = account();
        Account locked = account();
        String lockedId = jdbc.queryForObject("select id::text from app_user where username = ?", String.class,
                locked.username());
        assertThat(post("/admin/users/" + lockedId + "/lock", login("admin"), null).status()).isEqualTo(200);
        String unknown = uniqueUsername("ghost");

        List<Attempt> answers = new ArrayList<>();
        for (String username : List.of(real.username(), locked.username(), unknown)) {
            failTimes(5, username, X);
            answers.add(signIn(username, freshPassword(), X));
        }

        for (Attempt a : answers) {
            assertThat(a.status()).isEqualTo(429);
            assertThat(a.contentType()).startsWith("application/problem+json");
            assertThat(a.body().get("type").asString()).isEqualTo(answers.get(0).body().get("type").asString());
            assertThat(a.body().get("title")).isEqualTo(answers.get(0).body().get("title"));
            assertThat(a.body().get("detail")).isEqualTo(answers.get(0).body().get("detail"));
            assertThat(Long.parseLong(a.retryAfter())).isEqualTo(a.retryAfterSeconds());
            assertThat(Math.abs(a.retryAfterSeconds() - answers.get(0).retryAfterSeconds())).isLessThanOrEqualTo(30);
        }
        assertThat(answers.get(0).body().get("type").asString()).endsWith("/problems/too-many-attempts");
        assertThat(answers.get(0).body().has("accessToken")).isFalse();
        // the exact body, which Nginx's own 429 copies: Spring adds the request path as the instance
        assertThat(answers.get(0).body().propertyNames()).containsExactlyInAnyOrder("type", "title", "status", "detail",
                "instance", "retryAfterSeconds");
        assertThat(answers.get(0).body().get("instance").asString()).isEqualTo("/api/v1/auth/login");
        assertThat(answers.get(0).body().get("status").asInt()).isEqualTo(429);
        assertThat(answers.get(0).body().get("title").asString()).isEqualTo("Too many attempts");
        assertThat(answers.get(0).body().get("detail").asString()).isEqualTo("Too many attempts. Try again later.");
    }

    // criterion 3 and 5 (a single address never trips the account counter)
    @Test
    void theAccountCounterIsPerAddressAndTheUsernameIsNormalised() {
        Account a = account();
        String lower = a.username().toLowerCase();
        for (String typed : List.of(lower.toUpperCase(), " " + lower + " ", lower, lower.toUpperCase(), lower)) {
            assertThat(wrong(typed, X).status()).isEqualTo(401);
        }

        assertThat(signIn(a.username(), a.password(), X).status()).isEqualTo(429);
        Attempt fromElsewhere = signIn(a.username(), a.password(), Y);
        assertThat(fromElsewhere.status()).isEqualTo(200);
    }

    // criterion 4
    @Test
    void anAddressThatFailsTwentyTimesOnManyAccountsIsRefusedForAnyAccount() {
        Account victim = account();
        for (int i = 0; i < 5; i++) {
            failTimes(4, uniqueUsername("spray"), X);
        }

        assertThat(signIn(victim.username(), victim.password(), X).status()).isEqualTo(429);
        assertThat(signIn(victim.username(), victim.password(), Y).status()).isEqualTo(200);
    }

    // criterion 5, 22 (two blocks from one failure)
    @Test
    void anAccountGuessedFromFourAddressesIsRefusedFromAFifthAndTheLastFailureStartsTwoBlocks() {
        Account a = account();
        String lower = a.username();
        failTimes(5, lower, "198.51.100.1");
        failTimes(5, lower, "198.51.100.2");
        failTimes(5, lower, "198.51.100.3");
        failTimes(4, lower, "198.51.100.4");
        await().atMost(Duration.ofSeconds(10)).until(() -> audit("LOGIN_THROTTLED", lower, "ACCOUNT_ADDRESS") == 3);
        assertThat(audit("LOGIN_THROTTLED", lower, "ACCOUNT")).isZero();

        failTimes(1, lower, "198.51.100.4"); // the 5th from this address and the 20th on the account

        await().atMost(Duration.ofSeconds(10)).until(() -> audit("LOGIN_THROTTLED", lower) == 5);
        assertThat(audit("LOGIN_THROTTLED", lower, "ACCOUNT_ADDRESS")).isEqualTo(4);
        assertThat(audit("LOGIN_THROTTLED", lower, "ACCOUNT")).isEqualTo(1);
        assertThat(signIn(a.username(), a.password(), "198.51.100.5").status()).isEqualTo(429);
    }

    // criterion 6
    @Test
    void aSuccessClearsTheAccountCountersButNotTheAddressCounter() {
        Account a = account();
        failTimes(4, a.username(), X);
        assertThat(signIn(a.username(), a.password(), X).status()).isEqualTo(200);
        failTimes(5, a.username(), X);
        assertThat(wrong(a.username(), X).status()).isEqualTo(429);

        Account b = account();
        failTimes(2, uniqueUsername("a"), Z);
        failTimes(4, uniqueUsername("b"), Z);
        failTimes(4, uniqueUsername("c"), Z);
        assertThat(signIn(b.username(), b.password(), Z).status()).isEqualTo(200);
        failTimes(4, uniqueUsername("d"), Z);
        failTimes(4, uniqueUsername("e"), Z);
        failTimes(2, uniqueUsername("f"), Z);

        assertThat(signIn(b.username(), b.password(), Z).status()).isEqualTo(429);
    }

    // criterion 8 and 5 of the busy answer
    @RepeatedTest(2)
    void twentyParallelGuessesCannotBeatTheLimitAndSuccessesNeverCount() throws Exception {
        Account a = account();
        List<Attempt> answers = parallel(20, () -> wrong(a.username(), X));

        long unauthorized = answers.stream().filter(r -> r.status() == 401).count();
        assertThat(answers).allSatisfy(r -> assertThat(r.status()).isIn(401, 429));
        assertThat(unauthorized).isBetween(1L, 5L);
        // a busy refusal waits 1 second; a refusal by a block waits about 15 minutes
        assertThat(answers.stream().filter(r -> r.status() == 429)).allSatisfy(
                r -> assertThat(r.retryAfterSeconds() == 1 || (r.retryAfterSeconds() >= 800 && r.retryAfterSeconds() <= 900))
                        .as("retryAfterSeconds %d", r.retryAfterSeconds()).isTrue());
        await().atMost(Duration.ofSeconds(10)).until(() -> audit("LOGIN_FAILED", a.username()) == unauthorized);
        settleAudit();
        assertThat(audit("LOGIN_FAILED", a.username())).isEqualTo(unauthorized).isLessThanOrEqualTo(5);
        assertThat(audit("LOGIN_THROTTLED", a.username())).isLessThanOrEqualTo(1);

        Account b = account();
        List<Attempt> successes = parallel(10, () -> signIn(b.username(), b.password(), Z));
        assertThat(successes).noneMatch(r -> r.status() == 401);
        assertThat(successes).anyMatch(r -> r.status() == 200);
        for (int i = 0; i < 5; i++) {
            failTimes(4, uniqueUsername("p"), Z);
        }
        assertThat(wrong(uniqueUsername("q"), Z).status()).isEqualTo(429);
    }

    // criterion 9
    @Test
    void blankFieldsAreNotCountedAndAnOverlongPasswordIs() {
        Account a = account();
        assertThat(signIn("", a.password(), X).status()).isEqualTo(400);
        assertThat(signIn(a.username(), "", X).status()).isEqualTo(400);
        failTimes(4, a.username(), X);
        assertThat(signIn(a.username(), "x".repeat(73), X).status()).isEqualTo(401);

        Attempt first = signIn(a.username(), a.password(), X);
        assertThat(first.status()).isEqualTo(429);
        for (int i = 0; i < 5; i++) {
            assertThat(signIn(a.username(), a.password(), X).retryAfterSeconds()).isLessThanOrEqualTo(first.retryAfterSeconds());
        }
        await().atMost(Duration.ofSeconds(10)).until(() -> audit("LOGIN_FAILED", a.username()) == 5);
        settleAudit();
        assertThat(audit("LOGIN_FAILED", a.username())).isEqualTo(5);
    }

    // criterion 10
    @Test
    void headerAndBodyAgreeAndTheLongestRemainingTimeIsSent() {
        Account first = account();
        failTimes(5, first.username(), X); // counter A of the first account blocks first
        Instant afterA = Instant.now();
        for (int i = 0; i < 3; i++) {
            failTimes(5, uniqueUsername("later"), X); // the 20th failure of the address blocks it later
        }

        Attempt both = signIn(first.username(), first.password(), X);
        Attempt addressOnly = signIn(uniqueUsername("other"), freshPassword(), X);

        assertThat(both.status()).isEqualTo(429);
        assertThat(Long.parseLong(both.retryAfter())).isEqualTo(both.retryAfterSeconds());
        assertThat(Math.abs(both.retryAfterSeconds() - addressOnly.retryAfterSeconds())).isLessThanOrEqualTo(1);
        // longer than the first block alone would still last
        long firstBlockAloneLeft = 900 - Duration.between(afterA, Instant.now()).toSeconds();
        assertThat(both.retryAfterSeconds()).isGreaterThan(firstBlockAloneLeft);
    }

    // criterion 22
    @Test
    void oneAuditRowPerBlockWithUsernameAsTypedAndNoRowForRefusedRequests() {
        Account a = account();
        String typed = a.username().toUpperCase();
        for (int i = 0; i < 5; i++) {
            assertThat(wrong(typed, "198.51.100.77").status()).isEqualTo(401);
        }
        String ghost = uniqueUsername("Ghost");
        failTimes(5, ghost, "198.51.100.78");

        await().atMost(Duration.ofSeconds(10)).until(
                () -> audit("LOGIN_THROTTLED", typed) == 1 && audit("LOGIN_THROTTLED", ghost) == 1);
        for (int i = 0; i < 3; i++) {
            assertThat(wrong(typed, "198.51.100.77").status()).isEqualTo(429);
            assertThat(wrong(ghost, "198.51.100.78").status()).isEqualTo(429);
        }
        settleAudit();

        assertThat(audit("LOGIN_THROTTLED", typed)).isEqualTo(1);
        assertThat(audit("LOGIN_THROTTLED", ghost)).isEqualTo(1);
        assertThat(jdbc.queryForObject("select user_id from audit_log where action = 'LOGIN_THROTTLED' and username = ?",
                String.class, ghost)).isNull();
        Map<String, Object> row = jdbc.queryForMap(
                "select outcome, host(ip) as ip, detail ->> 'scope' as scope, detail ->> 'failures' as failures,"
                        + " detail ->> 'blockSeconds' as seconds, resource_type from audit_log"
                        + " where action = 'LOGIN_THROTTLED' and username = ?", typed);
        assertThat(row).containsEntry("outcome", "FAILURE").containsEntry("ip", "198.51.100.77")
                .containsEntry("scope", "ACCOUNT_ADDRESS").containsEntry("failures", "5")
                .containsEntry("seconds", "900").containsEntry("resource_type", "USER");
        assertThat(audit("LOGIN_FAILED", typed)).isEqualTo(5);
    }

    // criterion 23 and 10 of the log rule
    @Test
    void noThrottleLogLineHoldsThePasswordTheUsernameTheAddressOrATokenAndNoneCarriesAThrowable() {
        Logger identity = (Logger) LoggerFactory.getLogger("com.medimg.identity");
        ListAppender<ILoggingEvent> logs = new ListAppender<>();
        logs.start();
        identity.addAppender(logs);
        try {
            Account a = account();
            Attempt ok = signIn(a.username(), a.password(), Y);
            String refreshToken = ok.body().get("refreshToken").asString();
            String wrongPassword = freshPassword();
            for (int i = 0; i < 5; i++) {
                signIn(a.username(), wrongPassword, X);
            }
            signIn(a.username(), a.password(), X);

            List<ILoggingEvent> events = List.copyOf(logs.list);
            assertThat(events.stream().filter(e -> e.getLoggerName().endsWith("LoginThrottle"))).hasSize(1);
            for (ILoggingEvent event : events) {
                String text = event.getFormattedMessage() + (event.getThrowableProxy() == null ? ""
                        : event.getThrowableProxy().getMessage());
                for (String secret : Set.of(a.password(), wrongPassword, a.username(), a.username().toUpperCase(), X, Y,
                        refreshToken, ok.body().get("accessToken").asString())) {
                    assertThat(text).as("log line of %s", event.getLoggerName()).doesNotContain(secret);
                }
                if (event.getLoggerName().contains("Throttle") || event.getLoggerName().contains("AttemptStore")) {
                    assertThat(event.getThrowableProxy()).isNull();
                }
            }
        } finally {
            identity.detachAppender(logs);
        }
    }

    // criterion 12
    @Test
    void theKeysHoldNoPlainUsernameOrAddressAndExpireWithinTheirWindow() {
        Account a = account();
        failTimes(5, a.username(), X);

        Set<String> keys = redis.keys("throttle:*");
        assertThat(keys).isNotEmpty();
        for (String key : keys) {
            Long ttl = redis.getExpire(key, TimeUnit.MILLISECONDS);
            assertThat(ttl).as("PTTL of %s", key).isPositive().isLessThanOrEqualTo(Duration.ofMinutes(15).toMillis());
            assertThat(key).doesNotContain(a.username()).doesNotContain(a.username().toLowerCase()).doesNotContain(X);
            if ("zset".equals(redis.type(key).code())) {
                assertThat(redis.opsForZSet().range(key, 0, -1)).allSatisfy(
                        member -> assertThat(member).doesNotContain(a.username()).doesNotContain(X));
            }
        }
    }

    // IPv6: one host owns a /64
    @Test
    void anIpv6ClientIsCountedPerSixtyFourBitPrefix() {
        Account a = account();
        failTimes(5, a.username(), "2001:db8:1:2:aaaa::1");

        assertThat(signIn(a.username(), a.password(), "2001:db8:1:2:bbbb::9").status()).isEqualTo(429);
        assertThat(signIn(a.username(), a.password(), "2001:db8:1:3::1").status()).isEqualTo(200);
    }

    private List<Attempt> parallel(int count, java.util.function.Supplier<Attempt> request) throws Exception {
        try (ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<Attempt>> futures = new ArrayList<>();
            for (int i = 0; i < count; i++) {
                futures.add(pool.submit(request::get));
            }
            List<Attempt> answers = new ArrayList<>();
            for (Future<Attempt> f : futures) {
                answers.add(f.get(60, TimeUnit.SECONDS));
            }
            return answers;
        }
    }
}
