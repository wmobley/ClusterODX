# NodeSplat workflow (`/splat/*`)

Disabled by default (`splat.enabled=false`). When enabled, ClusterODX exposes a dedicated
namespace for NodeSplat OpenSplat training. It never registers NodeSplat in the generic node
registry, so photogrammetry scheduling, retries, shared-submodel selection and `/options` are
unaffected (`test/test-splat-partition.js`). Design:
`docs/design/2026-10-30-nodesplat-worker.md` in the suite root.

## Configuration (`splat-config.json`)

Put the `splat` block in its own file, passed with `--splat-config <file>`, in the same way as
`--asr tapis-config.json`. `restart.sh` uses `splat-config.json` automatically when it exists
(override with `SPLAT_CONFIG=<file>`) and sets it to mode 0600, because it holds the grant
secrets. The file contains the block's keys directly (not wrapped in `"splat": {}`):

```json
{
  "enabled": true,
  "instanceId": "clusterodx-tacc",
  "grantKeys": { "webodm": { "wo-2026-10": "<secret>" } },
  "profile": { "...": "see the table below" }
}
```

A `"splat"` block inside the `--config` file still works; keys in `--splat-config` take
precedence. A named file that is missing or invalid stops startup. This file is separate from
the NodeODX autoscaler profile (`tapis-config.json`), which NodeSplat never reads, so its
image-count queue mapping cannot affect GPU training. `profile.callbackUrl` is the public
ClusterODX base URL only (for example `https://clusterodm.tacc.utexas.edu`). The worker appends
`/webhook/register-node` itself. A leftover `callbackPolicy` key from an older file is ignored.

### Keys

