package com.medimg.identity.infrastructure;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import org.springframework.beans.factory.DisposableBean;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceClientConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.scripting.support.ResourceScriptSource;

import com.medimg.identity.application.AttemptStore;

import io.lettuce.core.ClientOptions;
import io.lettuce.core.SocketOptions;

/**
 * Counters in Redis: one sorted set per counter (attempt id to time) and a string with the block end, each with an
 * expiry. One Lua script per operation handles every counter of the attempt, so each step is atomic.
 *
 * <p>It owns its Lettuce connection (short timeouts, commands refused while disconnected), so that a slow or
 * unreachable Redis costs a sign-in at most the timeout, and the long blocking reads of the stream consumers are
 * not affected. It is deliberately not a bean of type {@code RedisConnectionFactory} or {@code StringRedisTemplate}:
 * that would make Spring Boot's own back off.
 */
public class RedisAttemptStore implements AttemptStore, DisposableBean {

    private static final DefaultRedisScript<List> ADMIT = script("throttle/admit.lua");
    private static final DefaultRedisScript<List> FAIL = script("throttle/fail.lua");
    private static final DefaultRedisScript<Long> RELEASE = releaseScript();

    private final LettuceConnectionFactory factory;
    private final StringRedisTemplate redis;

    public RedisAttemptStore(RedisStandaloneConfiguration connection, boolean ssl, Duration timeout) {
        LettuceClientConfiguration.LettuceClientConfigurationBuilder client = LettuceClientConfiguration.builder()
                .commandTimeout(timeout)
                .clientOptions(ClientOptions.builder()
                        .socketOptions(SocketOptions.builder().connectTimeout(timeout).build())
                        .disconnectedBehavior(ClientOptions.DisconnectedBehavior.REJECT_COMMANDS)
                        .build());
        if (ssl) {
            client.useSsl();
        }
        this.factory = new LettuceConnectionFactory(connection, client.build());
        this.factory.afterPropertiesSet();
        this.factory.start();
        this.redis = new StringRedisTemplate(factory);
    }

    @Override
    public Admission admit(List<Counter> counters, String attemptId, Instant now) {
        List<String> keys = new ArrayList<>();
        List<String> args = new ArrayList<>(List.of(Long.toString(now.toEpochMilli()), attemptId));
        for (Counter c : counters) {
            keys.add(c.key());
            keys.add(c.blockKey());
            args.add(Integer.toString(c.limit()));
            args.add(Long.toString(c.window().toMillis()));
        }
        List<?> result = redis.execute(ADMIT, keys, args.toArray());
        long code = ((Number) result.get(0)).longValue();
        if (code == 1) {
            return new Blocked(Duration.ofMillis(((Number) result.get(1)).longValue()));
        }
        return code == 2 ? new Busy() : new Admitted();
    }

    @Override
    public List<StartedBlock> fail(List<Counter> counters, String attemptId, Instant now) {
        List<String> keys = new ArrayList<>();
        List<String> args = new ArrayList<>(List.of(Long.toString(now.toEpochMilli()), attemptId));
        for (Counter c : counters) {
            keys.add(c.key());
            keys.add(c.blockKey());
            args.add(Integer.toString(c.limit()));
            args.add(Long.toString(c.window().toMillis()));
            args.add(Long.toString(c.block().toMillis()));
        }
        List<?> result = redis.execute(FAIL, keys, args.toArray());
        List<StartedBlock> started = new ArrayList<>();
        for (int i = 0; i + 1 < result.size(); i += 2) {
            Counter c = counters.get(((Number) result.get(i)).intValue() - 1);
            started.add(new StartedBlock(c.scope(), ((Number) result.get(i + 1)).intValue(), c.block()));
        }
        return started;
    }

    @Override
    public void release(List<Counter> counters, String attemptId, Set<String> scopesToClear) {
        List<String> keys = new ArrayList<>();
        List<String> args = new ArrayList<>(List.of(attemptId));
        for (Counter c : counters) {
            keys.add(c.key());
            args.add(scopesToClear.contains(c.scope()) ? "1" : "0");
        }
        redis.execute(RELEASE, keys, args.toArray());
    }

    @Override
    public void destroy() {
        factory.destroy();
    }

    @SuppressWarnings("rawtypes")
    private static DefaultRedisScript<List> script(String path) {
        DefaultRedisScript<List> script = new DefaultRedisScript<>();
        script.setScriptSource(new ResourceScriptSource(new ClassPathResource(path)));
        script.setResultType(List.class);
        return script;
    }

    private static DefaultRedisScript<Long> releaseScript() {
        DefaultRedisScript<Long> script = new DefaultRedisScript<>();
        script.setScriptSource(new ResourceScriptSource(new ClassPathResource("throttle/release.lua")));
        script.setResultType(Long.class);
        return script;
    }
}
