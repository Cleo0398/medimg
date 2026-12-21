package com.medimg.imaging.domain;

import java.util.List;
import java.util.Optional;

/**
 * Why a file was refused, for the causes a user can fix. Each code names the whole numbers its text needs. The
 * ingest worker sends the same codes.
 */
public enum UploadFailureReason {
    WRONG_CONTENT,
    UNREADABLE_FILE,
    ZIP_NOT_ACCEPTED,
    NO_IMAGES,
    TOO_FEW_SLICES("slices", "minSlices"),
    SLICES_DIFFER,
    NOT_AN_XRAY,
    UNSUPPORTED_SCAN,
    IMAGE_TOO_LARGE("width", "height", "maxMegapixels"),
    IMAGE_TOO_SMALL("width", "height", "minSide"),
    SCAN_TOO_LARGE;

    private final List<String> numbers;

    UploadFailureReason(String... numbers) {
        this.numbers = List.of(numbers);
    }

    /** The names of the numbers this reason carries, in the order they are stored. */
    public List<String> numbers() {
        return numbers;
    }

    /** The reason of a stored or received code; empty for a code this version does not know. */
    public static Optional<UploadFailureReason> of(String code) {
        for (UploadFailureReason reason : values()) {
            if (reason.name().equals(code)) {
                return Optional.of(reason);
            }
        }
        return Optional.empty();
    }
}
