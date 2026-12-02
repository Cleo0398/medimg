package com.medimg.workers.application;

/** What other modules may ask about the worker queues. */
public interface WorkerControl {

    PauseState pauseState(WorkerQueue queue);
}
