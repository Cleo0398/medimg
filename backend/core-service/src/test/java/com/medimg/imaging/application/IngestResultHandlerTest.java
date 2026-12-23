package com.medimg.imaging.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.entry;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;
import java.util.stream.Stream;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

import com.medimg.imaging.application.IngestResult.Type;
import com.medimg.imaging.domain.IngestInput;
import com.medimg.imaging.domain.Series;
import com.medimg.imaging.domain.Study;
import com.medimg.imaging.domain.Study.InputType;
import com.medimg.imaging.domain.UploadFailureReason;
import com.medimg.imaging.domain.UploadSession;
import com.medimg.imaging.domain.UploadSession.Status;
import com.medimg.imaging.infrastructure.SeriesRepository;
import com.medimg.imaging.infrastructure.StudyRepository;
import com.medimg.imaging.infrastructure.UploadSessionRepository;
import com.medimg.patient.application.PatientService;
import com.medimg.shared.storage.ObjectStoragePort;

import tools.jackson.databind.json.JsonMapper;

class IngestResultHandlerTest {

    private static final Instant NOW = Instant.parse("2026-11-25T10:00:00Z");

    private final UploadSessionRepository uploads = mock(UploadSessionRepository.class);
    private final StudyRepository studies = mock(StudyRepository.class);
    private final SeriesRepository series = mock(SeriesRepository.class);
    private final IngestDispatcher dispatcher = mock(IngestDispatcher.class);
    private final IngestMeters meters = mock(IngestMeters.class);
    private final PatientService patients = mock(PatientService.class);
    private final RawUploads rawUploads = mock(RawUploads.class);
    private final ObjectStoragePort storage = mock(ObjectStoragePort.class);
    private final ImagingProperties props = new ImagingProperties(50_000_000, 256, Duration.ofMinutes(10),
            new ImagingProperties.Volume(500_000_000, Duration.ofMinutes(30), 3,
                    List.of(Duration.ofSeconds(30), Duration.ofMinutes(2))), null);
    private final IngestResultHandler handler = new IngestResultHandler(uploads, studies, series, dispatcher, meters, patients,
            rawUploads, storage, props, JsonMapper.builder().build(), Clock.fixed(NOW, ZoneOffset.UTC));

    private final UploadSession upload = new UploadSession(UUID.randomUUID(), "CT", "ABDOMEN", UUID.randomUUID(),
            NOW.minusSeconds(60));
    private final ListAppender<ILoggingEvent> logs = new ListAppender<>();
    private final String rawKey;

    IngestResultHandlerTest() {
        rawKey = upload.addFile("ct.zip", 100, "application/zip").getStorageKey();
        upload.markUploadedForIngest(IngestInput.ZIP, NOW.minusSeconds(60));
        when(uploads.findById(upload.getId())).thenReturn(Optional.of(upload));
        when(patients.exists(upload.getPatientId())).thenReturn(true);
        when(storage.keyOf(anyString())).thenAnswer(i -> i.<String>getArgument(0).substring("s3://medimg/".length()));
        when(studies.save(any(Study.class))).thenAnswer(i -> i.getArgument(0));
    }

