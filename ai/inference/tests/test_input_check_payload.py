"""The input check outcome in the DONE message and result.json of a `cxr-multilabel` job, and the
one log line per X-ray job (fake pipelines, fakeredis, moto)."""

from __future__ import annotations

import json
import logging

import pytest

from tests.helpers import job_fields, results
from worker.consumer import JobConsumer
from worker.pipelines.base import PipelineOutput
from worker.pipelines.input_check import InputCheck, Stats, decide
from worker.pipelines.registry import PipelineRegistry

STREAM = "ai.jobs.cpu"
GOOD = Stats(p01=0.05, p05=0.10, p95=0.80, p99=0.90)

OK = decide(512, 512, GOOD, 1.1, 1.2)
WARNED = decide(200, 180, GOOD, 6.0, 7.5)  # NOT_CHEST_XRAY and LOW_RESOLUTION
UNAVAILABLE = InputCheck.unavailable(FileNotFoundError("/home/someone/stats.npz"))

CHECK_LOG = "input check"
UNAVAILABLE_LOG = "input check unavailable"


def run_job(redis_client, consumer, put_input, **overrides) -> dict:
    put_input()
    redis_client.xadd(STREAM, job_fields(**overrides))
    assert consumer.poll_once() is True
    return results(redis_client)[-1]


def done_payload(message: dict) -> dict:
    assert message["type"] == "DONE"
    return json.loads(message["payload"])


def stored_result(s3, job_id: str = job_fields()["jobId"]) -> dict:
    key = f"predictions/{job_id}/1/result.json"
    return json.loads(s3.get_object(Bucket="medimg", Key=key)["Body"].read())


@pytest.mark.parametrize(
    ("check", "status"), [(OK, "OK"), (WARNED, "WARNING"), (UNAVAILABLE, "UNAVAILABLE")]
)
def test_every_outcome_is_done_and_carried_in_the_message_and_the_result(
    redis_client, consumer, pipeline, put_input, s3, check, status
):
    pipeline.input_check = check
    message = run_job(redis_client, consumer, put_input)
    payload = done_payload(message)

    assert payload["inputCheck"]["status"] == status
    assert payload["inputCheck"] == check.to_payload()
    assert stored_result(s3)["inputCheck"] == check.to_payload()
    # the findings are those of an unchecked run
    assert [f["label"] for f in payload["findings"]] == [f.label for f in pipeline.findings]
    # criterion 1 and 5: ACKed, DONE, never FAILED
    assert redis_client.xpending(STREAM, "ai-workers")["pending"] == 0
    assert [m["type"] for m in results(redis_client)][-1] == "DONE"


def test_a_warning_carries_codes_numbers_score_and_version(
    redis_client, consumer, pipeline, put_input
):
    pipeline.input_check = WARNED
    check = done_payload(run_job(redis_client, consumer, put_input))["inputCheck"]
    assert check["reasons"] == [
        {"code": "NOT_CHEST_XRAY"},
        {"code": "LOW_RESOLUTION", "width": 200, "height": 180},
    ]
    assert check["score"] == 7.5
    assert check["version"] == "1"
    assert check["signals"]["featDist"] == 6.0
    assert check["signals"]["featDist2"] == 7.5


def test_unavailable_has_no_reasons_no_score_and_the_class_name_only(
    redis_client, consumer, pipeline, put_input
):
    pipeline.input_check = UNAVAILABLE
    raw = run_job(redis_client, consumer, put_input)["payload"]
    check = json.loads(raw)["inputCheck"]
    assert check == {
        "status": "UNAVAILABLE",
        "reasons": [],
        "score": None,
        "version": "1",
        "error": "FileNotFoundError",
    }
    assert "someone" not in raw


def test_a_pipeline_without_a_check_has_no_input_check_key(redis_client, consumer, put_input, s3):
    message = run_job(redis_client, consumer, put_input)
    assert "inputCheck" not in done_payload(message)
    assert "inputCheck" not in stored_result(s3)


class FakeCt:
    """A 3D pipeline (a `FilePipeline`): no input check, whatever the output holds."""

    model_code = "ct-fake"
    model_version = "0.0.1"
    loaded = True

    def warmup(self) -> None:
        pass

    def run_file(self, input_path, params, progress_cb, workdir, threads=None) -> PipelineOutput:
        progress_cb(50)
        return PipelineOutput(model_version=self.model_version, findings=[])