| Key | Default |
|---|---|
| `enabled` | `false` |
| `instanceId` | `""` — the grant audience; required when enabled |
| `profileId` | `nodesplat-v1` — the id of the base `profile`, the default node size |
| `profileLabel` | `Standard GPU node` — how WebODM names the base profile |
| `nodeProfiles` | `{}` — extra node sizes users may choose; see below |
| `storeDir` | `data/splat-tasks` (0700; records 0600; one process lock, single replica only) |
| `maxConcurrentRuns` | `1` — records that may hold a GPU: not terminal, inside their worker lease, and not a verified result whose worker was already acknowledged |
| `maxLogBytes` / `maxPageLines` / `maxPageBytes` | 50 MiB / 500 / 256 KiB |
| `grantMaxAgeSeconds` / `workerLeaseSeconds` | 300 / 86400 |
| `trackIntervalSeconds` | `60` — how often registered workers are polled without an owner sync; `0` turns the loop off |
| `grantKeys` | `{}` — `{ "<issuer>": { "<key_id>": "<secret>" } }` |
| `profile` | required: `baseUrl` (https), `tenantId`, `appId`, `appVersion`, `executionSystemId`, `archiveSystemId`, `queue`, `allocation`, `coresPerNode`, `memoryMB`, `maxMinutes`, `callbackUrl`, `workerBindHost`, `workerPort`. Optional `image` (a `docker://` reference for the all-in-one runtime image; pin `@sha256:` for a fixed runtime), `sifCacheDir` (absolute directory where the pulled image is cached; pre-warm it before the first job) and `runMode` (`container`, the default, or `host`). Optional `nodeBin` (absolute path to a Node.js >= 22 binary on the shared filesystem; passed to the job as `NODESPLAT_NODE_BIN` when the compute node has none on `PATH`). Optional shared-storage overrides: `inputRoot`, `outputRoot` (this host's view) and `workerInputRoot`, `workerOutputRoot` (the LS6 view) |

Startup fails if `maxMinutes * 60 + 600 > workerLeaseSeconds`, for the base profile and for
every node profile. There are no production defaults for any profile value. Secrets belong in
deployment configuration only.

### Node sizes (`nodeProfiles`)

Each entry adds a node size a user can pick in WebODM's Train dialog. It may set only `label`
(required, at most 80 characters), `queue`, `coresPerNode`, `memoryMB` and `maxMinutes`; anything
it leaves out, and every other setting (app, allocation, roots, image), comes from `profile`.
Ids are lowercase letters, digits and dashes and cannot reuse `profileId`.

```json
"nodeProfiles": {
  "nodesplat-a100-node": {"label": "Full A100 node (256 GB RAM)", "queue": "gpu-a100", "coresPerNode": 128, "memoryMB": 245760}
}
```

The queue must also be in the NodeSplat app's `queueFilter`. A run's record keeps a copy of the
queue, cores, memory and wall time it was submitted with, so editing or removing a profile
never changes a job already in flight. `maxConcurrentRuns` counts runs on every profile together.
OpenSplat trains on one GPU, so a larger A100 node adds host RAM and CPU (image loading,
seed-point sampling), not training speed.

The signed grant names the profile (`payload.profile_id`) and must match the request's
`profile_id`, so a signed run cannot be moved to a larger node. A grant without `profile_id`
(WebODM builds before node sizes) authorizes only the base profile.

### Shared storage (no paths to configure)

By default the splat directories live under the shared media tree ClusterODX already maps for NodeODX
(`node_shared_path_mappings["*"]`, this host's view -> the node's view). With the mapping
`/corral/webodm/media` -> `/corral/utexas/BCS26030/webodm/media`:

| | This host | LS6 worker |
|---|---|---|
| Input snapshots | `/corral/webodm/media/splats/staging/<run>/input` | `/corral/utexas/BCS26030/webodm/media/splats/staging/<run>/input` |
| Results and console | `/corral/webodm/media/splats/output/<run>/` | `/corral/utexas/BCS26030/webodm/media/splats/output/<run>/` |

WebODM must write to and read from those same physical directories: set `WO_OPENSPLAT_STAGING_ROOT`
and `WO_OPENSPLAT_OUTPUT_ROOT` to `<WebODM's path to its media dir>/splats/staging` and
`<...>/splats/output`. The directories must be writable by WebODM (staging) and by the LS6 job user
(output). Setting any of the four profile keys overrides the derived value; a key outside the mapped
tree is used as-is on both sides.

## Endpoints

User routes need `Authorization: Bearer <Tapis JWT>`, validated against the configured tenant
(`GET /v3/systems`). 401 means sign in again, 403 means not permitted/not the owner, 503 means
Tapis could not be reached.

- `GET /splat/profiles` — the node sizes a user may choose:
  `{profiles: [{id, label, queue, cores_per_node, memory_mb, max_minutes, default}]}`, the base
  profile first. Unknown `profile_id` in `POST /splat/task/new` is 400 `invalid_profile`.
- `POST /splat/task/new` — `{run_id, source_task_id, manifest_sha256, profile_id, settings, grant}`. `settings` carries integer training levers: `num_iterations` (1–30000) and `image_size` (0 or 16–4096) are required; `sh_degree` (1–3), `max_gaussians` (0 or 100000–20000000), `densify_until` (0 or 100–30000), `seed_points` (10000–2000000) and `validate` (0/1) are optional and defaulted by the worker. ClusterODX forwards the object unchanged; it is part of the grant and of the published manifest.
  202 with durable intent; identical replay is 200 with the same UUID; changed inputs 409;
  capacity 429. Starts require a backend-only HMAC-SHA256 grant (five-minute window).
- `GET /splat/task/:uuid/info`, `POST /splat/task/:uuid/sync` (owner-authenticated Tapis
  reconciliation), `GET /splat/task/:uuid/output?line=N`,
  `GET /splat/task/:uuid/download/{model.ply,manifest.json,console.txt}`,
  `POST /splat/task/cancel` — 202 `cancel_pending` until the allocation is confirmed stopped.
- `POST /webhook/register-node` with `role: "nodesplat"` — the same webhook NodeODX workers use. A NodeSplat worker authenticates with its per-job token, not the cluster-wide NodeODX registration secret, and sends
  `{hostname, port, token, tapisJobUuid, registrationUuid, role, nodeReady}`
  every 30 seconds; it is an idempotent keepalive, so a ClusterODX restart (which drops the
  in-memory worker token) is repaired by the next one. The token hash is compared in constant time and
  the request must match one exact non-terminal splat task: its UUID (`registrationUuid`), its
  recorded Tapis job UUID and the per-job worker API token (hash-only in the record). A task
  whose job UUID is not recorded yet gets 409 so the worker retries. These workers are handled
  only by the splat store and never enter the NodeODX node registry, route table or task table.
  The worker URL is `http://<hostname>:<port>/`; as with NodeODX there is no host/CIDR allowlist.

## Worker status and handoff

There are no worker heartbeats. ClusterODX polls the registered worker's `/task/:uuid/info`
(phase, progress, worker status) on every owner-authenticated `sync` and, every
`trackIntervalSeconds`, on its own. The background poll uses only the per-job worker credential:
it makes no Tapis call and needs no Tapis token, so it keeps working after the owner's sign-in has
expired. It skips terminal and revoked records, records without a registered worker session
(after a restart, until the worker's next registration keepalive), records busy with a `sync`, and
workers whose result or failure is already acknowledged. A failed poll is only a stale signal.

When the worker reports `result_ready`, ClusterODX verifies the published artifacts, records
`result_ready` and acknowledges with `POST /task/remove` on the worker (retried by later polls
until it succeeds), so the worker exits and the GPU is released as soon as training ends. A
worker-reported failure or cancel is acknowledged the same way. The Tapis allocation result,
read by the next owner `sync`, decides the final state (`ready`, `failed` or `canceled`). WebODM may
import a verified model without that sync (its owner signed out), so an acknowledged `result_ready`
record no longer counts against `maxConcurrentRuns`; it becomes removable, and is vacuumed, once its
worker lease ends.

The job receives `NODESPLAT_API_CAPABILITY` (random per job; only its hash is stored by ClusterODX) and
`NODESPLAT_CALLBACK_URL`. No cluster-wide secret is placed in the job environment.

## Recovery and logs

Records persist owner (username + tenant, never the token), job name/UUID and lifecycle. After
a restart nothing is resubmitted; an owner `sync` reconciles by unique job name. A submission
timeout/5xx is `submission_unknown`, never an automatic retry. Console output is read from the
run's shared output directory, so it remains available after the worker exits.

The ClusterODX log (`[NODESPLAT]` lines) records, per task UUID: the accepted Tapis job UUID or
the rejection reason, every registration that was denied and why (never the token), the first
failure and the recovery of each worker poll, each Tapis status transition with Tapis's
`lastMessage`, and the reason behind a catch-all 503. `sync` responses carry `tapis_status`.

A Tapis job in `BLOCKED` never reached SLURM: Tapis is holding it, typically for a quota
(`QUOTA_EXCEEDED`) and for up to two days before it fails with `JOBS_RECOVERY_EXPIRED`. The task
stays `queued` with phase `Held by Tapis: job quota exceeded` (or `Held by Tapis (BLOCKED)`), and
a job Tapis aborts before it ran fails with `Tapis aborted the GPU job before it ran. Tapis: ...`
instead of pointing at a worker console that never existed. A job that has a SLURM id but neither
a registered worker nor a console (for example one the scheduler cancelled, "CANCELLED by 0") fails
with phase `Ended on LS6 before the worker started` and `LS6 ended the GPU job before the training
worker started, so there is no training output. You can start the run again. Tapis: ...`. Note that an app's `maxJobsPerUser`
counts all of the user's active jobs on the execution system, not only this app's.

A run that fails without a model and whose console ends (last 64 KiB) with an out-of-memory
error fails with code `out_of_memory` instead of `training_failed`. The message says whether GPU
memory (`CUDA out of memory`) or host RAM (OpenCV `Insufficient memory`, `std::bad_alloc`, an OOM
kill) ran out, names the node, and suggests a smaller maximum image size, plus a larger node size
when more than one is configured.

## Troubleshooting

- `signin_required` / 401: the Tapis session is invalid or expired for this tenant.
- `tapis_forbidden` / 403: Tapis denied the app, system or allocation.
- `capacity` / 429: another NodeSplat run is active.
- `invalid_registration` / 401, 403: the task, job or per-job token do not match an active attempt. 409 `job_not_bound` means retry shortly.
