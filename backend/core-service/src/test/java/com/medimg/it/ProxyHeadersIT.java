package com.medimg.it;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Map;

import org.junit.jupiter.api.Test;

import com.medimg.support.IntegrationTest;

import tools.jackson.databind.JsonNode;

/**
 * What core does with the headers a reverse proxy adds. The test client connects from loopback, an internal proxy, so
 * Tomcat's remote-IP valve trusts them: the request is seen as the HTTPS request the browser made.
 */
class ProxyHeadersIT extends IntegrationTest {

    private record Answer(int status, String body, String location) {
    }

    private Answer send(String method, String path, String json, Map<String, String> headers) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path));
            headers.forEach(request::header);
            if (json != null) {
                request.header("Content-Type", "application/json");
                request.method(method, HttpRequest.BodyPublishers.ofString(json));
            } else {
                request.method(method, HttpRequest.BodyPublishers.noBody());
            }
            HttpResponse<String> r = raw.send(request.build(), HttpResponse.BodyHandlers.ofString());
            return new Answer(r.statusCode(), r.body(), r.headers().firstValue("Location").orElse(null));
        } catch (IOException | InterruptedException e) {
            throw new IllegalStateException(e);
        }
    }

    private String wrongLogin() throws Exception {
        return json.writeValueAsString(Map.of("username", uniqueUsername("proxy"), "password", freshPassword()));
    }

    /** The headers Nginx sets for a browser that opened https://localhost:8443. */
    private static Map<String, String> viaHttps(String origin) {
        // a spare client address of its own, so the wrong sign-ins do not use the shared loopback bucket
        return Map.of("X-Forwarded-Proto", "https", "X-Forwarded-Port", "8443", "Origin", origin,
                "X-Forwarded-For", "203.0.113.200");
    }

    @Test
    void anOriginThatMatchesTheForwardedHttpsAddressIsNotACrossOriginRequest() throws Exception {
        Answer a = send("POST", "/api/v1/auth/login", wrongLogin(), viaHttps("https://localhost:8443"));

        assertThat(a.status()).as("wrong credentials, not a CORS refusal").isEqualTo(401);
    }

    @Test
    void anotherOriginIsRefused() throws Exception {
        Answer a = send("POST", "/api/v1/auth/login", wrongLogin(), viaHttps("https://evil.example"));

        assertThat(a.status()).isEqualTo(403);
    }

    @Test
    void theApiDescriptionNamesTheAddressTheBrowserUses() throws Exception {
        Answer proxied = send("GET", "/v3/api-docs", null,
                Map.of("X-Forwarded-Proto", "https", "X-Forwarded-Port", "8443"));
        Answer direct = send("GET", "/v3/api-docs", null, Map.of());

        assertThat(proxied.status()).isEqualTo(200);
        assertThat(direct.status()).isEqualTo(200);
        JsonNode proxiedServers = json.readTree(proxied.body()).get("servers");
        JsonNode directServers = json.readTree(direct.body()).get("servers");
        assertThat(proxiedServers.get(0).get("url").asString()).startsWith("https://");
        assertThat(directServers.get(0).get("url").asString()).startsWith("http://");
    }

    @Test
    void theApiDocumentationPageIsServed() {
        Answer entry = send("GET", "/swagger-ui.html", null, Map.of());

        assertThat(entry.status()).isIn(200, 301, 302, 307, 308);
        Answer page = send("GET", "/swagger-ui/index.html", null, Map.of());
        assertThat(page.status()).isEqualTo(200);
    }
}
