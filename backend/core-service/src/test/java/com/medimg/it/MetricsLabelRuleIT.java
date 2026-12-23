package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

import com.medimg.support.IntegrationTest;
import com.medimg.support.MetricsScrape;
import com.medimg.support.TestFiles;

import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import tools.jackson.databind.JsonNode;

/**
 * Privacy rule: no label of any metric holds an identifier, an address, an e-mail or a value a user typed. The test
 * seeds recognisable values, drives the paths that could leak them, and reads the whole scrape.
 */
class MetricsLabelRuleIT extends IntegrationTest {

    @Autowired
    MeterRegistry registry;

    @Test
    void noLabelHoldsAnIdentifierAnAddressOrAUserValue() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String username = "seed-user-" + suffix;
        String note = "seed-case-note-" + suffix;
        String fileName = "seed-file-" + suffix + ".nii.gz";
        List<String> seeded = new ArrayList<>(List.of(username, note, fileName, "Test " + username));

        String admin = login("admin");
        createUser(username, "DOCTOR");
        String tech = login("tech");
        JsonNode patient = post("/patients", tech, Map.of("note", note)).body();
        String patientId = patient.get("id").asString();
        seeded.add(patientId);
        seeded.add(patient.get("code").asString());

        String uploadId = startVolumeUpload(tech, patientId, fileName, TestFiles.gzip(TestFiles.nifti1()),
                "application/gzip").get("uploadId").asString();
        String prefix = awaitIngestMessage(uploadId, 1).get("outputPrefix");
        ingestResult(uploadId, 1, "DONE", Map.of("payload", volumePayload(prefix, "NIFTI")));
        await().atMost(Duration.ofSeconds(10))
                .until(() -> "DONE".equals(get("/uploads/" + uploadId, tech).body().get("status").asString()));
        seeded.add(uploadId);

        String doctor = login("doctor");
        String[] study = uploadStudy(doctor, createCase(doctor));
        String jobId = completedPrediction(doctor, study, "cxr-multilabel", "[]");
        seeded.add(jobId);
        seeded.addAll(List.of(study));

        assertThat(get("/patients/" + patientId, tech).status()).isEqualTo(200);
        assertThat(get("/patients/" + UUID.randomUUID(), tech).status()).isEqualTo(404);
        assertThat(get("/no-such-path/" + UUID.randomUUID(), tech).status()).isIn(401, 403, 404);
        assertThat(get("/admin/users", admin).status()).isEqualTo(200);

        MetricsScrape scrape = await().atMost(Duration.ofSeconds(10)).until(this::scrape,
                s -> s.valueOrZero("medimg_ingest_jobs_finished_total", "outcome", "ready") >= 1);

        assertThat(scrape.labelViolations(seeded)).isEmpty();
        assertThat(scrape.medimgLabelViolations()).isEmpty();
        assertThat(scrape.find("http_server_requests_seconds_count", "uri", "/api/v1/patients/{id}")).isNotEmpty();
        assertThat(scrape.samples()).noneMatch(s -> s.name().startsWith("lettuce"));
    }

    /** The rule must be able to fail: a meter that labels itself with a job id is caught, and removed again. */
    @Test
    void aMeterLabelledWithAJobIdIsFlagged() {
        String jobId = UUID.randomUUID().toString();
        Gauge leak = Gauge.builder("medimg.test.leak", () -> 1).tag("job_id", jobId).register(registry);
        try {
            MetricsScrape scrape = scrape();

            assertThat(scrape.labelViolations(List.of(jobId))).anyMatch(v -> v.contains("job_id"));
            assertThat(scrape.medimgLabelViolations()).anyMatch(v -> v.contains("job_id"));
        } finally {
            registry.remove(leak);
        }

        assertThat(scrape().labelViolations(List.of(jobId))).isEmpty();
    }
}
