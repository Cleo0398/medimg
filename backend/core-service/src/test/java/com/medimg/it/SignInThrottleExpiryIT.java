package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.time.Instant;

import org.junit.jupiter.api.Test;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.TestPropertySource;

/**
 * Windows and blocks of 5 seconds (a second Spring context; the limits stay at their defaults). Five BCrypt checks of
 * cost 12 can take about 2 seconds on a CI runner, hence 5 seconds and not less.
 *
 * <p>The context is closed after this class: left alive, its stream consumers would take worker results meant for
 * the main context, and the upload and prediction tests that run later would wait for them in vain.
 */
@DirtiesContext
@TestPropertySource(properties = {
        "app.security.throttle.account-address.window=5s", "app.security.throttle.account-address.block=5s",
        "app.security.throttle.address.window=5s", "app.security.throttle.address.block=5s",
        "app.security.throttle.account.window=5s", "app.security.throttle.account.block=5s",
        "app.security.throttle.password-change.window=5s", "app.security.throttle.password-change.block=5s"})
class SignInThrottleExpiryIT extends ThrottleITSupport {

    private static final String X = "203.0.113.20";

    // criterion 1, after the block
    @Test
    void whenTheBlockEndsTheRightPasswordSignsInAndAWrongOneIsA401AgainFromZero() {
        String username = uniqueUsername("exp");
        String password = freshPassword();
        createActiveUserWithPassword(username, password, "DOCTOR");
        failTimes(5, username, X);
        assertThat(signIn(username, password, X).status()).isEqualTo(429);

        await().atMost(Duration.ofSeconds(15)).pollInterval(Duration.ofMillis(500))
                .until(() -> wrong(username, X).status() == 401);

        assertThat(signIn(username, password, X).status()).isEqualTo(200);
    }

    // criterion 7
    @Test
    void failuresOlderThanTheWindowStopCounting() {
        String username = uniqueUsername("exp");
        failTimes(4, username, X);

        await().pollDelay(Duration.ofMillis(5500)).atMost(Duration.ofSeconds(8)).until(() -> true);

        failTimes(4, username, X);
    }

    // criterion 9: retrying during a block does not lengthen it
    @Test
    void requestsDuringABlockDoNotLengthenIt() {
        String username = uniqueUsername("exp");
        failTimes(5, username, X);
        Instant blockedAt = Instant.now();

        for (int i = 0; i < 4; i++) {
            assertThat(wrong(username, X).status()).isEqualTo(429);
        }

        await().atMost(Duration.ofSeconds(10)).pollInterval(Duration.ofMillis(300))
                .until(() -> wrong(username, X).status() == 401);
        assertThat(Duration.between(blockedAt, Instant.now())).isLessThan(Duration.ofSeconds(8));
    }
}
