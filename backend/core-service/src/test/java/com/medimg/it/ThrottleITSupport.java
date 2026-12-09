package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;

import tools.jackson.databind.JsonNode;

/**
 * Helpers of the throttle ITs. Each test plays its own clients through X-Forwarded-For (the test client connects from
 * loopback, a trusted proxy) with TEST-NET addresses and unique usernames, so no test shares a counter with another.
 */
abstract class ThrottleITSupport extends IntegrationTest {

    @Autowired
    protected JdbcTemplate jdbc;

    /** One answer of {@code POST /auth/login}, with the header the shared {@code Response} does not keep. */
    protected record Attempt(int status, JsonNode body, String retryAfter, String contentType) {
        long retryAfterSeconds() {
            return body.get("retryAfterSeconds").asLong();
        }
    }

    protected Attempt signIn(String username, String password, String address) {
        try {
            HttpResponse<String> r = raw.send(HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/api/v1/auth/login"))
                    .header("Content-Type", "application/json").header("X-Forwarded-For", address)
                    .POST(HttpRequest.BodyPublishers.ofString(
                            json.writeValueAsString(Map.of("username", username, "password", password))))
                    .build(), HttpResponse.BodyHandlers.ofString());
            return new Attempt(r.statusCode(), json.readTree(r.body()), r.headers().firstValue("Retry-After").orElse(null),
                    r.headers().firstValue("Content-Type").orElse(null));
        } catch (IOException | InterruptedException e) {
            throw new IllegalStateException(e);
        }
    }

    /** A password that is wrong for every account: a fresh one. */
    protected Attempt wrong(String username, String address) {
        return signIn(username, freshPassword(), address);
    }

    protected void failTimes(int times, String username, String address) {
        for (int i = 0; i < times; i++) {
            assertThat(wrong(username, address).status()).as("failure %d of %s", i + 1, username).isEqualTo(401);
        }
    }

    protected long audit(String action, String username) {
        return jdbc.queryForObject("select count(*) from audit_log where action = ? and username = ?", Long.class,
                action, username);
    }

    protected long audit(String action, String username, String scope) {
        return jdbc.queryForObject(
                "select count(*) from audit_log where action = ? and username = ? and detail ->> 'scope' = ?", Long.class,
                action, username, scope);
    }

    /**
     * Audit rows are written asynchronously. After waiting for the rows a test expects, this makes one more audited
     * call and waits for its row too, so that an assertion that something was <em>not</em> written is not just early.
     */
    protected void settleAudit() {
        String marker = uniqueUsername("settle");
        wrong(marker, "192.0.2." + (1 + (int) (Math.random() * 250)));
        await().atMost(Duration.ofSeconds(10)).until(() -> audit("LOGIN_FAILED", marker) == 1);
    }


    /** Criterion 12: every throttle key expires. */
    @AfterEach
    void everyThrottleKeyExpires() {
        Set<String> keys = redis.keys("throttle:*");
        for (String key : keys) {
            Long ttl = redis.getExpire(key, TimeUnit.MILLISECONDS);
            assertThat(ttl).as("PTTL of %s", key).isNotEqualTo(-1L);
        }
    }
}
