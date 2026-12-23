package com.medimg.shared.messaging;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.source.ConfigurationPropertySources;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.env.SystemEnvironmentPropertySource;

class StreamRetentionPropertiesTest {

    private static StreamRetentionProperties bind(Map<String, Object> environment) {
        StandardEnvironment env = new StandardEnvironment();
        env.getPropertySources().replace(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                new SystemEnvironmentPropertySource(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                        environment));
        env.getPropertySources().remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
        ConfigurationPropertySources.attach(env);
        return Binder.get(env).bindOrCreate("app.streams", StreamRetentionProperties.class);
    }

    @Test
    void theDefaultsAreTheBoundsOfEachKindOfStream() {
        StreamRetentionProperties props = bind(Map.of());

        assertThat(props.trim().enabled()).isTrue();
        assertThat(props.trim().interval()).isEqualTo(Duration.ofSeconds(60));
        assertThat(props.trim().orphanAfter()).isEqualTo(Duration.ofHours(1));
        assertThat(props.jobs().maxLength()).isEqualTo(1000);
        assertThat(props.results().maxLength()).isEqualTo(2000);
        assertThat(props.deadLetter().maxAge()).isEqualTo(Duration.ofDays(30));
        assertThat(props.deadLetter().maxLength()).isEqualTo(1000);
    }

    @Test
    void theEnvironmentNamesOfTheCiStackBind() {
        StreamRetentionProperties props = bind(Map.of("APP_STREAMS_TRIM_INTERVAL", "5s",
                "APP_STREAMS_JOBS_MAXLENGTH", "5", "APP_STREAMS_RESULTS_MAXLENGTH", "20"));

        assertThat(props.trim().interval()).isEqualTo(Duration.ofSeconds(5));
        assertThat(props.jobs().maxLength()).isEqualTo(5);
        assertThat(props.results().maxLength()).isEqualTo(20);
        assertThat(props.trim().enabled()).isTrue();
        assertThat(props.trim().orphanAfter()).isEqualTo(Duration.ofHours(1));
    }

    @Test
    void theBoundOfAStreamFollowsItsKind() {
        StreamRetentionProperties props = bind(Map.of());

        assertThat(props.maxLength(RetainedStream.Kind.JOBS)).isEqualTo(1000);
        assertThat(props.maxLength(RetainedStream.Kind.RESULTS)).isEqualTo(2000);
        assertThat(props.maxLength(RetainedStream.Kind.DEAD_LETTER)).isEqualTo(1000);
    }

    @Test
    void orphanAfterMustExceedEveryAttemptLimitByFiveMinutes() {
        StreamRetentionProperties props = bind(Map.of("APP_STREAMS_TRIM_ORPHANAFTER", "35m"));
        List<RetainedStream> streams = List.of(
                RetainedStream.jobs("ai.jobs.cpu", "ai:worker:cpu:", Duration.ofMinutes(30)),
                RetainedStream.results("ai.results", "core"));

        assertThatThrownBy(() -> props.requireOrphanAfterAbove(streams))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("orphan-after");

        assertThatCode(() -> bind(Map.of("APP_STREAMS_TRIM_ORPHANAFTER", "36m")).requireOrphanAfterAbove(streams))
                .doesNotThrowAnyException();
    }
}
