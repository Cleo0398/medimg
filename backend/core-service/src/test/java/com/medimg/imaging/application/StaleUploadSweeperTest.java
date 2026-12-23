package com.medimg.imaging.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.imaging.domain.UploadFailureReason;
import com.medimg.imaging.domain.UploadSession;
import com.medimg.imaging.infrastructure.UploadSessionRepository;
import com.medimg.workers.application.PauseState;
import com.medimg.workers.application.WorkerControl;
import com.medimg.workers.application.WorkerQueue;

class StaleUploadSweeperTest {

    private static final Instant NOW = Instant.parse("2026-12-02T10:00:00Z");

    private final UploadSessionRepository uploads = mock(UploadSessionRepository.class);
    private final IngestDispatcher dispatcher = mock(IngestDispatcher.class);
    private final IngestMeters meters = mock(IngestMeters.class);
    private final WorkerControl control = mock(WorkerControl.class);
    private final ImagingProperties props = new ImagingProperties(50_000_000, 256, Duration.ofMinutes(10),
            new ImagingProperties.Volume(500_000_000, Duration.ofMinutes(30), 3, List.of(Duration.ofSeconds(30))),
            null);
    private final StaleUploadSweeper sweeper = new StaleUploadSweeper(uploads, dispatcher, meters, mock(RawUploads.class),
            props, Clock.fixed(NOW, ZoneOffset.UTC), control);

    @Test
    void ingestedUploadWaitsWhileTheQueueIsPaused() {
        UploadSession upload = upload(true, UploadSession.Status.UPLOADED, Duration.ofHours(2));
        pauseState(true, null);

        assertThat(sweeper.failStaleUploads()).isZero();

        verify(upload, never()).markFailed(any(), any());
        verify(dispatcher, never()).discardPending(any());
    }

    @Test
    void ingestedUploadIsMeasuredFromTheResume() {
        UploadSession upload = upload(true, UploadSession.Status.UPLOADED, Duration.ofHours(2));
        pauseState(false, NOW.minus(Duration.ofMinutes(10)));

        assertThat(sweeper.failStaleUploads()).isZero();
        verify(upload, never()).markFailed(any(), any());

        pauseState(false, NOW.minus(Duration.ofMinutes(40)));

        assertThat(sweeper.failStaleUploads()).isEqualTo(1);
        verify(upload).markFailed(any(), any());
        verify(dispatcher).discardPending(upload.getId());
    }

    @Test
    void theEndIsCountedBeforeTheDispatchMessageIsDiscarded() {
        UploadSession upload = upload(true, UploadSession.Status.PROCESSING, Duration.ofMinutes(40));
        pauseState(false, null);

        sweeper.failStaleUploads();

        var order = inOrder(meters, dispatcher);
        order.verify(meters).ended(upload);
        order.verify(dispatcher).discardPending(upload.getId());
    }

    @Test
    void anImageProcessedInMemoryIsNotCounted() {
        upload(false, UploadSession.Status.UPLOADED, Duration.ofMinutes(15));
        pauseState(true, null);

        sweeper.failStaleUploads();

        verify(meters, never()).ended(any());
    }

    @Test
    void ingestedUploadAlreadyProcessingStillFailsDuringAPause() {
        UploadSession upload = upload(true, UploadSession.Status.PROCESSING, Duration.ofMinutes(40));
        pauseState(true, null);

        assertThat(sweeper.failStaleUploads()).isEqualTo(1);

        verify(upload).markFailed(any(), any());
        verify(dispatcher).discardPending(upload.getId());
    }

    @Test
    void imageProcessedInMemoryIsNotAffectedByAPause() {
        UploadSession upload = upload(false, UploadSession.Status.UPLOADED, Duration.ofMinutes(15));
        pauseState(true, null);

        assertThat(sweeper.failStaleUploads()).isEqualTo(1);

        verify(upload).markFailed(any(), any());
        verify(dispatcher, never()).discardPending(any());
    }

    @Test
    void anUploadThatDidNotFinishFailsWithoutAReason() {
        UploadSession upload = upload(true, UploadSession.Status.PROCESSING, Duration.ofMinutes(40));
        pauseState(false, null);

        sweeper.failStaleUploads();

        verify(upload).markFailed(any(), any());
        verify(upload, never()).markFailed(any(), any(UploadFailureReason.class), any(), any());
    }

    private void pauseState(boolean paused, Instant resumedAt) {
        when(control.pauseState(WorkerQueue.INGEST)).thenReturn(new PauseState(paused, resumedAt));
    }

    private UploadSession upload(boolean ingested, UploadSession.Status status, Duration age) {
        UploadSession upload = mock(UploadSession.class);
        when(upload.getId()).thenReturn(UUID.randomUUID());
        when(upload.isIngested()).thenReturn(ingested);
        when(upload.getStatus()).thenReturn(status);
        when(upload.getUpdatedAt()).thenReturn(NOW.minus(age));
        when(uploads.findByStatusInAndUpdatedAtBefore(any(), any())).thenReturn(List.of(upload));
        return upload;
    }
}
