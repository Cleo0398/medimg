package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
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
    void anOldTabSendingTheRemovedSingleFieldGetsAnOrdinaryRefreshAndRecoversNothing() {
        String username = uniqueUsername("recover");
        Session session = createActiveUser(username, "DOCTOR");
        Session other = session(username, OWN_PASSWORD);
        String t1 = session.refreshToken();
        String s1 = secret();

        // never rotated: an ordinary refresh. A server that read the field would refuse a secret sent with its own hash
        Response first = post("/auth/refresh", null,
                Map.of("refreshToken", t1, "recoveryHash", sha256(s1), "recoverySecret", s1));
        assertThat(first.status()).isEqualTo(200);

        // rotated: the field opens nothing, so it is a replay and every session ends
        Response replay = post("/auth/refresh", null, Map.of("refreshToken", t1, "recoverySecret", s1));
        assertThat(replay.status()).isEqualTo(401);
        assertThat(refresh(other.refreshToken(), null, null).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
        assertThat(count("REFRESH_TOKEN_RECOVERED", username)).isZero();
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

        assertNoAuditRowHolds(username, List.of(t1, t2, t3, s1, s2, h1, h2, sha256(t1), sha256(t2), sha256(t3)));

        // a recovery through the list: the second send never arrived, the third carries both secrets
        String listUser = uniqueUsername("recover");
        String l1 = createActiveUser(listUser, "DOCTOR").refreshToken();
        String ls1 = secret();
        String ls2 = secret();
        String lh1 = sha256(ls1);
        String lh3 = sha256(secret());
        String l2 = refresh(l1, lh1, null).body().get("refreshToken").asString();
        Response recovered = refreshWithList(l1, lh3, List.of(ls1, ls2));
        assertThat(recovered.status()).isEqualTo(200);
        String l3 = recovered.body().get("refreshToken").asString();
        assertThat(refreshWithList(l1, null, List.of(ls1, ls2)).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() ->
                count("REFRESH_TOKEN_RECOVERED", listUser) == 1 && count("REFRESH_TOKEN_REUSE", listUser) == 1);

        assertNoAuditRowHolds(listUser, List.of(l1, l2, l3, ls1, ls2, lh1, lh3, sha256(l1), sha256(l2), sha256(l3)));
    }

    private void assertNoAuditRowHolds(String username, List<String> values) {
        for (String value : values) {
            assertThat(jdbc.queryForObject("select count(*) from audit_log a where a.username = ? and a::text like ?",
                    Long.class, username, "%" + value + "%")).as("audit rows holding a secret value").isZero();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"DOCTOR", "RESEARCHER", "ADMIN", "TECHNICIAN"})
    void whenTheSecondRefreshNeverArrivedTheListRecoversTheSession(String role) {
        String username = uniqueUsername("recover");
        Session first = createActiveUser(username, role);
        Session other = session(username, OWN_PASSWORD);
        String t1 = first.refreshToken();
        String s1 = secret();
        String s2 = secret();

        // R1 is answered and thrown away, R2 never reaches the server, R3 carries both secrets
        assertThat(refresh(t1, sha256(s1), null).status()).isEqualTo(200);
        Response recovered = refreshWithList(t1, sha256(secret()), List.of(s1, s2));

        assertThat(recovered.status()).isEqualTo(200);
        assertThat(get("/me", recovered.body().get("accessToken").asString()).status()).isEqualTo(200);
        assertThat(refresh(other.refreshToken(), null, null).status()).isEqualTo(200);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_RECOVERED", username) == 1);
        assertThat(count("REFRESH_TOKEN_REUSE", username)).isZero();
    }

    @Test
    void whenTheSecondRefreshArrivedButItsAnswerWasLostTheNewestSecretOpensTheRecovery() {
        String username = uniqueUsername("recover");
        Session session = createActiveUser(username, "DOCTOR");
        String t1 = session.refreshToken();
        String s1 = secret();
        String s2 = secret();
        assertThat(refresh(t1, sha256(s1), null).status()).isEqualTo(200);
        assertThat(refreshWithList(t1, sha256(s2), List.of(s1)).status()).isEqualTo(200);

        Response recovered = refreshWithList(t1, sha256(secret()), List.of(s1, s2));

        assertThat(recovered.status()).isEqualTo(200);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_RECOVERED", username) == 2);
    }

    @Test
    void aSpentSecretOpensNoSecondRecoveryAndEndsEverySession() {
        String username = uniqueUsername("recover");
        Session first = createActiveUser(username, "DOCTOR");
        Session other = session(username, OWN_PASSWORD);
        String t1 = first.refreshToken();
        String s1 = secret();
        String s2 = secret();
        assertThat(refresh(t1, sha256(s1), null).status()).isEqualTo(200);
        assertThat(refreshWithList(t1, sha256(s2), List.of(s1)).status()).isEqualTo(200);

        assertThat(refreshWithList(t1, null, List.of(s1)).status()).isEqualTo(401);

        assertThat(refresh(other.refreshToken(), null, null).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
    }

    @Test
    void armingTheHashOfAnyPresentedSecretIsTheftOnARotatedTokenAndABadRequestOnAnotherOne() {
        String username = uniqueUsername("recover");
        Session first = createActiveUser(username, "DOCTOR");
        Session other = session(username, OWN_PASSWORD);
        String s1 = secret();
        String s2 = secret();
        String s3 = secret();

        // never rotated: 400, nothing happens, the token still works
        Response bad = refreshWithList(first.refreshToken(), sha256(s2), List.of(s1, s2, s3));
        assertThat(bad.status()).isEqualTo(400);
        assertThat(String.valueOf(bad.body())).doesNotContain(s1, s2, s3, sha256(s2), first.refreshToken());
        assertThat(count("REFRESH_TOKEN_REUSE", username)).isZero();
        assertThat(refresh(other.refreshToken(), null, null).status()).isEqualTo(200);
        assertThat(refresh(first.refreshToken(), sha256(s1), null).status()).isEqualTo(200);

        // rotated: the same request is reuse
        assertThat(refreshWithList(first.refreshToken(), sha256(s1), List.of(s1, s2, s3)).status()).isEqualTo(401);
        await().atMost(Duration.ofSeconds(5)).until(() -> count("REFRESH_TOKEN_REUSE", username) == 1);
    }

    @Test
    void aListOutsideTheBoundsIsABadRequestThatEchoesNoValue() {
        Session session = createActiveUser(uniqueUsername("recover"), "DOCTOR");
        String token = session.refreshToken();
        String plus = "+" + "p".repeat(42);
        String slash = "/" + "q".repeat(42);
        String shortOne = "r".repeat(42);
        String longOne = "u".repeat(65);
        List<String> seventeen = new ArrayList<>();
        for (int i = 0; i < 17; i++) {
            seventeen.add(secret());
        }
        String validNextToNull = secret();
        List<String> withNull = new ArrayList<>();
        withNull.add(validNextToNull);
        withNull.add(null);
        List<String> forbidden = new ArrayList<>(seventeen);
        forbidden.addAll(List.of(plus, slash, shortOne, longOne, token, validNextToNull));

        List<Response> answers = List.of(refreshWithList(token, null, seventeen), refreshWithList(token, null, List.of(shortOne)),
                refreshWithList(token, null, List.of(longOne)), refreshWithList(token, null, List.of(plus)),
                refreshWithList(token, null, List.of(slash)), refreshWithList(token, null, withNull));

        for (Response answer : answers) {
            assertThat(answer.status()).isEqualTo(400);
            assertThat(answer.body()).isNotNull();
            assertThat(String.valueOf(answer.body())).doesNotContain(forbidden);
        }
        assertThat(refresh(token, null, null).status()).isEqualTo(200);
    }

    @Test
    void aListOverTheLimitIsOneErrorForTheListWhateverItHoldsOnRefreshAndOnLogout() {
        Session session = createActiveUser(uniqueUsername("recover"), "DOCTOR");
        String token = session.refreshToken();
        List<String> valid = new ArrayList<>();
        for (int i = 0; i < 17; i++) {
            valid.add(secret());
        }
        List<List<String>> lists = List.of(valid, Collections.nCopies(5_000, ""));

        for (List<String> list : lists) {
            for (String path : List.of("/auth/refresh", "/auth/logout")) {
                Response answer = post(path, null, Map.of("refreshToken", token, "recoverySecrets", list));

                assertThat(answer.status()).isEqualTo(400);
                assertThat(answer.body().get("errors")).hasSize(1);
                assertThat(answer.body().get("errors").get(0).get("field").asString()).isEqualTo("recoverySecrets");
                assertThat(String.valueOf(answer.body())).doesNotContain(valid).doesNotContain(token);
            }
        }
        // the token itself was never touched
        assertThat(refresh(token, null, null).status()).isEqualTo(200);
    }

    @Test
    void noErrorAnswerEchoesATokenASecretOrAHash() {
        // 400: a malformed hash and a malformed secret, each made of text no other value could contain
        Session session = createActiveUser(uniqueUsername("recover"), "DOCTOR");
        String token = session.refreshToken();
        String malformedHash = "malformed-hash-" + secret();
        String malformedSecret = "malformed secret! " + secret();
        Response badHash = refresh(token, malformedHash, null);
        Response badSecret = refresh(token, null, malformedSecret);
        assertThat(badHash.status()).isEqualTo(400);
        assertThat(badSecret.status()).isEqualTo(400);

        // 401, a wrong secret: the reuse path
        String secret = secret();
        String hash = sha256(secret);
        assertThat(refresh(token, hash, null).status()).isEqualTo(200);
        String wrongSecret = secret();
        String hashSentWithIt = sha256(secret());
        Response wrong = refresh(token, hashSentWithIt, wrongSecret);
        assertThat(wrong.status()).isEqualTo(401);

        // 401, the window has closed
        Session other = createActiveUser(uniqueUsername("recover"), "DOCTOR");
        String lateSecret = secret();
        String lateHash = sha256(lateSecret);
        assertThat(refresh(other.refreshToken(), lateHash, null).status()).isEqualTo(200);
        jdbc.update("update refresh_token set revoked_at = now() - interval '3 minutes' where token_hash = ?",
                sha256(other.refreshToken()));
        String hashSentLate = sha256(secret());
        Response late = refresh(other.refreshToken(), hashSentLate, lateSecret);
        assertThat(late.status()).isEqualTo(401);

        // 401, a list of wrong secrets
        Session third = createActiveUser(uniqueUsername("recover"), "DOCTOR");
        assertThat(refresh(third.refreshToken(), sha256(secret()), null).status()).isEqualTo(200);
        String listed1 = secret();
        String listed2 = secret();
        String hashSentWithList = sha256(secret());
        Response wrongList = refreshWithList(third.refreshToken(), hashSentWithList, List.of(listed1, listed2));
        assertThat(wrongList.status()).isEqualTo(401);

        List<String> submitted = List.of(token, other.refreshToken(), third.refreshToken(), malformedHash,
                malformedSecret, secret, hash, wrongSecret, hashSentWithIt, lateSecret, lateHash, hashSentLate, listed1,
                listed2, hashSentWithList);
        for (Response answer : List.of(badHash, badSecret, wrong, late, wrongList)) {
            assertThat(answer.body()).isNotNull();
            assertThat(String.valueOf(answer.body())).doesNotContain(submitted);
        }
    }

    private Response refreshWithList(String token, String recoveryHash, List<String> recoverySecrets) {
        Map<String, Object> body = new HashMap<>();
        body.put("refreshToken", token);
        if (recoveryHash != null) {
            body.put("recoveryHash", recoveryHash);
        }
        body.put("recoverySecrets", recoverySecrets);
        return post("/auth/refresh", null, body);
    }

    private Response refresh(String token, String recoveryHash, String recoverySecret) {
        Map<String, Object> body = new HashMap<>();
        body.put("refreshToken", token);
        if (recoveryHash != null) {
            body.put("recoveryHash", recoveryHash);
        }
        if (recoverySecret != null) {
            body.put("recoverySecrets", List.of(recoverySecret));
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
