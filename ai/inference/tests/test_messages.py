from __future__ import annotations

import json

import pytest

from tests.helpers import job_fields
from worker import messages
from worker.errors import InvalidJobError
from worker.messages import JobMessage


def test_parse_full_job_message():
    job = JobMessage.parse(job_fields(params='{"threshold":0.3}'))
    assert job.job_id == "11111111-1111-1111-1111-111111111111"
    assert job.attempt == 1
    assert job.model_code == "cxr-multilabel"
    assert job.model_version == "0.1.0-xrv"
    assert job.task == "CLASSIFICATION_2D"
    assert job.input_type == "IMAGE_2D"
    assert job.input_uri.startswith("s3://medimg/studies/")
    assert job.params == {"threshold": 0.3}


@pytest.mark.parametrize("raw", [None, "", "null", "{}"])
def test_missing_or_empty_params_default_to_empty_dict(raw):
    fields = job_fields()
    if raw is None:
        del fields["params"]
    else:
        fields["params"] = raw
    assert JobMessage.parse(fields).params == {}


@pytest.mark.parametrize("missing", ["jobId", "attempt", "modelCode", "inputUri", "outputPrefix"])
def test_missing_required_field_is_invalid(missing):
    fields = job_fields()
    del fields[missing]
    with pytest.raises(InvalidJobError) as err:
        JobMessage.parse(fields)
    assert missing in str(err.value)
    assert err.value.retryable is False


@pytest.mark.parametrize(
    "override",
    [
        {"attempt": "one"},
        {"attempt": "0"},
        {"params": "{not json"},
        {"params": "[1,2]"},
        {"inputUri": "http://x/y.png"},
        {"outputPrefix": "/tmp/out/"},
    ],
)
def test_bad_values_are_invalid(override):
    with pytest.raises(InvalidJobError):
        JobMessage.parse(job_fields(**override))


def test_artifact_uri_handles_missing_trailing_slash():
    job = JobMessage.parse(job_fields(outputPrefix="s3://medimg/predictions/j/2"))
    assert job.artifact_uri("result.json") == "s3://medimg/predictions/j/2/result.json"
    job = JobMessage.parse(job_fields(outputPrefix="s3://medimg/predictions/j/2/"))
    assert job.artifact_uri("result.json") == "s3://medimg/predictions/j/2/result.json"


def test_result_messages_are_flat_string_maps():
    for msg in (
        messages.started("j", 1, "w"),
        messages.progress("j", 1, "w", 40),
        messages.done("j", 1, "w", {"a": 1}),
        messages.failed("j", 1, "w", "boom", retryable=True),
    ):
        assert all(isinstance(k, str) and isinstance(v, str) for k, v in msg.items())
        assert msg["jobId"] == "j"
        assert msg["attempt"] == "1"
        assert msg["workerId"] == "w"


def test_started_progress_done_shapes():
    assert messages.started("j", 2, "w") == {
        "jobId": "j",
        "attempt": "2",
        "workerId": "w",
        "type": "STARTED",
        "progress": "0",
    }
    assert messages.progress("j", 2, "w", 140)["progress"] == "100"
    assert messages.progress("j", 2, "w", 40)["type"] == "PROGRESS"
    done = messages.done("j", 2, "w", {"modelVersion": "v", "findings": []})
    assert done["type"] == "DONE"
    assert done["progress"] == "100"
    assert json.loads(done["payload"]) == {"modelVersion": "v", "findings": []}
    assert " " not in done["payload"]  # compact JSON
    assert "error" not in done and "retryable" not in done


@pytest.mark.parametrize(("retryable", "expected"), [(True, "true"), (False, "false")])
def test_failed_shape(retryable, expected):
    msg = messages.failed("j", 1, "w", "bad image", retryable=retryable, pct=10)
    assert msg["type"] == "FAILED"
    assert msg["error"] == "bad image"
    assert msg["retryable"] == expected
    assert msg["progress"] == "10"
    assert "payload" not in msg


