package com.medimg.shared.messaging;

import java.util.List;
import java.util.Optional;

/**
 * The lowest stream id that some consumer group may still need. Every entry below it has been delivered to every
 * group and is pending in none, so it can be removed without anyone losing a message.
 */
final class TrimFloor {

    /**
     * What a group has taken from a stream.
     *
     * @param lastDelivered the id of the last entry delivered to the group ({@code 0-0} when it has read nothing)
     * @param oldestPending the id of the oldest delivered entry not yet acknowledged, or null when there is none
     */
    public record GroupState(String lastDelivered, String oldestPending) {
    }

    private TrimFloor() {
    }

    /** The floor over all groups, or empty when the stream has no group. */
    public static Optional<String> of(List<GroupState> groups) {
        String floor = null;
        for (GroupState group : groups) {
            String groupFloor = successor(group.lastDelivered());
            if (group.oldestPending() != null && compare(group.oldestPending(), groupFloor) < 0) {
                groupFloor = group.oldestPending();
            }
            if (floor == null || compare(groupFloor, floor) < 0) {
                floor = groupFloor;
            }
        }
        return Optional.ofNullable(floor);
    }

    /** Smallest stream id greater than {@code id}. */
    public static String successor(String id) {
        int dash = id.indexOf('-');
        return id.substring(0, dash) + "-" + (Long.parseLong(id.substring(dash + 1)) + 1);
    }

    private static int compare(String a, String b) {
        int byTime = Long.compare(part(a, 0), part(b, 0));
        return byTime != 0 ? byTime : Long.compare(part(a, 1), part(b, 1));
    }

    private static long part(String id, int index) {
        return Long.parseLong(id.split("-")[index]);
    }
}
