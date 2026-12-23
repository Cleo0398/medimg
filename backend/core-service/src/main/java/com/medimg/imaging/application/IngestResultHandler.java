package com.medimg.imaging.application;

import java.time.Clock;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Predicate;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import com.medimg.imaging.application.IngestResult.Payload;
import com.medimg.imaging.domain.Series;
import com.medimg.imaging.domain.Study;
import com.medimg.imaging.domain.UploadFailureReason;
import com.medimg.imaging.domain.UploadSession;
import com.medimg.imaging.domain.UploadSession.FailureOutcome;
import com.medimg.imaging.infrastructure.SeriesRepository;
import com.medimg.imaging.infrastructure.StudyRepository;
import com.medimg.imaging.infrastructure.UploadSessionRepository;
import com.medimg.patient.application.PatientService;
import com.medimg.shared.storage.ObjectStoragePort;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Applies ingest worker messages ({@code imaging.results}) to the upload. Idempotent and attempt-aware, like the AI
 * result handling: DONE creates the study and series under the ids reserved at complete.
 */
@Service
public class IngestResultHandler {

    private static final Logger log = LoggerFactory.getLogger(IngestResultHandler.class);

    private static final int MAX_LOGGED_CODE = 40;
    private static final long MAX_REASON_NUMBER = 1_000_000_000L;

    static final String UNREADABLE_RESULT = "The ingest worker returned an unreadable result";

    private final UploadSessionRepository uploads;
    private final StudyRepository studies;
    private final SeriesRepository series;
    private final IngestDispatcher dispatcher;
    private final IngestMeters meters;
    private final PatientService patients;
    private final RawUploads rawUploads;
    private final ObjectStoragePort storage;
    private final ImagingProperties props;
    private final ObjectMapper json;
    private final Clock clock;

    IngestResultHandler(UploadSessionRepository uploads, StudyRepository studies, SeriesRepository series,
                        IngestDispatcher dispatcher, IngestMeters meters, PatientService patients, RawUploads rawUploads,
                        ObjectStoragePort storage, ImagingProperties props, ObjectMapper json, Clock clock) {
        this.uploads = uploads;
        this.studies = studies;
        this.series = series;
        this.dispatcher = dispatcher;
        this.meters = meters;
        this.patients = patients;
        this.rawUploads = rawUploads;
        this.storage = storage;
        this.props = props;
        this.json = json;
        this.clock = clock;
    }

    @Transactional
    public void handle(IngestResult r) {
        UploadSession upload = uploads.findById(r.uploadId()).orElse(null);
        if (upload == null || !upload.isIngested()) {
            log.warn("Ingest result for unknown upload {} ignored", r.uploadId());
            return;
        }
        boolean wasOpen = !upload.isTerminal();
        apply(upload, r);
        if (wasOpen && upload.isTerminal()) {
            meters.ended(upload); // reads the dispatch message, so before it is dropped
        }
        if (wasOpen && isRejectedJobMessage(r)) {
            dispatcher.discardPending(upload.getId());
        }
    }

    private void apply(UploadSession upload, IngestResult r) {
        Instant now = clock.instant();
        if (isRejectedJobMessage(r)) {
            if (!upload.isTerminal()) {
                fail(upload, r.error(), acceptedReason(r), sentReason(r), false, now);
            }
            return;
        }
        if (!upload.accepts(r.attempt())) {
            log.debug("Stale {} for upload {} (attempt {}, upload attempt {}, status {}) ignored",
                    r.type(), r.uploadId(), r.attempt(), upload.getAttempt(), upload.getStatus());
            return;
        }
        switch (r.type()) {
            case STARTED -> upload.recordProgress(0, now);
            case PROGRESS -> upload.recordProgress(r.progress(), now);
            case DONE -> complete(upload, r.payloadJson(), now);
            case FAILED -> fail(upload, r.error(), acceptedReason(r), sentReason(r), r.retryable(), now);
        }
    }

