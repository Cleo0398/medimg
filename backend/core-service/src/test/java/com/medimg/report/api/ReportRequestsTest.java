package com.medimg.report.api;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;

import org.junit.jupiter.api.Test;

import com.medimg.report.api.ReportController.KeyImageRequest;
import com.medimg.report.api.ReportController.UpdateRequest;
import com.medimg.shared.web.ListSizeFirst;

import jakarta.validation.Validation;
import jakarta.validation.Validator;

class ReportRequestsTest {

    private static final Validator VALIDATOR = Validation.buildDefaultValidatorFactory().getValidator();

    private static UpdateRequest update(String impression, List<KeyImageRequest> keyImages) {
        return new UpdateRequest("info", "technique", "findings", impression, keyImages, 1L);
    }

    private static Set<String> paths(UpdateRequest request) {
        return VALIDATOR.validate(request, ListSizeFirst.class).stream()
                .map(v -> v.getPropertyPath().toString()).collect(Collectors.toSet());
    }

    @Test
    void tooManyKeyImagesGiveOneErrorOnTheList() {
        var bad = new KeyImageRequest(null, "x".repeat(201));

        var violations = VALIDATOR.validate(update("ok", List.of(bad, bad, bad, bad, bad, bad, bad, bad)), ListSizeFirst.class);

        assertThat(violations).hasSize(1);
        assertThat(violations.iterator().next().getPropertyPath().toString()).isEqualTo("keyImages");
    }

    @Test
    void severalWrongFieldsAreReportedTogether() {
        var request = update("x".repeat(4001), List.of(new KeyImageRequest(null, null)));

        assertThat(paths(request)).containsExactlyInAnyOrder("impression", "keyImages[0].id");
    }

    @Test
    void nullKeyImagesAreRefused() {
        assertThat(paths(update("ok", Arrays.asList((KeyImageRequest) null))))
                .containsExactly("keyImages[0].<list element>");
    }

    @Test
    void validRequestsHaveNoViolation() {
        var id = UUID.randomUUID();

        assertThat(paths(update("ok", null))).isEmpty();
        assertThat(paths(update("ok", List.of()))).isEmpty();
        assertThat(paths(update("ok", List.of(new KeyImageRequest(id, "caption"), new KeyImageRequest(UUID.randomUUID(), null)))))
                .isEmpty();
    }
}
