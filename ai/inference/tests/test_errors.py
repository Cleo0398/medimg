from __future__ import annotations

import json

import numpy as np
import pytest
import redis
from botocore.exceptions import ClientError, EndpointConnectionError, ReadTimeoutError

from worker.errors import (
    REASON_NUMBERS,
    BadInputError,
    InvalidJobError,
    RejectedUpload,
    UnknownModelError,
    UploadReason,
    classify,
)


def client_error(code: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": code}}, "GetObject")


@pytest.mark.parametrize(
    ("exc", "retryable"),
    [
        (InvalidJobError("bad params"), False),
        (UnknownModelError("nope"), False),
        (BadInputError("cannot decode"), False),
        (client_error("NoSuchKey"), False),
        (client_error("NoSuchBucket"), False),
        (client_error("InternalError"), True),
        (client_error("SlowDown"), True),
        (EndpointConnectionError(endpoint_url="http://s3"), True),
        (ReadTimeoutError(endpoint_url="http://s3"), True),
        (redis.ConnectionError("down"), True),
        (ConnectionResetError("reset"), True),
        (TimeoutError("slow"), True),
        (RuntimeError("unexpected"), True),
    ],
)
def test_classify(exc, retryable):
    message, is_retryable = classify(exc)
    assert is_retryable is retryable
    assert message


def test_the_eleven_reason_codes():
    assert [r.value for r in UploadReason] == [
        "WRONG_CONTENT",
        "UNREADABLE_FILE",
        "ZIP_NOT_ACCEPTED",
        "NO_IMAGES",
        "TOO_FEW_SLICES",
        "SLICES_DIFFER",
        "NOT_AN_XRAY",
        "UNSUPPORTED_SCAN",
        "IMAGE_TOO_LARGE",
        "IMAGE_TOO_SMALL",
        "SCAN_TOO_LARGE",
    ]


def test_the_numbers_each_code_carries():
    assert {r: REASON_NUMBERS[r] for r in UploadReason if REASON_NUMBERS[r]} == {
        UploadReason.TOO_FEW_SLICES: ("slices", "minSlices"),
        UploadReason.IMAGE_TOO_LARGE: ("width", "height", "maxMegapixels"),
        UploadReason.IMAGE_TOO_SMALL: ("width", "height", "minSide"),
    }
    assert set(REASON_NUMBERS) == set(UploadReason)


def test_a_rejected_upload_is_a_bad_input_that_is_never_retried():
    exc = RejectedUpload(
        UploadReason.TOO_FEW_SLICES, "the series has 5 slices", slices=5, minSlices=20
    )
    assert isinstance(exc, BadInputError)
    assert classify(exc) == ("the series has 5 slices", False)
    assert (exc.reason, exc.numbers) == (
        UploadReason.TOO_FEW_SLICES,
        {"slices": 5, "minSlices": 20},
    )


def test_the_reason_is_a_required_argument():
    with pytest.raises(TypeError):
        RejectedUpload("the series has 5 slices")  # type: ignore[call-arg]
    with pytest.raises(TypeError):
        RejectedUpload(message="x")  # type: ignore[call-arg]


@pytest.mark.parametrize(
    ("reason", "numbers"),
    [
        (UploadReason.NO_IMAGES, {"slices": 1}),  # a number the code does not carry
        (UploadReason.TOO_FEW_SLICES, {"slices": 1}),  # a number missing
        (UploadReason.TOO_FEW_SLICES, {"slices": 1.5, "minSlices": 20}),  # not whole
        (UploadReason.TOO_FEW_SLICES, {"slices": True, "minSlices": 20}),
        (UploadReason.TOO_FEW_SLICES, {"slices": "5", "minSlices": 20}),
    ],
)
def test_a_rejected_upload_needs_exactly_its_whole_numbers(reason, numbers):
    with pytest.raises(ValueError, match="numbers"):
        RejectedUpload(reason, "x", **numbers)


def test_a_reason_without_numbers_has_an_empty_dict():
    assert RejectedUpload(UploadReason.NO_IMAGES, "x").numbers == {}


def test_a_numpy_integer_is_a_whole_number_and_is_stored_as_an_int():
    exc = RejectedUpload(
        UploadReason.TOO_FEW_SLICES, "x", slices=np.int64(5), minSlices=np.int32(20)
    )
    assert exc.numbers == {"slices": 5, "minSlices": 20}
    assert all(type(v) is int for v in exc.numbers.values())
    assert json.dumps(exc.numbers) == '{"slices": 5, "minSlices": 20}'


def test_a_bool_is_not_a_number():
    with pytest.raises(ValueError, match="numbers"):
        RejectedUpload(UploadReason.TOO_FEW_SLICES, "x", slices=True, minSlices=20)
    with pytest.raises(ValueError, match="numbers"):
        RejectedUpload(UploadReason.TOO_FEW_SLICES, "x", slices=5, minSlices=np.bool_(True))
