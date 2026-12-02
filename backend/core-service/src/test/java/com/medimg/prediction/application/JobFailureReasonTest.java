package com.medimg.prediction.application;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

import com.medimg.prediction.application.PredictionDtos.ErrorReason;

class JobFailureReasonTest {

    @Test
    void theNotEnoughMemoryMessageReadsBackAsItsCodeAndMinutes() {
        String message = JobFailureReason.notEnoughMemory(30);

        assertThat(message).isEqualTo("Not enough free memory on the AI server to start within 30 min");
        assertThat(JobFailureReason.parse(message)).contains(new ErrorReason("NOT_ENOUGH_MEMORY", 30));
    }

    @Test
    void otherMessagesHaveNoReason() {
        assertThat(JobFailureReason.parse("No AI worker picked up the job within 30 min")).isEmpty();
        assertThat(JobFailureReason.parse("Not enough free memory on the AI server to start within many min")).isEmpty();
        assertThat(JobFailureReason.parse("")).isEmpty();
        assertThat(JobFailureReason.parse(null)).isEmpty();
    }
}
