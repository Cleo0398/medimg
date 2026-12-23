package com.medimg.support;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;

class MetricsScrapeTest {

    private static final String CLEAN = """
            # HELP medimg_ai_jobs Jobs by state
            # TYPE medimg_ai_jobs gauge
            medimg_ai_jobs{model="lung-nodule",model_version="1.2.0",state="queued"} 3.0
            medimg_ai_jobs{model="lung-nodule",model_version="1.2.0",state="running"} 1.0
            medimg_stream_backlog{group="ai-workers",state="undelivered",stream="ai.jobs.cpu"} NaN
            http_server_requests_seconds_count{method="GET",status="200",uri="/api/v1/patients/{id}"} 7
            """;

    @Test
    void parsesNamesLabelsAndValues() {
        MetricsScrape scrape = MetricsScrape.parse(CLEAN);

        assertThat(scrape.samples()).hasSize(4);
        assertThat(scrape.value("medimg_ai_jobs", "state", "queued")).contains(3.0);
        assertThat(scrape.value("medimg_stream_backlog", "stream", "ai.jobs.cpu").orElseThrow()).isNaN();
        assertThat(scrape.valueOrZero("medimg_ai_jobs", "state", "unknown")).isZero();
        assertThat(scrape.find("http_server_requests_seconds_count", "uri", "/api/v1/patients/{id}")).hasSize(1);
    }

    @Test
    void aCleanScrapeHasNoViolations() {
        assertThat(MetricsScrape.parse(CLEAN).labelViolations(List.of("jane.doe"))).isEmpty();
    }

    @Test
    void flagsAUuidLabel() {
        String text = "medimg_x{job_id=\"" + UUID.randomUUID() + "\"} 1\n";

        assertThat(MetricsScrape.parse(text).labelViolations(List.of())).singleElement().asString()
                .contains("job_id").contains("uuid").doesNotContain("-");
    }

    @Test
    void flagsAnIpAddressAndAnEmail() {
        String text = "a{net_peer=\"10.1.2.3:6379\"} 1\nb{user=\"jane@example.org\"} 1\n";

        assertThat(MetricsScrape.parse(text).labelViolations(List.of())).hasSize(2);
    }

    @Test
    void flagsASeededLiteral() {
        String text = "a{case=\"CASE-QX7\"} 1\n";

        assertThat(MetricsScrape.parse(text).labelViolations(List.of("CASE-QX7"))).hasSize(1);
    }

    @Test
    void flagsAnIpv6Address() {
        for (String address : new String[] {"2001:db8::1", "fe80::1", "::1", "2001:db8:0:0:0:0:0:1"}) {
            String text = "a{net_peer=\"" + address + "\"} 1\n";

            assertThat(MetricsScrape.parse(text).labelViolations(List.of())).as(address).hasSize(1);
        }
    }

    @Test
    void aSeedShorterThanFourCharactersIsIgnored() {
        assertThat(MetricsScrape.parse("a{x=\"abc\"} 1\n").labelViolations(List.of("abc"))).isEmpty();
        assertThat(MetricsScrape.parse("a{x=\"abcd\"} 1\n").labelViolations(List.of("abcd"))).hasSize(1);
    }

    @Test
    void parseFailsOnALineItCannotRead() {
        assertThatThrownBy(() -> MetricsScrape.parse("medimg_x{a=\"b\" 1\n")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> MetricsScrape.parse("medimg_x not-a-number\n")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> MetricsScrape.parse("???\n")).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void aCleanMedimgScrapeHasNoLabelRuleProblems() {
        String text = CLEAN + """
                medimg_ai_job_wait_seconds_bucket{le="1.0",model="m",model_version="1.0"} 0
                medimg_ai_job_duration_seconds_bucket{le="+Inf",model="m",model_version="1.0",outcome="done"} 1
                medimg_ingest_duration_seconds_count{outcome="ready"} 1
                medimg_workers_alive{kind="cpu"} 1
                medimg_workers_paused{queue="ai"} 0
                medimg_outbox_pending 0
                """;

        assertThat(MetricsScrape.parse(text).medimgLabelViolations()).isEmpty();
    }

    @Test
    void aMedimgLabelNameOutsideTheAllowListIsFlagged() {
        String text = "medimg_ai_jobs{job_id=\"x\",state=\"queued\"} 1\n";

        assertThat(MetricsScrape.parse(text).medimgLabelViolations()).singleElement().asString()
                .contains("job_id");
    }

    @Test
    void aValueOutsideItsClosedSetIsFlagged() {
        String text = "medimg_ai_jobs{state=\"bogus\"} 1\nmedimg_stream_length{stream=\"ai.jobs.other\"} 1\n"
                + "medimg_workers_alive{kind=\"tpu\"} 1\n";

        assertThat(MetricsScrape.parse(text).medimgLabelViolations()).hasSize(3);
    }

    @Test
    void aModelThatIsNotAPlainCodeIsFlagged() {
        String text = "medimg_ai_jobs{model=\"a b\",model_version=\"1\",state=\"queued\"} 1\n"
                + "medimg_ai_jobs{model=\"" + "x".repeat(51) + "\",model_version=\"1\",state=\"queued\"} 1\n";

        assertThat(MetricsScrape.parse(text).medimgLabelViolations()).hasSize(2);
    }

    @Test
    void seriesOfOtherMetersAreNotHeldToTheMedimgRule() {
        String text = "jvm_memory_used_bytes{area=\"heap\",id=\"G1 Eden Space\"} 1\n";

        assertThat(MetricsScrape.parse(text).medimgLabelViolations()).isEmpty();
    }

    @Test
    void aModelVersionThatLooksLikeAnAddressIsFlaggedAsTheStackCheckDoes() {
        String text = "medimg_ai_jobs{model=\"m\",model_version=\"1.2.3.4\",state=\"queued\"} 1\n";

        assertThat(MetricsScrape.parse(text).labelViolations(List.of())).hasSize(1);
    }
}
