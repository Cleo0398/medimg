"""AI jobs: `ai.jobs.{kind}` (group `ai-workers`) -> pipeline -> `ai.results`.

Stream mechanics (ordering, PEL replay, XADD before XACK) live in `worker.stream_consumer`; this
module fetches the input, runs the pipeline and uploads its artifacts. Cancelled jobs
(`ai:job:{jobId}:{attempt}:cancelled`, per attempt) are ACKed without a result. A 3D job may
be held before it starts, while the machine has too little free memory (see
`worker.stream_consumer`).
"""

from __future__ import annotations

import logging
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import redis

from worker import messages
from worker.control import Control, ControlReader
from worker.errors import UnknownModelError
from worker.memory import MachineMemory
from worker.messages import CONSUMER_GROUP, JobMessage
from worker.pipelines.base import FilePipeline, Finding, PipelineOutput, ProgressCallback
from worker.pipelines.input_check import UNAVAILABLE, InputCheck
from worker.pipelines.registry import PipelineRegistry
from worker.storage import ObjectStorage
from worker.stream_consumer import (
    BLOCK_MS,
    PAUSE_RECHECK_SECONDS,
    StreamConsumer,
    reported_attempt,
)
from worker.threads import JobThreads, ThreadPolicy, set_torch_threads

log = logging.getLogger(__name__)

__all__ = ["BLOCK_MS", "AiJobWorkload", "JobConsumer", "reported_attempt", "sanitize_label"]

PROGRESS_LOADED = 10
PROGRESS_UPLOAD = 95

HEATMAP_CONTENT_TYPE = "image/png"
RESULT_CONTENT_TYPE = "application/json"
SEGMENTATION_CONTENT_TYPE = "application/gzip"
MESH_CONTENT_TYPE = "model/gltf-binary"


def sanitize_label(label: str) -> str:
    """Object-key-safe label: spaces -> '_', path separators dropped."""
    return label.strip().replace(" ", "_").replace("/", "_").replace("\\", "_")


def _input_name(uri: str) -> str:
    """Local file name for a downloaded input; keeps the extension (nibabel relies on it)."""
    name = uri.rsplit("/", 1)[-1]
    return sanitize_label(name) or "input"


class AiJobWorkload:
    group = CONSUMER_GROUP
    results = messages.AI_RESULTS

    def __init__(
        self,
        client: redis.Redis,
        storage: ObjectStorage,
        registry: PipelineRegistry,
        kind: str,
        threads: ThreadPolicy | None = None,
        set_threads: Callable[[int], None] = set_torch_threads,
    ) -> None:
        self.threads = threads or ThreadPolicy(None)
        self.set_threads = set_threads
        self.running_threads: int | None = None
        """Thread count of the job being executed, None between jobs (for the heartbeat)."""
        self.client = client
        self.storage = storage
        self.registry = registry
        self.jobs_stream = messages.jobs_stream(kind)

    def parse(self, fields: dict[str, str]) -> JobMessage:
        return JobMessage.parse(fields)

    def is_cancelled(self, job: JobMessage) -> bool:
        return bool(self.client.exists(messages.cancelled_key(job.job_id, job.attempt)))

    def needs_free_memory(self, job: JobMessage) -> bool:
        """3D (file) pipelines are the heavy ones; an unknown model fails at once, not held."""
        try:
            return isinstance(self.registry.get(job.model_code), FilePipeline)
        except UnknownModelError:
            return False

    def describe(self, job: JobMessage) -> dict[str, Any]:
        return {"modelCode": job.model_code}

    def summarize(self, payload: dict[str, Any]) -> dict[str, Any]:
        artifacts = payload["artifacts"]
        return {
            "inferenceMs": payload["inferenceMs"],
            "findings": len(payload["findings"]),
            "heatmaps": len(artifacts["heatmaps"]),
            "meshes": len(artifacts.get("meshes", [])),
        }

    def execute(
        self, job: JobMessage, progress: ProgressCallback, control: Control
    ) -> dict[str, Any]:
        pipeline = self.registry.get(job.model_code)
        is_file = isinstance(pipeline, FilePipeline)
        chosen = (
            self.threads.for_ct(control.threads)
            if is_file
            else self.threads.for_xray(control.threads)
        )
        _log_threads(chosen)
        # torch's thread count is process-wide: set it before every job, so clearing the admin
        # value brings the default back and a CT job does not leave its count to the next one.
        self.set_threads(chosen.count)
        self.running_threads = chosen.count
        try:
            return self._run_pipeline(job, pipeline, progress, chosen.count)
        finally:
            self.running_threads = None

    def _run_pipeline(
        self, job: JobMessage, pipeline: Any, progress: ProgressCallback, threads: int
    ) -> dict[str, Any]:
        if isinstance(pipeline, FilePipeline):
            with tempfile.TemporaryDirectory(prefix="job-") as tmp:
                workdir = Path(tmp)
                input_path = workdir / _input_name(job.input_uri)
                self.storage.download_file(job.input_uri, input_path)
                progress(PROGRESS_LOADED)
                t0 = time.perf_counter()
                output = pipeline.run_file(
                    input_path, job.params, progress, workdir, threads=threads
                )
                inference_ms = round((time.perf_counter() - t0) * 1000)
                progress(PROGRESS_UPLOAD)
                return self.upload_artifacts(job, output, inference_ms)

        image_bytes = self.storage.get_bytes(job.input_uri)
        progress(PROGRESS_LOADED)
        t0 = time.perf_counter()
        output = pipeline.run(image_bytes, job.params, progress)
        inference_ms = round((time.perf_counter() - t0) * 1000)
        _log_input_check(job, output.input_check)
        progress(PROGRESS_UPLOAD)
        return self.upload_artifacts(job, output, inference_ms)

    def upload_artifacts(
        self, job: JobMessage, output: PipelineOutput, inference_ms: int
    ) -> dict[str, Any]:
        heatmap_uris: dict[str, str] = {}
        for label, png in output.heatmaps.items():
            uri = job.artifact_uri(f"heatmap-{sanitize_label(label)}.png")
            heatmap_uris[label] = self.storage.put_bytes(uri, png, HEATMAP_CONTENT_TYPE)

        artifacts: dict[str, Any] = {"heatmaps": heatmap_uris}
        if output.segmentation is not None:
            artifacts["segmentation"] = self.storage.put_file(
                job.artifact_uri("segmentation.nii.gz"),
                output.segmentation,
                SEGMENTATION_CONTENT_TYPE,
            )
            artifacts["meshes"] = [
                {
                    "label": mesh.label,
                    "color": mesh.color,
                    "uri": self.storage.put_file(
                        job.artifact_uri(f"meshes/{sanitize_label(mesh.label)}.glb"),
                        mesh.path,
                        MESH_CONTENT_TYPE,
                    ),
                    "triangles": mesh.triangles,
                    "volumeMl": mesh.volume_ml,
                    "centroid": list(mesh.centroid),
                }
                for mesh in output.meshes
            ]

        payload: dict[str, Any] = {
            "modelVersion": output.model_version,
            "inferenceMs": inference_ms,
            "findings": [_finding(f) for f in output.findings],
            "artifacts": artifacts,
        }
        if output.input_check is not None:
            payload["inputCheck"] = output.input_check.to_payload()
        self.storage.put_bytes(
            job.artifact_uri("result.json"),
            messages.dump_json(payload).encode("utf-8"),
            RESULT_CONTENT_TYPE,
        )
        return payload


