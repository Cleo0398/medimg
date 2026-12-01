package com.medimg.operations.application;

import java.util.List;

import com.medimg.operations.application.ResourcesDtos.WorkerDto;

/** The workers whose heartbeat is alive, as they describe themselves. */
public interface WorkerStatusPort {

    List<WorkerDto> aliveWorkers();
}
