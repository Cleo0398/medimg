package com.medimg.operations.infrastructure;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Component;

import com.medimg.operations.application.StreamStatsPort;

/** {@code XLEN} and {@code XINFO GROUPS} of each stream: the length, and the lag and pending count of each group. */
@Component
class RedisStreamStatsAdapter implements StreamStatsPort {

    /**
     * Inside a script Redis turns a nil (an unknown lag) into Lua false, and a connection speaking RESP3 would get a
     * boolean for it, which cannot be decoded. So each false is replaced by -1 before the reply leaves the script.
     */
    @SuppressWarnings("rawtypes")
    private static final RedisScript<List> GROUPS_SCRIPT = new DefaultRedisScript<>("""
            #!lua flags=no-writes
            if redis.call('EXISTS', KEYS[1]) == 0 then return {} end
            local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
            for _, group in ipairs(groups) do
                for i = 1, #group do
                    if group[i] == false then group[i] = -1 end
                end
            end
            return groups
            """, List.class);

    private final StringRedisTemplate redis;

    RedisStreamStatsAdapter(StringRedisTemplate redis) {
        this.redis = redis;
    }

    @Override
    public List<StreamStats> read(List<String> streams) {
        List<StreamStats> stats = new ArrayList<>();
        for (String stream : streams) {
            Long length = redis.opsForStream().size(stream);
            stats.add(new StreamStats(stream, length == null ? 0 : length, groups(stream)));
        }
        return stats;
    }

    /**
     * The reply of {@code XINFO GROUPS} holds integers, which a plain command cannot decode; a script returns the
     * same reply as nested lists. A stream that does not exist has no groups.
     */
    private List<GroupStats> groups(String stream) {
        return groupsOf(redis.execute(GROUPS_SCRIPT, List.of(stream)));
    }

    static List<GroupStats> groupsOf(Object reply) {
        List<GroupStats> groups = new ArrayList<>();
        if (reply instanceof List<?> entries) {
            for (Object entry : entries) {
                if (entry instanceof List<?> fields) {
                    groups.add(group(fields));
                }
            }
        }
        return groups;
    }

    /** A group is a flat list: name, value, name, value... */
    private static GroupStats group(List<?> fields) {
        String name = null;
        Long lag = null;
        long pending = 0;
        for (int i = 0; i + 1 < fields.size(); i += 2) {
            String key = text(fields.get(i));
            Object value = fields.get(i + 1);
            switch (key == null ? "" : key) {
                case "name" -> name = text(value);
                case "lag" -> lag = number(value) == null || number(value) < 0 ? null : number(value);
                case "pending" -> pending = number(value) == null ? 0 : number(value);
                default -> { }
            }
        }
        return new GroupStats(name, lag, pending);
    }

    private static String text(Object value) {
        return switch (value) {
            case byte[] bytes -> new String(bytes, StandardCharsets.UTF_8);
            case String s -> s;
            case null, default -> null;
        };
    }

    private static Long number(Object value) {
        return switch (value) {
            case Long n -> n;
            case Integer n -> n.longValue();
            case byte[] bytes -> parse(new String(bytes, StandardCharsets.UTF_8));
            case String s -> parse(s);
            case null, default -> null;
        };
    }

    private static Long parse(String s) {
        try {
            return Long.parseLong(s);
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
