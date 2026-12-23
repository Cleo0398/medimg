package com.medimg.shared.messaging;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Component;

/**
 * Reads with {@code XINFO} and {@code XPENDING} and writes with {@code XTRIM} and {@code XGROUP DELCONSUMER}, all
 * through scripts. A script returns the nested replies as plain lists, and a nil (a group with an unknown lag, an
 * empty pending summary) would reach a connection speaking RESP3 as a boolean that cannot be decoded, so each is
 * replaced by -1 before the reply leaves the script. The write scripts declare that they may run when Redis is
 * full: removing entries is what frees the memory.
 */
@Component
class RedisStreamAccess implements StreamAccess {

    private static final String PLAIN = """
            local function plain(value)
                if type(value) == 'table' then
                    for i = 1, #value do value[i] = plain(value[i]) end
                    return value
                end
                if value == false then return -1 end
                return value
            end
            """;

    @SuppressWarnings("rawtypes")
    private static final RedisScript<List> INFO = new DefaultRedisScript<>("#!lua flags=no-writes\n" + PLAIN + """
            return plain(redis.call('XINFO', ARGV[1], KEYS[1], unpack(ARGV, 2)))
            """, List.class);

    @SuppressWarnings("rawtypes")
    private static final RedisScript<List> PENDING = new DefaultRedisScript<>("#!lua flags=no-writes\n" + PLAIN + """
            return plain(redis.call('XPENDING', KEYS[1], ARGV[1]))
            """, List.class);

    private static final RedisScript<Long> TRIM_BELOW = new DefaultRedisScript<>("""
            #!lua flags=allow-oom
            return redis.call('XTRIM', KEYS[1], 'MINID', ARGV[1])
            """, Long.class);

    private static final RedisScript<Long> TRIM_TO_LENGTH = new DefaultRedisScript<>("""
            #!lua flags=allow-oom
            return redis.call('XTRIM', KEYS[1], 'MAXLEN', ARGV[1])
            """, Long.class);

    private static final RedisScript<Long> DELETE_CONSUMER = new DefaultRedisScript<>("""
            #!lua flags=allow-oom
            return redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], ARGV[2])
            """, Long.class);

    private final StringRedisTemplate redis;

    RedisStreamAccess(StringRedisTemplate redis) {
        this.redis = redis;
    }

    @Override
    public boolean exists(String stream) {
        return Boolean.TRUE.equals(redis.hasKey(stream));
    }

    @Override
    public long length(String stream) {
        Long length = redis.opsForStream().size(stream);
        return length == null ? 0 : length;
    }

    @Override
    public List<Group> groups(String stream) {
        List<Group> groups = new ArrayList<>();
        for (List<?> fields : rows(redis.execute(INFO, List.of(stream), "GROUPS"))) {
            groups.add(new Group(text(field(fields, "name")), text(field(fields, "last-delivered-id"))));
        }
        return groups;
    }

    @Override
    public String oldestPending(String stream, String group) {
        Object reply = redis.execute(PENDING, List.of(stream), group);
        if (reply instanceof List<?> summary && summary.size() > 1 && number(summary.get(0)) > 0) {
            return text(summary.get(1));
        }
        return null;
    }

    @Override
    public List<Consumer> consumers(String stream, String group) {
        List<Consumer> consumers = new ArrayList<>();
        for (List<?> fields : rows(redis.execute(INFO, List.of(stream), "CONSUMERS", group))) {
            consumers.add(new Consumer(text(field(fields, "name")), number(field(fields, "pending")),
                    number(field(fields, "idle"))));
        }
        return consumers;
    }

    @Override
    public boolean keyExists(String key) {
        return Boolean.TRUE.equals(redis.hasKey(key));
    }

    @Override
    public long deleteConsumer(String stream, String group, String consumer) {
        Long pending = redis.execute(DELETE_CONSUMER, List.of(stream), group, consumer);
        return pending == null ? 0 : pending;
    }

    @Override
    public long trimBelow(String stream, String minId) {
        Long removed = redis.execute(TRIM_BELOW, List.of(stream), minId);
        return removed == null ? 0 : removed;
    }

    @Override
    public long trimToLength(String stream, long maxLength) {
        Long removed = redis.execute(TRIM_TO_LENGTH, List.of(stream), Long.toString(maxLength));
        return removed == null ? 0 : removed;
    }

    @Override
    public long serverTimeMillis() {
        Long time = redis.execute((RedisCallback<Long>) connection -> connection.serverCommands()
                .time(TimeUnit.MILLISECONDS));
        if (time == null) {
            throw new IllegalStateException("Redis did not answer TIME");
        }
        return time;
    }

    private static List<List<?>> rows(Object reply) {
        List<List<?>> rows = new ArrayList<>();
        if (reply instanceof List<?> entries) {
            for (Object entry : entries) {
                if (entry instanceof List<?> fields) {
                    rows.add(fields);
                }
            }
        }
        return rows;
    }

    /** A reply row is a flat list: name, value, name, value... */
    private static Object field(List<?> fields, String name) {
        for (int i = 0; i + 1 < fields.size(); i += 2) {
            if (name.equals(text(fields.get(i)))) {
                return fields.get(i + 1);
            }
        }
        return null;
    }

    private static String text(Object value) {
        return switch (value) {
            case byte[] bytes -> new String(bytes, StandardCharsets.UTF_8);
            case String s -> s;
            case null, default -> null;
        };
    }

    private static long number(Object value) {
        return switch (value) {
            case Long n -> n;
            case Integer n -> n.longValue();
            case byte[] bytes -> parse(new String(bytes, StandardCharsets.UTF_8));
            case String s -> parse(s);
            case null, default -> 0;
        };
    }

    private static long parse(String s) {
        try {
            return Long.parseLong(s);
        } catch (NumberFormatException e) {
            return 0;
        }
    }
}