def _log_input_check(job: JobMessage, check: InputCheck | None) -> None:
    """One line per X-ray job: the outcome, its reason codes and score. Never pixels, never a
    patient, case or study field: only the job id."""
    if check is None:
        return
    if check.status == UNAVAILABLE:
        log.warning(
            "input check unavailable",
            extra={"jobId": job.job_id, "status": check.status, "error": check.error},
        )
        return
    log.info(
        "input check",
        extra={
            "jobId": job.job_id,
            "status": check.status,
            "reasons": [r.code for r in check.reasons],
            "score": None if check.score is None else round(check.score, 4),
            "version": check.version,
        },
    )


def _log_threads(chosen: JobThreads) -> None:
    log.info(
        "job threads capped to the container's cores" if chosen.capped else "job threads",
        extra={
            "threads": chosen.count,
            "source": chosen.source,
            "requested": chosen.requested,
            "cores": chosen.cores,
        },
    )


def _finding(f: Finding) -> dict[str, Any]:
    out: dict[str, Any] = {
        "label": f.label,
        "confidence": None
        if f.confidence is None
        else round(min(1.0, max(0.0, float(f.confidence))), 4),
    }
    if f.volume_ml is not None:
        out["volumeMl"] = f.volume_ml
    out["bbox"] = f.bbox
    return out


class JobConsumer(StreamConsumer[JobMessage]):
    """The AI worker's consumer: `StreamConsumer` bound to `AiJobWorkload`."""

    def __init__(
        self,
        client: redis.Redis,
        storage: ObjectStorage,
        registry: PipelineRegistry,
        kind: str,
        worker_id: str,
        block_ms: int = BLOCK_MS,
        control: ControlReader | None = None,
        pause_recheck: float = PAUSE_RECHECK_SECONDS,
        memory: MachineMemory | None = None,
        threads: ThreadPolicy | None = None,
        set_threads: Callable[[int], None] = set_torch_threads,
    ) -> None:
        self.ai_workload = AiJobWorkload(client, storage, registry, kind, threads, set_threads)
        super().__init__(
            client, self.ai_workload, worker_id, block_ms, control, pause_recheck, memory
        )
        self.kind = kind

    @property
    def storage(self) -> ObjectStorage:
        return self.ai_workload.storage

    @property
    def registry(self) -> PipelineRegistry:
        return self.ai_workload.registry