    private void complete(UploadSession upload, String payloadJson, Instant now) {
        Ingested ingested;
        try {
            ingested = read(upload, payloadJson);
        } catch (JacksonException | IllegalArgumentException e) {
            log.error("Upload {}: unreadable DONE payload: {}", upload.getId(), e.getMessage());
            fail(upload, UNREADABLE_RESULT, null, null, false, now);
            return;
        }
        Payload p = ingested.payload();
        String modality = p.modality() == null || p.modality().isBlank()
                ? upload.getModalityHint() : p.modality().trim().toUpperCase(Locale.ROOT);
        Study study = studies.save(new Study(upload.getReservedStudyId(), upload.getPatientId(), p.inputType(),
                modality, upload.getBodyPartHint(), upload.getCreatedBy(), now));
        series.save(p.inputType().isVolume()
                ? Series.volume(upload.getReservedSeriesId(), study.getId(), modality, p.dims(), p.spacing(),
                        Boolean.TRUE.equals(p.spacingAssumed()), ingested.imageKey(), ingested.thumbnailKey(), now)
                : Series.image(upload.getReservedSeriesId(), study.getId(), modality, p.dims().get(0), p.dims().get(1),
                        ingested.pixelSpacing(), ingested.imageKey(), ingested.thumbnailKey(), now));
        upload.markIngested(p.inputType(), now);
        rawUploads.deleteAfterCommit(rawKey(upload));
        log.info("Upload {} ingested into study {} ({} {})", upload.getId(), study.getId(), p.inputType(), p.dims());
    }

    /**
     * A retry is dispatched in this transaction, due after the backoff. Uploads of a deleted case are not retried.
     * The raw upload is deleted once the upload has failed for good: it cannot be resumed, only uploaded again.
     */
    private void fail(UploadSession upload, String error, AcceptedReason reason, String sentReason, boolean retryable,
                      Instant now) {
        String message = error == null || error.isBlank() ? "Processing failed, please upload the file again" : error;
        boolean retry = retryable && patients.exists(upload.getPatientId());
        FailureOutcome outcome = reason == null
                ? upload.failAttempt(message, retry, props.volume().maxAttempts(), now)
                : upload.failAttempt(message, reason.code(), reason.numbers(), retry, props.volume().maxAttempts(), now);
        // A worker that sends a reason refused the user's file, and its sentence may name a file inside an archive.
        String logged = reason != null ? "reason " + reason.code() + " " + reason.numbers()
                : sentReason != null ? "reason not accepted (" + sentReason + ")" : message;
        if (outcome == FailureOutcome.RETRY_SCHEDULED) {
            Instant due = now.plus(props.volume().backoffBefore(upload.getAttempt()));
            dispatcher.dispatch(upload, due);
            log.info("Upload {} ingest attempt {} failed ({}), attempt {} at {}", upload.getId(), upload.getAttempt() - 1,
                    logged, upload.getAttempt(), due);
        } else {
            rawUploads.deleteAfterCommit(rawKey(upload));
            log.warn("Upload {} failed after ingest attempt {}: {}", upload.getId(), upload.getAttempt(), logged);
        }
    }

    /** The code as sent, kept to letters and cut short so it is safe to log; null when no reason was sent. */
    private static String sentReason(IngestResult r) {
        if (r.reason() == null || r.reason().isBlank()) {
            return null;
        }
        String letters = r.reason().replaceAll("[^A-Za-z_]", "");
        return letters.substring(0, Math.min(letters.length(), MAX_LOGGED_CODE));
    }

    private record AcceptedReason(UploadFailureReason code, Map<String, Long> numbers) {
    }

