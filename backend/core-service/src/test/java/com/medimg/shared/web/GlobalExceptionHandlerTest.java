package com.medimg.shared.web;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.ServletWebRequest;

class GlobalExceptionHandlerTest {

    @Test
    void integrityViolationIsAConflictWithoutDatabaseDetails() {
        ProblemDetail pd = new GlobalExceptionHandler().dataIntegrityViolation(new DataIntegrityViolationException(
                "ERROR: duplicate key value violates unique constraint \"patient_code_key\""));

        assertThat(pd.getStatus()).isEqualTo(409);
        assertThat(pd.getTitle()).isEqualTo("Conflict");
        assertThat(pd.getDetail()).doesNotContain("patient_code_key").doesNotContain("duplicate key");
    }

    @Test
    void concurrentUpdateIsAConflict() {
        ProblemDetail pd = new GlobalExceptionHandler().concurrentUpdate(
                new OptimisticLockingFailureException("Row was updated or deleted by another transaction"));

        assertThat(pd.getStatus()).isEqualTo(409);
        assertThat(pd.getDetail()).contains("try again");
    }

    private static ResponseEntity<Object> render(ApiException ex) throws Exception {
        return new GlobalExceptionHandler().handleException(ex, new ServletWebRequest(new MockHttpServletRequest()));
    }

    @Test
    void tooManyAttemptsIsA429WithRetryAfterAndTheSameNumberInTheBody() throws Exception {
        ResponseEntity<Object> response = render(ApiException.tooManyAttempts(37));

        assertThat(response.getStatusCode().value()).isEqualTo(429);
        assertThat(response.getHeaders().getFirst(HttpHeaders.RETRY_AFTER)).isEqualTo("37");
        ProblemDetail pd = (ProblemDetail) response.getBody();
        assertThat(pd.getType().toString()).isEqualTo("/problems/too-many-attempts");
        assertThat(pd.getTitle()).isEqualTo("Too many attempts");
        assertThat(pd.getDetail()).isEqualTo("Too many attempts. Try again later.");
        assertThat(pd.getProperties()).containsEntry("retryAfterSeconds", 37L);
    }

    @Test
    void tooManyAttemptsWaitsAtLeastOneSecond() throws Exception {
        for (long seconds : new long[] {0, -5}) {
            ResponseEntity<Object> response = render(ApiException.tooManyAttempts(seconds));

            assertThat(response.getHeaders().getFirst(HttpHeaders.RETRY_AFTER)).isEqualTo("1");
            assertThat(((ProblemDetail) response.getBody()).getProperties()).containsEntry("retryAfterSeconds", 1L);
        }
    }
}
