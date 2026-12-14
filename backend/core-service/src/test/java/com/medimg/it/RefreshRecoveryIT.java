package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;

/** A refresh whose answer never arrived can be recovered with the secret behind the hash sent with it, for a while. */
class RefreshRecoveryIT extends IntegrationTest {

    @Autowired
    JdbcTemplate jdbc;

    @Test
    void aLostAnswerIsRecoveredOnceAndTheRotatedTokenIsStillTheftAfterwards() {
        String username = uniqueUsername("recover");
        Session session = createActiveUser(username, "DOCTOR");
        String t1 = session.refreshToken();
        String s1 = secret();
        String h1 = sha256(s1);
        String s2 = secret();
        String h2 = sha256(s2);

        // the answer carrying t2 is thrown away
        Response lost = refresh(t1, h1, null);
        assertThat(lost.status()).isEqualTo(200);
        String t2 = lost.body().get("refreshToken").asString();

        Response recovered = refresh(t1, h2, s1);
        assertThat(recovered.status()).isEqualTo(200);
        String t3 = recovered.body().get("refreshToken").asString();
        assertThat(t3).isNotEqualTo(t2).isNotEqualTo(t1);
        assertThat(get("/me", recovered.body().get("accessToken").asString()).status()).isEqualTo(200);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_RECOVERED", username) == 1);

        // the successor that was lost is dead: using it is a replay, which ends every session, t3 included
        Response replay = refresh(t2, null, null);
        assertThat(replay.status()).isEqualTo(401);
        assertThat(replay.body().get("detail").asString()).isEqualTo("Refresh token already used");
        assertThat(refresh(t3, null, null).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
    }

    @Test
    void theSecretOpensTheRecoveryOnlyOnceAndOnlyWhenItIsTheRightOne() {
        String username = uniqueUsername("recover");
        Session first = createActiveUser(username, "DOCTOR");
        Session other = session(username, OWN_PASSWORD);
        String t1 = first.refreshToken();
        String s1 = secret();
        assertThat(refresh(t1, sha256(s1), null).status()).isEqualTo(200);

        // a wrong secret is theft: every session of the user ends
        assertThat(refresh(t1, null, secret()).status()).isEqualTo(401);
        assertThat(refresh(other.refreshToken(), null, null).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
        assertThat(count("REFRESH_TOKEN_RECOVERED", username)).isZero();
    }

    @Test
    void aSecretIsNotAcceptedLongAfterTheRotation() {
        String username = uniqueUsername("recover");
        Session session = createActiveUser(username, "DOCTOR");
        String t1 = session.refreshToken();
        String s1 = secret();
        assertThat(refresh(t1, sha256(s1), null).status()).isEqualTo(200);
        jdbc.update("update refresh_token set revoked_at = now() - interval '3 minutes' where token_hash = ?", sha256(t1));

        assertThat(refresh(t1, null, s1).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
    }

    @Test
    void aSecretSentWithATokenThatWasNeverRotatedChangesNothing() {
        Session session = createActiveUser(uniqueUsername("recover"), "DOCTOR");

        Response r = refresh(session.refreshToken(), sha256(secret()), secret());

        assertThat(r.status()).isEqualTo(200);
    }

    @Test
    void aMalformedRecoveryHashIsRejected() {
        Session session = createActiveUser(uniqueUsername("recover"), "DOCTOR");

        assertThat(refresh(session.refreshToken(), "not-a-hash", null).status()).isEqualTo(400);
        assertThat(refresh(session.refreshToken(), "A".repeat(64), null).status()).isEqualTo(400);
        assertThat(refresh(session.refreshToken(), null, "s".repeat(65)).status()).isEqualTo(400);
    }

    @Test
    void aSecretThatIsTooShortOrHoldsOtherCharactersIsRejected() {
        Session session = createActiveUser(uniqueUsername("recover"), "DOCTOR");

        assertThat(refresh(session.refreshToken(), null, "s".repeat(42)).status()).isEqualTo(400);
        assertThat(refresh(session.refreshToken(), null, "s".repeat(42) + "!").status()).isEqualTo(400);
        assertThat(refresh(session.refreshToken(), null, "s".repeat(42) + "=").status()).isEqualTo(400);
        assertThat(refresh(session.refreshToken(), null, "s".repeat(43)).status()).isEqualTo(200);
    }

    @Test
    void askingForTheNextRecoveryWithTheHashOfTheSecretInUseIsTheft() {
        String username = uniqueUsername("recover");
        Session first = createActiveUser(username, "DOCTOR");
        Session other = session(username, OWN_PASSWORD);
        String t1 = first.refreshToken();
        String s1 = secret();
        assertThat(refresh(t1, sha256(s1), null).status()).isEqualTo(200);

        assertThat(refresh(t1, sha256(s1), s1).status()).isEqualTo(401);

        assertThat(refresh(other.refreshToken(), null, null).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
        assertThat(count("REFRESH_TOKEN_RECOVERED", username)).isZero();
    }

    @Test
    void noAuditRowHoldsATokenASecretOrAHash() {
        String username = uniqueUsername("recover");
        Session session = createActiveUser(username, "DOCTOR");
        String t1 = session.refreshToken();
        String s1 = secret();
        String h1 = sha256(s1);
        String s2 = secret();
        String h2 = sha256(s2);
        String t2 = refresh(t1, h1, null).body().get("refreshToken").asString();
        String t3 = refresh(t1, h2, s1).body().get("refreshToken").asString();
        assertThat(refresh(t2, null, null).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() ->
                count("REFRESH_TOKEN_RECOVERED", username) == 1 && count("REFRESH_TOKEN_REUSE", username) == 1);

        List<String> values = List.of(t1, t2, t3, s1, s2, h1, h2, sha256(t1), sha256(t2), sha256(t3));
        for (String value : values) {
            assertThat(jdbc.queryForObject("select count(*) from audit_log a where a.username = ? and a::text like ?",
                    Long.class, username, "%" + value + "%")).as("audit rows holding a secret value").isZero();
        }
    }

    private Response refresh(String token, String recoveryHash, String recoverySecret) {
        Map<String, Object> body = new HashMap<>();
        body.put("refreshToken", token);
        if (recoveryHash != null) {
            body.put("recoveryHash", recoveryHash);
        }
        if (recoverySecret != null) {
            body.put("recoverySecret", recoverySecret);
        }
        return post("/auth/refresh", null, body);
    }

    private long count(String action, String username) {
        return jdbc.queryForObject("select count(*) from audit_log where action = ? and username = ?", Long.class,
                action, username);
    }

    /** 32 random bytes as unpadded base64url, what a client sends. */
    private static String secret() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static String sha256(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            return java.util.HexFormat.of().formatHex(digest);
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
