package com.medimg.workers.application;

/** The queues the workers read: AI inference and the ingest of DICOM, ZIP and NIfTI uploads. */
public enum WorkerQueue {
    AI, INGEST
}
