package com.medimg.operations.api;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medimg.operations.application.ResourcesDtos.ResourcesDto;
import com.medimg.operations.application.ResourcesService;
import com.medimg.shared.security.AccessPolicy;

import io.swagger.v3.oas.annotations.tags.Tag;

/** The AI and ingest workers (state, current job, CPU and memory against their limits) and the queues; admins only. */
@RestController
@RequestMapping("/api/v1/admin/resources")
@Tag(name = "Administration – resources")
@PreAuthorize(AccessPolicy.ADMIN)
class ResourcesController {

    private final ResourcesService service;

    ResourcesController(ResourcesService service) {
        this.service = service;
    }

    @GetMapping
    ResourcesDto resources() {
        return service.resources();
    }
}