    /**
     * The reason of a failed message, if it can be trusted: a code this version knows, with every number it names as
     * a whole number from 0 to {@value #MAX_REASON_NUMBER}. Other keys are dropped. Anything else is no reason, and the
     * upload fails with the sentence alone.
     */
    private AcceptedReason acceptedReason(IngestResult r) {
        UploadFailureReason code = UploadFailureReason.of(r.reason()).orElse(null);
        if (code == null) {
            return null;
        }
        Map<String, Long> numbers = new LinkedHashMap<>();
        if (code.numbers().isEmpty()) {
            return new AcceptedReason(code, numbers);
        }
        JsonNode sent;
        try {
            sent = r.reasonNumbers() == null ? null : json.readTree(r.reasonNumbers());
        } catch (RuntimeException e) {
            return null;
        }
        if (sent == null || !sent.isObject()) {
            return null;
        }
        for (String name : code.numbers()) {
            JsonNode value = sent.get(name);
            if (value == null || !value.isIntegralNumber() || !value.canConvertToLong()
                    || value.longValue() < 0 || value.longValue() > MAX_REASON_NUMBER) {
                return null;
            }
            numbers.put(name, value.longValue());
        }
        return new AcceptedReason(code, numbers);
    }

    /** {@code imageKey} is the normalised image (2D) or volume (3D); {@code pixelSpacing} that of a calibrated 2D image. */
    private record Ingested(Payload payload, String imageKey, String thumbnailKey, List<Double> pixelSpacing) {
    }

    /**
     * The payload must describe what the input can become (a 2D image or a 3D volume), stored where the worker was
     * told to write it.
     */
    private Ingested read(UploadSession upload, String payloadJson) {
        if (payloadJson == null) {
            throw new IllegalArgumentException("DONE without payload");
        }
        Payload p = json.readValue(payloadJson, Payload.class);
        if (p.inputType() == null || !upload.getIngestInput().canBecome(p.inputType())) {
            throw new IllegalArgumentException(upload.getIngestInput() + " input cannot become " + p.inputType());
        }
        requireTriple("dims", p.dims(), d -> d > 0);
        if (!p.inputType().isVolume()) {
            if (p.dims().get(2) != 1) {
                throw new IllegalArgumentException("dims of a 2D image must be [w, h, 1]: " + p.dims());
            }
            return new Ingested(p, ownKey(upload, p.imageUri()), ownKey(upload, p.thumbnailUri()), pixelSpacing(p.spacing()));
        }
        requireTriple("spacing", p.spacing(), IngestResultHandler::isPositive);
        return new Ingested(p, ownKey(upload, p.volumeUri()), ownKey(upload, p.thumbnailUri()), null);
    }

    private String ownKey(UploadSession upload, String uri) {
        String key = storage.keyOf(uri);
        if (!key.startsWith(upload.outputPrefix())) {
            throw new IllegalArgumentException(uri + " is outside " + upload.outputPrefix());
        }
        return key;
    }

    /** The spacing of a 2D image is absent (not calibrated) or {@code [x, y, null]}. */
    private static List<Double> pixelSpacing(List<Double> spacing) {
        if (spacing == null) {
            return null;
        }
        if (spacing.size() != 3 || spacing.get(2) != null || !isPositive(spacing.get(0)) || !isPositive(spacing.get(1))) {
            throw new IllegalArgumentException("spacing of a 2D image must be [x, y, null] in mm: " + spacing);
        }
        return List.of(spacing.get(0), spacing.get(1));
    }

    private static boolean isPositive(Double value) {
        return value != null && value > 0 && Double.isFinite(value);
    }

    private static <T> void requireTriple(String name, List<T> values, Predicate<T> valid) {
        if (values == null || values.size() != 3 || !values.stream().allMatch(v -> v != null && valid.test(v))) {
            throw new IllegalArgumentException(name + " must be three positive numbers: " + values);
        }
    }

    private static String rawKey(UploadSession upload) {
        return upload.getFiles().getFirst().getStorageKey();
    }

    /**
     * The worker could not parse the job message, so it does not know the attempt and reports 0. Re-sending the same
     * message cannot succeed, so the upload fails for good whatever its current attempt is.
     */
    private static boolean isRejectedJobMessage(IngestResult r) {
        return r.type() == IngestResult.Type.FAILED && r.attempt() == 0 && !r.retryable();
    }
}
