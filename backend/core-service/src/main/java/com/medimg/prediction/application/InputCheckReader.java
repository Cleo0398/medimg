package com.medimg.prediction.application;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import com.medimg.prediction.application.PredictionDtos.InputCheckCode;
import com.medimg.prediction.application.PredictionDtos.InputCheckDto;
import com.medimg.prediction.application.PredictionDtos.InputCheckReasonDto;
import com.medimg.prediction.application.PredictionDtos.InputCheckStatus;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Reads the worker's {@code inputCheck} out of a stored result summary. Never throws: a missing key is normal (old runs,
 * other models); an unknown status or broken JSON gives nothing and one warning with the job id; an unknown reason code is skipped
 * (with a warning) and the status and known reasons are kept.
 */
@Component
class InputCheckReader {

    private static final Logger log = LoggerFactory.getLogger(InputCheckReader.class);
    private static final String KEY = "inputCheck";
    private static final Set<String> KNOWN_CODES = Arrays.stream(InputCheckCode.values()).map(Enum::name)
            .collect(Collectors.toUnmodifiableSet());

    private final ObjectMapper json;

    InputCheckReader(ObjectMapper json) {
        this.json = json;
    }

    Optional<InputCheckDto> read(UUID jobId, String summaryJson) {
        if (summaryJson == null || summaryJson.isBlank()) {
            return Optional.empty();
        }
        try {
            JsonNode node = json.readTree(summaryJson).get(KEY);
            if (node == null || node.isNull()) {
                return Optional.empty();
            }
            InputCheckStatus status = InputCheckStatus.valueOf(node.get("status").asString());
            List<InputCheckReasonDto> reasons = new ArrayList<>();
            JsonNode listed = node.get("reasons");
            if (listed != null && listed.isArray()) {
                for (JsonNode r : listed) {
                    String code = r.get("code").asString();
                    if (!KNOWN_CODES.contains(code)) {
                        log.warn("Skipping unknown input check reason {} in the result of job {}", code, jobId);
                        continue;
                    }
                    reasons.add(new InputCheckReasonDto(InputCheckCode.valueOf(code),
                            integer(r.get("width")), integer(r.get("height"))));
                }
            }
            JsonNode version = node.get("version");
            return Optional.of(new InputCheckDto(status, List.copyOf(reasons),
                    version == null || version.isNull() ? null : version.asString()));
        } catch (RuntimeException e) {
            log.warn("Unreadable input check in the result of job {}: {}", jobId, e.getClass().getSimpleName());
            return Optional.empty();
        }
    }

    private static Integer integer(JsonNode n) {
        return n == null || !n.isNumber() ? null : n.asInt();
    }
}
