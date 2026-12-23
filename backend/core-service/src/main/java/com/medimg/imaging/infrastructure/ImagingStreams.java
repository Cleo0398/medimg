package com.medimg.imaging.infrastructure;

import java.util.List;

import org.springframework.stereotype.Component;

import com.medimg.imaging.application.ImagingProperties;
import com.medimg.shared.messaging.RetainedStream;
import com.medimg.shared.messaging.RetainedStreams;

/** The streams between core and the ingest worker. */
@Component
class ImagingStreams implements RetainedStreams {

    static final String HEARTBEAT_PREFIX = "imaging:worker:";

    private final ImagingProperties imaging;
    private final IngestResultStreamProperties results;

    ImagingStreams(ImagingProperties imaging, IngestResultStreamProperties results) {
        this.imaging = imaging;
        this.results = results;
    }

    @Override
    public List<RetainedStream> streams() {
        return List.of(
                RetainedStream.jobs(IngestJobsRoute.JOBS_STREAM, HEARTBEAT_PREFIX, imaging.volume().processingTimeout()),
                RetainedStream.results(IngestResultConsumer.RESULTS_STREAM, results.consumerName()),
                RetainedStream.deadLetter(IngestResultConsumer.RESULTS_STREAM + ".dlq"));
    }
}
