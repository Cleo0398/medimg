package com.medimg.shared.messaging;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/** An in-memory stand-in for Redis that records what the trimmer asks of it. */
class FakeStreams implements StreamAccess {

    final Set<String> existing = new HashSet<>();
    final Map<String, Long> lengths = new HashMap<>();
    final Map<String, List<Group>> groups = new HashMap<>();
    final Map<String, String> oldestPending = new HashMap<>();
    final Map<String, List<Consumer>> consumers = new HashMap<>();
    final Set<String> keys = new HashSet<>();
    final List<String> writes = new ArrayList<>();
    final Map<String, Long> pendingReleased = new HashMap<>();
    long timeMillis = 2_000_000_000_000L;
    /** Part of the failure message, to show that a log line never repeats what a failure says. */
    final String failureDetail = UUID.randomUUID().toString();
    long trimmed = 3;
    long capped;
    String failOn;

    void stream(String name, long length) {
        existing.add(name);
        lengths.put(name, length);
    }

    void group(String stream, String name, String lastDelivered, String oldestPendingId) {
        groups.computeIfAbsent(stream, k -> new ArrayList<>()).add(new Group(name, lastDelivered));
        if (oldestPendingId != null) {
            oldestPending.put(stream + "|" + name, oldestPendingId);
        }
    }

    void consumer(String stream, String group, String name, long pending, long idleMillis) {
        consumers.computeIfAbsent(stream + "|" + group, k -> new ArrayList<>())
                .add(new Consumer(name, pending, idleMillis));
    }

    @Override
    public boolean exists(String stream) {
        return existing.contains(stream);
    }

    @Override
    public long length(String stream) {
        return lengths.getOrDefault(stream, 0L);
    }

    @Override
    public List<Group> groups(String stream) {
        return groups.getOrDefault(stream, List.of());
    }

    @Override
    public String oldestPending(String stream, String group) {
        return oldestPending.get(stream + "|" + group);
    }

    @Override
    public List<Consumer> consumers(String stream, String group) {
        return consumers.getOrDefault(stream + "|" + group, List.of());
    }

    @Override
    public boolean keyExists(String key) {
        return keys.contains(key);
    }

    @Override
    public long deleteConsumer(String stream, String group, String consumer) {
        writes.add("delconsumer " + stream + " " + group + " " + consumer);
        return consumers(stream, group).stream().filter(c -> c.name().equals(consumer)).mapToLong(Consumer::pending)
                .findFirst().orElse(0);
    }

    @Override
    public long trimBelow(String stream, String minId) {
        if (stream.equals(failOn)) {
            throw new IllegalStateException("connection lost: " + failureDetail);
        }
        writes.add("trim " + stream + " minid " + minId);
        return trimmed;
    }

    @Override
    public long trimToLength(String stream, long maxLength) {
        writes.add("trim " + stream + " maxlen " + maxLength);
        return capped;
    }

    @Override
    public long serverTimeMillis() {
        return timeMillis;
    }
}
