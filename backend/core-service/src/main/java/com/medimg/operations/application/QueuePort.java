package com.medimg.operations.application;

import com.medimg.operations.application.ResourcesDtos.QueueDto;

/** Waiting and running work, from the database (the source of truth for jobs and uploads). */
public interface QueuePort {

    QueueDto aiJobs();

    QueueDto ingestJobs();
}
