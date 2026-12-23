package com.medimg.prediction.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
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
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import com.medimg.imaging.application.ImagingDtos.SeriesRef;
import com.medimg.imaging.application.StudyService;
import com.medimg.prediction.application.PredictionDtos.CreatePrediction;
import com.medimg.prediction.application.PredictionDtos.CreatedJob;
import com.medimg.prediction.application.PredictionDtos.DoneRuns;
import com.medimg.prediction.application.PredictionDtos.ErrorReason;
import com.medimg.prediction.application.PredictionDtos.InputWarning;
import com.medimg.prediction.application.PredictionDtos.ModelRef;
import com.medimg.prediction.application.PredictionDtos.PredictionDto;
import com.medimg.prediction.application.PredictionDtos.WaitInfo;
import com.medimg.prediction.domain.AiModel;
import com.medimg.prediction.domain.JobStatus;
import com.medimg.prediction.domain.PredictionJob;
import com.medimg.prediction.domain.PredictionResult;
import com.medimg.prediction.infrastructure.AiModelRepository;
import com.medimg.prediction.infrastructure.FindingRepository;
import com.medimg.prediction.infrastructure.PredictionJobRepository;
import com.medimg.prediction.infrastructure.PredictionResultRepository;
import com.medimg.shared.storage.ObjectStoragePort;
import com.medimg.shared.web.ApiException;

import tools.jackson.databind.json.JsonMapper;

class PredictionServiceTest {

    private static final Instant NOW = Instant.parse("2026-11-25T10:00:00Z");
    private static final UUID USER = UUID.randomUUID();

    private final PredictionJobRepository jobs = mock(PredictionJobRepository.class);
    private final AiModelRepository models = mock(AiModelRepository.class);
    private final StudyService studies = mock(StudyService.class);
    private final JobOutbox outbox = mock(JobOutbox.class);
    private final JobQueuePort queue = mock(JobQueuePort.class);
    private final PredictionResultRepository results = mock(PredictionResultRepository.class);
    private final PredictionService service = new PredictionService(jobs, results,
            mock(FindingRepository.class), mock(FindingMapper.class), models, studies, outbox, mock(AiJobMeters.class), queue,
            mock(ObjectStoragePort.class), JsonMapper.builder().build(), mock(ApplicationEventPublisher.class),
            new TransactionTemplate(mock(PlatformTransactionManager.class)), Clock.fixed(NOW, ZoneOffset.UTC),
            new PredictionProperties(3, List.of(Duration.ofSeconds(30)), Duration.ofMinutes(2), Duration.ofMinutes(20),
                    Duration.ofMinutes(30), Duration.ofSeconds(15), Duration.ofMinutes(30)),
            new InputCheckReader(JsonMapper.builder().build()));

    private final UUID studyId = UUID.randomUUID();
    private final UUID seriesId = UUID.randomUUID();

    @BeforeEach
    void setUp() {
        Jwt jwt = Jwt.withTokenValue("t").header("alg", "none").subject(USER.toString()).build();
        SecurityContextHolder.getContext().setAuthentication(new JwtAuthenticationToken(jwt));

        AiModel model = mock(AiModel.class);
        when(model.getId()).thenReturn(UUID.randomUUID());
        when(model.accepts("IMAGE_2D")).thenReturn(true);
        when(model.supportsModality("CR")).thenReturn(true);
        when(models.findFirstByCodeAndStatusOrderByCreatedAtDesc("cxr", AiModel.Status.ACTIVE)).thenReturn(Optional.of(model));
        when(studies.requireSeries(studyId, seriesId))
                .thenReturn(new SeriesRef(studyId, seriesId, UUID.randomUUID(), "IMAGE_2D", "CR", "CHEST", "IMAGE_2D", "s3://b/k",
                        List.of(300, 300, 1), null));
        when(jobs.saveAndFlush(any(PredictionJob.class)))
                .thenThrow(new DataIntegrityViolationException("duplicate key value violates unique constraint"));
    }

