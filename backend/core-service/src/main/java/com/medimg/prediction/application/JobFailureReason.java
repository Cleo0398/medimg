package com.medimg.prediction.application;

import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.medimg.prediction.application.PredictionDtos.ErrorReason;

/**
 * Failures the UI shows in the user's language. The English message is what is stored; {@link #parse} recognises it
 * again so the DTO can carry a code and the numbers the client needs.
 */
final class JobFailureReason {

    static final String NOT_ENOUGH_MEMORY = "NOT_ENOUGH_MEMORY";

    private static final String MEMORY_PREFIX = "Not enough free memory on the AI server to start within ";
    private static final Pattern MEMORY = Pattern.compile("^" + Pattern.quote(MEMORY_PREFIX) + "(\\d+) min$");

    private JobFailureReason() {
    }

    static String notEnoughMemory(int minutes) {
        return MEMORY_PREFIX + minutes + " min";
    }

    static Optional<ErrorReason> parse(String message) {
        if (message == null) {
            return Optional.empty();
        }
        Matcher m = MEMORY.matcher(message);
        return m.matches() ? Optional.of(new ErrorReason(NOT_ENOUGH_MEMORY, Integer.parseInt(m.group(1)))) : Optional.empty();
    }
}
