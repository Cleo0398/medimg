package com.medimg.operations.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.medimg.operations.application.StreamStatsPort.GroupStats;

class RedisStreamStatsAdapterTest {

    /** A group as XINFO GROUPS replies: a flat list of name and value, integers as longs, a nil lag as null. */
    private static List<Object> group(String name, long pending, Long lag) {
        return Arrays.asList("name", name, "consumers", 2L, "pending", pending, "last-delivered-id", "1-0",
                "entries-read", 7L, "lag", lag);
    }

    @Test
    void readsNamePendingAndLagOfEveryGroup() {
        Object reply = List.of(group("ai-workers", 2L, 5L), group("core", 0L, 0L));

        assertThat(RedisStreamStatsAdapter.groupsOf(reply)).containsExactly(new GroupStats("ai-workers", 5L, 2),
                new GroupStats("core", 0L, 0));
    }

    @Test
    void aNilLagIsNull() {
        assertThat(RedisStreamStatsAdapter.groupsOf(List.of(group("core", 1L, null))))
                .containsExactly(new GroupStats("core", null, 1));
    }

    /** The script cannot return a nil inside a list on a RESP3 connection, so it sends -1 for a value Redis calls nil. */
    @Test
    void aNegativeLagFromTheScriptIsUnknown() {
        assertThat(RedisStreamStatsAdapter.groupsOf(List.of(group("core", 1L, -1L))))
                .containsExactly(new GroupStats("core", null, 1));
    }

    @Test
    void anUnknownEntriesReadDoesNotMatter() {
        List<Object> g = Arrays.asList("name", "core", "pending", 0L, "entries-read", -1L, "lag", 4L);

        assertThat(RedisStreamStatsAdapter.groupsOf(List.of(g))).containsExactly(new GroupStats("core", 4L, 0));
    }

    @Test
    void textArrivesAsStringsOrAsBytes() {
        List<Object> asBytes = Arrays.asList("name".getBytes(StandardCharsets.UTF_8),
                "core-imaging".getBytes(StandardCharsets.UTF_8), "pending".getBytes(StandardCharsets.UTF_8), 3L,
                "lag".getBytes(StandardCharsets.UTF_8), 4L);

        assertThat(RedisStreamStatsAdapter.groupsOf(List.of(asBytes)))
                .containsExactly(new GroupStats("core-imaging", 4L, 3));
    }

    @Test
    void noGroupsGiveAnEmptyList() {
        assertThat(RedisStreamStatsAdapter.groupsOf(List.of())).isEmpty();
        assertThat(RedisStreamStatsAdapter.groupsOf(null)).isEmpty();
    }
}
