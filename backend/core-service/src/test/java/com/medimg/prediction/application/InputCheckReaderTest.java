package com.medimg.prediction.application;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.prediction.application.PredictionDtos.InputCheckCode;
import com.medimg.prediction.application.PredictionDtos.InputCheckDto;
import com.medimg.prediction.application.PredictionDtos.InputCheckReasonDto;
import com.medimg.prediction.application.PredictionDtos.InputCheckStatus;

import tools.jackson.databind.json.JsonMapper;

class InputCheckReaderTest {

    private final InputCheckReader reader = new InputCheckReader(JsonMapper.builder().build());
    private final UUID jobId = UUID.randomUUID();

    private Optional<InputCheckDto> read(String summary) {
        return reader.read(jobId, summary);
    }

    @Test
    void okHasNoReasons() {
        InputCheckDto dto = read("""
                {"inputCheck": {"status": "OK", "reasons": [], "score": 0.01, "version": "1",
                 "signals": {"p01": 0.0}}}""").orElseThrow();

        assertThat(dto.status()).isEqualTo(InputCheckStatus.OK);
        assertThat(dto.reasons()).isEmpty();
        assertThat(dto.version()).isEqualTo("1");
    }

    @Test
    void warningKeepsReasonOrderAndNumbers() {
        InputCheckDto dto = read("""
                {"findings": [], "inputCheck": {"status": "WARNING",
                 "reasons": [{"code": "NOT_CHEST_XRAY"}, {"code": "LOW_RESOLUTION", "width": 200, "height": 180}],
                 "score": 0.0712, "version": "1", "extra": true}}""").orElseThrow();

        assertThat(dto.status()).isEqualTo(InputCheckStatus.WARNING);
        assertThat(dto.reasons()).containsExactly(
                new InputCheckReasonDto(InputCheckCode.NOT_CHEST_XRAY, null, null),
                new InputCheckReasonDto(InputCheckCode.LOW_RESOLUTION, 200, 180));
    }

    @Test
    void unavailableHasStatusAndNoReasons() {
        InputCheckDto dto = read("""
                {"inputCheck": {"status": "UNAVAILABLE", "reasons": [], "score": null, "version": "1",
                 "error": "FileNotFoundError"}}""").orElseThrow();

        assertThat(dto.status()).isEqualTo(InputCheckStatus.UNAVAILABLE);
        assertThat(dto.reasons()).isEqualTo(List.of());
    }

    @Test
    void summaryWithoutTheKeyGivesNothing() {
        assertThat(read("{\"findings\": []}")).isEmpty();
        assertThat(read("{\"inputCheck\": null}")).isEmpty();
    }

    @Test
    void nullOrBlankSummaryGivesNothing() {
        assertThat(read(null)).isEmpty();
        assertThat(read("")).isEmpty();
    }

    @Test
    void unknownCodeIsSkippedAndStatusAndOtherReasonsAreKept() {
        InputCheckDto dto = read("""
                {"inputCheck": {"status": "WARNING", "version": "1", "reasons":
                 [{"code": "SOMETHING_NEW"}, {"code": "TOO_DARK"}]}}""").orElseThrow();

        assertThat(dto.status()).isEqualTo(InputCheckStatus.WARNING);
        assertThat(dto.reasons()).containsExactly(new InputCheckReasonDto(InputCheckCode.TOO_DARK, null, null));
    }

    @Test
    void warningWithOnlyUnknownCodesStaysAWarningWithNoReasons() {
        InputCheckDto dto = read("""
                {"inputCheck": {"status": "WARNING", "version": "1", "reasons": [{"code": "SOMETHING_NEW"}]}}""")
                .orElseThrow();

        assertThat(dto.status()).isEqualTo(InputCheckStatus.WARNING);
        assertThat(dto.reasons()).isEmpty();
    }

    @Test
    void unknownStatusGivesNothing() {
        assertThat(read("{\"inputCheck\": {\"status\": \"MAYBE\", \"reasons\": [], \"version\": \"1\"}}")).isEmpty();
    }

    @Test
    void brokenJsonGivesNothing() {
        assertThat(read("{not json")).isEmpty();
    }
}
