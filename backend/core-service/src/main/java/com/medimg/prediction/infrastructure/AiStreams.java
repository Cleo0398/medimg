package com.medimg.prediction.infrastructure;

import java.time.Duration;
import java.util.List;

import org.springframework.stereotype.Component;

import com.medimg.prediction.application.PredictionProperties;
import com.medimg.shared.messaging.RetainedStream;
import com.medimg.shared.messaging.RetainedStreams;

/** The streams between core and the AI workers. */
@Component
class AiStreams implements RetainedStreams {

    static final String CPU_HEARTBEAT_PREFIX = "ai:worker:cpu:";
    static final String GPU_HEARTBEAT_PREFIX = "ai:worker:gpu:";

    private final PredictionProperties ai;
    private final ResultStreamProperties results;

    AiStreams(PredictionProperties ai, ResultStreamProperties results) {
        this.ai = ai;
        this.results = results;
    }

    @Override
    public List<RetainedStream> streams() {
        Duration attemptLimit = ai.queuedTimeout().compareTo(ai.timeout3d()) >= 0 ? ai.queuedTimeout()
                : ai.timeout3d();
        return List.of(
                RetainedStream.jobs(RedisJobQueueAdapter.CPU_STREAM, CPU_HEARTBEAT_PREFIX, attemptLimit),
                RetainedStream.jobs(RedisJobQueueAdapter.GPU_STREAM, GPU_HEARTBEAT_PREFIX, attemptLimit),
                RetainedStream.results(ResultStreamConsumer.RESULTS_STREAM, results.consumerName()),
                RetainedStream.deadLetter(ResultStreamConsumer.RESULTS_STREAM + ".dlq"));
    }
}
