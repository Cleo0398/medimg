package com.medimg.identity.infrastructure;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;

import com.medimg.identity.application.ThrottleProperties;

/**
 * The one {@link com.medimg.identity.application.AttemptStore} bean. The Redis store opens its own connection to the
 * address Spring Boot's connection uses, and is not itself a bean (see {@link RedisAttemptStore}).
 */
@Configuration(proxyBeanMethods = false)
class ThrottleStoreConfig {

    @Bean
    FallbackAttemptStore attemptStore(RedisConnectionFactory bootConnection, ThrottleProperties properties) {
        if (!(bootConnection instanceof LettuceConnectionFactory lettuce)) {
            throw new IllegalStateException("The sign-in throttle needs the Lettuce Redis client");
        }
        if (lettuce.getSentinelConfiguration() != null || lettuce.getClusterConfiguration() != null) {
            throw new IllegalStateException("The sign-in throttle supports a standalone Redis only");
        }
        RedisAttemptStore redis = new RedisAttemptStore(lettuce.getStandaloneConfiguration(), lettuce.isUseSsl(),
                properties.redisTimeout());
        return new FallbackAttemptStore(redis, new InMemoryAttemptStore(properties.memoryMaxKeys()),
                properties.probeInterval());
    }
}