    @Test
    void doneCreatesTheStudyAndSeriesUnderTheReservedIds() {
        handler.handle(result(1, Type.STARTED, null, null, false));
        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "\"ct\""), null, false));

        ArgumentCaptor<Study> study = ArgumentCaptor.forClass(Study.class);
        verify(studies).save(study.capture());
        assertThat(study.getValue().getId()).isEqualTo(upload.getReservedStudyId());
        assertThat(study.getValue().getInputType()).isEqualTo(InputType.DICOM_SERIES);
        assertThat(study.getValue().getModality()).isEqualTo("CT");
        assertThat(study.getValue().getBodyPart()).isEqualTo("ABDOMEN");
        assertThat(study.getValue().getCreatedBy()).isEqualTo(upload.getCreatedBy());
        ArgumentCaptor<Series> saved = ArgumentCaptor.forClass(Series.class);
        verify(series).save(saved.capture());
        Series s = saved.getValue();
        assertThat(s.getId()).isEqualTo(upload.getReservedSeriesId());
        assertThat(s.getImageKey()).isEqualTo(upload.outputPrefix() + "volume.nii.gz");
        assertThat(s.getThumbnailKey()).isEqualTo(upload.outputPrefix() + "thumb.png");
        assertThat(s.dims()).containsExactly(512, 400, 120);
        assertThat(s.getCols()).isEqualTo(512);
        assertThat(s.getRows()).isEqualTo(400);
        assertThat(s.getNumImages()).isEqualTo(120);
        assertThat(s.spacing()).containsExactly(0.7, 0.7, 2.5);
        assertThat(s.isSpacingAssumed()).isFalse();
        assertThat(upload.getStatus()).isEqualTo(Status.DONE);
        assertThat(upload.getInputType()).isEqualTo(InputType.DICOM_SERIES);
        assertThat(upload.getStudyId()).isEqualTo(upload.getReservedStudyId());
        verify(rawUploads).deleteAfterCommit(rawKey);
    }

    @Test
    void stackOfImagesKeepsWhetherItsSpacingWasAssumed() {
        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "\"OT\"")
                .replace("DICOM_SERIES", "IMAGE_STACK").replace("\"numSlices\"", "\"spacingAssumed\":true,\"numSlices\""),
                null, false));

        ArgumentCaptor<Study> study = ArgumentCaptor.forClass(Study.class);
        verify(studies).save(study.capture());
        assertThat(study.getValue().getInputType()).isEqualTo(InputType.IMAGE_STACK);
        assertThat(study.getValue().getModality()).isEqualTo("OT");
        ArgumentCaptor<Series> saved = ArgumentCaptor.forClass(Series.class);
        verify(series).save(saved.capture());
        assertThat(saved.getValue().isSpacingAssumed()).isTrue();
        assertThat(upload.getInputType()).isEqualTo(InputType.IMAGE_STACK);
    }

    @Test
    void dicomImageBecomesA2dStudy() {
        UploadSession xray = dicomUpload();

        handler.handle(new IngestResult(xray.getId(), 1, "w1", Type.DONE, 0, imagePayload(xray, "[2000,2500,1]"), null, false));

        ArgumentCaptor<Study> study = ArgumentCaptor.forClass(Study.class);
        verify(studies).save(study.capture());
        assertThat(study.getValue().getId()).isEqualTo(xray.getReservedStudyId());
        assertThat(study.getValue().getInputType()).isEqualTo(InputType.DICOM_2D);
        assertThat(study.getValue().getModality()).isEqualTo("DX");
        ArgumentCaptor<Series> saved = ArgumentCaptor.forClass(Series.class);
        verify(series).save(saved.capture());
        Series s = saved.getValue();
        assertThat(s.getImageKey()).isEqualTo(xray.outputPrefix() + "image.png");
        assertThat(s.getThumbnailKey()).isEqualTo(xray.outputPrefix() + "thumb.png");
        assertThat(s.getCols()).isEqualTo(2000);
        assertThat(s.getRows()).isEqualTo(2500);
        assertThat(s.getNumImages()).isEqualTo(1);
        assertThat(s.spacing()).isNull();
        assertThat(s.pixelSpacing()).containsExactly(0.14, 0.14);
        assertThat(xray.getStatus()).isEqualTo(Status.DONE);
    }

    @Test
    void dicomImageWithoutPixelSpacingIsNotCalibrated() {
        UploadSession xray = dicomUpload();

        handler.handle(new IngestResult(xray.getId(), 1, "w1", Type.DONE, 0,
                imagePayload(xray, "[2000,2500,1]").replace("[0.14,0.14,null]", "null"), null, false));

        ArgumentCaptor<Series> saved = ArgumentCaptor.forClass(Series.class);
        verify(series).save(saved.capture());
        assertThat(saved.getValue().pixelSpacing()).isNull();
        assertThat(xray.getStatus()).isEqualTo(Status.DONE);
    }

    @Test
    void pixelSpacingOfA2dImageMustBeTwoPositiveNumbers() {
        UploadSession zero = dicomUpload();
        UploadSession withZ = dicomUpload();

        handler.handle(new IngestResult(zero.getId(), 1, "w1", Type.DONE, 0,
                imagePayload(zero, "[512,512,1]").replace("[0.14,0.14,null]", "[0,0.14,null]"), null, false));
        handler.handle(new IngestResult(withZ.getId(), 1, "w1", Type.DONE, 0,
                imagePayload(withZ, "[512,512,1]").replace("[0.14,0.14,null]", "[0.14,0.14,1]"), null, false));

        assertThat(zero.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
        assertThat(withZ.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
        verifyNoInteractions(studies, series);
    }

    @Test
    void resultThatTheInputCannotBecomeIsUnreadable() {
        UploadSession xray = dicomUpload();

        handler.handle(new IngestResult(xray.getId(), 1, "w1", Type.DONE, 0,
                payload(xray.outputPrefix(), "\"CT\""), null, false));
        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "\"CT\"").replace("\"DICOM_SERIES\"", "null"),
                null, false));

        assertThat(xray.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
        assertThat(upload.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
        verifyNoInteractions(studies, series);
    }

    @Test
    void image2dMustBeASingleSliceStoredUnderTheOutputPrefix() {
        UploadSession deep = dicomUpload();
        UploadSession elsewhere = dicomUpload();

        handler.handle(new IngestResult(deep.getId(), 1, "w1", Type.DONE, 0, imagePayload(deep, "[512,512,2]"), null, false));
        handler.handle(new IngestResult(elsewhere.getId(), 1, "w1", Type.DONE, 0,
                imagePayload(elsewhere, "[512,512,1]").replace("%simage.png".formatted(elsewhere.outputPrefix()),
                        "studies/other/image.png"), null, false));

        assertThat(deep.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
        assertThat(elsewhere.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
        verifyNoInteractions(studies, series);
    }

    @Test
    void modalityFallsBackToTheHint() {
        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "null"), null, false));

        ArgumentCaptor<Study> study = ArgumentCaptor.forClass(Study.class);
        verify(studies).save(study.capture());
        assertThat(study.getValue().getModality()).isEqualTo("CT");
    }

    @Test
    void retryableFailureDispatchesTheNextAttemptAfterTheBackoff() {
        handler.handle(result(1, Type.FAILED, null, "S3 timeout", true));

        assertThat(upload.getAttempt()).isEqualTo((short) 2);
        assertThat(upload.getStatus()).isEqualTo(Status.UPLOADED);
        verify(dispatcher).dispatch(upload, NOW.plusSeconds(30));
        verifyNoInteractions(rawUploads);

        handler.handle(result(1, Type.FAILED, null, "S3 timeout", true)); // duplicate of attempt 1
        handler.handle(result(2, Type.FAILED, null, "S3 timeout", true));
        verify(dispatcher).dispatch(upload, NOW.plus(Duration.ofMinutes(2)));
        verify(dispatcher, times(2)).dispatch(any(), any());
    }

    @Test
    void lastAttemptFailsTheUploadWithTheWorkerMessage() {
        handler.handle(result(1, Type.FAILED, null, "S3 timeout", true));
        handler.handle(result(2, Type.FAILED, null, "S3 timeout", true));

        handler.handle(result(3, Type.FAILED, null, "S3 timeout", true));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.getError()).isEqualTo("S3 timeout");
        verify(rawUploads).deleteAfterCommit(rawKey);
    }

    @Test
    void failureWithoutMessageGetsAGenericOne() {
        handler.handle(result(1, Type.FAILED, null, " ", false));

        assertThat(upload.getError()).isEqualTo("Processing failed, please upload the file again");
    }

    @Test
    void uploadOfADeletedCaseIsNotRetried() {
        when(patients.exists(upload.getPatientId())).thenReturn(false);

        handler.handle(result(1, Type.FAILED, null, "S3 timeout", true));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        verify(dispatcher, never()).dispatch(any(), any());
    }

    @Test
    void messagesOfAnotherAttemptOrAFinishedUploadAreIgnored() {
        handler.handle(result(2, Type.PROGRESS, null, null, false));
        assertThat(upload.getProgress()).isZero();

        handler.handle(result(1, Type.FAILED, null, "bad data", false));
        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "\"CT\""), null, false));
        handler.handle(result(0, Type.FAILED, null, "unreadable", false));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.getError()).isEqualTo("bad data");
        verifyNoInteractions(studies, series);
        verify(dispatcher, never()).discardPending(any());
    }

    @Test
    void rejectedJobMessageFailsTheUploadAndDropsItsPendingDispatch() {
        handler.handle(result(1, Type.FAILED, null, "S3 timeout", true)); // attempt 2 now waits for its backoff

        handler.handle(result(0, Type.FAILED, null, "attempt is not an integer", false));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.getError()).isEqualTo("attempt is not an integer");
        verify(dispatcher).discardPending(upload.getId());
    }

    @Test
    void theEndIsCountedBeforeTheDispatchMessageOfARejectedJobIsDropped() {
        handler.handle(result(0, Type.FAILED, null, "attempt is not an integer", false));

        var order = inOrder(meters, dispatcher);
        order.verify(meters).ended(upload);
        order.verify(dispatcher).discardPending(upload.getId());
    }

    @Test
    void anUploadThatIsDoneIsCountedOnceEvenWhenDoneArrivesTwice() {
        handler.handle(result(1, Type.STARTED, null, null, false));
        verify(meters, never()).ended(any());

        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "\"ct\""), null, false));
        handler.handle(result(1, Type.DONE, payload(upload.outputPrefix(), "\"ct\""), null, false));

        verify(meters, times(1)).ended(upload);
    }

    @Test
    void aFailureThatIsRetriedIsNotCountedButTheFinalOneIs() {
        handler.handle(result(1, Type.FAILED, null, "S3 timeout", true));
        verify(meters, never()).ended(any());

        handler.handle(result(2, Type.FAILED, null, "bad data", false));

        verify(meters, times(1)).ended(upload);
    }

    @Test
    void aStaleMessageIsNotCounted() {
        handler.handle(result(2, Type.FAILED, null, "late", false));

        verify(meters, never()).ended(any());
    }

    @Test
    void unreadableDonePayloadFailsTheUploadForGood() {
        assertUnreadable(u -> niftiPayload(u).replace(u.outputPrefix(),
                "studies/" + UUID.randomUUID() + "/series/" + UUID.randomUUID() + "/"));
        assertUnreadable(u -> """
                {"inputType":"NIFTI","volumeUri":"s3://medimg/%1$svolume.nii.gz",
                 "thumbnailUri":"s3://medimg/%1$sthumb.png","dims":[512,512],"spacing":[1,1,1]}
                """.formatted(u.outputPrefix()));
        assertUnreadable(u -> niftiPayload(u).replace("0.7,0.7,2.5", "0.7,0,2.5"));
        assertUnreadable(u -> niftiPayload(u).replace("\"NIFTI\"", "\"VOXELS\""));
        assertUnreadable(u -> "{not json");
        assertUnreadable(u -> null);
        verifyNoInteractions(studies, series);
    }

    @BeforeEach
    void captureLogs() {
        logs.start();
        ((Logger) LoggerFactory.getLogger(IngestResultHandler.class)).addAppender(logs);
    }

    @AfterEach
    void releaseLogs() {
        ((Logger) LoggerFactory.getLogger(IngestResultHandler.class)).detachAppender(logs);
    }

    @Test
    void aFinalFailureStoresItsReasonAndNumbers() {
        handler.handle(failed("Only 8 slices in DOE_JOHN.zip", "TOO_FEW_SLICES",
                "{\"slices\":8,\"minSlices\":20,\"other\":5}", false));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.getError()).isEqualTo("Only 8 slices in DOE_JOHN.zip");
        assertThat(upload.failureReason()).contains(UploadFailureReason.TOO_FEW_SLICES);
        assertThat(upload.failureNumbers()).containsOnly(entry("slices", 8L), entry("minSlices", 20L));
        verify(rawUploads).deleteAfterCommit(rawKey);
    }

    @Test
    void aReasonWithoutNumbersIgnoresTheNumbersSent() {
        handler.handle(failed("No images", "NO_IMAGES", "{\"slices\":3}", false));

        assertThat(upload.failureReason()).contains(UploadFailureReason.NO_IMAGES);
        assertThat(upload.getErrorNumbers()).isNull();
    }

    @Test
    void theLargestAcceptedNumberIsOneBillion() {
        handler.handle(failed("Too large", "IMAGE_TOO_LARGE",
                "{\"width\":1000000000,\"height\":0,\"maxMegapixels\":50}", false));

        assertThat(upload.failureNumbers()).containsEntry("width", 1_000_000_000L).containsEntry("height", 0L);
    }

    @ParameterizedTest
    @MethodSource("refusedReasons")
    void aReasonThatCannotBeTrustedIsDroppedAndTheSentenceKept(String reason, String numbers) {
        handler.handle(failed("Sentence of the worker", reason, numbers, false));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.getError()).isEqualTo("Sentence of the worker");
        assertThat(upload.getErrorCode()).isNull();
        assertThat(upload.getErrorNumbers()).isNull();
        assertThat(messages()).anyMatch(m -> m.contains("reason not accepted"));
        assertThat(messages()).noneMatch(m -> m.contains("Sentence of the worker"));
    }

    @Test
    void aCodeThatIsNotAcceptedIsLoggedCleanedAndCutShort() {
        handler.handle(failed("Bad image DOE_JOHN.png", "BAD\nCODE " + "X".repeat(100), null, false));

        assertThat(messages()).anyMatch(m -> m.contains("reason not accepted (BADCODE" + "X".repeat(33) + ")"));
        assertThat(messages()).noneMatch(m -> m.contains("DOE_JOHN") || m.contains("\n"));
    }

    @Test
    void aBlankReasonIsNoReasonAndTheSentenceIsLoggedAsBefore() {
        handler.handle(failed("Storage unavailable", " ", null, false));

        assertThat(messages()).anyMatch(m -> m.contains("Storage unavailable"));
    }

    static Stream<Arguments> refusedReasons() {
        String ok = "{\"slices\":8,\"minSlices\":20}";
        return Stream.of(
                Arguments.of("SINGLE_SLICE", null),
                Arguments.of("too_few_slices", ok),
                Arguments.of("TOO_FEW_SLICES", null),
                Arguments.of("TOO_FEW_SLICES", ""),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":8}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":-1,\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":\"8\",\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":8.5,\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":1000000001,\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":99999999999999999999,\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":null,\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "{\"slices\":true,\"minSlices\":20}"),
                Arguments.of("TOO_FEW_SLICES", "[8,20]"),
                Arguments.of("TOO_FEW_SLICES", "\"slices\""),
                Arguments.of("TOO_FEW_SLICES", "{{{"));
    }

    @Test
    void aRetriedAttemptStoresNoReasonAndTheLastOneDoes() {
        handler.handle(failed("Unreadable file", "UNREADABLE_FILE", null, true));
        assertThat(upload.getStatus()).isEqualTo(Status.UPLOADED);
        assertThat(upload.getErrorCode()).isNull();

        handler.handle(new IngestResult(upload.getId(), 2, "w1", Type.FAILED, 0, null, "Unreadable file", true,
                "UNREADABLE_FILE", null));
        handler.handle(new IngestResult(upload.getId(), 3, "w1", Type.FAILED, 0, null, "Unreadable file", true,
                "UNREADABLE_FILE", null));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.failureReason()).contains(UploadFailureReason.UNREADABLE_FILE);
    }

    @Test
    void aJobTheWorkerCouldNotReadFailsWithItsReason() {
        handler.handle(new IngestResult(upload.getId(), 0, "w1", Type.FAILED, 0, null, "Malformed job", false,
                "UNREADABLE_FILE", null));

        assertThat(upload.getStatus()).isEqualTo(Status.FAILED);
        assertThat(upload.failureReason()).contains(UploadFailureReason.UNREADABLE_FILE);
    }

    @Test
    void theLogNamesTheReasonInPlaceOfTheSentence() {
        handler.handle(failed("Bad image DOE_JOHN.png in the archive", "UNREADABLE_FILE", null, false));

        assertThat(messages()).anyMatch(m -> m.contains("UNREADABLE_FILE"));
        assertThat(messages()).noneMatch(m -> m.contains("DOE_JOHN") || m.contains("archive"));
        assertThat(logs.list).allMatch(e -> e.getThrowableProxy() == null);
    }

    @Test
    void theLogOfARetryNamesNoSentenceEither() {
        handler.handle(failed("Bad image DOE_JOHN.png in the archive", "UNREADABLE_FILE", null, true));

        assertThat(messages()).anyMatch(m -> m.contains("UNREADABLE_FILE"));
        assertThat(messages()).noneMatch(m -> m.contains("DOE_JOHN"));
    }

    @Test
    void theLogNamesTheNumbersOfTheReason() {
        handler.handle(failed("Only 8 slices", "TOO_FEW_SLICES", "{\"slices\":8,\"minSlices\":20}", false));

        assertThat(messages()).anyMatch(m -> m.contains("TOO_FEW_SLICES") && m.contains("slices=8")
                && m.contains("minSlices=20"));
    }

    @Test
    void aFailureWithoutAReasonIsLoggedAsBefore() {
        handler.handle(failed("Storage unavailable", null, null, false));

        assertThat(upload.getErrorCode()).isNull();
        assertThat(messages()).anyMatch(m -> m.contains("Storage unavailable"));
    }

    @Test
    void doneStoresNoReason() {
        handler.handle(new IngestResult(upload.getId(), 1, "w1", Type.DONE, 0, payload(upload.outputPrefix(), "\"CT\""),
                null, false, "UNREADABLE_FILE", null));

        assertThat(upload.getStatus()).isEqualTo(Status.DONE);
        assertThat(upload.getErrorCode()).isNull();
    }

    private List<String> messages() {
        return logs.list.stream().map(ILoggingEvent::getFormattedMessage).toList();
    }

    private IngestResult failed(String error, String reason, String numbers, boolean retryable) {
        return new IngestResult(upload.getId(), 1, "w1", Type.FAILED, 0, null, error, retryable, reason, numbers);
    }

    @Test
    void resultsForUnknownOr2dUploadsAreIgnored() {
        UploadSession image = new UploadSession(UUID.randomUUID(), "CR", "CHEST", UUID.randomUUID(), NOW);
        image.markUploaded(NOW);
        when(uploads.findById(image.getId())).thenReturn(Optional.of(image));

        handler.handle(new IngestResult(UUID.randomUUID(), 1, "w1", Type.STARTED, 0, null, null, false));
        handler.handle(new IngestResult(image.getId(), 1, "w1", Type.FAILED, 0, null, "x", false));

        assertThat(image.getStatus()).isEqualTo(Status.UPLOADED);
    }

    private void assertUnreadable(Function<UploadSession, String> payload) {
        UploadSession u = new UploadSession(UUID.randomUUID(), "CT", null, UUID.randomUUID(), NOW);
        u.addFile("ct.nii", 10, "application/octet-stream");
        u.markUploadedForIngest(IngestInput.NIFTI, NOW);
        when(uploads.findById(u.getId())).thenReturn(Optional.of(u));

        handler.handle(new IngestResult(u.getId(), 1, "w1", Type.DONE, 0, payload.apply(u), null, false));

        assertThat(u.getStatus()).isEqualTo(Status.FAILED);
        assertThat(u.getError()).isEqualTo(IngestResultHandler.UNREADABLE_RESULT);
    }

    private IngestResult result(int attempt, Type type, String payload, String error, boolean retryable) {
        return new IngestResult(upload.getId(), attempt, "w1", type, 0, payload, error, retryable);
    }

    private UploadSession dicomUpload() {
        UploadSession u = new UploadSession(UUID.randomUUID(), "CR", "CHEST", UUID.randomUUID(), NOW);
        u.addFile("cxr.dcm", 10, "application/dicom");
        u.markUploadedForIngest(IngestInput.DICOM_2D, NOW);
        when(uploads.findById(u.getId())).thenReturn(Optional.of(u));
        return u;
    }

    private static String payload(String prefix, String modalityJson) {
        return """
                {"inputType":"DICOM_SERIES","volumeUri":"s3://medimg/%1$svolume.nii.gz",
                 "thumbnailUri":"s3://medimg/%1$sthumb.png","modality":%2$s,"dims":[512,400,120],
                 "spacing":[0.7,0.7,2.5],"numSlices":120}
                """.formatted(prefix, modalityJson);
    }

    private static String niftiPayload(UploadSession u) {
        return payload(u.outputPrefix(), "\"CT\"").replace("DICOM_SERIES", "NIFTI");
    }

    private static String imagePayload(UploadSession u, String dims) {
        return """
                {"inputType":"DICOM_2D","imageUri":"s3://medimg/%1$simage.png","thumbnailUri":"s3://medimg/%1$sthumb.png",
                 "modality":"DX","dims":%2$s,"spacing":[0.14,0.14,null]}
                """.formatted(u.outputPrefix(), dims);
    }
}