def test_a_ct_job_has_no_input_check_key_and_no_log_line(redis_client, storage, s3, caplog):
    consumer = JobConsumer(
        redis_client, storage, PipelineRegistry([FakeCt()]), "cpu", "test-worker", block_ms=50
    )
    consumer.ensure_group()
    s3.put_object(Bucket="medimg", Key="studies/s1/series/se1/ct.nii.gz", Body=b"volume")
    redis_client.xadd(
        STREAM,
        job_fields(
            modelCode="ct-fake",
            task="SEGMENTATION_3D",
            inputType="VOLUME_3D",
            inputUri="s3://medimg/studies/s1/series/se1/ct.nii.gz",
        ),
    )
    with caplog.at_level(logging.INFO):
        assert consumer.poll_once() is True
    message = results(redis_client)[-1]
    assert "inputCheck" not in done_payload(message)
    assert "inputCheck" not in stored_result(s3)
    assert check_records(caplog) == []


def test_the_threshold_param_changes_nothing_in_the_check(
    redis_client, consumer, pipeline, put_input
):
    pipeline.input_check = WARNED
    low = done_payload(
        run_job(redis_client, consumer, put_input, params=json.dumps({"threshold": 0.1}))
    )
    redis_client.delete("ai.results")
    high = done_payload(
        run_job(
            redis_client,
            consumer,
            put_input,
            jobId="22222222-2222-2222-2222-222222222222",
            outputPrefix="s3://medimg/predictions/22222222-2222-2222-2222-222222222222/1/",
            params=json.dumps({"threshold": 0.9}),
        )
    )
    assert low["inputCheck"] == high["inputCheck"]


# ------------------------------------------------------------------ the log line
def check_records(caplog) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.getMessage().startswith(CHECK_LOG)]


STANDARD = set(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime"}


def extras(record: logging.LogRecord) -> dict:
    return {k: v for k, v in vars(record).items() if k not in STANDARD}


def test_one_info_line_per_job_with_the_outcome_codes_score_and_version(
    redis_client, consumer, pipeline, put_input, caplog
):
    pipeline.input_check = WARNED
    with caplog.at_level(logging.INFO):
        run_job(redis_client, consumer, put_input)
    (record,) = check_records(caplog)
    assert record.levelname == "INFO"
    assert record.getMessage() == CHECK_LOG
    assert extras(record) == {
        "jobId": job_fields()["jobId"],
        "status": "WARNING",
        "reasons": ["NOT_CHEST_XRAY", "LOW_RESOLUTION"],
        "score": 7.5,
        "version": "1",
    }


def test_the_log_line_carries_no_pixels_and_no_patient_or_case_fields(
    redis_client, consumer, pipeline, put_input, caplog
):
    pipeline.input_check = WARNED
    with caplog.at_level(logging.DEBUG):
        run_job(redis_client, consumer, put_input)
    (record,) = check_records(caplog)
    keys = set(extras(record))
    assert keys <= {"jobId", "status", "reasons", "score", "version"}
    text = json.dumps(extras(record))
    for forbidden in ("study", "case", "patient", "series", "image.png", "signals"):
        assert forbidden not in text.lower()
    assert "p01" not in text and "width" not in text


def test_an_ok_run_logs_one_line_too(redis_client, consumer, pipeline, put_input, caplog):
    pipeline.input_check = OK
    with caplog.at_level(logging.INFO):
        run_job(redis_client, consumer, put_input)
    (record,) = check_records(caplog)
    assert extras(record)["status"] == "OK" and extras(record)["reasons"] == []


def test_unavailable_logs_one_warning_naming_the_job(
    redis_client, consumer, pipeline, put_input, caplog
):
    pipeline.input_check = UNAVAILABLE
    with caplog.at_level(logging.INFO):
        run_job(redis_client, consumer, put_input)
    (record,) = check_records(caplog)
    assert record.levelname == "WARNING"
    assert record.getMessage() == UNAVAILABLE_LOG
    assert extras(record) == {
        "jobId": job_fields()["jobId"],
        "status": "UNAVAILABLE",
        "error": "FileNotFoundError",
    }
    assert "someone" not in record.getMessage() + json.dumps(extras(record))


def test_a_pipeline_without_a_check_logs_no_check_line(redis_client, consumer, put_input, caplog):
    with caplog.at_level(logging.INFO):
        run_job(redis_client, consumer, put_input)
    assert check_records(caplog) == []
