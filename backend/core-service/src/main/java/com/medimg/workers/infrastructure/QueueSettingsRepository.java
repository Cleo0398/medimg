package com.medimg.workers.infrastructure;

import org.springframework.data.jpa.repository.JpaRepository;

import com.medimg.workers.domain.QueueSettings;

public interface QueueSettingsRepository extends JpaRepository<QueueSettings, String> {
}
