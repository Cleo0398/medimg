package com.medimg.prediction.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;

import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import com.medimg.prediction.application.PredictionDtos.PredictionChanged;
import com.medimg.prediction.application.PredictionDtos.PredictionDto;
import com.medimg.shared.web.ApiException;

class PredictionSseHubTest {

    private final UUID jobId = UUID.randomUUID();
    private final PredictionService predictions = mock(PredictionService.class);
    private final PredictionProperties props = mock(PredictionProperties.class);
    private final PredictionSseHub hub = new PredictionSseHub(predictions, props);

    PredictionSseHubTest() {
        when(props.sseTimeout()).thenReturn(Duration.ofMinutes(5));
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
        SseEmitter stream() {
            return hub.subscribe(jobId);
        }
    }

    private MockMvc mvc() {
        return MockMvcBuilders.standaloneSetup(new Controller(hub, jobId)).build();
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

        MvcResult result = mvc().perform(get("/stream")).andReturn();

        String body = result.getResponse().getContentAsString();
        assertThat(body).contains("event:done");
        assertThat(body.indexOf("event:progress")).as("no progress after done").isLessThan(0);
        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }

    @Test
    void anUnknownJobIsA404AndLeavesNoSubscriberBehind() throws Exception {
        when(predictions.get(jobId)).thenThrow(ApiException.notFound("Prediction", jobId));

        assertThatThrownBy(() -> hub.subscribe(jobId)).isInstanceOf(ApiException.class);

        assertThat(hub.subscriberCount(jobId)).as("no listener left behind").isZero();
    }

    @Test
    void doneSentTwiceIsHarmless() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("DONE", 100));

        MvcResult result = mvc().perform(get("/stream")).andReturn();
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

        MvcResult result = mvc().perform(get("/stream")).andReturn();

        assertThat(result.getResponse().getContentAsString()).contains("event:failed").doesNotContain("event:progress");
        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }

    @Test
    void aProgressChangeAfterTheSnapshotIsDeliveredAndTheStreamStaysOpen() throws Exception {
        when(predictions.get(jobId)).thenReturn(dto("RUNNING", 10));
        MvcResult result = mvc().perform(get("/stream")).andReturn();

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
        MvcResult result = mvc().perform(get("/stream")).andReturn();

        hub.on(new PredictionChanged(jobId, "DONE", 100));

        assertThat(closed(result)).as("stream closed").isTrue();
        assertThat(hub.subscriberCount(jobId)).as("forgotten").isZero();
    }
}