    @AfterEach
    void clear() {
        SecurityContextHolder.clearContext();
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    @Test
    void concurrentRequestWithTheSameIdempotencyKeyReturnsTheExistingJob() {
        PredictionJob winner = new PredictionJob(studyId, seriesId, UUID.randomUUID(), "{}", "key-1", USER, NOW);
        // not visible when this request checks, committed by the time its insert fails
        when(jobs.findByRequestedByAndIdempotencyKey(USER, "key-1")).thenReturn(Optional.empty()).thenReturn(Optional.of(winner));
        when(jobs.countQueuedUpTo(eq(JobStatus.QUEUED), any())).thenReturn(1L);

        CreatedJob created = service.create(new CreatePrediction(studyId, seriesId, "cxr", Map.of(), "key-1"));

        assertThat(created.jobId()).isEqualTo(winner.getId());
        assertThat(created.status()).isEqualTo("QUEUED");
        assertThat(created.queuePosition()).isEqualTo(1);
        verify(outbox, never()).dispatch(any(), any());
    }

    @Test
    void integrityViolationWithoutIdempotencyKeyIsNotMasked() {
        assertThatThrownBy(() -> service.create(new CreatePrediction(studyId, seriesId, "cxr", Map.of(), null)))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void createStoresTheDispatchAfterTheJobRow() {
        doAnswer(i -> i.getArgument(0)).when(jobs).saveAndFlush(any(PredictionJob.class));

        CreatedJob created = service.create(new CreatePrediction(studyId, seriesId, "cxr", Map.of(), null));

        var order = inOrder(jobs, outbox);
        order.verify(jobs).saveAndFlush(any(PredictionJob.class));
        order.verify(outbox).dispatch(any(PredictionJob.class), eq(NOW));
        assertThat(created.status()).isEqualTo("QUEUED");
    }

    @Test
    void modelForAnotherInputTypeOrModalityIsRejected() {
        AiModel ct = mock(AiModel.class);
        when(ct.getCode()).thenReturn("ct-totalseg");
        when(ct.getModality()).thenReturn("CT");
        when(ct.accepts("IMAGE_2D")).thenReturn(true);
        when(models.findFirstByCodeAndStatusOrderByCreatedAtDesc("ct", AiModel.Status.ACTIVE)).thenReturn(Optional.of(ct));

        assertThatThrownBy(() -> service.create(new CreatePrediction(studyId, seriesId, "ct", Map.of(), null)))
                .isInstanceOfSatisfying(ApiException.class, e -> {
                    assertThat(e.getStatusCode()).isEqualTo(HttpStatus.UNPROCESSABLE_CONTENT);
                    assertThat(e.getMessage()).isEqualTo("Model ct-totalseg is for CT images, the series is CR");
                });

        when(ct.accepts("IMAGE_2D")).thenReturn(false);
        assertThatThrownBy(() -> service.create(new CreatePrediction(studyId, seriesId, "ct", Map.of(), null)))
                .hasMessage("Model ct-totalseg does not accept IMAGE_2D input");
        verify(outbox, never()).dispatch(any(), any());
    }

    @Test
    void aDisabledModelTakesNoNewJobAndAnUnknownOneIsABadRequest() {
        when(models.existsByCodeAndStatus("off", AiModel.Status.DISABLED)).thenReturn(true);

        assertThatThrownBy(() -> service.create(new CreatePrediction(studyId, seriesId, "off", Map.of(), null)))
                .isInstanceOfSatisfying(ApiException.class, e -> {
                    assertThat(e.getStatusCode()).isEqualTo(HttpStatus.UNPROCESSABLE_CONTENT);
                    assertThat(e.getMessage()).isEqualTo("Model off is disabled");
                    assertThat(e.getBody().getType().toString()).isEqualTo("/problems/model-disabled");
                });
        assertThatThrownBy(() -> service.create(new CreatePrediction(studyId, seriesId, "nope", Map.of(), null)))
                .isInstanceOfSatisfying(ApiException.class,
                        e -> assertThat(e.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        verify(outbox, never()).dispatch(any(), any());
    }

    @Test
    void aJobOfADisabledModelIsNotRetriedByHand() {
        PredictionJob job = existingJob();
        job.fail("bad image", false, 3, NOW.minusSeconds(60));
        AiModel off = mock(AiModel.class);
        when(off.getStatus()).thenReturn(AiModel.Status.DISABLED);
        when(off.getCode()).thenReturn("cxr");
        when(models.findById(job.getModelId())).thenReturn(Optional.of(off));

        assertThatThrownBy(() -> service.retry(job.getId())).hasMessage("Model cxr is disabled");
        assertThat(job.getStatus()).isEqualTo(JobStatus.FAILED);
        verify(outbox, never()).dispatch(any(), any());
    }

    @Test
    void manualRetryDispatchesTheNextAttemptRightAway() {
        PredictionJob job = existingJob();
        job.fail("bad image", false, 3, NOW.minusSeconds(60));

        PredictionDto retried = service.retry(job.getId());

        assertThat(retried.status()).isEqualTo("QUEUED");
        assertThat(retried.attempt()).isEqualTo(2);
        verify(outbox).dispatch(job, NOW);
    }

    @Test
    void cancelDropsThePendingDispatchAndFlagsTheJobAfterCommit() {
        PredictionJob job = existingJob();
        TransactionSynchronizationManager.initSynchronization();

        assertThat(service.cancel(job.getId()).status()).isEqualTo("CANCELLED");

        verify(outbox).discardPending(job.getId());
        verify(queue, never()).markCancelled(any(), anyInt());
        TransactionSynchronizationManager.getSynchronizations().forEach(TransactionSynchronization::afterCommit);
        verify(queue).markCancelled(job.getId(), 1);
    }

    @Test
    void aRetryAfterACancelRunsOnANewAttemptThatIsNotFlagged() {
        PredictionJob job = existingJob();
        TransactionSynchronizationManager.initSynchronization();
        service.cancel(job.getId());
        PredictionDto retried = service.retry(job.getId());
        TransactionSynchronizationManager.getSynchronizations().forEach(TransactionSynchronization::afterCommit);

        assertThat(retried.attempt()).isEqualTo(2);
        verify(queue).markCancelled(job.getId(), 1);
        verify(queue, never()).markCancelled(job.getId(), 2);
    }

    @Test
    void cancelSucceedsWhenTheCancelFlagCannotBeSet() {
        PredictionJob job = existingJob();
        doThrow(new IllegalStateException("Redis is down")).when(queue).markCancelled(job.getId(), 1);
        TransactionSynchronizationManager.initSynchronization();

        service.cancel(job.getId());

        TransactionSynchronizationManager.getSynchronizations().forEach(TransactionSynchronization::afterCommit);
        verify(queue).markCancelled(job.getId(), 1);
    }

    @Test
    void aQueuedJobWithAHeldMarkerIsWaitingForMemory() {
        PredictionJob job = existingJob();
        when(queue.isHeldForMemory(job.getId(), 1)).thenReturn(true);

        assertThat(service.waitInfo(job.getId())).isEqualTo(new WaitInfo(true, 30));
    }

    @Test
    void aRunningJobIsNeverWaitingForMemoryEvenWithAStaleMarker() {
        PredictionJob job = existingJob();
        job.markRunning("w1", NOW);
        when(queue.isHeldForMemory(job.getId(), 1)).thenReturn(true);

        assertThat(service.waitInfo(job.getId()).waitingForMemory()).isFalse();
        verify(queue, never()).isHeldForMemory(any(), anyInt());
    }

    @Test
    void aQueuedJobWithoutAMarkerOrWithARedisErrorIsNotWaiting() {
        PredictionJob job = existingJob();
        assertThat(service.waitInfo(job.getId())).isEqualTo(new WaitInfo(false, 30));

        when(queue.isHeldForMemory(job.getId(), 1)).thenThrow(new IllegalStateException("Redis is down"));
        assertThat(service.waitInfo(job.getId()).waitingForMemory()).isFalse();
    }

    @Test
    void aJobTheCallerCannotSeeHasNoWaitInfoEither() {
        PredictionJob job = existingJob();
        when(studies.exists(studyId)).thenReturn(false);

        assertThatThrownBy(() -> service.waitInfo(job.getId()))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND));
        verify(queue, never()).isHeldForMemory(any(), anyInt());
    }

    @Test
    void aJobFailedForMemoryCarriesAnErrorReasonAndOthersDoNot() {
        PredictionJob held = existingJob();
        held.fail(JobFailureReason.notEnoughMemory(30), false, 3, NOW);
        PredictionJob other = existingJob();
        other.fail("No AI worker picked up the job within 30 min", false, 3, NOW);

        assertThat(service.get(held.getId()).errorReason()).isEqualTo(new ErrorReason("NOT_ENOUGH_MEMORY", 30));
        assertThat(service.get(other.getId()).errorReason()).isNull();
    }

    @Test
    void aJobFailedAtTheWorkerDeadlineCarriesAnErrorReasonAndOthersDoNot() {
        PredictionJob timedOut = existingJob();
        timedOut.fail(JobFailureReason.segmentationTimeout(15), true, 3, NOW);
        PredictionJob other = existingJob();
        other.fail("No AI worker picked up the job within 30 min", false, 3, NOW);

        assertThat(service.get(timedOut.getId()).errorReason()).isEqualTo(new ErrorReason("SEGMENTATION_TIMEOUT", 15));
        assertThat(service.get(other.getId()).errorReason()).isNull();
    }

    private PredictionJob existingJob() {
        PredictionJob job = new PredictionJob(studyId, seriesId, UUID.randomUUID(), "{}", null, USER, NOW.minusSeconds(120));
        when(jobs.findById(job.getId())).thenReturn(Optional.of(job));
        when(studies.exists(studyId)).thenReturn(true);
        return job;
    }

    private static String check(String status, String... codes) {
        String reasons = java.util.Arrays.stream(codes).map(c -> "{\"code\":\"" + c + "\"}")
                .collect(java.util.stream.Collectors.joining(","));
        return "{\"inputCheck\":{\"status\":\"" + status + "\",\"reasons\":[" + reasons + "],\"version\":\"1\"}}";
    }

    /** One job per summary; {@code done} false makes it FAILED. Returns the study's done runs. */
    private DoneRuns doneRunsOf(boolean[] done, String... summaries) {
        List<PredictionJob> list = new java.util.ArrayList<>();
        List<PredictionResult> stored = new java.util.ArrayList<>();
        AiModel model = mock(AiModel.class);
        UUID modelId = UUID.randomUUID();
        when(model.getId()).thenReturn(modelId);
        when(model.getCode()).thenReturn("cxr-multilabel");
        when(model.getVersion()).thenReturn("0.1.0-xrv");
        for (int i = 0; i < summaries.length; i++) {
            PredictionJob job = mock(PredictionJob.class);
            UUID id = UUID.randomUUID();
            when(job.getId()).thenReturn(id);
            when(job.getModelId()).thenReturn(modelId);
            when(job.getStatus()).thenReturn(done[i] ? JobStatus.DONE : JobStatus.FAILED);
            list.add(job);
            PredictionResult result = mock(PredictionResult.class);
            when(result.getJobId()).thenReturn(id);
            when(result.getSummary()).thenReturn(summaries[i]);
            stored.add(result);
        }
        when(jobs.findByStudyIdOrderByQueuedAtDesc(studyId)).thenReturn(list);
        when(models.findAllById(any())).thenReturn(List.of(model));
        when(results.findByJobIdIn(any())).thenReturn(stored); // a stale result of a FAILED job may be among them
        return service.doneRuns(studyId);
    }

    @Test
    void doneRunsKeepsTheModelListAndReducesWarningsToNotChestXray() {
        DoneRuns runs = doneRunsOf(new boolean[] {true, true}, check("WARNING", "TOO_DARK"),
                check("WARNING", "TOO_BRIGHT", "NOT_CHEST_XRAY"));

        assertThat(runs.models()).containsExactly(new ModelRef("cxr-multilabel", "0.1.0-xrv"));
        assertThat(runs.inputWarning()).isEqualTo(InputWarning.NOT_CHEST_XRAY);
    }

    @Test
    void qualityOnlyWarningIsQuality() {
        assertThat(doneRunsOf(new boolean[] {true}, check("WARNING", "TOO_DARK")).inputWarning())
                .isEqualTo(InputWarning.QUALITY);
    }

    @Test
    void okUnavailableAndMissingChecksAddNoWarning() {
        assertThat(doneRunsOf(new boolean[] {true, true, true, true}, check("OK"), check("UNAVAILABLE"), "{}", null)
                .inputWarning()).isEqualTo(InputWarning.NONE);
    }

    @Test
    void aFailedJobsStaleResultIsIgnored() {
        DoneRuns runs = doneRunsOf(new boolean[] {false, true}, check("WARNING", "NOT_CHEST_XRAY"), check("OK"));

        assertThat(runs.inputWarning()).isEqualTo(InputWarning.NONE);
    }
}
