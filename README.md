# MedImg – AI Medical Imaging & 3D Visualization Platform

[![CI](https://github.com/MinhChien3980/medimg/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/MinhChien3980/medimg/actions/workflows/ci.yml?query=branch%3Adev) [![CodeQL](https://github.com/MinhChien3980/medimg/actions/workflows/codeql.yml/badge.svg?branch=dev)](https://github.com/MinhChien3980/medimg/actions/workflows/codeql.yml?query=branch%3Adev)

Web platform where clinicians upload chest X-rays (PNG, JPEG or DICOM) and CT scans (NIfTI or a DICOM series), run AI
analysis and review the results: Grad-CAM heatmaps for X-rays, and for CT a three-plane MPR viewer with organ
segmentation and rotatable 3D organ models. Doctors review the AI findings, annotate and measure, and sign a PDF
report. Ready-made sample cases let anyone try it without data of their own.
**Research demo – not for diagnostic use.**

## Screenshots

![Dark chest X-ray viewer with AI findings, score bars and a heatmap over the mass NIH marked on this image](.github/assets/01-xray-viewer.png)

Chest X-ray viewer: AI findings with their scores, and a Grad-CAM heatmap whose peak falls inside the box NIH marked around a mass on this image (ChestX-ray14 00018101_012).

![CT scan in axial, coronal and sagittal planes with coloured organ outlines](.github/assets/02-ct-mpr.png)

CT in three planes with the AI organ segmentation overlaid and organ volumes in the side panel.

![Animated 3D view of CT organ meshes turning, then a click on an organ that jumps to the MPR view](.github/assets/03-ct-3d.gif)

3D organ model: turn it, click an organ, and the MPR jumps to it.

![Signed report with the accepted AI finding and a Download PDF button](.github/assets/04-review-report.png)

Review and report: accepted findings fill the draft; signing makes the PDF.

![Sample case gallery with six public cases: two CT scans and four chest X-rays](.github/assets/05-samples.png)

Sample gallery: ready-made public cases to open without uploading anything.

Images: NIH Clinical Center (ChestX-ray14) and the TotalSegmentator dataset (CC BY 4.0, Wasserthal et al., 2023), shown with MedImg's own AI results and renderings.

## Languages

The interface is available in Tiếng Việt (the default), English, 日本語 and 한국어, chosen from a list in the header and on the sign-in page. Reports are written in Vietnamese or English.

The Japanese and Korean translations have not been reviewed by a native speaker. Corrections are welcome.

## Status

| Slice | Scope | State |
| --- | --- | --- |
| 1 | Login (JWT) → cases → X-ray upload → AI job over Redis Streams → TorchXRayVision findings + Grad-CAM heatmaps, live progress (SSE) | ✅ done |
| 2a | CT upload (NIfTI, DICOM series ZIP) → ingest to a normalised volume → MPR viewer (Cornerstone3D) → TotalSegmentator organ segmentation on CPU → labelmap overlay + 3D organ meshes (three.js) with volumes | ✅ done |
| 2b | DICOM X-ray input, ZIPs of PNG/JPEG slices, multipart upload for files over 64 MB, sample-case gallery | ✅ done |
| 3 | Finding review (accept / edit / reject, manual findings), annotations and measurements on X-ray and CT, signed PDF reports with key images and amendments | ✅ done |
| 4a | Dashboard for every role, user administration (lock, password reset, forced change), model enable/disable, audit log search and CSV export | ✅ done |
| 4b | End-to-end tests on the whole Docker stack in CI, nothing mocked | ✅ done |
| 5 | Cloud deploy | planned |

## Architecture

```text
Browser ── web: Nginx (Docker) / Vite dev server ──┬─ /api/**    → core-service   Spring Boot 4, Java 21, modular monolith
                                                   └─ /medimg/** → SeaweedFS (S3)  presigned URLs, same origin
core-service ── PostgreSQL 17 · Redis 7 (Streams) · S3
ai-worker     (Python 3.12, PyTorch CPU/GPU)  ◄── ai.jobs.* / ai.results ──────────► core-service
ingest-worker (same image, WORKER_ROLE=ingest) ◄── imaging.jobs / imaging.results ──► core-service
```

- **core-service** (`backend/core-service`): modules `identity`, `patient`, `imaging`, `prediction`, `annotation`, `report`, `sample`, `audit` with
  ports & adapters; module boundaries enforced by ArchUnit. RS256 JWT with rotating refresh tokens, RFC 7807 errors,
  Flyway, append-only monthly-partitioned audit log (the app's DB role cannot update or delete it).
- **AI job pipeline**: attempt-aware state machine (QUEUED → RUNNING → DONE/FAILED), dispatch through a
  transactional outbox (no lost jobs between PostgreSQL and Redis), retries with backoff, watchdog for silent workers,
  GPU/CPU routing by worker heartbeat, idempotent job creation.
- **Ingest**: PNG/JPEG X-rays are re-encoded in core-service; everything else is checked by magic bytes and handed to
  the ingest-worker. A DICOM X-ray becomes an 8-bit PNG after the modality LUT, VOI LUT/window and MONOCHROME1
  inversion (JPEG, JPEG-LS and JPEG 2000 decoded by GDCM). A ZIP is inspected: a DICOM series or a stack of PNG/JPEG
  slices (natural file order, first file = most inferior slice, optional slice spacing) becomes one canonical
  `volume.nii.gz` (RAS, true spacing, no DICOM tags) that the viewer and the AI both read. ZIP handling guards against
  zip slip, nested archives and decompression bombs.
- **Uploads**: the browser uploads straight to object storage through presigned URLs; files over 64 MB go as a
  multipart upload in 32 MB parts (three in parallel, each retried), so they pass proxies with a 100 MB request limit.
  Unfinished multipart uploads are aborted by a sweeper.
- **ai-worker** (`ai/inference`): one image, two roles. `ai` runs TorchXRayVision DenseNet-121 with Grad-CAM for X-rays
  and TotalSegmentator 2.18 (`--fast`, CPU) for CT, merging its classes into 21 structures and building one smoothed,
  decimated GLB mesh per organ in patient LPS millimetres; `ingest` normalises CT uploads. A job past its
  deadline (CT 10 min, X-ray 5 min) fails as retryable and the worker restarts itself, so one hung job cannot
  stop the queue (see [ai/inference](ai/inference/README.md)). For X-rays the AI also warns, and never refuses, when an
  image may not be a chest X-ray or is of poor quality ([input check](ai/inference/README.md#input-check)).
- **frontend** (`frontend`): React 19, TypeScript, Ant Design, TanStack Query. X-rays use a canvas viewer with heatmap
  overlays; CT uses Cornerstone3D (axial/coronal/sagittal MPR, crosshairs, window presets, labelmap overlay) and
  react-three-fiber (organ meshes, per-organ visibility/colour/opacity, clipping box, click an organ to jump the MPR
  to it).
  In Docker an Nginx image serves the built SPA and reverse-proxies `/api/` and `/medimg/`; in development the Vite
  dev server does the same proxying. Both keep the browser's `Host` header, which presigned URLs are signed for.

## Design decisions

| Decision | Why | Where |
| --- | --- | --- |
| Modular monolith with ports & adapters | One deployable for a small team, with module seams kept explicit so a module can be extracted later; ArchUnit fails the build if a module reaches into another's internals | [`ModuleBoundariesTest`](backend/core-service/src/test/java/com/medimg/architecture/ModuleBoundariesTest.java), [`JobQueuePort`](backend/core-service/src/main/java/com/medimg/prediction/application/JobQueuePort.java), [`ObjectStoragePort`](backend/core-service/src/main/java/com/medimg/shared/storage/ObjectStoragePort.java) |
| State machines in the domain model | Job and upload transitions are checked in one place, and every result carries an attempt number, so stale or duplicate worker messages are ignored | [`PredictionJob`](backend/core-service/src/main/java/com/medimg/prediction/domain/PredictionJob.java), [`UploadSession`](backend/core-service/src/main/java/com/medimg/imaging/domain/UploadSession.java) |
| Transactional outbox, shared by two modules | AI jobs and CT ingest jobs are committed together with their queue messages; one relay publishes with `FOR UPDATE SKIP LOCKED`, so a crash or a Redis outage delays work instead of losing it, and several instances can run the relay. ArchUnit enforces that every stream entry goes through it | [`Outbox`](backend/core-service/src/main/java/com/medimg/shared/outbox/Outbox.java), [`OutboxRelay`](backend/core-service/src/main/java/com/medimg/shared/outbox/OutboxRelay.java), [`JobOutbox`](backend/core-service/src/main/java/com/medimg/prediction/application/JobOutbox.java) |
| Competing consumers on Redis Streams | Workers scale horizontally in one consumer group; a message is ACKed only after its result is published. One generic consumer serves both worker roles, and one base class serves both result streams in core | [`stream_consumer.py`](ai/inference/worker/stream_consumer.py), [`StreamConsumer`](backend/core-service/src/main/java/com/medimg/shared/messaging/StreamConsumer.java) |
| Retry, watchdog and dead-letter streams | Retryable failures come back with backoff, silent workers are timed out, and a poison result message ends up in `<stream>.dlq` instead of blocking the consumer | [`JobWatchdog`](backend/core-service/src/main/java/com/medimg/prediction/application/JobWatchdog.java), [`IngestResultHandler`](backend/core-service/src/main/java/com/medimg/imaging/application/IngestResultHandler.java) |
| One normalised volume, one coordinate system | Every CT becomes a canonical NIfTI; the labelmap shares its grid and affine, and meshes and organ centroids are in patient LPS mm, the world space Cornerstone3D uses, so 3D, MPR and overlay always line up. Tests pin this with known cubes under rotated and oblique affines | [`meshing.py`](ai/inference/worker/pipelines/meshing.py), [`geometry.py`](ai/inference/worker/geometry.py) |
| Idempotency key | Retrying `POST /predictions` with the same `Idempotency-Key` returns the original job, also under concurrent requests | [`PredictionService`](backend/core-service/src/main/java/com/medimg/prediction/application/PredictionService.java) |
| Strategy + registry for models | Adding a model means adding one pipeline class; the consumer does not change | [`registry.py`](ai/inference/worker/pipelines/registry.py) |
| Rotating refresh tokens with reuse detection | Each refresh token works once; presenting a used one revokes all of the user's sessions | [`AuthService`](backend/core-service/src/main/java/com/medimg/identity/application/AuthService.java) |
| Account state checked on every request | Locking an account or resetting its password ends its sessions at the next request, not when the 15-minute access token expires; a temporary password blocks every API except the password change | [`AccountAccessInterceptor`](backend/core-service/src/main/java/com/medimg/identity/api/AccountAccessInterceptor.java), [`UserAdminService`](backend/core-service/src/main/java/com/medimg/identity/application/UserAdminService.java) |
| Role-based access in one place | Read, write and admin policies are named once on the server and mirrored by one helper in the UI | [`AccessPolicy`](backend/core-service/src/main/java/com/medimg/shared/security/AccessPolicy.java), [`permissions.ts`](frontend/src/features/auth/permissions.ts) |
| Append-only audit log | Written asynchronously from domain events; the application's database role has no UPDATE or DELETE on it | [`AuditWriter`](backend/core-service/src/main/java/com/medimg/audit/application/AuditWriter.java), [`V3__audit.sql`](backend/core-service/src/main/resources/db/migration/V3__audit.sql) |
| Multipart upload through presigned part URLs | Large CTs never pass through the API, each part URL signs its exact byte length, ETags are checked on completion, and abandoned uploads are aborted | [`UploadService`](backend/core-service/src/main/java/com/medimg/imaging/application/UploadService.java), [`multipartUpload.ts`](frontend/src/api/multipartUpload.ts) |
| Defensive file intake | Magic-byte detection of PNG/JPEG/ZIP/NIfTI, size limits read from headers before decoding, metadata stripped by re-encoding, safe ZIP extraction, a grid-size cap so a huge CT cannot OOM-kill the AI worker, and a sweep that fails uploads stuck after a crash | [`FileTypeDetector`](backend/core-service/src/main/java/com/medimg/imaging/application/FileTypeDetector.java), [`ImageNormalizer`](backend/core-service/src/main/java/com/medimg/imaging/application/ImageNormalizer.java), [`archive.py`](ai/inference/worker/ingest/archive.py), [`StaleUploadSweeper`](backend/core-service/src/main/java/com/medimg/imaging/application/StaleUploadSweeper.java) |

| Signed reports are immutable | A report is a draft until a doctor signs it; after that the domain refuses changes and a database trigger rejects any UPDATE or DELETE, so a correction is a new amended version that points at the original | [`Report`](backend/core-service/src/main/java/com/medimg/report/domain/Report.java), [`V7__review_annotations_reports.sql`](backend/core-service/src/main/resources/db/migration/V7__review_annotations_reports.sql) |
| PDFs from templates, not string building | The report is an escaped Thymeleaf template with its own CSS and message bundles (vi/en), rendered by openhtmltopdf with an embedded font, so Vietnamese diacritics and layout are testable | [`report.html`](backend/core-service/src/main/resources/report/report.html), [`HtmlReportPdfRenderer`](backend/core-service/src/main/java/com/medimg/report/infrastructure/HtmlReportPdfRenderer.java) |
| Annotations in the image's own coordinates | X-ray shapes are stored in image pixels and drawn through the viewer's transform; CT shapes are stored in patient LPS mm with their view plane, so they survive zoom, pan, window changes and reloads | [`AnnotationLayer2D`](frontend/src/features/annotations/AnnotationLayer2D.tsx), [`annotationConverters.ts`](frontend/src/features/viewer/volume/mpr/annotationConverters.ts) |

Not used on purpose: CQRS, event sourcing, sagas and circuit breakers. They add moving parts that a single service
with one database does not need yet.

## Project layout

```text
backend/core-service/   Spring Boot API (Gradle), Flyway migrations, Dockerfile
ai/inference/           Python worker (AI and ingest roles), pytest suite, Dockerfile (runtime and test targets)
frontend/               React SPA (Vite), Playwright smoke test, Nginx Dockerfile
deploy/                 docker-compose.yml, PostgreSQL init scripts, SeaweedFS S3 identities
tools/                  fetch and seed the sample CT scans and chest X-rays
.github/workflows/      CI: backend, ai-worker, tools and frontend jobs, each run when its directory changes
```

## Contracts

**REST** – base `/api/v1`, JSON, UUID ids, ISO-8601 UTC timestamps, errors as RFC 7807 `application/problem+json`.
The OpenAPI document is served by core-service at `/v3/api-docs` (Swagger UI: `/swagger-ui.html`).

**Redis Streams** – core-service and the workers only share these names and fields:

| Stream / key | Writer → reader | Content |
| --- | --- | --- |
| `ai.jobs.gpu`, `ai.jobs.cpu` | core → worker (group `ai-workers`, created by the worker) | `jobId`, `attempt`, `modelCode`, `modelVersion`, `task`, `inputType`, `inputUri`, `outputPrefix`, `params` (JSON) |
| `ai.results` | worker → core (group `core`) | `jobId`, `attempt`, `workerId`, `type` (`STARTED`/`PROGRESS`/`DONE`/`FAILED`), `progress`, `payload` (DONE, JSON), `error` + `retryable` (FAILED) |
| `ai.results` DONE payload of `cxr-multilabel` | worker → core | `inputCheck` (`status`, `reasons`, `version`; `null` for runs made before the check) |
| `control:ai`, `control:ingest` | core → workers; written after each change to a queue's pause, and again at start-up and every 15 s, no TTL | JSON: `paused`, `threads` (1 to 64 for the AI queue; `null` means all the container's cores, and always `null` for ingest), `minFreeMemoryBytes` (the free-memory minimum for CT jobs; `null` when the guard is off), `version` (rises with each change). A worker that cannot read its key keeps the last value it read |
| `ai:worker:{kind}:{workerId}`, `imaging:worker:{workerId}` | worker heartbeat every 5 s, TTL 30 s | JSON status: `workerId`, `role`, `kind`, `stream`, `state` (`idle`/`busy`/`paused`/`stopping`/`waitingForMemory`; `paused` when its queue is paused and it has no job, `waitingForMemory` when it has no job but holds a CT job for memory), `control` (`version` and `minFreeMemoryBytes` of the queue control it last read, or `null`), `heldJobs` (`id`, `modelCode`, `heldSince` for each held job, oldest first), `machineMemory` (`availableBytes`, `totalBytes` from `/proc/meminfo`, or `null`), `job` (`id`, `startedAt`, `progress`, model or input type), `cpu` (`usedCores`, `limitCores`), `memory` (`usedBytes`, `limitBytes`, `peakBytes`) from the container's cgroup, `threads` (the running AI job's thread count, or the next job's while idle; `OMP_NUM_THREADS` for ingest), `startedAt`, `reportedAt`. Core routes to `gpu` only while a GPU worker is alive, and shows the statuses to admins |
| `ai:job:{jobId}:{attempt}:cancelled` | core → worker; set when an attempt is cancelled or times out, one day | worker skips that attempt (a held one is dropped) and ACKs it without a result. Per attempt, so a retry of a cancelled job runs |
| `ai:job:{jobId}:{attempt}:held` | worker → core; TTL 30 s, refreshed by the heartbeat while the CT job is held for memory | tells core the queued job is waiting for free memory, so the UI can say so. Deleted when the job starts or is dropped |
| `imaging.jobs` | core → ingest-worker (group `ingest-workers`, created by the worker) | `uploadId`, `attempt`, `inputType` (`DICOM_2D`/`ZIP`/`NIFTI`), `inputUri`, `outputPrefix`, `modalityHint`, `bodyPartHint`, `sliceSpacingMm` (JSON `[x,y,z]` or empty) |
| `imaging.results` | ingest-worker → core (group `core-imaging`) | `uploadId`, `attempt`, `workerId`, `type`, `progress`, `payload` (DONE: the final `inputType` – `DICOM_2D`, `DICOM_SERIES`, `IMAGE_STACK` or `NIFTI` – with `imageUri` for 2D or `volumeUri` and `spacingAssumed` for volumes, plus `thumbnailUri`, `modality`, `dims`, `spacing`), `error` + `retryable` |
| `ai.results.dlq`, `imaging.results.dlq` | core | result messages that could not be applied after 5 deliveries, kept for inspection |

A CT segmentation (`ct-totalseg`) uses the same job streams. Its DONE payload carries one finding per organ with
`volumeMl`, the labelmap (`artifacts.segmentation`, voxel value = index + 1 in the model's `labels`) and
`artifacts.meshes[]` (`label`, `color`, `uri`, `triangles`, `volumeMl`, `centroid` in LPS mm).

Core never publishes job messages directly. It writes them to the `outbox_message` table in the same transaction as
the state change, and a relay moves them to the streams, so delivery is at-least-once. The workers publish
DONE/FAILED *before* they ACK a job, so a crash re-delivers the job; core ignores results whose
`attempt` is not the job's current attempt, which makes redelivery safe. A job message the worker cannot parse is
ACKed and reported as FAILED with `retryable=false`, with `attempt=0` when the attempt itself is unreadable; core then
fails the job instead of waiting for the watchdog.

**Object storage** (bucket `medimg`):

```text
uploads/{uploadId}/{fileId}/{name}                    raw upload, deleted after processing
studies/{studyId}/series/{seriesId}/image.png         X-ray: normalised grayscale PNG, metadata stripped
studies/{studyId}/series/{seriesId}/volume.nii.gz     CT: normalised volume (int16 HU, RAS)
studies/{studyId}/series/{seriesId}/thumb.png         256 px thumbnail
predictions/{jobId}/{attempt}/heatmap-{label}.png     X-ray: Grad-CAM overlay (RGBA)
predictions/{jobId}/{attempt}/segmentation.nii.gz     CT: labelmap on the volume's grid
predictions/{jobId}/{attempt}/meshes/{label}.glb      CT: one mesh per organ
predictions/{jobId}/{attempt}/result.json             full model output
```

The browser only ever sees short-lived presigned URLs, served from the same origin as the UI.

## Run locally

The first build downloads PyTorch, TotalSegmentator and the model weights for the worker image (about 4 GB, several
minutes); later builds are cached. CT segmentation needs about 5 GB of RAM for the ai-worker (the compose file caps it
at 6 GB and 3 CPUs); on a laptop CPU a thorax-abdomen CT takes roughly 0.5–3 minutes.

### Option A: everything in Docker

Requirements: Docker with Compose v2.

```bash
docker compose -f deploy/docker-compose.yml --profile full up --build
```

Open http://localhost:8088. The API is also published on http://localhost:8080 (Swagger UI: `/swagger-ui.html`).

### Upgrading an existing database

core-service applies the Flyway migrations when it starts. Migration V9 needs the `pg_trgm` extension, which the init
script installs only when it creates a new database. A database created before V9 needs it once, as the superuser:

```bash
docker compose -f deploy/docker-compose.yml exec postgres psql -U postgres -d medimg -c "CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA medimg"
```

Without it core-service stops at V9 with `permission denied to create extension "pg_trgm"`.

### Sample cases

Two CT scans from the TotalSegmentator dataset (about 65 MB; only the needed files are downloaded from the 3.2 GB
archive) and four chest X-rays from the NIH ChestX-ray14 set (under 10 MB) can be fetched and loaded into a running
stack as sample cases:

```bash
python tools/fetch_samples.py                                               # CTs and X-rays -> data/samples/ (git-ignored)
python tools/fetch_samples.py --only xray                                   # just the X-rays
python tools/seed_samples.py --base-url http://localhost:8088 --analyse     # upload, mark as samples, run the AI
python tools/seed_samples.py --only xray --analyse                          # just the X-rays: quick
```

The seed script logs in as `admin`, uploads each sample, marks the case as a sample (with its source and licence) and,
with `--analyse`, runs the AI so the results are ready: organ segmentation for CTs, the chest X-ray model for X-rays.
`--segment` still works as another name for `--analyse`. Every role then finds the samples under **Sample cases**
(`/samples`).

The X-ray labels were mined from the radiology report text by a program, so they are not confirmed diagnoses. Each
X-ray sample says so in its description.

### Option B: development mode

Requirements: Docker, Java 21, Node 24. Run each command from the repository root, in its own terminal:

```bash
# 1. PostgreSQL, Redis, SeaweedFS, the ai-worker and the ingest-worker (detached)
docker compose -f deploy/docker-compose.yml up -d --build

# 2. API on http://localhost:8080 (Swagger UI: /swagger-ui.html)
(cd backend/core-service && ./gradlew bootRun)

# 3. UI on http://localhost:5173, proxying /api and /medimg
(cd frontend && npm install && npm run dev)
```

On Windows, use Git Bash, or in PowerShell run steps 2 and 3 in their own terminals as
`cd backend/core-service; .\gradlew.bat bootRun` and `cd frontend; npm install; npm run dev`.

### Accounts and credentials

Demo accounts, all with the password `Demo@12345`:

| Account | Can |
| --- | --- |
| `doctor` | everything clinical: cases, uploads, AI runs, review findings, annotate, write and sign reports |
| `tech` | cases, uploads, AI runs, own annotations; reads draft reports |
| `admin` | cases, uploads, AI runs, delete cases, manage sample cases; administers users and AI models, reads the audit log; reads draft reports |
| `researcher` | read-only: cases, images, AI results, annotations and signed reports |

Lesion boxes come from doctors' annotations: the planned box-detection model for chest X-rays (`cxr-detect`) is not
part of the demo until it has been trained.

All credentials in `deploy/` and `application.yml` are local-development defaults, not meant for a deployed
environment. The services read them from environment variables (`DB_APP_PASSWORD`, `S3_SECRET_KEY`, `DEMO_PASSWORD`,
`JWT_PRIVATE_KEY`, `THROTTLE_KEY_SECRET`, …). The SeaweedFS identity itself lives in `deploy/seaweedfs/s3.json`.

A deployed environment must set `THROTTLE_KEY_SECRET` to at least 32 random bytes, and keep it out of git. Core
refuses to start with a shorter value. Unset, the throttle keys use an unkeyed hash and core logs one warning at
startup.

## Tests

All commands run from the repository root.

| Part | Command | Covers |
| --- | --- | --- |
| backend | `(cd backend/core-service && ./gradlew test)` | unit, ArchUnit, integration with Testcontainers (PostgreSQL, Redis, SeaweedFS; needs Docker) |
| ai-worker | `docker build --target test -t medimg-ai-worker:test ai/inference` then `docker run --rm medimg-ai-worker:test sh -c "ruff check . && python -m pytest -q"` | Ruff, pytest with fakeredis/moto, real-model tests (marker `slow`; add `-m "not slow"` to skip them) |
| frontend | `(cd frontend && npm run lint && npm run typecheck && npm test -- --run)` | ESLint, TypeScript, Vitest, React Testing Library, MSW |
| frontend (browser) | `(cd frontend && npm run e2e:install && npm run e2e)` | Playwright in headless Chromium with a mocked API: MPR, labelmap overlay, 3D meshes and the 3D → MPR jump on a synthetic CT, under the production CSP |
| end to end | start the stack (Option A), then `(cd frontend && npm run e2e:install && npm run e2e:stack)` | Playwright through Nginx against the real services and workers: a chest X-ray from upload to a signed PDF, a CT through MPR and TotalSegmentator, user and model administration with the audit CSV, and what a researcher may not do |
| tools | `(cd tools && python -m unittest discover -s tests)` | the HTTP-range ZIP reader that fetches the samples |

The core-service build fails when line coverage drops below 90% or branch coverage below 80% (the project's floor is 70%). The CI job summary prints both figures next to the gate, and the full JaCoCo report is in the `backend-test-reports` artifact.

Gradle checks the SHA-256 of every jar, POM and module file it uses, whichever server sends it, against `backend/core-service/gradle/verification-metadata.xml`. It also checks the Gradle wrapper's distribution sum. After a Gradle dependency, plugin or wrapper bump, regenerate the list from `backend/core-service` with `java scripts/RegenerateVerificationMetadata.java` (the same command works in PowerShell). The script only resolves the dependencies, twice, each time in an empty temporary Gradle home (once as CI does, once as the Docker image does through the mirror), so it needs the network, downloads the Gradle distribution twice and takes a few minutes. It rebuilds the list from scratch and refreshes the wrapper sum. A file that the servers serve with different bytes keeps both sums (`also-trust`). Read the diff before you merge: every changed entry must belong to a version that the bump brought in.

On pull requests CI runs only the jobs whose directory changed, and the ai-worker job skips the real-model tests.
Pushes to `dev` and `main` run every job, including the real-model tests. The end-to-end job builds the images, starts
the stack and runs the end-to-end suite (about 7 minutes) whenever the backend, the frontend, the workers or `deploy/`
change; on failure it keeps the Playwright traces and the logs of every service.

## Images and platforms

| Image | Dockerfile | Platforms built in CI |
| --- | --- | --- |
| `core-service` | `backend/core-service/Dockerfile` | `linux/amd64`, `linux/arm64` |
| `web` (Nginx and the static app) | `frontend/Dockerfile` | `linux/amd64`, `linux/arm64` |
| `ai-worker` (the AI and ingest workers) | `ai/inference/Dockerfile` | `linux/amd64`, `linux/arm64` |

CI builds `core-service` and `web` for both platforms whenever `backend/core-service`, `frontend`, `deploy` or the workflow file change, and on every push to `dev` and `main`. It builds `ai-worker` for both platforms whenever `ai/inference/Dockerfile`, `ai/inference/pyproject.toml`, `ai/inference/.dockerignore`, the image, worker and compare scripts in `deploy/ci` or the workflow file change, and on every push to `dev` and `main`. The `linux/arm64` builds run on a native arm64 runner, so nothing is emulated. They use a plain `docker build` with no cache, so their layers cannot push the `linux/amd64` layers out of the Actions cache.

On the arm64 runner CI then starts the stack from `deploy/docker-compose.yml` with those images and checks that:

- every container runs an arm64 image;
- core-service reports `UP` on `/actuator/health/readiness`;
- the applied Flyway versions equal the `V*__*.sql` files;
- `nginx -t` passes, `/healthz` answers 200 and the index page is served.

The `ai-worker` job on the arm64 runner starts both worker roles (AI and ingest) from the same compose file and checks that:

- every container runs an arm64 image;
- both roles answer `/health`;
- both roles write their heartbeat key to Redis within 120 seconds;
- the AI worker's log has no `model warmup failed` line.

Both `ai-worker` jobs also import every library the worker needs and load the models with the network off, which shows that the weights are in the image.

Each build also records the content of its image: the jars of `core-service`, the files of `web`, and the name, version and wheel kind (compiled or pure Python) of every Python package of `ai-worker`. Jars and files come with their SHA-256. The `image-report` job fails unless both platforms hold the same jars, files and packages, with the same wheel kind for each package, and unless every image job passed. On pushes to `dev` and `main` and on a manual run with `run` set to `arm64-images` it also fails when an image job was skipped, so the arm64 proof cannot disappear unnoticed. Its table lists build time, size and `uname -m` per image and platform. The size is the content of the image, measured with `du` inside it, so both platforms count the same files; the size from `docker image inspect` is shown beside it and is marked as not comparable when the two runners use different storage drivers. For `ai-worker`, a content size that differs by more than 15 % between the platforms is reported as a warning.

The `repo-config` job checks that every base and compose image (`postgres`, `redis`, `seaweedfs`, `eclipse-temurin`, `node`, `nginx-unprivileged`, `python` and the Dockerfile syntax image) is published for both platforms at the tag in use.

To run the image builds without a code change, open Actions, choose CI, select Run workflow and set `run` to `arm64-images`. The default, `input-check-refit`, runs the input-check refit as before.

To build an image for arm64 by hand: `docker buildx build --platform linux/arm64 --load -t medimg-core-service:arm64 backend/core-service`. On an amd64 machine this runs under emulation and is slow. Local `docker compose` is unchanged and builds for your own platform.

## Performance

Measured on PostgreSQL 17 (Docker, 768 MB, warm cache) seeded with a busy year: 200 000 cases, 250 000 AI jobs,
690 000 findings, 100 000 reports and 2 million audit entries. Times are the database time of one request (the page
and its total, or every query of the dashboard).

| Request | Before | After |
| --- | --- | --- |
| Case search by text | 155 ms | 7 ms |
| Dashboard, last 30 days (the landing page) | 400 ms | 140 ms |
| Dashboard, 366 days (the longest range) | 1.7 s | 0.9 s |
| Case list, page 5 001 (OFFSET 100 000) | 50 ms | 50 ms |
| Audit log, 93 days, first page and total | 30 ms | 30 ms |

- **Case search:** trigram indexes on the code and note
  ([`V9`](backend/core-service/src/main/resources/db/migration/V9__case_search_trigram.sql)). A test checks that the
  query can use them.
- **Dashboard:**
  - each row is checked against the small set of studies of deleted cases, instead of being joined with every study
    and case;
  - the job and review indexes cover the columns the figures need
    ([`V10`](backend/core-service/src/main/resources/db/migration/V10__dashboard_indexes.sql));
  - PostgreSQL runs with `random_page_cost=1.1`, the usual value for SSD storage.
- **Left as is:**
  - offset paging, still about 50 ms on page 5 001;
  - the audit log, already partitioned by month with indexes;
  - a search word found in a third of all cases, which still counts every match (about 110 ms).
- **Next step if the data grows tenfold:** the 366-day dashboard is mostly percentiles and per-day totals over every
  job of the year. A daily summary table would remove that work.

## Administration and security

- The dashboard is the landing page for every role. It shows totals only: no patient data. Days are counted in the
  zone set by `APP_ZONE` (default `Asia/Ho_Chi_Minh`). The browser takes "today" in that zone too
  (`GET /settings`), so a browser in another time zone gets the same default periods.
- Admins create users and reset passwords. Both give a temporary password, shown once, that must be changed at the
  next sign-in.
- Passwords need at least 10 characters (at most 72 bytes), a letter and a digit, must not contain the username, and
  must differ from the current one.
- Users are never deleted, only locked. A locked account gets the same answer as wrong credentials, and its open
  sessions end at their next request.
- Password guessing is throttled. A wrong password counts against one username from one address (5 failures), one
  address with any username (20) and one username from any address (20), each within 15 minutes; a block then lasts
  15 minutes. A password change allows 5 wrong current passwords per user. A blocked request gets HTTP 429 with
  `Retry-After`, even with the right password. Counters live in Redis and fall back to memory when Redis is down.
  Nginx adds a flood guard of 30 sign-in requests per minute per real client address, answered with the same 429.
- An admin cannot lock, demote or reset their own account, and the last active admin can be neither locked nor
  demoted.
- A disabled AI model takes no new jobs and no manual retries; jobs already queued or running finish.
- The Resources page shows admins what each AI and ingest worker is doing and its CPU and memory
  against the limits of its container, with the queues. It refreshes every 5 s.
  - Workers report this in their heartbeat, reading their own cgroup. The app never touches Docker
    or the host.
  - The limits themselves are set in `deploy/docker-compose.yml`.
  - An admin pauses and resumes each queue on the same page through `PUT /api/v1/admin/workers/settings/{queue}`
    (`ai` or `ingest`); `GET /api/v1/admin/workers/settings` reads both. Pausing asks for confirmation, resuming
    does not. A change made by another admin in the meantime is refused (HTTP 409) and the page offers a reload.
    Every real change writes one `WORKER_SETTINGS_CHANGED` audit row with the changed fields.
  - The setting is kept in PostgreSQL, so it survives restarts. Core writes it to `control:ai` or
    `control:ingest` in Redis, so the workers see it (again every 15 s, in case Redis lost its data). While a
    queue is paused its workers take no new job, within about 5 s; a job already running finishes.
  - Paused jobs and uploads wait and never fail or time out while the queue is paused; their wait counts from
    the resume. Starting a job or retrying one is still allowed. Every signed-in user can read
    `GET /api/v1/workers/state` (two booleans) to see whether a queue is paused.
- An admin can set a minimum free memory for CT jobs on the Resources page (off by default). The AI worker then holds each CT job until the machine has that much free memory; X-ray jobs keep running meanwhile.
- An admin can set the threads per AI job on the same card (empty means all the container's cores). Each job picks its count right before it starts: this value, else `SEG_THREADS` for CT, else the container's cores (CT) or PyTorch's default (X-ray), never above the container's CPU quota. nnU-Net's helper processes keep `OMP_NUM_THREADS`. The 10-minute CT deadline is unchanged, so a very low value can make a large CT fail retryably; the page warns at 1 or 2 threads. The import queue has no thread setting.
- The memory guard is best effort, per worker, and uses the free memory the worker sees: in Docker, that is the Docker VM's memory, not the host's.
- The audit log can be searched over at most 93 days. The CSV export is limited to 100 000 rows (larger exports are
  refused), neutralises spreadsheet formulas, and is itself audited.

## Metrics

Core serves Prometheus metrics on its management port, 8081, bound to loopback inside the container. Compose does not
publish that port, so nothing outside the container can read them. Read them from the host with:

```bash
docker compose exec -T core-service curl -s http://127.0.0.1:8081/actuator/prometheus
```

`/actuator/health` and `/actuator/info` are served there too. The readiness and liveness probes stay on the
application port, where the container health check looks. Keep `MANAGEMENT_ADDRESS` on loopback: if it is set wider,
core logs a reminder at start-up, and the port must still never be published.

The gauges below share one reading of PostgreSQL and one of Redis, each at most `METRICS_GAUGE_REFRESH` old (default
10 s), so scraping more often costs nothing more. When a reading fails they report `NaN`, not 0. A model version that
has no jobs still has its series, at 0. `undelivered` is `NaN` while Redis cannot tell a group's lag, for example after
entries the group has not read were deleted.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `medimg_ai_jobs` | gauge | `state` (`queued`, `running`), `model`, `model_version` | AI jobs waiting and running |
| `medimg_ai_jobs_finished_total` | counter | `model`, `model_version`, `outcome` (`done`, `failed`, `cancelled`) | AI jobs that ended; a failure that is retried is not an end |
| `medimg_ai_job_wait_seconds` | histogram | `model`, `model_version` | Queued to started, per attempt |
| `medimg_ai_job_duration_seconds` | histogram | `model`, `model_version`, `outcome` | Started to ended; none for a job cancelled before it started |
| `medimg_ingest_jobs` | gauge | `state` (`waiting`, `processing`) | Uploads the ingest worker has or is processing |
| `medimg_ingest_jobs_finished_total` | counter | `outcome` (`ready`, `failed`) | Uploads the ingest worker finished with; PNG and JPEG, which core processes itself, are not counted |
| `medimg_ingest_duration_seconds` | histogram | `outcome` | From the hand-over to the ingest worker (the first job message stored) to the end; the browser transfer is not included |
| `medimg_stream_length` | gauge | `stream` | Entries in each of the five Redis streams and the two dead-letter streams |
| `medimg_stream_backlog` | gauge | `stream`, `group`, `state` (`undelivered`, `pending`) | Entries a consumer group has not read, and entries it has read but not acknowledged |
| `medimg_workers_alive` | gauge | `kind` (`cpu`, `gpu`, `ingest`, `other`) | Workers with a live heartbeat |
| `medimg_outbox_pending` | gauge | none | Messages stored and not yet published to a stream |
| `medimg_workers_paused` | gauge | `queue` (`ai`, `ingest`) | 1 while the queue is paused |

`medimg_stream_length` is worth watching: the streams are not trimmed, so their length only grows.

Labels hold only closed sets and model codes and versions. Nothing a user typed, no identifier and no address ever
becomes a label, and a test reads the whole scrape to prove it. The default Lettuce, repository, disk, security and
JVM info meters are switched off, and the HTTP server metrics use the route template (`/api/v1/patients/{id}`), never
the path.

## Data and licences

Only public or anonymised data.

- X-ray: one PNG, JPEG or DICOM file (`.dcm`, CR/DX), at most 50 MB and 50 megapixels. It is re-encoded to PNG, which
  drops all embedded metadata and every DICOM tag.
- Volume: one NIfTI (`.nii`, `.nii.gz`), or one ZIP of a DICOM series or of PNG/JPEG slices, at most 500 MB. It is
  converted to NIfTI and no DICOM tag is kept. Without a slice spacing an image stack assumes 1 mm, and the viewer
  says so.
- Text burned into the pixels is **not** removed.

- Model weights: TotalSegmentator, Apache-2.0 as its README states for the `total` task (MedImg runs that task in its
  3 mm fast mode). TorchXRayVision: the library code is Apache-2.0; the chest X-ray weights were trained on several
  datasets, some of them for research use only, and the library states no separate licence for the weights. Details
  and sources: [`ai/model-cards/`](ai/model-cards/).
- Model cards: [`ai/model-cards/`](ai/model-cards/) give the inputs, outputs, training data and licence sources of each model.
- The About page in the app (`/about`) shows the same model information, with links to the model cards.
- Report font: Noto Sans, SIL Open Font License 1.1
  ([`OFL.txt`](backend/core-service/src/main/resources/report/fonts/OFL.txt)).
- Sample CT scans: TotalSegmentator dataset, small subset ([Zenodo 10047263](https://zenodo.org/records/10047263)),
  CC BY 4.0 – Wasserthal J. et al., *TotalSegmentator: Robust Segmentation of 104 Anatomic Structures in CT Images*,
  Radiology: Artificial Intelligence, 2023.
- Sample chest X-rays: NIH ChestX-ray14, data provided by the NIH Clinical Center. The NIH download site is
  [nihcc.app.box.com/v/ChestXray-NIHCC](https://nihcc.app.box.com/v/ChestXray-NIHCC). NIH states that "there are no
  restrictions on the use of the NIH chest x-ray images", and asks for a link to that site, a citation of the paper
  and an acknowledgement of the NIH Clinical Center. Citation: Wang X., Peng Y., Lu L., Lu Z., Bagheri M., Summers R. M.,
  *ChestX-ray8: Hospital-scale Chest X-ray Database and Benchmarks on Weakly-Supervised Classification and Localization
  of Common Thorax Diseases*, IEEE CVPR 2017. The files are downloaded from a Hugging Face mirror of the set
  (`alkzar90/NIH-Chest-X-ray-dataset`), pinned at one revision. The labels were mined from report text by a program, so
  they are not confirmed diagnoses.
- Check the licence of each dataset before any non-research use.

## License

[MIT](LICENSE). Third-party model weights and datasets keep their own licences (see above).
