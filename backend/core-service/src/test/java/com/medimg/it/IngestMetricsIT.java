package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.util.Map;
import java.util.function.Predicate;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;

import com.medimg.imaging.application.StaleUploadSweeper;
import com.medimg.support.IntegrationTest;
import com.medimg.support.MetricsScrape;
import com.medimg.support.TestFiles;

/** Uploads that the ingest worker finishes with are counted; images core processes itself are not. */
class IngestMetricsIT extends IntegrationTest {

    @Autowired
    JdbcTemplate jdbc;

    @Autowired
    StaleUploadSweeper sweeper;

    @Test
    void aReadyUploadAddsOneFinishAndOneDuration() throws Exception {
        MetricsScrape before = scrape();
        String tech = login("tech");

        uploadVolumeStudy(tech, createCase(tech));

        MetricsScrape after = awaitScrape(s -> ingest(s, "ready") > ingest(before, "ready"));
        assertThat(ingest(after, "ready") - ingest(before, "ready")).isEqualTo(1);
        assertThat(after.valueOrZero("medimg_ingest_duration_seconds_count", "outcome", "ready")
                - before.valueOrZero("medimg_ingest_duration_seconds_count", "outcome", "ready")).isEqualTo(1);
    }

    @Test
    void aFinalFailureAddsOneFailed() throws Exception {
        MetricsScrape before = scrape();
        String tech = login("tech");
        String uploadId = startVolumeUpload(tech, createCase(tech), "ct.nii.gz", TestFiles.gzip(TestFiles.nifti1()),
                "application/gzip").get("uploadId").asString();
        awaitIngestMessage(uploadId, 1);

        ingestResult(uploadId, 1, "FAILED", Map.of("error", "Series has 5 slices", "retryable", "false"));
        await().atMost(Duration.ofSeconds(10))
                .until(() -> "FAILED".equals(get("/uploads/" + uploadId, tech).body().get("status").asString()));

        MetricsScrape after = awaitScrape(s -> ingest(s, "failed") > ingest(before, "failed"));
        assertThat(ingest(after, "failed") - ingest(before, "failed")).isEqualTo(1);
    }

    @Test
    void aRetryableFailureThatIsRetriedCountsNothing() throws Exception {
        MetricsScrape before = scrape();
        String tech = login("tech");
        String uploadId = startVolumeUpload(tech, createCase(tech), "ct.nii.gz", TestFiles.gzip(TestFiles.nifti1()),
                "application/gzip").get("uploadId").asString();
        awaitIngestMessage(uploadId, 1);

        ingestResult(uploadId, 1, "FAILED", Map.of("error", "S3 timeout", "retryable", "true"));
        awaitIngestMessage(uploadId, 2);

        assertThat(ingest(scrape(), "failed")).isEqualTo(ingest(before, "failed"));
    }

    @Test
    void theSweeperFailingAStaleIngestUploadAddsOneFailed() throws Exception {
        MetricsScrape before = scrape();
        String tech = login("tech");
        String uploadId = startVolumeUpload(tech, createCase(tech), "ct.nii.gz", TestFiles.gzip(TestFiles.nifti1()),
                "application/gzip").get("uploadId").asString();
        jdbc.update("update upload_session set updated_at = now() - interval '31 minutes' where id = ?::uuid", uploadId);

        assertThat(sweeper.failStaleUploads()).isPositive();

        MetricsScrape after = awaitScrape(s -> ingest(s, "failed") > ingest(before, "failed"));
        assertThat(ingest(after, "failed") - ingest(before, "failed")).isEqualTo(1);
    }

    @Test
    void anImageCoreProcessesItselfCountsNothing() throws Exception {
        MetricsScrape before = scrape();
        String tech = login("tech");

        uploadStudy(tech, createCase(tech)); // returns once the image is processed
        uploadVolumeStudy(tech, createCase(tech)); // the one upload that is counted, as a marker

        MetricsScrape after = awaitScrape(s -> ingest(s, "ready") > ingest(before, "ready"));
        assertThat(ingest(after, "ready") - ingest(before, "ready")).isEqualTo(1);
        assertThat(ingest(after, "failed")).isEqualTo(ingest(before, "failed"));
    }

    private MetricsScrape awaitScrape(Predicate<MetricsScrape> condition) {
        return await().atMost(Duration.ofSeconds(10)).until(this::scrape, condition);
    }

    private static double ingest(MetricsScrape scrape, String outcome) {
        return scrape.valueOrZero("medimg_ingest_jobs_finished_total", "outcome", outcome);
    }
}
