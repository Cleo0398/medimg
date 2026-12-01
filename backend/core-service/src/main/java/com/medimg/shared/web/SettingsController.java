package com.medimg.shared.web;

import java.time.ZoneId;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medimg.shared.security.AccessPolicy;

import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Settings the browser needs to agree with the server. {@code zone} is the time zone in which the server counts days
 * (dashboard, audit log), so that the browser takes "today" in the same zone, whatever the zone of its own clock.
 */
@RestController
@RequestMapping("/api/v1/settings")
@Tag(name = "Settings")
@PreAuthorize(AccessPolicy.READ)
class SettingsController {

    record SettingsDto(String zone) {
    }

    private final ZoneId zone;

    SettingsController(@Value("${app.zone}") ZoneId zone) {
        this.zone = zone;
    }

    @GetMapping
    SettingsDto settings() {
        return new SettingsDto(zone.getId());
    }
}
