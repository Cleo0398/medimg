package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;

/** Wrong current passwords on {@code POST /me/password}: 5 per user within 15 minutes, then 429. */
class PasswordChangeThrottleIT extends ThrottleITSupport {

    private static final String X = "203.0.113.30";

    private Response change(String token, String current, String next) {
        return post("/me/password", token, Map.of("currentPassword", current, "newPassword", next));
    }

    private void wrongCurrent(String token, int times) {
        for (int i = 0; i < times; i++) {
            Response r = change(token, freshPassword(), freshPassword());
            assertThat(r.status()).isEqualTo(422);
            assertThat(r.body().get("type").asString()).endsWith("/problems/wrong-current-password");
        }
    }

    // criterion 11
    @Test
    void afterFiveWrongCurrentPasswordsTheRightOneIsRefusedAndNothingChangesNorEndsTheSession() {
        String username = uniqueUsername("pwd");
        String password = freshPassword();
        Session s = createActiveUserWithPassword(username, password, "DOCTOR");
        wrongCurrent(s.accessToken(), 5);

        Response refused = change(s.accessToken(), password, freshPassword());

        assertThat(refused.status()).isEqualTo(429);
        assertThat(refused.body().get("type").asString()).endsWith("/problems/too-many-attempts");
        assertThat(get("/me", s.accessToken()).status()).isEqualTo(200);
        assertThat(signIn(username, password, X).status()).isEqualTo(200); // the old password still works
        // sign-in counters do not feed this counter and the other way round
        Session other = createActiveUserWithPassword(uniqueUsername("pwd"), freshPassword(), "DOCTOR");
        failTimes(5, other.user().get("username").asString(), X);
        assertThat(change(other.accessToken(), freshPassword(), freshPassword()).status()).isEqualTo(422);
    }

    @Test
    void aSuccessfulChangeClearsTheCount() {
        String password = freshPassword();
        Session s = createActiveUserWithPassword(uniqueUsername("pwd"), password, "DOCTOR");
        wrongCurrent(s.accessToken(), 4);
        String next = freshPassword();
        assertThat(change(s.accessToken(), password, next).status()).isEqualTo(204);

        wrongCurrent(s.accessToken(), 4);

        assertThat(change(s.accessToken(), next, freshPassword()).status()).isEqualTo(204);
    }

    @Test
    void aPolicyViolationIsNotCountedAndDoesNotClear() {
        String password = freshPassword();
        Session s = createActiveUserWithPassword(uniqueUsername("pwd"), password, "DOCTOR");
        for (int i = 0; i < 5; i++) {
            Response r = change(s.accessToken(), password, "short");
            assertThat(r.status()).isEqualTo(422);
            assertThat(r.body().get("type").asString()).endsWith("/problems/password-policy");
        }
        wrongCurrent(s.accessToken(), 4);

        // 5 policy violations did not count; 4 wrong passwords did not block yet; the right one works
        assertThat(change(s.accessToken(), password, freshPassword()).status()).isEqualTo(204);
    }

    @Test
    void theForcedChangeAfterATemporaryPasswordIsThrottledToo() {
        String username = uniqueUsername("pwd");
        String temporary = createUser(username, "DOCTOR").get("temporaryPassword").asString();
        Session s = session(username, temporary);
        wrongCurrent(s.accessToken(), 5);

        Response refused = change(s.accessToken(), temporary, freshPassword());

        assertThat(refused.status()).isEqualTo(429);
        assertThat(get("/me", s.accessToken()).status()).isEqualTo(200);
    }

    // criterion 22
    @Test
    void oneAuditRowPerBlockWithTheSignedInUserAndNoneForRefusedRequests() {
        String username = uniqueUsername("pwd");
        String password = freshPassword();
        Session s = createActiveUserWithPassword(username, password, "DOCTOR");
        wrongCurrent(s.accessToken(), 5);
        await().atMost(Duration.ofSeconds(10)).until(() -> audit("LOGIN_THROTTLED", username) == 1);
        for (int i = 0; i < 3; i++) {
            assertThat(change(s.accessToken(), password, freshPassword()).status()).isEqualTo(429);
        }
        settleAudit();

        assertThat(audit("LOGIN_THROTTLED", username, "PASSWORD_CHANGE")).isEqualTo(1);
        Map<String, Object> row = jdbc.queryForMap(
                "select outcome, user_id::text as uid, detail ->> 'failures' as failures, detail ->> 'blockSeconds' as seconds"
                        + " from audit_log where action = 'LOGIN_THROTTLED' and username = ?", username);
        assertThat(row).containsEntry("outcome", "FAILURE").containsEntry("uid", s.user().get("id").asString())
                .containsEntry("failures", "5").containsEntry("seconds", "900");
        assertThat(List.of(row.get("uid"))).isNotEmpty();
    }
}
