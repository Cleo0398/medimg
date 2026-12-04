package com.medimg.identity.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

class ThrottleKeysTest {

    private static final SecureRandom RANDOM = new SecureRandom();

    private final Logger logger = (Logger) LoggerFactory.getLogger(ThrottleKeys.class);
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

    private static String randomSecret(int bytes) {
        byte[] raw = new byte[bytes];
        RANDOM.nextBytes(raw);
        // Base64 of n bytes is longer than n; cut to n characters so the byte length is exact (ASCII).
        return Base64.getEncoder().withoutPadding().encodeToString(raw).substring(0, bytes);
    }

    private static ThrottleProperties props(String secret) {
        ThrottleProperties.Limit limit = new ThrottleProperties.Limit(5, java.time.Duration.ofMinutes(15),
                java.time.Duration.ofMinutes(15));
        return new ThrottleProperties(limit, limit, limit, limit, secret, java.time.Duration.ofMillis(500),
                java.time.Duration.ofSeconds(5), 100);
    }

    @Test
    void theCaseAndSurroundingSpacesOfAUsernameDoNotChangeItsKey() {
        ThrottleKeys keys = new ThrottleKeys(props(randomSecret(40)));

        assertThat(keys.account("Doctor")).isEqualTo(keys.account(" doctor ")).isEqualTo(keys.account("DOCTOR"));
        assertThat(keys.accountAddress("Doctor", "203.0.113.7")).isEqualTo(keys.accountAddress(" doctor ", "203.0.113.7"));
        assertThat(keys.account("doctor")).isNotEqualTo(keys.account("nurse"));
    }

    @Test
    void keysOfDifferentScopesDifferForTheSameInput() {
        ThrottleKeys keys = new ThrottleKeys(props(randomSecret(40)));

        assertThat(List.of(keys.account("x"), keys.address("x"), keys.accountAddress("x", ""))).doesNotHaveDuplicates();
    }

    @Test
    void aKeyHoldsNeitherTheUsernameNorTheAddress() {
        ThrottleKeys keys = new ThrottleKeys(props(randomSecret(40)));
        String username = "dr-" + UUID.randomUUID();

        assertThat(keys.accountAddress(username, "203.0.113.7")).doesNotContain(username).doesNotContain("203.0.113.7");
        assertThat(keys.address("203.0.113.7")).doesNotContain("203.0.113.7");
        assertThat(keys.account(username)).doesNotContain(username);
    }

    @Test
    void theKeyFormatIsScopePrefixAndThirtyTwoHexCharacters() {
        ThrottleKeys keys = new ThrottleKeys(props(randomSecret(40)));
        UUID id = UUID.randomUUID();

        assertThat(keys.account("doctor")).matches(hashedKey("login:acct"));
        assertThat(keys.address("203.0.113.7")).matches(hashedKey("login:addr"));
        assertThat(keys.accountAddress("doctor", "203.0.113.7")).matches(hashedKey("login:acct-addr"));
        assertThat(keys.passwordChange(id)).matches(hashedKey("pwd"));
    }

    /** The pattern of a key: the scope prefix, then 32 hex characters of the hash. */
    private static String hashedKey(String scope) {
        return "throttle:" + scope + ":[0-9a-f]{32}";
    }

    @Test
    void theSameSecretGivesTheSameKeysAfterARestartAndAnotherSecretDoesNot() {
        String secret = randomSecret(40);

        assertThat(new ThrottleKeys(props(secret)).account("doctor")).isEqualTo(new ThrottleKeys(props(secret)).account("doctor"));
        assertThat(new ThrottleKeys(props(randomSecret(40))).account("doctor"))
                .isNotEqualTo(new ThrottleKeys(props(randomSecret(40))).account("doctor"));
    }

    @Test
    void aBlankSecretGivesAStableUnkeyedSha256ThatDiffersFromTheKeyedKey() throws Exception {
        String unkeyed = new ThrottleKeys(props("")).account("Doctor");

        assertThat(unkeyed).isEqualTo(new ThrottleKeys(props(null)).account("doctor"));
        byte[] digest = MessageDigest.getInstance("SHA-256")
                .digest("login:acct\ndoctor".getBytes(StandardCharsets.UTF_8));
        assertThat(unkeyed).isEqualTo("throttle:login:acct:" + HexFormat.of().formatHex(digest, 0, 16));
        assertThat(new ThrottleKeys(props(randomSecret(40))).account("doctor")).isNotEqualTo(unkeyed);
    }

    @Test
    void aBlankSecretWarnsOnceAtStartupAndNeverAgain() {
        ThrottleKeys keys = new ThrottleKeys(props(" "));
        keys.account("a");
        keys.address("b");

        assertThat(logs.list).hasSize(1);
        assertThat(logs.list.get(0).getLevel().toString()).isEqualTo("WARN");
        assertThat(logs.list.get(0).getFormattedMessage())
                .isEqualTo("THROTTLE_KEY_SECRET is not set: throttle keys use an unkeyed hash");
    }

    @Test
    void aSecretOfThirtyOneBytesStopsTheStartupWithoutNamingTheValue() {
        String secret = randomSecret(31);

        assertThatThrownBy(() -> new ThrottleKeys(props(secret)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("app.security.throttle.key-secret")
                .hasMessageContaining("THROTTLE_KEY_SECRET")
                .hasMessageContaining("at least 32 bytes")
                .hasMessageNotContaining(secret);
    }

    @Test
    void aSecretOfThirtyTwoBytesIsAcceptedWithoutAWarning() {
        new ThrottleKeys(props(randomSecret(32)));

        assertThat(logs.list).isEmpty();
    }

    @Test
    void theSecretAppearsNeitherInTheLogNorInToString() {
        String secret = randomSecret(40);
        ThrottleProperties properties = props(secret);
        new ThrottleKeys(properties);
        new ThrottleKeys(props(""));

        assertThat(properties.toString()).doesNotContain(secret);
        assertThat(logs.list).allSatisfy(event -> assertThat(event.getFormattedMessage()).doesNotContain(secret));
    }
}
