package com.medimg.shared.metrics;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.Optional;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.web.server.context.WebServerInitializedEvent;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.EventListener;
import org.springframework.core.env.Environment;

import io.micrometer.core.instrument.config.MeterFilter;

/**
 * Keeps the default meters free of identifiers: Lettuce's command observations label every series with the Redis
 * address, and the repository, disk and security meters add many series that nothing here reads.
 */
@Configuration(proxyBeanMethods = false)
class MetricsConfig {

    private static final Logger log = LoggerFactory.getLogger(MetricsConfig.class);

    private final Environment env;

    MetricsConfig(Environment env) {
        this.env = env;
    }

    @Bean
    MeterFilter denyLettuceMeters() {
        return MeterFilter.denyNameStartsWith("lettuce");
    }

    @Bean
    MeterFilter denyRepositoryMeters() {
        return MeterFilter.denyNameStartsWith("spring.data.repository");
    }

    @Bean
    MeterFilter denyDiskMeters() {
        return MeterFilter.denyNameStartsWith("disk");
    }

    @Bean
    MeterFilter denyJvmInfoMeter() {
        return MeterFilter.deny(id -> id.getName().equals("jvm.info")); // its version label looks like an address
    }

    @Bean
    MeterFilter denySecurityMeters() {
        return MeterFilter.denyNameStartsWith("spring.security");
    }

    /** The metrics are for the host only; a management port beyond loopback is allowed but worth a reminder. */
    @EventListener
    void remindAboutTheManagementPort(WebServerInitializedEvent event) {
        reminder(event.getApplicationContext().getServerNamespace(), env.getProperty("management.server.address"),
                env.getProperty("management.server.port", Integer.class), event.getWebServer().getPort())
                .ifPresent(log::warn);
    }

    /**
     * The reminder for a web server that has just started, if one is due. The management server is a reminder when
     * its address is not loopback. The application server is a reminder when the management port is its own: the
     * metrics are then served on the port that is published.
     */
    static Optional<String> reminder(String namespace, String managementAddress, Integer managementPort,
                                     int actualPort) {
        if ("management".equals(namespace)) {
            return isBeyondLoopback(managementAddress)
                    ? Optional.of("The management port listens beyond loopback (" + managementAddress
                            + "); never publish it")
                    : Optional.empty();
        }
        return managementPort != null && managementPort == actualPort
                ? Optional.of("The management port is the application port (" + actualPort
                        + "), so the metrics are served on it; never publish it")
                : Optional.empty();
    }

    /** True for an address that is set and is not loopback; an address that cannot be resolved counts as beyond. */
    static boolean isBeyondLoopback(String address) {
        if (address == null || address.isBlank()) {
            return false;
        }
        try {
            return !InetAddress.getByName(address.trim()).isLoopbackAddress();
        } catch (UnknownHostException e) {
            return true;
        }
    }
}
