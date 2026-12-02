package com.medimg.workers.api;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medimg.shared.security.AccessPolicy;
import com.medimg.workers.application.WorkerSettingsDtos.WorkersState;
import com.medimg.workers.application.WorkerSettingsService;

import io.swagger.v3.oas.annotations.tags.Tag;

/** Whether the queues are paused, so every signed-in user can be told why their work waits. Nothing else. */
@RestController
@RequestMapping("/api/v1/workers/state")
@Tag(name = "Workers")
@PreAuthorize(AccessPolicy.READ)
class WorkerStateController {

    private final WorkerSettingsService service;

    WorkerStateController(WorkerSettingsService service) {
        this.service = service;
    }

    @GetMapping
    WorkersState state() {
        return service.state();
    }
}
