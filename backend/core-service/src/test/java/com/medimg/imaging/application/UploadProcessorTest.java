package com.medimg.imaging.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.entry;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;
import java.util.UUID;

import javax.imageio.ImageIO;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import com.medimg.imaging.domain.UploadFailureReason;
import com.medimg.imaging.domain.UploadSession;
import com.medimg.imaging.infrastructure.ImageFileRepository;
import com.medimg.imaging.infrastructure.SeriesRepository;
import com.medimg.imaging.infrastructure.StudyRepository;
import com.medimg.imaging.infrastructure.UploadSessionRepository;
import com.medimg.shared.storage.ObjectStoragePort;

class UploadProcessorTest {

    private static final Instant NOW = Instant.parse("2026-11-25T10:00:00Z");

    private final UploadSessionRepository uploads = mock(UploadSessionRepository.class);
    private final ObjectStoragePort storage = mock(ObjectStoragePort.class);
    private final UploadProcessor processor = new UploadProcessor(uploads, mock(StudyRepository.class),
            mock(SeriesRepository.class), mock(ImageFileRepository.class), storage, new RawUploads(storage),
            new ImagingProperties(50_000_000, 256, Duration.ofMinutes(10), null, null),
            new TransactionTemplate(mock(PlatformTransactionManager.class)), Clock.fixed(NOW, ZoneOffset.UTC));

    private UploadSession session;

    @BeforeEach
    void uploadedSession() {
        session = new UploadSession(UUID.randomUUID(), "CR", "CHEST", UUID.randomUUID(), NOW);
        session.addFile("x.png", 10, "image/png");
        session.markUploaded(NOW);
        when(uploads.findById(session.getId())).thenReturn(Optional.of(session));
    }

    @Test
    void errorMarksUploadFailedAndIsRethrown() {
        when(storage.get(anyString())).thenThrow(new OutOfMemoryError("Java heap space"));

        assertThatThrownBy(() -> processor.process(session.getId())).isInstanceOf(OutOfMemoryError.class);

        assertThat(session.getStatus()).isEqualTo(UploadSession.Status.FAILED);
        assertThat(session.getError()).isEqualTo("Processing failed, please try again");
    }

    @Test
    void aRefusedImageFailsTheUploadWithItsReason() {
        when(storage.get(anyString())).thenReturn("not an image".getBytes(StandardCharsets.UTF_8));

        processor.process(session.getId());

        assertThat(session.getStatus()).isEqualTo(UploadSession.Status.FAILED);
        assertThat(session.getError()).isEqualTo("File is not a PNG or JPEG image");
        assertThat(session.failureReason()).contains(UploadFailureReason.WRONG_CONTENT);
    }

    @Test
    void anImageThatIsTooSmallKeepsItsNumbers() throws IOException {
        ByteArrayOutputStream small = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(100, 400, BufferedImage.TYPE_INT_RGB), "png", small);
        when(storage.get(anyString())).thenReturn(small.toByteArray());

        processor.process(session.getId());

        assertThat(session.failureReason()).contains(UploadFailureReason.IMAGE_TOO_SMALL);
        assertThat(session.failureNumbers()).containsOnly(entry("width", 100L), entry("height", 400L), entry("minSide", 256L));
    }

    @Test
    void aFaultOfTheSystemHasNoReason() {
        when(storage.get(anyString())).thenThrow(new IllegalStateException("storage down"));

        processor.process(session.getId());

        assertThat(session.getError()).isEqualTo("Processing failed, please try again");
        assertThat(session.failureReason()).isEmpty();
    }

    @Test
    void unexpectedExceptionMarksUploadFailed() {
        when(storage.get(anyString())).thenThrow(new IllegalStateException("storage down"));

        processor.process(session.getId());

        assertThat(session.getStatus()).isEqualTo(UploadSession.Status.FAILED);
        assertThat(session.getUpdatedAt()).isEqualTo(NOW);
    }
}
