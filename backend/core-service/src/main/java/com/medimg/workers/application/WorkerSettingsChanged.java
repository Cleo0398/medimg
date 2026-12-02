package com.medimg.workers.application;

/** Published inside the transaction that changed a queue's settings; the Redis mirror reacts after commit. */
public record WorkerSettingsChanged(WorkerQueue queue) {
}
