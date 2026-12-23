package com.medimg.prediction.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;

import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import com.medimg.identity.application.AccountAccess;
import com.medimg.identity.application.AuthService;
import com.medimg.identity.application.SessionsRevoked;
import com.medimg.prediction.application.PredictionDtos.PredictionChanged;
import com.medimg.prediction.application.PredictionDtos.PredictionDto;
import com.medimg.shared.web.ApiException;

class PredictionSseHubTest {

    private final UUID jobId = UUID.randomUUID();
    private final PredictionService predictions = mock(PredictionService.class);
    private final PredictionProperties props = mock(PredictionProperties.class);
    private final AuthService auth = mock(AuthService.class);
    private final PredictionSseHub hub = new PredictionSseHub(predictions, props, auth);
    private final UUID watcher = UUID.randomUUID();
    private final UUID other = UUID.randomUUID();

    PredictionSseHubTest() {
        when(props.sseTimeout()).thenReturn(Duration.ofMinutes(5));
        when(auth.access(any(UUID.class))).thenReturn(AccountAccess.FULL);
    }

    @RestController
    static class Controller {
        private final PredictionSseHub hub;
        private final UUID jobId;

        Controller(PredictionSseHub hub, UUID jobId) {
            this.hub = hub;
            this.jobId = jobId;
        }

        @GetMapping("/stream")
        SseEmitter stream(@RequestParam UUID user) {
            return hub.subscribe(jobId, user);
        }
    }

    private MockMvc mvc() {
        return MockMvcBuilders.standaloneSetup(new Controller(hub, jobId)).build();
    }

    private MvcResult open(UUID user) throws Exception {
        return mvc().perform(get("/stream").param("user", user.toString())).andReturn();
    }

    /** The stream is closed once the emitter has completed: the async request then has its result. */
    private static boolean closed(MvcResult result) {
        try {
            // an error completion would leave a Throwable as the result
            assertThat(result.getAsyncResult(0) instanceof Throwable).as("completed without an error").isFalse();
            return true;
        } catch (IllegalStateException e) {
            return false;
        }
    }

    private PredictionDto dto(String status, int progress) {
        return new PredictionDto(jobId, null, null, status, progress, 1, null, null, null, null, null, null, null,
                null, null, null);
    }

    /** The job finishes while subscribe reads its state: the read is stale, the change event arrives meanwhile. */
    @Test
    void aJobThatFinishesWhileTheStreamOpensStillDeliversDoneAndClosesTheStream() throws Exception {
        AtomicInteger reads = new AtomicInteger();
        when(predictions.get(jobId)).thenAnswer(invocation -> {
            if (reads.incrementAndGet() == 1) {
                // the worker's result is committed and published after this read took its snapshot
                hub.on(new PredictionChanged(jobId, "DONE", 100));
                return dto("RUNNING", 95);
            }
            return dto("DONE", 100);
        });

        MvcResult result = open(watcher);

        String body = result.getResponse().getContentAsString();
        assertThat(body).contains("event:done");
        assertThat(body.indexOf("event:progress")).as("no progress after done").isLessThan(0);
        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }

    @Test
    void anUnknownJobIsA404AndLeavesNoSubscriberBehind() throws Exception {
        when(predictions.get(jobId)).thenThrow(ApiException.notFound("Prediction", jobId));

        assertThatThrownBy(() -> hub.subscribe(jobId, watcher)).isInstanceOf(ApiException.class);

        assertThat(hub.subscriberCount(jobId)).as("no listener left behind").isZero();
    }

    @Test
    void doneSentTwiceIsHarmless() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("DONE", 100));

        MvcResult result = open(watcher);
        hub.on(new PredictionChanged(jobId, "DONE", 100));

        assertThat(result.getResponse().getContentAsString()).contains("event:done");
        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }

    @Test
    void aFailureThatArrivesWhileTheStreamOpensEndsItWithFailed() throws Exception {
        AtomicInteger reads = new AtomicInteger();
        when(predictions.get(jobId)).thenAnswer(invocation -> {
            if (reads.incrementAndGet() == 1) {
                hub.on(new PredictionChanged(jobId, "FAILED", 40));
                return dto("RUNNING", 40);
            }
            return dto("FAILED", 40);
        });

        MvcResult result = open(watcher);

        assertThat(result.getResponse().getContentAsString()).contains("event:failed").doesNotContain("event:progress");
        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }

    @Test
    void aProgressChangeAfterTheSnapshotIsDeliveredAndTheStreamStaysOpen() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("RUNNING", 10));
        MvcResult result = open(watcher);

        hub.on(new PredictionChanged(jobId, "RUNNING", 60));

        assertThat(result.getResponse().getContentAsString()).contains("\"progress\":10").contains("\"progress\":60");
        assertThat(closed(result)).as("stream still open").isFalse();
    }

    @Test
    void aCaseDeletedWhileSomeoneIsWatchingStillClosesTheStream() throws Exception {
        AtomicInteger reads = new AtomicInteger();
        when(predictions.get(jobId)).thenAnswer(invocation -> {
            if (reads.incrementAndGet() == 1) {
                return dto("RUNNING", 10);
            }
            throw ApiException.notFound("Prediction", jobId);
        });
        MvcResult result = open(watcher);

        hub.on(new PredictionChanged(jobId, "DONE", 100));

        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }

    @Test
    void aRevokedUsersStreamClosesAndGetsNothingMoreWhileAnotherUsersStreamOfTheSameJobGoesOn() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("RUNNING", 10));
        MvcResult revokedStream = open(watcher);
        MvcResult otherStream = open(other);

        hub.on(new SessionsRevoked(watcher));
        when(predictions.get(jobId)).thenReturn(dto("DONE", 100));
        hub.on(new PredictionChanged(jobId, "RUNNING", 60));
        hub.on(new PredictionChanged(jobId, "DONE", 100));

        String revokedBody = revokedStream.getResponse().getContentAsString();
        assertThat(revokedBody).contains("\"progress\":10").doesNotContain("\"progress\":60").doesNotContain("event:done");
        assertThat(closed(revokedStream)).as("revoked stream closed").isTrue();
        String otherBody = otherStream.getResponse().getContentAsString();
        assertThat(otherBody).contains("\"progress\":60").contains("event:done");
        assertThat(closed(otherStream)).as("other stream closed by done").isTrue();
        assertThat(hub.subscriberCount(jobId)).isZero();
    }

    @Test
    void revokingAUserWithoutStreamsChangesNothing() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("RUNNING", 10));
        MvcResult stream = open(other);

        hub.on(new SessionsRevoked(watcher));

        assertThat(closed(stream)).as("stream still open").isFalse();
        assertThat(hub.subscriberCount(jobId)).isEqualTo(1);
    }

    @ParameterizedTest
    @EnumSource(value = AccountAccess.class, names = {"NONE", "PASSWORD_CHANGE_ONLY"})
    void aStreamOpenedAsTheLockLandsIsClosedAtOnce(AccountAccess access) throws Exception {
        when(auth.access(watcher)).thenReturn(access);

        MvcResult result = open(watcher);

        assertThat(result.getResponse().getContentAsString()).isEmpty();
        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).isZero();
        verifyNoInteractions(predictions);
    }

    @Test
    void heartbeatsAndEventsReadNothing() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("RUNNING", 10));
        open(watcher);
        clearInvocations(auth, predictions);

        hub.heartbeat();
        hub.on(new PredictionChanged(jobId, "RUNNING", 60));
        hub.heartbeat();

        verifyNoInteractions(auth, predictions);
    }
}
