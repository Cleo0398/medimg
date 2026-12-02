package com.medimg.operations.application;

import java.time.Instant;
import java.util.List;

/** What the admin resources page shows: the workers as they report themselves, and the queues in the database. */
public final class ResourcesDtos {

    private ResourcesDtos() {
    }

    /**
     * @param workers    every worker whose heartbeat is alive (it beats every 5 s and expires after 30 s), AI workers
     *                   first
     * @param aiJobs     AI jobs waiting for a worker and running
     * @param ingestJobs uploads waiting for the ingest worker (DICOM, NIfTI, ZIP) and being processed by it
     */
    public record ResourcesDto(Instant generatedAt, List<WorkerDto> workers, QueueDto aiJobs, QueueDto ingestJobs) {
    }

    /**
     * A worker's own report. {@code state} is idle, busy, stopping, or unknown when the worker only reports that it is
     * alive (an older worker). CPU and memory figures are null when the worker cannot read them (outside a container).
     *
     * @param kind       cpu or gpu for an AI worker, null for the ingest worker
     * @param threads    AI worker: threads of the running job, or of the next job while idle; ingest worker: its
     *                   OMP_NUM_THREADS; null if unknown
     * @param reportedAt when the worker wrote this report; older than a few seconds means it is stuck or slow
     * @param heldJobs   CT jobs the worker holds until the machine has enough free memory; empty when none
     * @param minFreeMemoryBytes the minimum free memory the worker applies before a CT job, null when the guard is off
     * @param machineMemory free and total memory of the machine the worker sees; null when it cannot read it
     */
    public record WorkerDto(String workerId, String role, String kind, String stream, String state, RunningJobDto job,
                            CpuDto cpu, MemoryDto memory, Integer threads, Instant startedAt, Instant reportedAt,
                            List<HeldJobDto> heldJobs, Long minFreeMemoryBytes, MachineMemoryDto machineMemory) {
    }

    /** A job a worker has taken but not started yet, waiting for free memory. */
    public record HeldJobDto(String id, String modelCode, Instant heldSince) {
    }

    /** Memory of the machine (or the Docker VM) a worker runs on, in bytes. */
    public record MachineMemoryDto(Long availableBytes, Long totalBytes) {
    }

    /**
     * The job a worker runs now: an AI job (with its model) or an upload being ingested (with its input type).
     *
     * @param progress 0–100 as last reported by the worker
     */
    public record RunningJobDto(String id, Instant startedAt, Integer progress, String modelCode, String inputType) {
    }

    /** CPU use averaged over the last heartbeat interval and the container's limit, in cores. */
    public record CpuDto(Double usedCores, Double limitCores) {
    }

    /** Memory of the worker's container: now, its limit and the highest use since it started, in bytes. */
    public record MemoryDto(Long usedBytes, Long limitBytes, Long peakBytes) {
    }

    /**
     * @param waiting              jobs no worker has started yet
     * @param running              jobs a worker is processing
     * @param oldestWaitingSince   when the longest-waiting job was queued; null when none waits
     */
    public record QueueDto(long waiting, long running, Instant oldestWaitingSince) {
    }
}
