package com.medimg.operations.application;

import java.time.Clock;
import java.util.Comparator;
import java.util.List;

import org.springframework.stereotype.Service;

import com.medimg.operations.application.ResourcesDtos.ResourcesDto;
import com.medimg.operations.application.ResourcesDtos.WorkerDto;

/** What the workers are doing and how much work waits: read only, nothing here changes a worker. */
@Service
public class ResourcesService {

    private static final Comparator<WorkerDto> AI_FIRST = Comparator
            .comparing((WorkerDto w) -> "ai".equals(w.role()) ? 0 : 1)
            .thenComparing(w -> w.kind() == null ? "" : w.kind())
            .thenComparing(WorkerDto::workerId);

    private final WorkerStatusPort workers;
    private final QueuePort queues;
    private final Clock clock;

    ResourcesService(WorkerStatusPort workers, QueuePort queues, Clock clock) {
        this.workers = workers;
        this.queues = queues;
        this.clock = clock;
    }

    public ResourcesDto resources() {
        List<WorkerDto> alive = workers.aliveWorkers().stream().sorted(AI_FIRST).toList();
        return new ResourcesDto(clock.instant(), alive, queues.aiJobs(), queues.ingestJobs());
    }
}
