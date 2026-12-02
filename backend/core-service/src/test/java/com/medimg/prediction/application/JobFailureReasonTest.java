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
    void theSegmentationTimeoutMessageReadsBackAsItsCodeAndMinutes() {
        String message = JobFailureReason.segmentationTimeout(15);

        assertThat(message).isEqualTo("CT segmentation did not finish within 15 min");
        assertThat(JobFailureReason.parse(message)).contains(new ErrorReason("SEGMENTATION_TIMEOUT", 15));
    }

    @Test
    void theXrayDeadlineMessageReadsBackAsItsCodeAndMinutes() {
        String message = JobFailureReason.jobTimeout(5);

        assertThat(message).isEqualTo("The job did not finish within 5 min and was stopped");
        assertThat(JobFailureReason.parse(message)).contains(new ErrorReason("JOB_TIMEOUT", 5));
    }

    @Test
    void otherMessagesHaveNoReason() {
        assertThat(JobFailureReason.parse("No AI worker picked up the job within 30 min")).isEmpty();
        assertThat(JobFailureReason.parse("Not enough free memory on the AI server to start within many min")).isEmpty();
        assertThat(JobFailureReason.parse("CT segmentation did not finish within many min")).isEmpty();
        assertThat(JobFailureReason.parse("The job did not finish within many min and was stopped")).isEmpty();
        assertThat(JobFailureReason.parse("")).isEmpty();
        assertThat(JobFailureReason.parse(null)).isEmpty();
    }

    @Test
    void anAbsurdNumberOfMinutesIsNotAReason() {
        assertThat(JobFailureReason.parse("Not enough free memory on the AI server to start within 99999999999 min")).isEmpty();
        assertThat(JobFailureReason.parse("CT segmentation did not finish within 99999999999 min")).isEmpty();
        assertThat(JobFailureReason.parse("The job did not finish within 99999999999 min and was stopped")).isEmpty();
    }
}