def test_key_and_stream_names():
    assert messages.jobs_stream("cpu") == "ai.jobs.cpu"
    assert messages.jobs_stream("gpu") == "ai.jobs.gpu"
    assert messages.RESULTS_STREAM == "ai.results"
    assert messages.CONSUMER_GROUP == "ai-workers"
    assert messages.heartbeat_key("cpu", "w1") == "ai:worker:cpu:w1"
    assert messages.cancelled_key("j1", 2) == "ai:job:j1:2:cancelled"
    assert messages.held_key("j1", 2) == "ai:job:j1:2:held"


def test_imaging_results_use_upload_id():
    started = messages.IMAGING_RESULTS.started("u1", 2, "w")
    assert started == {
        "uploadId": "u1",
        "attempt": "2",
        "workerId": "w",
        "type": "STARTED",
        "progress": "0",
    }
    failed = messages.IMAGING_RESULTS.failed("u1", 2, "w", "bad zip", retryable=False, pct=10)
    assert (failed["uploadId"], failed["retryable"], failed["progress"]) == ("u1", "false", "10")
    assert messages.IMAGING_RESULTS.stream == "imaging.results"
    assert messages.IMAGING_JOBS_STREAM == "imaging.jobs"
    assert messages.INGEST_CONSUMER_GROUP == "ingest-workers"


@pytest.mark.parametrize(
    "missing", ["uploadId", "attempt", "inputType", "inputUri", "outputPrefix"]
)
def test_ingest_job_requires_fields(missing):
    fields = {
        "uploadId": "u",
        "attempt": "1",
        "inputType": "NIFTI",
        "inputUri": "s3://b/k",
        "outputPrefix": "s3://b/p/",
    }
    del fields[missing]
    with pytest.raises(InvalidJobError, match=missing):
        messages.IngestJob.parse(fields)


def test_control_keys():
    assert messages.control_key("ai") == "control:ai"
    assert messages.control_key("ingest") == "control:ingest"


def test_failed_with_a_reason_adds_the_code_and_compact_numbers():
    msg = messages.IMAGING_RESULTS.failed(
        "u1",
        1,
        "w",
        "the series has 5 slices; a 3D volume needs at least 20",
        retryable=False,
        pct=10,
        reason="TOO_FEW_SLICES",
        reason_numbers={"slices": 5, "minSlices": 20},
    )
    assert msg["reason"] == "TOO_FEW_SLICES"
    assert msg["reasonNumbers"] == '{"slices":5,"minSlices":20}'
    assert msg["error"] == "the series has 5 slices; a 3D volume needs at least 20"
    assert all(isinstance(v, str) for v in msg.values())


def test_failed_with_a_reason_without_numbers_leaves_the_numbers_out():
    msg = messages.IMAGING_RESULTS.failed(
        "u1", 1, "w", "x", retryable=False, reason="NO_IMAGES", reason_numbers={}
    )
    assert msg["reason"] == "NO_IMAGES"
    assert "reasonNumbers" not in msg


def test_failed_without_a_reason_is_what_it_was():
    msg = messages.failed("j", 1, "w", "bad image", retryable=False, pct=10)
    assert msg == {
        "jobId": "j",
        "attempt": "1",
        "workerId": "w",
        "type": "FAILED",
        "progress": "10",
        "error": "bad image",
        "retryable": "false",
    }
    assert messages.IMAGING_RESULTS.failed("u", 1, "w", "x", retryable=True).keys() == {
        "uploadId",
        "attempt",
        "workerId",
        "type",
        "progress",
        "error",
        "retryable",
    }


def test_numbers_without_a_reason_are_not_sent():
    msg = messages.failed("j", 1, "w", "x", retryable=False, reason_numbers={"slices": 5})
    assert "reason" not in msg and "reasonNumbers" not in msg
