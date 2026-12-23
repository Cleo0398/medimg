package com.medimg.shared.messaging;

import java.util.List;

/** Implemented by each module for the streams it uses; {@link StreamTrimmer} trims all of them. */
public interface RetainedStreams {

    List<RetainedStream> streams();
}
