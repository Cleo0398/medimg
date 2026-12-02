from __future__ import annotations

import pytest
from pydantic import ValidationError

from worker.config import Settings


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for key in ("SEG_TIMEOUT_SECONDS", "SEG_RUNNING_LONG_SECONDS"):
        monkeypatch.delenv(key, raising=False)


def test_deadline_defaults():
    s = Settings()
    assert s.seg_timeout_seconds == 600
    assert s.seg_running_long_seconds == 300


def test_deadline_overrides(monkeypatch):
    monkeypatch.setenv("SEG_TIMEOUT_SECONDS", "900")
    monkeypatch.setenv("SEG_RUNNING_LONG_SECONDS", "120")
    s = Settings()
    assert (s.seg_timeout_seconds, s.seg_running_long_seconds) == (900, 120)


@pytest.mark.parametrize("value", ["59", "1081"])
def test_deadline_outside_range_is_rejected(monkeypatch, value):
    monkeypatch.setenv("SEG_TIMEOUT_SECONDS", value)
    with pytest.raises(ValidationError):
        Settings()


def test_running_long_must_stay_below_the_deadline(monkeypatch):
    monkeypatch.setenv("SEG_TIMEOUT_SECONDS", "100")
    monkeypatch.setenv("SEG_RUNNING_LONG_SECONDS", "100")
    with pytest.raises(ValidationError):
        Settings()


def test_running_long_lower_bound(monkeypatch):
    monkeypatch.setenv("SEG_RUNNING_LONG_SECONDS", "29")
    with pytest.raises(ValidationError):
        Settings()
