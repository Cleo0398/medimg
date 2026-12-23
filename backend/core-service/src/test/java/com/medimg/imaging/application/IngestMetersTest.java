package com.medimg.imaging.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;

import com.medimg.imaging.domain.UploadSession;
import com.medimg.shared.metrics.MedimgMeters;
import com.medimg.shared.outbox.Outbox;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

class IngestMetersTest {

    private static final Instant HANDED_OVER = Instant.parse("2026-12-01T10:00:00Z");

    private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
    private final Outbox outbox = mock(Outbox.class);
    private final IngestMeters meters = new IngestMeters(new MedimgMeters(registry), outbox);
    private final UploadSession upload = mock(UploadSession.class);
    private final UUID id = UUID.randomUUID();

    IngestMetersTest() {
        when(upload.getId()).thenReturn(id);
        // the upload record is older than the hand-over: the browser transfer came first
        when(upload.getCreatedAt()).thenReturn(HANDED_OVER.minusSeconds(600));
        when(upload.getUpdatedAt()).thenReturn(HANDED_OVER.plusSeconds(95));
        when(outbox.firstCreatedAt(IngestDispatcher.MESSAGE_TYPE, id)).thenReturn(Optional.of(HANDED_OVER));
    }

    private double finished(String outcome) {
        return registry.find("medimg.ingest.jobs.finished").tag("outcome", outcome).counters().stream()
                .mapToDouble(c -> c.count()).sum();
    }

    @Test
    void theDurationRunsFromTheFirstDispatchMessageToTheEnd() {
        when(upload.getStatus()).thenReturn(UploadSession.Status.DONE);

        meters.ended(upload);

        assertThat(finished("ready")).isEqualTo(1);
        var timer = registry.get("medimg.ingest.duration").tag("outcome", "ready").timer();
        assertThat(timer.count()).isEqualTo(1);
        assertThat(timer.totalTime(TimeUnit.SECONDS)).isEqualTo(95);
    }

    @Test
    void aFailedUploadCountsAsFailedWithItsDuration() {
        when(upload.getStatus()).thenReturn(UploadSession.Status.FAILED);

        meters.ended(upload);

        assertThat(finished("failed")).isEqualTo(1);
        assertThat(finished("ready")).isZero();
        assertThat(registry.get("medimg.ingest.duration").tag("outcome", "failed").timer().count()).isEqualTo(1);
    }

    @Test
    void whenTheDispatchMessageIsGoneTheUploadIsStillCountedWithoutADuration() {
        when(upload.getStatus()).thenReturn(UploadSession.Status.DONE);
        when(outbox.firstCreatedAt(IngestDispatcher.MESSAGE_TYPE, id)).thenReturn(Optional.empty());

        meters.ended(upload);

        assertThat(finished("ready")).isEqualTo(1);
        assertThat(registry.find("medimg.ingest.duration").timers()).isEmpty();
    }
}
