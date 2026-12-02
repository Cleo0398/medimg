package com.medimg.operations.infrastructure;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.Cursor;
import org.springframework.data.redis.core.ScanOptions;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

import com.medimg.operations.application.ResourcesDtos.CpuDto;
import com.medimg.operations.application.ResourcesDtos.HeldJobDto;
import com.medimg.operations.application.ResourcesDtos.MachineMemoryDto;
import com.medimg.operations.application.ResourcesDtos.MemoryDto;
import com.medimg.operations.application.ResourcesDtos.RunningJobDto;
import com.medimg.operations.application.ResourcesDtos.WorkerDto;
import com.medimg.operations.application.WorkerStatusPort;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Reads the heartbeat keys of the workers ({@code ai:worker:{kind}:{id}}, {@code imaging:worker:{id}}). A key's value
 * is the worker's JSON status; an older worker writes "1", which shows as alive with state unknown.
 */
@Component
class RedisWorkerStatusAdapter implements WorkerStatusPort {

    private static final Logger log = LoggerFactory.getLogger(RedisWorkerStatusAdapter.class);
    static final List<String> PATTERNS = List.of("ai:worker:*", "imaging:worker:*");

    private final StringRedisTemplate redis;
    private final ObjectMapper json;

    RedisWorkerStatusAdapter(StringRedisTemplate redis, ObjectMapper json) {
        this.redis = redis;
        this.json = json;
    }

    @Override
    public List<WorkerDto> aliveWorkers() {
        List<String> keys = new ArrayList<>();
        for (String pattern : PATTERNS) {
            try (Cursor<String> cursor = redis.scan(ScanOptions.scanOptions().match(pattern).count(100).build())) {
                cursor.forEachRemaining(keys::add);
            }
        }
        if (keys.isEmpty()) {
            return List.of();
        }
        List<String> values = redis.opsForValue().multiGet(keys);
        List<WorkerDto> workers = new ArrayList<>();
        for (int i = 0; i < keys.size(); i++) {
            String value = values == null ? null : values.get(i);
            if (value != null) { // null: the key expired between SCAN and MGET
                workers.add(parse(keys.get(i), value));
            }
        }
        return workers;
    }

    WorkerDto parse(String key, String value) {
        try {
            JsonNode s = json.readTree(value);
            if (s.isObject()) {
                JsonNode job = s.path("job");
                JsonNode cpu = s.path("cpu");
                JsonNode memory = s.path("memory");
                return new WorkerDto(text(s, "workerId", idFromKey(key)), text(s, "role", roleFromKey(key)),
                        text(s, "kind", kindFromKey(key)), text(s, "stream", null), text(s, "state", "unknown"),
                        job.isObject()
                                ? new RunningJobDto(text(job, "id", null), instant(job, "startedAt"),
                                        integer(job, "progress"), text(job, "modelCode", null),
                                        text(job, "inputType", null))
                                : null,
                        new CpuDto(decimal(cpu, "usedCores"), decimal(cpu, "limitCores")),
                        new MemoryDto(whole(memory, "usedBytes"), whole(memory, "limitBytes"),
                                whole(memory, "peakBytes")),
                        integer(s, "threads"), instant(s, "startedAt"), instant(s, "reportedAt"), heldJobs(s),
                        whole(s.path("control"), "minFreeMemoryBytes"), machineMemory(s.path("machineMemory")));
            }
        } catch (JacksonException e) {
            log.debug("heartbeat {} holds no JSON status", key);
        }
        return new WorkerDto(idFromKey(key), roleFromKey(key), kindFromKey(key), null, "unknown", null,
                new CpuDto(null, null), new MemoryDto(null, null, null), null, null, null, List.of(), null, null);
    }

    private static List<HeldJobDto> heldJobs(JsonNode s) {
        JsonNode held = s.path("heldJobs");
        if (!held.isArray()) {
            return List.of();
        }
        List<HeldJobDto> out = new ArrayList<>();
        for (JsonNode j : held) {
            if (j.isObject()) {
                out.add(new HeldJobDto(text(j, "id", null), text(j, "modelCode", null), instant(j, "heldSince")));
            }
        }
        return out;
    }

    private static MachineMemoryDto machineMemory(JsonNode m) {
        return m.isObject() ? new MachineMemoryDto(whole(m, "availableBytes"), whole(m, "totalBytes")) : null;
    }

    private static String idFromKey(String key) {
        return key.substring(key.lastIndexOf(':') + 1);
    }

    private static String roleFromKey(String key) {
        return key.startsWith("imaging:") ? "ingest" : "ai";
    }

    private static String kindFromKey(String key) {
        String[] parts = key.split(":");
        return key.startsWith("ai:") && parts.length == 4 ? parts[2] : null;
    }

    private static String text(JsonNode node, String field, String fallback) {
        JsonNode v = node.path(field);
        return v.isString() ? v.asString() : fallback;
    }

    private static Integer integer(JsonNode node, String field) {
        JsonNode v = node.path(field);
        return v.isNumber() ? v.asInt() : null;
    }

    private static Long whole(JsonNode node, String field) {
        JsonNode v = node.path(field);
        return v.isNumber() ? v.asLong() : null;
    }

    private static Double decimal(JsonNode node, String field) {
        JsonNode v = node.path(field);
        return v.isNumber() ? v.asDouble() : null;
    }

    private static Instant instant(JsonNode node, String field) {
        String v = text(node, field, null);
        if (v == null) {
            return null;
        }
        try {
            return OffsetDateTime.parse(v).toInstant();
        } catch (DateTimeParseException e) {
            return null;
        }
    }
}
