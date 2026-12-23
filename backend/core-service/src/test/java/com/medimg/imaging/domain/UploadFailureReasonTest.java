package com.medimg.imaging.domain;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Arrays;
import java.util.List;

import org.junit.jupiter.api.Test;

class UploadFailureReasonTest {

    @Test
    void namesTheElevenCodesAndTheNumbersOfEach() {
        assertThat(Arrays.stream(UploadFailureReason.values()).map(Enum::name)).containsExactly("WRONG_CONTENT",
                "UNREADABLE_FILE", "ZIP_NOT_ACCEPTED", "NO_IMAGES", "TOO_FEW_SLICES", "SLICES_DIFFER", "NOT_AN_XRAY",
                "UNSUPPORTED_SCAN", "IMAGE_TOO_LARGE", "IMAGE_TOO_SMALL", "SCAN_TOO_LARGE");
        assertThat(UploadFailureReason.TOO_FEW_SLICES.numbers()).isEqualTo(List.of("slices", "minSlices"));
        assertThat(UploadFailureReason.IMAGE_TOO_LARGE.numbers()).isEqualTo(List.of("width", "height", "maxMegapixels"));
        assertThat(UploadFailureReason.IMAGE_TOO_SMALL.numbers()).isEqualTo(List.of("width", "height", "minSide"));
        assertThat(UploadFailureReason.NO_IMAGES.numbers()).isEmpty();
    }

    @Test
    void readsACodeExactlyAndNothingElse() {
        assertThat(UploadFailureReason.of("TOO_FEW_SLICES")).contains(UploadFailureReason.TOO_FEW_SLICES);
        assertThat(UploadFailureReason.of("too_few_slices")).isEmpty();
        assertThat(UploadFailureReason.of("SINGLE_SLICE")).isEmpty();
        assertThat(UploadFailureReason.of("")).isEmpty();
        assertThat(UploadFailureReason.of(null)).isEmpty();
    }
}
