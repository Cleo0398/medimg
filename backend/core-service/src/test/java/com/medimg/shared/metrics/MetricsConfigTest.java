package com.medimg.shared.metrics;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;

class MetricsConfigTest {

    private final MetricsConfig config = new MetricsConfig(new org.springframework.mock.env.MockEnvironment());

    @Test
    void loopbackAddressesGetNoReminder() {
        assertThat(MetricsConfig.isBeyondLoopback("127.0.0.1")).isFalse();
        assertThat(MetricsConfig.isBeyondLoopback("::1")).isFalse();
        assertThat(MetricsConfig.isBeyondLoopback("localhost")).isFalse();
        assertThat(MetricsConfig.isBeyondLoopback(null)).isFalse();
    }

    @Test
    void anyOtherAddressGetsTheReminder() {
        assertThat(MetricsConfig.isBeyondLoopback("0.0.0.0")).isTrue();
        assertThat(MetricsConfig.isBeyondLoopback("10.1.2.3")).isTrue();
    }

    @Test
    void theManagementServerOnLoopbackGetsNoReminder() {
        assertThat(MetricsConfig.reminder("management", "127.0.0.1", 8081, 8081)).isEmpty();
        assertThat(MetricsConfig.reminder("management", null, 8081, 8081)).isEmpty();
    }

    @Test
    void theManagementServerBeyondLoopbackGetsTheReminder() {
        assertThat(MetricsConfig.reminder("management", "0.0.0.0", 8081, 8081)).get().asString()
                .contains("0.0.0.0").contains("never publish");
    }

    @Test
    void theApplicationServerGetsNoReminderWhenTheManagementPortDiffers() {
        assertThat(MetricsConfig.reminder("server", null, null, 8080)).isEmpty();
        assertThat(MetricsConfig.reminder("server", "0.0.0.0", 8081, 8080)).isEmpty();
    }

    @Test
    void aManagementPortEqualToTheApplicationPortGetsTheReminder() {
        assertThat(MetricsConfig.reminder("server", null, 8080, 8080)).get().asString()
                .contains("application port").contains("never publish");
    }

    @Test
    void theNoisyDefaultMetersAreDenied() {
        MeterRegistry registry = new SimpleMeterRegistry();
        registry.config().meterFilter(config.denyLettuceMeters()).meterFilter(config.denyRepositoryMeters())
                .meterFilter(config.denyDiskMeters()).meterFilter(config.denySecurityMeters())
                .meterFilter(config.denyJvmInfoMeter());

        for (String name : new String[] {"lettuce.command.completion", "spring.data.repository.invocations",
                "disk.free", "spring.security.filterchains",
                "jvm.info"}) {
            registry.counter(name).increment();
            assertThat(registry.find(name).counter()).as(name).isNull();
        }
        registry.counter("jvm.memory.used");
        registry.counter("jvm.information");
        assertThat(registry.find("jvm.memory.used").counter()).isNotNull();
        assertThat(registry.find("jvm.information").counter()).isNotNull();
    }
}
