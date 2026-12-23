"""Assertions for refused uploads: the reason and its numbers, besides the sentence."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

import pytest

from worker.errors import RejectedUpload, UploadReason


@contextmanager
def rejected(reason: UploadReason, match: str | None = None, **numbers: int) -> Iterator:
    """`with rejected(UploadReason.TOO_FEW_SLICES, slices=19, minSlices=20): ...` expects the
    refusal with exactly these numbers."""
    with pytest.raises(RejectedUpload, match=match) as info:
        yield info
    assert info.value.reason is reason
    assert info.value.numbers == numbers
