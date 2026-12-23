package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.actuate.endpoint.web.PathMappedEndpoints;

import com.medimg.support.IntegrationTest;

/** The metrics are served on the management port only, and the health probes stay on the application port. */
class ManagementExposureIT extends IntegrationTest {

    @Autowired
    PathMappedEndpoints endpoints;

    @Test
    void theManagementPortServesPrometheusText() {
        HttpResponse<String> response = managementGet("/actuator/prometheus");

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).contains("# HELP ");
        assertThat(response.headers().firstValue("Content-Type").orElse("")).startsWith("text/plain");
    }

    @Test
    void theApplicationPortDoesNotServePrometheus() {
        assertRefusedWithoutMetrics(appGet("/actuator/prometheus", null), 401);
        assertRefusedWithoutMetrics(appGet("/actuator/prometheus", login("doctor")), 403);
        assertRefusedWithoutMetrics(appGet("/actuator/prometheus", login("admin")), 403);
    }

    @Test
    void theApplicationPortServesNeitherInfoNorTheHealthOverview() {
        for (String path : new String[] {"/actuator/info", "/actuator/health", "/actuator"}) {
            HttpResponse<String> response = appGet(path, null);
            assertThat(response.statusCode()).as(path).isIn(401, 403, 404);
            assertThat(response.body()).as(path).doesNotContain("\"status\":\"UP\"").doesNotContain("# HELP ");
        }
    }

    @Test
    void theManagementPortDoesNotListItsEndpoints() {
        HttpResponse<String> links = managementGet("/actuator");

        assertThat(links.statusCode()).isIn(401, 403, 404);
        assertThat(links.body()).doesNotContain("prometheus");
    }

    @Test
    void readinessAndLivenessStayOnTheApplicationPort() {
        for (String probe : new String[] {"/actuator/health/readiness", "/actuator/health/liveness"}) {
            HttpResponse<String> response = appGet(probe, null);
            assertThat(response.statusCode()).as(probe).isEqualTo(200);
            assertThat(response.body()).as(probe).contains("\"status\":\"UP\"");
        }
    }

    @Test
    void healthAndInfoAreServedOnTheManagementPort() {
        assertThat(managementGet("/actuator/health").statusCode()).isEqualTo(200);
        assertThat(managementGet("/actuator/info").statusCode()).isEqualTo(200);
    }

    @Test
    void onlyHealthInfoAndPrometheusAreExposed() {
        assertThat(endpoints.stream().map(endpoint -> endpoint.getRootPath()))
                .containsExactlyInAnyOrder("health", "info", "prometheus");
    }

    /** Whatever is exposed, an anonymous request to the management port is refused for the paths below. */
    @Test
    void anonymousRequestsForOtherEndpointsAreRefused() {
        for (String path : new String[] {"/actuator/env", "/actuator/metrics", "/actuator/beans"}) {
            HttpResponse<String> response = managementGet(path);
            assertThat(response.statusCode()).as(path).isEqualTo(401);
            assertThat(response.body()).as(path).isEmpty();
        }
    }

    private static void assertRefusedWithoutMetrics(HttpResponse<String> response, int status) {
        assertThat(response.statusCode()).isEqualTo(status);
        assertThat(response.body()).doesNotContain("# HELP ").doesNotContain("medimg_");
    }

    private HttpResponse<String> appGet(String path, String token) {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).GET();
        if (token != null) {
            request.header("Authorization", "Bearer " + token);
        }
        try {
            return raw.send(request.build(), HttpResponse.BodyHandlers.ofString());
        } catch (IOException e) {
            throw new IllegalStateException("request failed: " + path, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        }
    }
}
