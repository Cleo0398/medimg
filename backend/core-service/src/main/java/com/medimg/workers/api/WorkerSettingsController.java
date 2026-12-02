package com.medimg.workers.api;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medimg.shared.security.AccessPolicy;
import com.medimg.shared.web.ApiException;
import com.medimg.workers.application.WorkerQueue;
import com.medimg.workers.application.WorkerSettingsDtos.QueueSettingsDto;
import com.medimg.workers.application.WorkerSettingsDtos.UpdateQueueSettings;
import com.medimg.workers.application.WorkerSettingsDtos.WorkerSettingsDto;
import com.medimg.workers.application.WorkerSettingsService;

import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;

/** Pause and resume of the AI and ingest queues; admins only. */
@RestController
@RequestMapping("/api/v1/admin/workers/settings")
@Tag(name = "Administration – workers")
@PreAuthorize(AccessPolicy.ADMIN)
class WorkerSettingsController {

    private final WorkerSettingsService service;

    WorkerSettingsController(WorkerSettingsService service) {
        this.service = service;
    }

    @GetMapping
    WorkerSettingsDto settings() {
        return service.settings();
    }

    /** The full new setting of one queue ({@code ai} or {@code ingest}); 409 when {@code version} is stale. */
    @PutMapping("/{queue}")
    QueueSettingsDto update(@PathVariable String queue, @Valid @RequestBody UpdateQueueSettings body) {
        return service.update(parse(queue), body);
    }

    private static WorkerQueue parse(String queue) {
        return switch (queue) {
            case "ai" -> WorkerQueue.AI;
            case "ingest" -> WorkerQueue.INGEST;
            default -> throw ApiException.notFound("Worker queue", queue);
        };
    }
}
