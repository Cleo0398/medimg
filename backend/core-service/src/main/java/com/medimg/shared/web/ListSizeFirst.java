package com.medimg.shared.web;

import jakarta.validation.GroupSequence;
import jakarta.validation.groups.Default;

/**
 * Checks the size of the lists in a request before anything else, so the elements of an oversized list are never checked.
 * An endpoint names it with {@code @Validated(ListSizeFirst.class)} on its {@code @RequestBody}.
 */
@GroupSequence({ListSizeFirst.ListSize.class, Default.class})
public interface ListSizeFirst {

    /** Group of the {@code @Size} of a list whose elements are checked. */
    interface ListSize {
    }
}
