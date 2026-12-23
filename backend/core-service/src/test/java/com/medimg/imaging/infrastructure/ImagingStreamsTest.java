package com.medimg.imaging.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.groups.Tuple.tuple;

import java.time.Duration;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.medimg.imaging.application.ImagingProperties;
import com.medimg.shared.messaging.RetainedStream;
import com.medimg.shared.messaging.RetainedStream.Kind;

class ImagingStreamsTest {

    private final ImagingProperties imaging = new ImagingProperties(1L, 256, Duration.ofMinutes(10),
            new ImagingProperties.Volume(1L, Duration.ofMinutes(30), 3, List.of(Duration.ofSeconds(30))), null);
    private final IngestResultStreamProperties results = new IngestResultStreamProperties("core-1", 5,
            Duration.ofSeconds(30), Duration.ofSeconds(15));

    @Test
    void theThreeStreamsOfTheIngestPipelineAreDeclaredWithTheirLiveness() {
        List<RetainedStream> streams = new ImagingStreams(imaging, results).streams();

        assertThat(streams).extracting(RetainedStream::name, RetainedStream::kind, RetainedStream::livenessKeyPrefix)
                .containsExactlyInAnyOrder(
                        tuple(IngestJobsRoute.JOBS_STREAM, Kind.JOBS, "imaging:worker:"),
                        tuple(IngestResultConsumer.RESULTS_STREAM, Kind.RESULTS, null),
                        tuple(IngestResultConsumer.RESULTS_STREAM + ".dlq", Kind.DEAD_LETTER, null));
    }

    @Test
    void theJobStreamCarriesTheProcessingTimeoutOfAVolume() {
        assertThat(new ImagingStreams(imaging, results).streams()).filteredOn(s -> s.kind() == Kind.JOBS)
                .singleElement().satisfies(s -> assertThat(s.attemptLimit()).isEqualTo(Duration.ofMinutes(30)));
    }
}
