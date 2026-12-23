package com.medimg.imaging.application;

import java.time.Duration;
import java.time.Instant;

import org.springframework.stereotype.Component;

import com.medimg.imaging.domain.UploadSession;
import com.medimg.shared.metrics.MedimgMeters;
import com.medimg.shared.metrics.MedimgMeters.IngestOutcome;
import com.medimg.shared.outbox.Outbox;

/**
 * Counts an upload the ingest worker has finished with, once its transaction has committed. The duration runs from the
 * moment the first job message was stored (the hand-over to the worker) to the end; an upload whose message the relay
 * has already purged is counted without a duration.
 */
@Component
class IngestMeters {

    private final MedimgMeters meters;
    private final Outbox outbox;

    IngestMeters(MedimgMeters meters, Outbox outbox) {
        this.meters = meters;
        this.outbox = outbox;
    }

    /** Call in the transaction that moved {@code upload} to DONE or FAILED. */
    void ended(UploadSession upload) {
        IngestOutcome outcome = upload.getStatus() == UploadSession.Status.DONE ? IngestOutcome.READY
                : IngestOutcome.FAILED;
        Instant end = upload.getUpdatedAt();
        Duration duration = outbox.firstCreatedAt(IngestDispatcher.MESSAGE_TYPE, upload.getId())
                .map(start -> Duration.between(start, end)).orElse(null);
        meters.afterCommit(() -> meters.ingestFinished(outcome, duration));
    }
}
