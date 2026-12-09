package com.medimg.identity.application;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;

import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;

class ThrottlePropertiesBindingTest {

    @Configuration
    @EnableConfigurationProperties(ThrottleProperties.class)
    static class Config {
    }

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withInitializer(new ConfigDataApplicationContextInitializer())
            .withUserConfiguration(Config.class);

    @Test
    void applicationYmlGivesTheAgreedDefaults() {
        runner.run(context -> {
            ThrottleProperties p = context.getBean(ThrottleProperties.class);
            Duration fifteen = Duration.ofMinutes(15);
            assertThat(p.accountAddress()).isEqualTo(new ThrottleProperties.Limit(5, fifteen, fifteen));
            assertThat(p.address()).isEqualTo(new ThrottleProperties.Limit(20, fifteen, fifteen));
            assertThat(p.account()).isEqualTo(new ThrottleProperties.Limit(20, fifteen, fifteen));
            assertThat(p.passwordChange()).isEqualTo(new ThrottleProperties.Limit(5, fifteen, fifteen));
            assertThat(p.keySecret()).isNullOrEmpty();
            assertThat(p.redisTimeout()).isEqualTo(Duration.ofMillis(500));
            assertThat(p.probeInterval()).isEqualTo(Duration.ofSeconds(5));
            assertThat(p.memoryMaxKeys()).isEqualTo(100_000);
        });
    }

    @Test
    void aLimitOfZeroStopsTheStartup() {
        runner.withPropertyValues("app.security.throttle.address.limit=0")
                .run(context -> assertThat(context).hasFailed());
    }

    @Test
    void aZeroWindowStopsTheStartup() {
        runner.withPropertyValues("app.security.throttle.account.window=0s")
                .run(context -> assertThat(context).hasFailed());
    }
}
