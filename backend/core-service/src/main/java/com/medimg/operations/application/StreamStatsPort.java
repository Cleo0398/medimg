package com.medimg.operations.application;

import java.util.List;

/** How full the Redis streams are and how far their consumer groups are behind. */
public interface StreamStatsPort {

    /** A consumer group: {@code lag} is null when Redis cannot tell (entries were deleted), else the undelivered count. */
    record GroupStats(String group, Long lag, long pending) {
    }

    /** A stream that does not exist has length 0 and no groups. */
    record StreamStats(String stream, long length, List<GroupStats> groups) {
    }

    List<StreamStats> read(List<String> streams);
}
