package com.medimg.imaging.api;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;

import org.junit.jupiter.api.Test;

import com.medimg.imaging.api.ImagingController.CompleteRequest;
import com.medimg.imaging.api.ImagingController.CompletedFileRequest;
import com.medimg.imaging.api.ImagingController.FileRequest;
import com.medimg.imaging.api.ImagingController.InitRequest;
import com.medimg.imaging.api.ImagingController.PartRequest;
import com.medimg.shared.web.ListSizeFirst;

import jakarta.validation.ConstraintViolation;
import jakarta.validation.Validation;
import jakarta.validation.Validator;

class ImagingRequestsTest {

    private static final Validator VALIDATOR = Validation.buildDefaultValidatorFactory().getValidator();
    private static final int MAX_PARTS = 10_000;

    private static final FileRequest FILE = new FileRequest("scan.dcm", 1024, "application/dicom");
    private static final FileRequest BAD_FILE = new FileRequest("", 0, "");
    private static final PartRequest PART = new PartRequest(1, "etag-1");

    private static <T> Set<ConstraintViolation<T>> check(T request) {
        return VALIDATOR.validate(request, ListSizeFirst.class);
    }

    private static Set<String> paths(Set<? extends ConstraintViolation<?>> violations) {
        return violations.stream().map(v -> v.getPropertyPath().toString()).collect(Collectors.toSet());
    }

    private static List<PartRequest> badParts(int count) {
        List<PartRequest> parts = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            parts.add(new PartRequest(0, ""));
        }
        return parts;
    }

    @Test
    void tooManyFilesGiveOneErrorOnTheList() {
        var violations = check(new InitRequest(UUID.randomUUID(), List.of(BAD_FILE, BAD_FILE, BAD_FILE), null, null, null));

        assertThat(violations).hasSize(1);
        assertThat(paths(violations)).containsExactly("files");
    }

    @Test
    void tooManySpacingsGiveOneErrorOnTheList() {
        var violations = check(new InitRequest(UUID.randomUUID(), List.of(FILE), null, null,
                Arrays.asList(null, null, null, null, null)));

        assertThat(violations).hasSize(1);
        assertThat(paths(violations)).containsExactly("sliceSpacingMm");
    }

    @Test
    void tooManyCompletedFilesGiveOneErrorOnTheList() {
        var bad = new CompletedFileRequest(null, List.of(new PartRequest(0, "")));
        var violations = check(new CompleteRequest(List.of(bad, bad, bad)));

        assertThat(violations).hasSize(1);
        assertThat(paths(violations)).containsExactly("files");
    }

    @Test
    void tooManyPartsGiveOneErrorOnTheList() {
        var file = new CompletedFileRequest(UUID.randomUUID(), badParts(MAX_PARTS + 1));
        var violations = check(new CompleteRequest(List.of(file)));

        assertThat(violations).hasSize(1);
        assertThat(paths(violations)).containsExactly("files[0].parts");
    }

    @Test
    void missingOrEmptyListsAreStillRefused() {
        assertThat(paths(check(new InitRequest(UUID.randomUUID(), null, null, null, null)))).containsExactly("files");
        assertThat(paths(check(new InitRequest(UUID.randomUUID(), List.of(), null, null, null)))).containsExactly("files");
        assertThat(paths(check(new CompleteRequest(null)))).containsExactly("files");
        assertThat(paths(check(new CompleteRequest(List.of(new CompletedFileRequest(UUID.randomUUID(), null))))))
                .containsExactly("files[0].parts");
        assertThat(paths(check(new CompleteRequest(List.of(new CompletedFileRequest(UUID.randomUUID(), List.of()))))))
                .containsExactly("files[0].parts");
    }

    @Test
    void emptyPartsAreReportedTogetherWithAMissingFileId() {
        var violations = check(new CompleteRequest(List.of(new CompletedFileRequest(null, List.of()))));

        assertThat(paths(violations)).containsExactlyInAnyOrder("files[0].fileId", "files[0].parts");
    }

    @Test
    void severalWrongFieldsAreReportedTogether() {
        var violations = check(new InitRequest(null, List.of(BAD_FILE), "x".repeat(11), null, List.of(1.0, 1.0, 50.0)));

        assertThat(paths(violations)).containsExactlyInAnyOrder("patientId", "files[0].name", "files[0].size",
                "files[0].contentType", "modalityHint", "sliceSpacingMm[2].<list element>");
    }

    @Test
    void nullElementsAreRefused() {
        var id = UUID.randomUUID();

        assertThat(paths(check(new InitRequest(id, Arrays.asList((FileRequest) null), null, null, null))))
                .containsExactly("files[0].<list element>");
        assertThat(paths(check(new CompleteRequest(Arrays.asList((CompletedFileRequest) null)))))
                .containsExactly("files[0].<list element>");
    }

    @Test
    void nullPartsGiveOneErrorOnTheList() {
        var parts = Arrays.asList((PartRequest) null, null, null, null, null);
        var violations = check(new CompleteRequest(List.of(new CompletedFileRequest(UUID.randomUUID(), parts))));

        assertThat(violations).hasSize(1);
        assertThat(paths(violations)).containsExactly("files[0].parts");
    }

    @Test
    void validRequestsHaveNoViolation() {
        var id = UUID.randomUUID();

        assertThat(check(new InitRequest(id, List.of(FILE), null, null, null))).isEmpty();
        assertThat(check(new InitRequest(id, List.of(FILE), "CT", "chest", List.of(0.7, 0.7, 2.5)))).isEmpty();
        assertThat(check(new CompleteRequest(List.of()))).isEmpty();
        assertThat(check(new CompleteRequest(List.of(new CompletedFileRequest(id, Collections.nCopies(3, PART)))))).isEmpty();
    }
}
