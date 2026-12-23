package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.support.IntegrationTest;
import com.medimg.support.MetricsScrape;

/** The job counters and histograms follow the job through the real handler, the cancel call and the watchdog. */
class AiJobMetricsIT extends IntegrationTest {

    private static final String MODEL = "cxr-multilabel";
    private static final String VERSION = "0.1.0-xrv";

    @Autowired
    JdbcTemplate jdbc;

    @Test
    void aDoneJobAddsOneFinishOneWaitAndOneDuration() throws Exception {
        MetricsScrape before = scrape();
        String jobId = newJob();

        workerResult(jobId, 1, "STARTED", Map.of());
        workerResult(jobId, 1, "DONE", Map.of("payload", "{\"inferenceMs\":10,\"findings\":[]}"));
        awaitStatus(jobId, "DONE");

        MetricsScrape after = awaitScrape(s -> finished(s, "done") > finished(before, "done"));
        assertThat(finished(after, "done") - finished(before, "done")).isEqualTo(1);
        assertThat(after.valueOrZero("medimg_ai_job_wait_seconds_count", "model", MODEL, "model_version", VERSION)
                - before.valueOrZero("medimg_ai_job_wait_seconds_count", "model", MODEL, "model_version", VERSION))
                .isEqualTo(1);
        assertThat(after.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                "outcome", "done")
                - before.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                        "outcome", "done")).isEqualTo(1);
    }

    @Test
    void aRetryableFailureCountsNothingAndTheFinalOneCountsOnce() throws Exception {
        MetricsScrape before = scrape();
        String jobId = newJob();

        workerResult(jobId, 1, "STARTED", Map.of());
        workerResult(jobId, 1, "FAILED", Map.of("error", "S3 timeout", "retryable", "true"));
        awaitAttempt(jobId, 2);
        assertThat(finished(scrape(), "failed")).isEqualTo(finished(before, "failed"));

        workerResult(jobId, 2, "STARTED", Map.of());
        workerResult(jobId, 2, "FAILED", Map.of("error", "bad input", "retryable", "false"));
        awaitStatus(jobId, "FAILED");

        MetricsScrape after = awaitScrape(s -> finished(s, "failed") > finished(before, "failed"));
        assertThat(finished(after, "failed") - finished(before, "failed")).isEqualTo(1);
    }

    @Test
    void cancellingAQueuedJobCountsOneCancelAndNoDuration() throws Exception {
        MetricsScrape before = scrape();
        String jobId = newJob();

        assertThat(post("/predictions/" + jobId + "/cancel", login("doctor"), null).status()).isEqualTo(200);

        MetricsScrape after = awaitScrape(s -> finished(s, "cancelled") > finished(before, "cancelled"));
        assertThat(finished(after, "cancelled") - finished(before, "cancelled")).isEqualTo(1);
        assertThat(after.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                "outcome", "cancelled")).isZero();
    }

    @Test
    void theWatchdogTimeoutOfARunningJobCountsOneFailure() throws Exception {
        MetricsScrape before = scrape();
        String jobId = newJob();
        workerResult(jobId, 1, "STARTED", Map.of());
        await().atMost(Duration.ofSeconds(10)).until(() -> "RUNNING".equals(statusOf(jobId)));
        // a timeout is retried until the last attempt, so the job is on its third and last one
        jdbc.update("update prediction_job set started_at = now() - interval '3 hours', attempt = 3 where id = ?::uuid",
                jobId);

        // the watchdog runs on a schedule; wait for its turn
        awaitStatus(jobId, "FAILED", Duration.ofSeconds(90));

        MetricsScrape after = awaitScrape(s -> finished(s, "failed") > finished(before, "failed"));
        assertThat(finished(after, "failed") - finished(before, "failed")).isEqualTo(1);
        assertThat(after.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                "outcome", "failed")
                - before.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                        "outcome", "failed")).isEqualTo(1);
    }

    @Test
    void theWatchdogFailingAJobNobodyStartedCountsOneFailureAndNoDuration() throws Exception {
        MetricsScrape before = scrape();
        String jobId = newJob();
        jdbc.update("update prediction_job set queued_at = now() - interval '2 hours' where id = ?::uuid", jobId);

        awaitStatus(jobId, "FAILED", Duration.ofSeconds(90));

        MetricsScrape after = awaitScrape(s -> finished(s, "failed") > finished(before, "failed"));
        assertThat(finished(after, "failed") - finished(before, "failed")).isEqualTo(1);
        assertThat(after.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                "outcome", "failed")
                - before.valueOrZero("medimg_ai_job_duration_seconds_count", "model", MODEL, "model_version", VERSION,
                        "outcome", "failed")).isZero();
    }

    @Test
    void aDoneMessageDeliveredTwiceCountsOnce() throws Exception {
        MetricsScrape before = scrape();
        String jobId = newJob();

        workerResult(jobId, 1, "STARTED", Map.of());
        workerResult(jobId, 1, "DONE", Map.of("payload", "{\"inferenceMs\":10,\"findings\":[]}"));
        workerResult(jobId, 1, "DONE", Map.of("payload", "{\"inferenceMs\":10,\"findings\":[]}"));
        awaitStatus(jobId, "DONE");
        // the stream is read in order: once a job queued after the repeated message is done, that message was handled
        String later = newJob();
        workerResult(later, 1, "STARTED", Map.of());
        workerResult(later, 1, "DONE", Map.of("payload", "{\"inferenceMs\":10,\"findings\":[]}"));
        awaitStatus(later, "DONE");

        MetricsScrape after = awaitScrape(s -> finished(s, "done") - finished(before, "done") >= 2);
        assertThat(finished(after, "done") - finished(before, "done")).isEqualTo(2);
    }

    private String newJob() throws Exception {
        String doctor = login("doctor");
        String[] study = uploadStudy(doctor, createCase(doctor));
        String jobId = post("/predictions", doctor,
                Map.of("studyId", study[0], "seriesId", study[1], "modelCode", MODEL)).body().get("jobId").asString();
        awaitJobMessage(jobId, 1);
        return jobId;
    }

    private String statusOf(String jobId) {
        return get("/predictions/" + jobId, login("doctor")).body().get("status").asString();
    }

    private void awaitStatus(String jobId, String status) {
        awaitStatus(jobId, status, Duration.ofSeconds(10));
    }

    private void awaitStatus(String jobId, String status, Duration timeout) {
        await().atMost(timeout).until(() -> status.equals(statusOf(jobId)));
    }

    private void awaitAttempt(String jobId, int attempt) {
        await().atMost(Duration.ofSeconds(10))
                .until(() -> get("/predictions/" + jobId, login("doctor")).body().get("attempt").asInt() == attempt);
    }

    private MetricsScrape awaitScrape(java.util.function.Predicate<MetricsScrape> condition) {
        return await().atMost(Duration.ofSeconds(10)).until(this::scrape, condition);
    }

    private static double finished(MetricsScrape scrape, String outcome) {
        return scrape.valueOrZero("medimg_ai_jobs_finished_total", "model", MODEL, "model_version", VERSION, "outcome",
                outcome);
    }
}
