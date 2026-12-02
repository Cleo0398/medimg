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
    static final String SEGMENTATION_TIMEOUT = "SEGMENTATION_TIMEOUT";
    static final String JOB_TIMEOUT = "JOB_TIMEOUT";

    private static final String MEMORY_PREFIX = "Not enough free memory on the AI server to start within ";
    private static final Pattern MEMORY = Pattern.compile("^" + Pattern.quote(MEMORY_PREFIX) + "(\\d{1,4}) min$");

    private static final String SEGMENTATION_PREFIX = "CT segmentation did not finish within ";
    private static final Pattern SEGMENTATION = Pattern.compile("^" + Pattern.quote(SEGMENTATION_PREFIX) + "(\\d{1,4}) min$");

    private static final String JOB_PREFIX = "The job did not finish within ";
    private static final String JOB_SUFFIX = " min and was stopped";
    private static final Pattern JOB = Pattern.compile("^" + Pattern.quote(JOB_PREFIX) + "(\\d{1,4})" + Pattern.quote(JOB_SUFFIX) + "$");

    private JobFailureReason() {
    }

    static String notEnoughMemory(int minutes) {
        return MEMORY_PREFIX + minutes + " min";
    }

    static String segmentationTimeout(int minutes) {
        return SEGMENTATION_PREFIX + minutes + " min";
    }

    static String jobTimeout(int minutes) {
        return JOB_PREFIX + minutes + JOB_SUFFIX;
    }

    static Optional<ErrorReason> parse(String message) {
        if (message == null) {
            return Optional.empty();
        }
        Matcher m = MEMORY.matcher(message);
        if (m.matches()) {
            return Optional.of(new ErrorReason(NOT_ENOUGH_MEMORY, Integer.parseInt(m.group(1))));
        }
        m = SEGMENTATION.matcher(message);
        if (m.matches()) {
            return Optional.of(new ErrorReason(SEGMENTATION_TIMEOUT, Integer.parseInt(m.group(1))));
        }
        m = JOB.matcher(message);
        return m.matches() ? Optional.of(new ErrorReason(JOB_TIMEOUT, Integer.parseInt(m.group(1)))) : Optional.empty();
    }
}
