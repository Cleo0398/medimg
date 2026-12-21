package com.medimg.identity.api;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.identity.api.AuthController.RefreshRequest;

import jakarta.validation.ConstraintViolation;
import jakarta.validation.Validation;
import jakarta.validation.Validator;

class RefreshRequestTest {

    private static final Validator VALIDATOR = Validation.buildDefaultValidatorFactory().getValidator();

    private static String secret(int length) {
        return "s".repeat(length);
    }

    private static List<String> secrets(int count) {
        List<String> list = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            list.add("a".repeat(42) + (char) ('a' + i));
        }
        return list;
    }

    @Test
    void theTextOfARequestHoldsNoneOfItsValues() {
        String token = "token-" + UUID.randomUUID();
        String hash = "hash-" + UUID.randomUUID();
        String secret = "secret-" + UUID.randomUUID();
        String inList = "listed-" + UUID.randomUUID();

        String text = new RefreshRequest(token, hash, secret, List.of(inList)).toString();

        assertThat(text).doesNotContain(token, hash, secret, inList);
    }

    @Test
    void theTextDoesNotTellHowManySecretsWereSent() {
        String one = new RefreshRequest("t", "h", null, secrets(1)).toString();
        String sixteen = new RefreshRequest("t", "h", null, secrets(16)).toString();
        String none = new RefreshRequest("t", "h", null, null).toString();

        assertThat(sixteen).isEqualTo(one).isEqualTo(none);
        assertThat(one).contains("recoverySecrets=<redacted>");
    }

    @Test
    void sixteenSecretsOfValidShapeAreAccepted() {
        assertThat(VALIDATOR.validate(new RefreshRequest("t", null, null, secrets(16)))).isEmpty();
        assertThat(VALIDATOR.validate(new RefreshRequest("t", null, null,
                List.of(secret(43), secret(64), "A-_0".repeat(11))))).isEmpty();
    }

    @Test
    void aListOutsideTheBoundsIsRefusedWithoutEchoingAValue() {
        String plus = "+" + secret(42);
        String slash = secret(42) + "/";
        List<String> withNull = Arrays.asList(secret(43), null);
        List<List<String>> bad = List.of(secrets(17), List.of(secret(42)), List.of(secret(65)), List.of(plus),
                List.of(slash), withNull);

        for (List<String> list : bad) {
            Set<ConstraintViolation<RefreshRequest>> violations =
                    VALIDATOR.validate(new RefreshRequest("t", null, null, list));
            assertThat(violations).as("list of %s", list.size()).isNotEmpty();
            for (ConstraintViolation<RefreshRequest> v : violations) {
                assertThat(v.getPropertyPath().toString()).startsWith("recoverySecrets");
                assertThat(v.getMessage()).doesNotContain(plus, slash, secret(42), secret(43), secret(65));
            }
        }
    }

    @Test
    void aListOverTheLimitIsOneViolationWhateverItHoldsAndItsElementsAreNotChecked() {
        List<String> huge = new ArrayList<>(Collections.nCopies(100_000, ""));

        Set<ConstraintViolation<RefreshRequest>> violations = VALIDATOR.validate(new RefreshRequest("t", null, null, huge));

        assertThat(violations).hasSize(1);
        assertThat(violations.iterator().next().getPropertyPath().toString()).isEqualTo("recoverySecrets");
    }

    @Test
    void theElementsAreCheckedWithTheirOwnPathsOnceTheListIsWithinTheLimit() {
        List<String> list = Arrays.asList(secret(43), null, secret(42), secret(65), secret(42) + "+");

        Set<ConstraintViolation<RefreshRequest>> violations = VALIDATOR.validate(new RefreshRequest("t", null, null, list));

        assertThat(violations).extracting(v -> v.getPropertyPath().toString()).allSatisfy(path ->
                assertThat(path).startsWith("recoverySecrets["));
        assertThat(violations).extracting(v -> v.getPropertyPath().toString().replaceAll("\\.<.*", ""))
                .containsExactlyInAnyOrder("recoverySecrets[1]", "recoverySecrets[2]", "recoverySecrets[3]",
                        "recoverySecrets[4]");
    }

    @Test
    void theOtherFieldsKeepTheirOwnViolationWhateverTheListHolds() {
        List<String> huge = new ArrayList<>(Collections.nCopies(1_000, ""));

        Set<ConstraintViolation<RefreshRequest>> violations =
                VALIDATOR.validate(new RefreshRequest("", "not-a-hash", secret(5), huge));

        assertThat(violations).extracting(v -> v.getPropertyPath().toString())
                .contains("refreshToken", "recoveryHash", "recoverySecret", "recoverySecrets");
    }
}
