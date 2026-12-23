package com.medimg.prediction.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.medimg.prediction.application.PredictionProperties;
import com.medimg.shared.messaging.RetainedStream;
import com.medimg.shared.messaging.RetainedStream.Kind;

class AiStreamsTest {

    private final PredictionProperties ai = new PredictionProperties(3, List.of(Duration.ofSeconds(30)),
            Duration.ofMinutes(2), Duration.ofMinutes(20), Duration.ofMinutes(30), Duration.ofSeconds(15),
            Duration.ofMinutes(30));
    private final ResultStreamProperties results = new ResultStreamProperties("core-1", 5, Duration.ofSeconds(30),
            Duration.ofSeconds(15));

    @Test
    void theFourStreamsOfTheAiPipelineAreDeclaredWithTheirLiveness() {
        List<RetainedStream> streams = new AiStreams(ai, results).streams();

        assertThat(streams).extracting(RetainedStream::name, RetainedStream::kind, RetainedStream::livenessKeyPrefix)
                .containsExactlyInAnyOrder(
                        org.assertj.core.groups.Tuple.tuple(RedisJobQueueAdapter.CPU_STREAM, Kind.JOBS, "ai:worker:cpu:"),
                        org.assertj.core.groups.Tuple.tuple(RedisJobQueueAdapter.GPU_STREAM, Kind.JOBS, "ai:worker:gpu:"),
                        org.assertj.core.groups.Tuple.tuple(ResultStreamConsumer.RESULTS_STREAM, Kind.RESULTS, null),
                        org.assertj.core.groups.Tuple.tuple(ResultStreamConsumer.RESULTS_STREAM + ".dlq",
                                Kind.DEAD_LETTER, null));
    }

    @Test
    void theJobStreamsCarryTheLongestWaitOfAnAttempt() {
        assertThat(new AiStreams(ai, results).streams()).filteredOn(s -> s.kind() == Kind.JOBS)
                .allSatisfy(s -> assertThat(s.attemptLimit()).isEqualTo(Duration.ofMinutes(30)));
    }

    @Test
    void theResultStreamKnowsTheNameOfThisInstance() {
        assertThat(new AiStreams(ai, results).streams()).filteredOn(s -> s.kind() == Kind.RESULTS)
                .singleElement().satisfies(s -> assertThat(s.ownConsumer()).isEqualTo("core-1"));
    }
}
