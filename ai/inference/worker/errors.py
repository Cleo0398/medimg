"""Error taxonomy: decides whether a failed job is worth retrying (contract field `retryable`)."""

from __future__ import annotations

import operator
from enum import StrEnum

import numpy as np
from botocore.exceptions import BotoCoreError, ClientError
from redis.exceptions import RedisError


class JobError(Exception):
    """An error with an explicit retry decision."""

    retryable: bool = True

    def __init__(self, message: str, *, retryable: bool | None = None) -> None:
        super().__init__(message)
        if retryable is not None:
            self.retryable = retryable


class InvalidJobError(JobError):
    """Malformed job message or params (missing fields, bad JSON, out-of-range values)."""

    retryable = False


class UnknownModelError(JobError):
    """No pipeline registered for the requested modelCode."""

    retryable = False


class BadInputError(JobError):
    """The input object exists but cannot be used (undecodable image, wrong size, ...)."""

    retryable = False


class UploadReason(StrEnum):
    """Why an uploaded file was refused, in words the page can turn into advice. The names are
    part of the contract with core (`reason` of an imaging result)."""

    WRONG_CONTENT = "WRONG_CONTENT"
    UNREADABLE_FILE = "UNREADABLE_FILE"
    ZIP_NOT_ACCEPTED = "ZIP_NOT_ACCEPTED"
    NO_IMAGES = "NO_IMAGES"
    TOO_FEW_SLICES = "TOO_FEW_SLICES"
    SLICES_DIFFER = "SLICES_DIFFER"
    NOT_AN_XRAY = "NOT_AN_XRAY"
    UNSUPPORTED_SCAN = "UNSUPPORTED_SCAN"
    IMAGE_TOO_LARGE = "IMAGE_TOO_LARGE"
    IMAGE_TOO_SMALL = "IMAGE_TOO_SMALL"
    SCAN_TOO_LARGE = "SCAN_TOO_LARGE"


# The whole numbers that go with each reason (`reasonNumbers`), in the order they are sent.
REASON_NUMBERS: dict[UploadReason, tuple[str, ...]] = {
    UploadReason.WRONG_CONTENT: (),
    UploadReason.UNREADABLE_FILE: (),
    UploadReason.ZIP_NOT_ACCEPTED: (),
    UploadReason.NO_IMAGES: (),
    UploadReason.TOO_FEW_SLICES: ("slices", "minSlices"),
    UploadReason.SLICES_DIFFER: (),
    UploadReason.NOT_AN_XRAY: (),
    UploadReason.UNSUPPORTED_SCAN: (),
    UploadReason.IMAGE_TOO_LARGE: ("width", "height", "maxMegapixels"),
    UploadReason.IMAGE_TOO_SMALL: ("width", "height", "minSide"),
    UploadReason.SCAN_TOO_LARGE: (),
}


class RejectedUpload(BadInputError):
    """A file the user can fix. Besides the sentence it carries one reason and whole numbers
    only, so nothing from the file (a name, a path, a text) can reach the reason."""

    def __init__(self, reason: UploadReason, message: str, **numbers: int) -> None:
        wanted = ", ".join(REASON_NUMBERS[reason]) or "none"
        if tuple(numbers) != REASON_NUMBERS[reason]:
            raise ValueError(f"{reason.value} takes the whole numbers {wanted}")
        whole: dict[str, int] = {}
        for key, value in numbers.items():
            try:
                if isinstance(value, bool | np.bool_):
                    raise TypeError
                whole[key] = operator.index(value)  # an int, or a NumPy integer
            except TypeError:
                raise ValueError(f"{reason.value} takes the whole numbers {wanted}") from None
        super().__init__(message)
        self.reason = reason
        self.numbers = whole


class JobCancelled(Exception):
    """Raised when `ai:job:{jobId}:{attempt}:cancelled` is seen between pipeline steps."""


_NOT_FOUND_CODES = {"404", "NoSuchKey", "NoSuchBucket", "NotFound"}


def classify(exc: BaseException) -> tuple[str, bool]:
    """Return `(error message, retryable)` for any exception raised while processing a job."""
    if isinstance(exc, JobError):
        return str(exc), exc.retryable
    if isinstance(exc, ClientError):
        code = str(exc.response.get("Error", {}).get("Code", ""))
        message = f"storage error: {code or exc}"
        # A missing input object will not appear by retrying; everything else (5xx, throttling,
        # auth hiccups on a restarting SeaweedFS) is treated as transient.
        return message, code not in _NOT_FOUND_CODES
    if isinstance(exc, BotoCoreError):  # endpoint unreachable, read timeout, ...
        return f"storage error: {exc}", True
    if isinstance(exc, RedisError):
        return f"redis error: {exc}", True
    if isinstance(exc, OSError):  # includes ConnectionError and TimeoutError
        return f"network error: {exc}", True
    if isinstance(exc, MemoryError):
        return "out of memory", True
    # Unknown failure (bug, torch runtime error): let core retry; it caps attempts at 3.
    return f"internal error: {type(exc).__name__}: {exc}", True
