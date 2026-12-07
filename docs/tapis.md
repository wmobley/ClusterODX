# Tapis autoscaling boundary

ClusterODX now contains a configuration-driven Tapis ASR provider boundary for the
NodeODX application used on TACC systems. The boundary validates the deployment
contract, exposes Tapis queue/allocation/runtime/node options, and builds a
Tapis v3 job-submission payload without embedding credentials in configuration.

## Configuration

Pass an ASR JSON file with `--asr`. Keep the file private because it contains
deployment details, even though the Tapis token itself must be supplied at
runtime by the request/authentication path rather than stored in this file.

The `/options` response merges the provider's queue, allocation, runtime, and
node-count controls with the reference worker's processing options. Provider
definitions take precedence for matching names, then user limits are applied.
These controls remain available when workers register. Without a reference
worker, the provider supplies the configured `nodeOptions` and Tapis controls.
When `nodeOptions` is absent or empty, ClusterODM-compatible processing defaults
are combined with the NodeODX options missing from ClusterODM's fallback list.
The additional options in `libs/nodeodx-extra-options.js` mirror the public
NodeODX `/options` schema used by app version `1.0.18`; keep this snapshot
synchronized when upgrading the NodeODX app. The separate GCP file input remains
the supported way to provide GCP data. Workerless responses are not cached, so
a newly registered worker can immediately supply its complete engine-specific
option list.

For split/merge processing, ClusterODX replaces any submitted `sm-cluster`
value with the public URL used for the request. Requests through
`clusterodm.tacc.utexas.edu` therefore route split/merge callbacks through that
ClusterODM host.

Task downloads are forwarded to the registered NodeODX worker using its node
token. The Tapis Files API base URL is not an asset-storage redirect target.
As in ClusterODM, online workers take precedence over storage redirects, and
`--force-node-downloads` disables those redirects for all providers. Tapis
downloads require the worker and its task assets to remain available.

```json
{
  "provider": "tapis",
  "tapis": {
    "baseUrl": "https://portals.tapis.io",
    "tenantId": "portals"
  },
  "app": {
    "appId": "nodeodx-ls6",
    "appVersion": "1.0.18"
  },
  "system": {
    "executionSystemId": "ls6",
    "archiveSystemId": "ls6",
    "logicalQueue": "vm-small",
    "queueFilter": ["vm-small"]
  },
  "scheduler": {
    "defaultAllocation": "PT2050-DataX"
  },
  "job": {
    "maxJobTime": "01:00:00",
    "nodeCount": 1,
    "coresPerNode": 1,
    "memoryMB": 4096,
    "maxNodesPerJob": 1,
    "archiveOnAppError": true,
    "appArgs": [
      {
        "name": "cluster_control_url",
        "arg": "https://REPLACE_WITH_CLUSTERODX_HOST/webhook/register-node"
      },
      {
        "name": "cluster_control_host",
        "arg": "REPLACE_WITH_CLUSTERODX_HOST"
      },
      {
        "name": "cluster_control_port",
        "arg": "443"
      }
    ],
    "envVariables": []
  },
  "worker": {
    "registrationSecret": ""
  },
  "imageSizeMapping": [
    {
      "maxImages": 200,
      "nodeCount": 1,
      "logicalQueue": "vm-small",
      "coresPerNode": 16,
      "memoryMB": 30720,
      "maxJobTime": "04:00:00"
    },
    {
      "maxImages": 1000,
      "nodeCount": 2,
      "logicalQueue": "normal",
      "coresPerNode": 64,
      "memoryMB": 30720,
      "maxJobTime": "06:00:00"
    },
    {
      "logicalQueue": "development",
      "coresPerNode": 128,
      "memoryMB": 256000,
      "shapeOnly": true
    }
  ]
}
```

An entry with `"shapeOnly": true` only supplies `coresPerNode` and `memoryMB` for
an explicitly requested queue (`tapis-queue`). It needs `logicalQueue`, does not
need `maxImages`, and never becomes a default tier: it is ignored by the
image-count defaults, `canHandle`, and the `defaultByImages` published to WebODM.
The queue must also be listed in `system.queueFilter` for WebODM to offer it.

The provider accepts these task options:

- `tapis-queue`
- `tapis-allocation`
- `tapis-max-run-time`
- `tapis-node`

When task options are omitted, the provider publishes `defaultByImages` values
from `imageSizeMapping`. For example, a 468-image task receives the 1000-image
defaults: `normal`, two nodes, and 360 minutes. Explicit task options remain
overrides, so a caller that intentionally sends `tapis-node=1` or
`tapis-max-run-time=480` will still get those values.

`coresPerNode` and `memoryMB` follow the queue: when `tapis-queue` names the
`logicalQueue` of an `imageSizeMapping` entry, that entry's cores and memory are
used, so a small task sent to `normal` asks for a full node and a large task sent
to `vm-small` asks for 16 cores rather than a shape the queue cannot provide. A
queue that appears in no mapping entry keeps the image-count tier's shape.

For the current LS6 deployment, update the private runtime `tapis-config.json`
before restarting ClusterODX:

```json
{
  "app": {
    "appId": "nodeodx-ls6",
    "appVersion": "1.0.18"
  },
  "job": {
    "appArgs": [
      { "name": "cluster_control_url", "arg": "https://REPLACE_WITH_CLUSTERODX_HOST/webhook/register-node" },
      { "name": "cluster_control_host", "arg": "REPLACE_WITH_CLUSTERODX_HOST" },
      { "name": "cluster_control_port", "arg": "443" }
    ],
    "envVariables": []
  }
}
```

Merge these keys into the existing private file; do not replace its Tapis token
handling or commit the file. The callback host must be the real public
ClusterODX hostname. ClusterODX injects the request-scoped Tapis JWT into each
submitted job as `TAPIS_ACCESS_TOKEN`; do not add the historical
`${_tapisAccessToken}` macro to the app definition because current Tapis leaves
that value literal.

If Tapis returns `No more authentication methods available` while submitting a
job, the ClusterODX payload has already reached Tapis; repair the configured
`ls6` execution/archive-system credential or authentication method in Tapis.
That error is not fixed by changing the NodeODX app ID or resource mapping.

## Current status

The worker-registration slice is now wired. A Tapis-backed task is submitted
without input data, and the resulting worker can call
`POST /webhook/register-node` with `hostname`, `port`, `token`, and
`tapisJobUuid` (or the pending ClusterODX task UUID in `registrationUuid`).
ClusterODX validates the request-scoped Tapis token, forwards the staged task to
NodeODX, then adds the route and removes the pending task entry only after a
successful handoff.
The token is never written to the ASR configuration or log messages.

During the handoff, the pending ClusterODX task UUID is authoritative. The
worker's `/task/new` response may omit `uuid` or return a different correlation
UUID; when the HTTP request succeeds, ClusterODX logs the mismatch and continues
using its pending UUID, matching the previous ClusterODM behavior. An explicit
NodeODX response containing an `error` field is still treated as a failed
handoff and remains visible as `error_class: "validation_error"` in the
structured log event.

Ordinary `role: "worker"` registration requires either the request-scoped Tapis
bearer token or a configured shared secret. Set the latter with
`registration-secret` in the ClusterODX configuration, or with
`worker.registrationSecret` in the Tapis ASR configuration. Task-bound primary
registration requires a validated Tapis bearer by default so the pending task can
be matched to its tenant-qualified owner. UUIDs and owner fields are metadata,
not authentication.

For a cluster whose job owners are mutually trusted, opt into token-independent
registration in the Tapis ASR configuration:

```json
"worker": {
  "registrationSecret": "<provision-a-random-secret>",
  "allowSharedSecretPrimaryRegistration": true
}
```

This mode is disabled by default. When enabled, ClusterODX injects the effective
secret into submitted jobs as `NODEODX_REGISTRATION_SECRET`. The top-level
`registration-secret` setting takes precedence over `worker.registrationSecret`
for both injection and validation. Configure one source to avoid confusion.
Job environment overrides cannot supply their own registration credential.
The updated NodeODX launcher explicitly selects secret authentication and omits
its Tapis bearer for registration and deregistration. Invalid bearer requests
still fail without falling back to the secret.

Primary registration requires the exact submitted Tapis job UUID and a pending
record with canonical username and tenant. Sibling workers inherit ownership
from that allocation's pending or active record, whether they arrive before or
after the primary. Client-supplied owner fields are ignored. Failed handoffs
release the registration claim so the request can be retried.

**Trust boundary:** the secret grants cluster-level authority and is delivered
to job owners. Any holder who knows another pending job UUID can claim its work.
Use JWT mode for clusters with mutually untrusted users. This does not refresh
Tapis credentials; job cancellation and other Tapis API operations can still
fail when the original token expires. A restarted ClusterODX loses its in-memory
pending/active records. Deploy the updated server and launcher before enabling
this setting; publishing an app or changing production configuration is separate.

NodeODX shutdown uses `POST /webhook/deregister-node` with the same request-scoped
Tapis bearer token. The preferred payload is the `nodeId` returned by registration;
`registrationUuid`, or `hostname` plus `port`, are accepted as compatibility
identifiers. A valid JWT may deregister only a node whose recorded
`tapisJobOwner` matches the token username (and tenant when recorded). A configured
registration secret is a cluster-level fallback for workers that cannot receive a
Tapis token. Missing or invalid credentials return `401`, an ownership mismatch
returns `403`, an invalid payload returns `400`, and an unknown node returns `404`.
Successful deregistration returns JSON with `success: true` and removes the node
from the persisted registry; auto-spawned Tapis jobs are also asked to terminate.

The administrative web interface uses Tapis JWT authentication by default
(`admin-web-use-tapis-jwt: true`). It presents a token field, validates the
submitted bearer token through the Tapis provider, and keeps the token only in
tab-scoped sessionStorage after successful validation. Refresh restores and
revalidates it; logout, HTTP 401, or validation HTTP 401/403 clears it. Storage
failures fall back to memory-only login. Same-origin scripts can access this
storage; browsers may also copy it when duplicating tabs or restoring sessions. Optional `admin-web-allowed-tenants` and
`admin-web-allowed-users` configuration values restrict the accepted Tapis
identities. The administrative CLI remains protected by `admin-pass`. Set
`admin-web-use-tapis-jwt: false` to use that password for the web interface as
well. State-changing cross-origin requests are rejected.

## Worker ownership and routing

With the Tapis provider a task runs only on workers launched by the submitting user's own
Tapis jobs: the node's recorded `tapisJobOwner` and `tapisJobOwnerTenant` must match the
`user@tenant` in the task's token (case-insensitive; both must be recorded, so a worker with
no recorded owner serves nobody). When the user has no usable worker ClusterODX starts a
Tapis job for them, as it does for an empty pool. Shared-submodel splits stay inside their
parent's job. Other providers keep the previous any-node behaviour.

## Task route access (`cloud-provider: tapis`)

Start with `--cloud-provider tapis` (or `"cloud-provider": "tapis"` in the configuration
file) to make task routes follow the Tapis identity of the request.

**Request tokens.** A `?token=` value is checked locally first: it must be a Tapis JWT with
a username and tenant claim, belong to the configured tenant, be an access token
(`tapis/token_type` is `access`), and not have expired. Only then is it sent to Tapis with
`GET /v3/systems`, the call the Tapis ASR provider also uses to validate a token. Tapis
accepting it gives a verified identity (username and tenant). Verified identities are cached
by the SHA-256 of the token for at most 300 seconds, and never longer than the token lives;
the token itself is not kept. A token that Tapis refuses with 401 or 403 is remembered as
refused for 60 seconds and answered without another Tapis call. Other 4xx answers, except 408
and 429, are answered `token_invalid` without being remembered. A timeout, no answer, 408,
429, a 5xx answer, or a 21st concurrent Tapis check (at most 20 run at once) is answered
`503 {"error":"auth_unavailable"}`. The tenant comes from `tapis.authz.tenantId`, else
`tapis.tenantId`, else `portals`. `tapis.authz.cacheSeconds` (default and maximum `300`)
shortens the cache. Both keys are in the private Tapis ASR configuration file.
`GET /cache/clear` with a token forgets its cached identity and any refusal.

**Task owner.** A task belongs to the user (username, compared case-insensitively, and tenant)
whose token Tapis accepted when the task was submitted. The job registry
(`data/tapis-jobs.json`) stores the owner before the submit request with `ownerVerified`
set to `false`, and sets it to `true` (with `ownerUsername` and `ownerTenant`) only after
Tapis accepts the job. Until a task has a registry record, the verified user who created it
owns it through an in-memory record kept for 48 hours; at most 1000 such records are held,
and when that table is full new task creation is answered `503 {"error":"busy"}`. Registry
records from before `ownerVerified` existed count only in a post-submit state (`submitted`,
`registered`, `cancelRequested`, `cancelFailed`, `unreachable`, `done`) and when they name an
owner and tenant; other records belong to nobody, so only the service credential reaches them.
Ownership is decided by identity. Token values are not compared, so a new token for the same
user is accepted.

**Task routes.** Every route that names a task requires the owner or, where noted, the
service credential:

| Route | Credential |
|---|---|
| `GET /task/<uuid>/info`, `output`, `download/*`, `resume`, `tapis`, and other `/task/<uuid>/*` reads | owner or service credential |
| `POST /task/cancel`, `/task/remove`, `/task/restart` | owner or service credential |
| `POST /task/resume` | owner |
| `POST /task/new/init`, `POST /task/new` | any verified user (the task is recorded as theirs) |
| `POST /task/new/upload/<uuid>`, `POST /task/new/commit/<uuid>` | the owner of `<uuid>` |
| `GET /task/list` | any verified user; lists the tasks that user owns |
| `GET /cache/clear`, `GET /` | any verified user |
| `GET /info`, `GET /options` | anonymous (a valid token adds the user's limits) |
| `POST /commit` | with the Tapis ASR provider, answered `404 {"error":"Not found"}` |

A request without a token is answered `401 {"error":"auth_required"}`; a refused token
`401 {"error":"token_invalid"}`; an expired one `401 {"error":"token_expired"}`. A verified
user who does not own the task gets `404 {"error":"not_found"}`, the same answer as for an
unknown task. `GET /info` and `GET /options` never return these errors: an invalid token is
treated as anonymous.

With a valid service credential, a task uuid that no record names reaches the legacy
handlers, which answer with HTTP 200 and an `error` field: `GET /task/<uuid>/<action>` (for
example `info`) gives `{"error":"Invalid route for taskId <uuid>:<action>, no task table entry."}`,
and `POST /task/cancel`, `/task/remove` or `/task/restart` gives
`{"error":"Invalid route for taskId <uuid>, no nodes in routing table."}`.

**Service credential.** Trusted server-side callers (the WebODM service that polls and imports
results while the owner is signed out) send `X-ODX-Service: <value>` instead of a user token on
the routes marked above. The accepted values are the array `service-secrets` in the private
ClusterODX configuration file. At most two values are used, so a new value can be added before
the old one is removed; further entries and empty strings are ignored. `config-default.json`
ships it empty, and no value belongs in the repository, a URL, or a log. Values are compared in
constant time. The header is read and removed at the start of request handling, before any
other check, so it is never forwarded to a worker. A wrong or missing value is ignored and the
request is authenticated as a user token. The header is never accepted for task creation,
upload, `POST /task/resume`, `GET /task/list`, `GET /cache/clear` or `POST /commit`.

A cancel sent with the header uses the request's `?token=` for that one Tapis call only when
Tapis accepts it for the task's owner; that token is never stored. Otherwise the cancel uses
the owner token held in memory for the task. Requests made with the service credential never
store a token.

**Cancel confirmation.** For a task whose Tapis job has not yet started on a worker,
`POST /task/cancel` and `POST /task/remove` answer `{"success":true}` once Tapis has accepted
the cancel request, or when there was nothing to cancel. When the cancel is not accepted, for
example because no usable token is held, the answer is
`{"success":false,"error":"cancel_not_confirmed"}`, and the task is kept so the caller can try
again. A task that already runs on a worker is cancelled through that worker.

**Newer owner tokens.** When a request from the owner passes the checks above and its token
lasts longer than the one held for a pending or active job, the new token replaces it. This
applies only to the same user and runs under a per-task lock, so later cancels can use it.

**Webhooks.** With the Tapis ASR provider, a `webhook` field sent with a new task is dropped
and is not passed to workers.

**Other providers.** With `cloud-provider: local` (the default), a `?token=` is compared with
the `token` configuration value; when that value is empty no token is required. The identity
checks above do not apply. ClusterODX logs a warning at start when the Tapis ASR provider is
active but the cloud provider is not `tapis`, and another warning when the cloud provider is
`tapis` but `service-secrets` is empty or missing.

Access-log lines write `REDACTED` as the value of any query parameter whose name contains
`token` (case-insensitive, with names decoded first), such as `token` or `access_token`.

## Admin task visibility

Authenticated administrators can use `GET /r/task/list` on the admin web service
to list all locally tracked tasks. It uses the same JWT/basic authentication as
`/r/node/list`; this is a cluster-wide administrative view. Responses are arrays
of summaries with `uuid`, `name`, `source`, `state`, `statusCode`, `imagesCount`,
`dateCreated`, `accessed`, `tapisJobId`, and `node` (`{hostname, port}` or null).
Dates are epoch milliseconds; unavailable metadata is null and missing names use
the UUID. Credentials, processing options, filesystem paths, and console output
are excluded. Responses use `Cache-Control: no-store`.

Rows also carry `owner` (`user@tenant`, or null when unknown), `stale`, and
`staleReason`, and the `node` object gains `online` and `autoSpawned`. The owner is
decoded in-process from the stored token, else taken from the pending record or the
worker's recorded Tapis job owner; it is advisory and never used for authorization.
`stale` is also advisory: a routed task is stale only when its worker is offline
(`worker_offline`), a pending task when it has been silent longer than
`admin-task-stale-hours` (default 6, `inactive`), and finished tasks are never stale.
A job legitimately waiting in a long queue will show as stale.

### Removing tasks and opening a node

These write routes sit behind the same JWT or Basic authentication, send
`Cache-Control: no-store`, and log denied attempts without credentials.

- **Fail closed.** In JWT mode they answer `403` unless at least one of
  `admin-web-allowed-tenants` / `admin-web-allowed-users` is set (a startup warning is logged
  when neither is). In Basic mode they require `Sec-Fetch-Site: same-origin` or a same-host
  `Origin`, because browsers attach Basic credentials automatically.
- `POST /r/task/remove` with `{"uuids": [...], "stopWorker": false, "dryRun": false}`
  (1 to 25 ids matching `^[A-Za-z0-9_-]{1,64}$`; `application/json` only). Only one removal
  runs at a time (`409` otherwise). For each id, in order: cancel a pending Tapis job that
  belongs to exactly that task id (never a job name or Tapis job UUID) via the lifecycle
  `cancelPendingTask`; take the tasktable record, abort an in-flight upload and delete
  `tmp/<id>`; tell the worker to remove the task and delete the route. With `stopWorker`, each
  distinct idle auto-spawned worker (at most 10 per request) is then locked, re-checked with
  the same busy test the lifecycle vacuum uses (queue, routes, in-flight reservations), and
  destroyed through `destroyNode`; anything busy is skipped. `dryRun` reports what would happen
  and changes nothing. The response is
  `{dryRun, persist, results: [{uuid, outcome, owner, steps}]}` where `outcome` is `removed`,
  `not_found` or `failed`, and a worker that is unreachable is reported in `steps.workerRemove`
  while the route is still removed. Cancelling needs the owner's token, which is in memory only:
  after a ClusterODX restart a stopped worker reports `unreachable` and is left to the vacuum or
  an operator. Every task writes one `[ADMIN] task remove` audit line (admin, owner, outcome,
  steps; no names, tokens or worker output).
- If a worker registers for a task that was removed during its upload, the webhook now answers
  `409 {"error": "Task was removed during registration"}` and adds no route.
- `POST /r/node/open` with `{"number": N}` returns `{"url": "http(s)://host:port/?token=..."}` for the
  node's own web UI. The worker token appears only in this response to an authenticated admin;
  it is not in `/r/node/list` or logs. The page opens the URL in a new tab, so the token is in
  that tab's address bar, history and the worker's access log.

The task table updates at login, on Refresh, and with the optional five-second
auto-refresh. `submitting` means a local running task has no accepted Tapis UUID
yet; `waiting_registration` means the submitted job has a pending handoff;
`assigned` means a route exists. Neither waiting nor assigned confirms the
scheduler state or actual processing progress. Queued and locally recorded
terminal states are shown as such. A terminal local record takes precedence
over waiting/assigned observations. The endpoint makes no live Tapis or worker
requests, so routed task metadata and processing status can be unavailable.

Task rows exist only for local tasktable/routetable records: pending submissions
are process-local and lost on restart, and routes follow existing retention and
node-removal rules. This does not discover historical Tapis jobs. A pending
job can remain waiting if its callback URL/token or worker startup is incorrect.
Check the worker output for registration failures; configure the real ClusterODX
callback arguments rather than assuming the default hostname targets this instance.

## Handoff observability

Tapis job submission has a 120-second HTTP request timeout
(`tapis.submitTimeoutMs`). A successful response with a job UUID emits
`[TAPIS] Job submission accepted` with the ClusterODX job name, the submitting
user, Tapis job UUID, HTTP status, and elapsed milliseconds. Failed requests and
responses missing a job UUID emit `[TAPIS] submit job failed`, including the
timeout and elapsed time. Acceptance means Tapis returned a UUID; worker
registration happens later. A timeout or other ambiguous failure does not mean
the job was not created: ClusterODX looks the job up by its unique name for
`tapis.submitReconcileSeconds` (default 120) and, when found, continues as if
the submission had been accepted, logging `[TAPIS] Job submission reconciled`.
Only a definite 4xx rejection is reported as a failure without a lookup. See
"Job lifecycle, cancellation and orphan cleanup" below.

ClusterODX and NodeODX emit allowlisted JSON log messages for the worker handoff.
They use the event name `odx_node_handoff` and phases including
`webhook_received`, `task_submit_started`, `task_submit_finished`, and
`task_received`. ClusterODX submission completion records the safe task/job/node
identifiers, `path_mode`, the configured timeout, elapsed time, HTTP status when
available, outcome, and a bounded error class. NodeODX records a `task_id` only
when the existing `set-uuid` header is a UUID.

These events do not record request headers, request bodies, URLs or query
strings, bearer/node tokens, or exception messages. Existing task, Tapis-job,
and node identifiers are the intended correlation keys; no new correlation
header or body field is added.

The Tapis application must be configured to start NodeODX and supply the
registration endpoint/job identifiers. The LS6 ZIP app preserves its first five
positional arguments; arguments 3–5 are named `cluster_control_url`,
`cluster_control_host`, and `cluster_control_port`. The runtime keeps the
legacy `CLUSTERODM_*` environment-variable aliases for compatibility, but the
callback target is the ClusterODX-compatible `POST /webhook/register-node`
endpoint. ClusterODX injects the request-scoped JWT as `TAPIS_ACCESS_TOKEN`;
the runtime sends it only as an Authorization bearer token. The
NodeODX token in the JSON `token` field is a separate node credential and is
not a substitute for the Tapis bearer.

Use `job.appArgs` and `job.envVariables` for that application-specific
contract; ClusterODX does not guess CLI argument names. `worker.registrationSecret`
is an optional fallback for deployments that cannot deliver the Tapis token to
the worker. It should be kept private.

The admin registration payload includes `hostname`, `port`, `token`, `uuid`,
`tapisJobUuid`, `nodeReady`, and worker metadata. ClusterODX authenticates the
bearer as a Tapis user. It first uses the UUID fields as correlation hints, then
falls back to the authenticated user's pending task when the UUIDs differ. A
single pending task may be claimed this way; if the user has multiple pending
tasks, the worker must provide a matching correlation UUID. The bearer must
belong to the task owner, but it does not have to be byte-for-byte identical to
the token used to submit the job. Worker-role callbacks are treated as ordinary
user-owned node registrations and do not claim a pending Tapis task.

This adapter has local contract coverage, but no live Tapis submission or
multi-node registration has been run from this checkout. Keep it disabled for
production until the configured Tapis app, shared filesystem mapping, and
worker callback have passed an end-to-end LS6 test.

Run the local contract tests with:

```bash
for test_file in test/*.js; do node "$test_file" || exit 1; done
```

The repository's `npm test` script runs the registered contract and regression tests. The
loop above remains useful when running an individual test file that is not in the script.

## Job lifecycle, cancellation and orphan cleanup

Every line ClusterODX logs now starts with an ISO timestamp, and every `[TAPIS]`
event names the Tapis user (`user: <username>@<tenant>`) whose token was used.
Tokens themselves are never logged.

### Cancellation

Jobs are cancelled with the documented Tapis call `POST /v3/jobs/{uuid}/cancel`
(`libs/tapisCancel.js`). Each attempt logs `[TAPIS] job cancel <outcome>`:

- `cancelled` — Tapis accepted the request.
- `not_found` — cancel and a follow-up `GET /v3/jobs/{uuid}` both returned 404;
  the job is treated as gone.
- `unauthorized` — Tapis rejected the token (401/403). Never treated as success.
- `failed` — any other error (5xx, timeout). The job is kept for a retry.

A WebODM `/task/cancel` first removes the pending task so it can never be handed
to a late worker, then cancels the Tapis job. A failed cancel is parked and
retried by the vacuum while the user's token is still valid in memory.

### Task status and cancel answers

`GET /task/<uuid>/info` (task not yet on a worker) and `GET /task/<uuid>/tapis`
carry the last Tapis status the vacuum read for the task's job:

| Field | Meaning |
|---|---|
| `tapisStatus` | Tapis job status as last read (`QUEUED`, `RUNNING`, ...), `null` before the first read, or `"UNCONFIRMED"` when the submit call got no answer and the job is not known yet |
| `tapisStatusAt` | Epoch milliseconds of that read (for `UNCONFIRMED`, of the failed submit), or `null` |

`/tapis` keeps `state` as the job registry state. `/info` also carries `cancel`
(`requested`, `confirmed` or `failed`) and, for `failed` or a request waiting on a
submission, `cancelReason`, once a cancel was asked for.

`POST /task/cancel` for a task without a worker always answers HTTP 200:

| Situation | Body |
|---|---|
| Tapis confirmed the job is gone (the task becomes `CANCELED`; also the answer to any later cancel) | `{"success": true, "cancel": "confirmed"}` |
| Sent, not confirmed yet, or waiting for a submission whose job is not known | `{"success": false, "cancel": "requested"}` |
| The attempt failed | `{"success": false, "cancel": "failed", "reason": "..."}` |
| No usable token | `{"success": false, "error": "cancel_not_confirmed"}` |

The task directory is removed and the task marked `CANCELED` only on
`confirmed`. A repeated cancel does not call Tapis again while an attempt is
running or was sent less than `tapis.cancelReissueSeconds` ago (a different
credential is sent at once). Confirmation follows `libs/tapisCancel.js`.

### Unconfirmed submissions

When `POST /v3/jobs/submit` times out, gets no response or a 5xx, and the name
lookup does not find the job, the registry record stays `submitting` without a
job id and the task fails. Each vacuum sweep repeats the lookup (also when the
first lookup was skipped at `tapis.maxReconcileConcurrency`) until the job is
found or the record is closed. A job found this way is always cancelled through
the Tapis API. A sweep runs at most `tapis.maxReconcileConcurrency` such lookups
(the others wait for the next sweep, longest-waiting first), so they do not hold
up cancel retries and worker cleanup.

The lookup uses the token held in memory from the submit. A token that has
expired is dropped, and a record with no usable token (ClusterODX restarted, or
the token expired) is closed `tapis.unconfirmedNoLookupMinutes` (default 30)
after the failed submit, with a `[TAPIS] submission ... stays unconfirmed` log
line. A record is also closed once the queue wait plus grace has passed
("never confirmed"). With `worker.cancelUnknownJobs: true`, a worker registering
for a job that turns up late is cancelled at registration; this is the backstop
for a job that was never looked up.

While the submission is unconfirmed, `/info` reports `tapisStatus: "UNCONFIRMED"`,
`/task/restart` and `/task/resume` answer an error ending
`(submission_unconfirmed)`, and a cancel for the task is answered
`{"success": false, "cancel": "requested"}` (also when the task already failed
and no longer has a cancel function): it completes when the job is found and
cancelled, or answers `failed` with reason `submission_unconfirmed` when the
record is closed. A cancel that arrives before the submission has been recorded
waits the same way and completes when the submission ends. A confirmation counts
only once no job of the task is still open.

### Job registry

`data/tapis-jobs.json` records every job ClusterODX asked Tapis for, written
before the submit request (write-ahead) and updated on acceptance, registration,
cancellation and completion. The file holds metadata only: job name, Tapis UUID,
owner and tenant, task id, queue, timestamps and state. **No bearer token is ever
stored**; any key matching token/secret/credential is stripped before writing.
Writes are atomic (temporary file with mode `0600`, then rename). A corrupt file
is reported and treated as empty.

States: `submitting` → `submitted` → `registered` → `done`, with `cancelRequested`,
`cancelFailed` and `unreachable` on the side. `unreachable` means ClusterODX has no
usable token for the job (restart, or the token expired) and an operator must
cancel it; it is logged once at `error` level as
`[TAPIS] orphan requires operator action` with job name, UUID, owner and queue.

After a restart, `submitted` and `registered` records are restored into memory
without tokens. A restored pending task can still be handed to its worker: the
worker's own validated bearer belongs to the same owner and is adopted for the
route and for later cancellation.

### Vacuum

`TapisAsrProvider.vacuum()` runs every `tapis.vacuumIntervalSeconds` (default
120) and from the generic ASR vacuum.

It first sweeps every Tapis-backed node, with or without a token: a worker that
has been offline on `tapis.consecutiveIdleTicks` consecutive sweeps and for
longer than `maxUploadTime` since the first sweep that found it offline is
removed together with its routes (`[TAPIS] vacuum remove offline worker`). The
silence is measured from that first observation, not from the node's last
successful probe, because a failed probe resets `lastRefreshed` to 0. Removal
goes through `destroyNode`, which cancels the job when a valid token is in
memory and otherwise emits the operator line once (an expired bearer is not
tried). Offline counting is in memory, so after a restart a dead worker is
removed about `maxUploadTime` after the first post-restart sweep. In dry-run
mode the sweep logs `vacuum would remove offline worker` on every sweep past the
deadline. This is what clears "Assigned to worker" rows for a worker whose Slurm
job already hit its wall limit.

The sweep also covers legacy workers (`role: "worker"` registrations, the extra
replicas of a multi-node job). They carry only `nodeData.tapisJobUuid`, are not
auto-spawned, and several share one job, so their offline time is tracked per
node (`hostname:port`). Once past the same deadline each is removed with its
routes (`[TAPIS] vacuum remove offline legacy worker`) and no cancel is sent:
the job's lifecycle stays with its primary's registry record.

Then, for each open record, while a token is in memory:

- `submitted` and Tapis reports a pre-run status (PENDING … QUEUED, BLOCKED):
  wait up to `tapis.maxQueueWaitMinutes[queue]` (defaults `vm-small` 240,
  `normal` 720, other 480), then cancel.
- `submitted` and RUNNING but no worker registered within
  `tapis.registrationGraceMinutes` (default 20) of the first RUNNING observation:
  cancel.
- `registered`, node online, no route, `taskQueueCount` 0 and no transient upload
  for longer than `maxUploadTime` (default 3600 s) across
  `tapis.consecutiveIdleTicks` (default 3) ticks: remove the node and cancel.
- `registered` but the node is missing: cancel.
- `cancelRequested`/`cancelFailed`: retry the cancel.
- Tapis reports FINISHED/CANCELLED/FAILED or 404: close the record and drop the
  node.
- No token in memory, or `bearerExpiresAt` passed: mark `unreachable` and emit the
  operator line once. A `registered` record whose node still exists is exempt: a
  worker that is still answering is not an orphan just because its submitter's
  bearer aged out. Such a worker is also not idle-removed (that needs a cancel),
  so if it sits idle it runs to its Slurm limit; once it goes offline the node
  sweep removes it and `destroyNode` emits the operator line then.

Closed records older than `tapis.registryRetentionDays` (default 7) are pruned.
With `tapis.vacuumDryRun: true` the sweep logs `[TAPIS] vacuum would …` and
changes nothing; use it for the first week after deploying.

### Unknown-job registration

A task-bound registration (`role` other than `worker`) that authenticates with a
valid JWT and names a `tapisJobUuid` ClusterODX has no record of is answered 404
by default. With `worker.cancelUnknownJobs: true`, ClusterODX first fetches the
job with the worker's own bearer and cancels it only if all of these hold: the
job owner and tenant equal the token's, the job name starts with `clusterodx-`
(and carries `tapis.instanceId` when configured), the app id and version match
this configuration, and the job is not terminal. It then answers
`410 {"error":"No task for this job","terminate":true}` whatever the cancel
outcome. Foreign jobs, invalid tokens and `role: worker` registrations are
unaffected (404/401 as before). At most 10 such cancels per owner per minute;
repeat registrations for the same job within five minutes get 410 without a
second cancel. Tapis enforces job ownership on cancel; these checks are defence
in depth and the guard against two ClusterODX deployments sharing one app.

The NodeODX launcher currently retries registration indefinitely and continues
when registration fails; a companion change must make it exit on 410 and bound
its retries. Until then, cancelling the job from ClusterODX is what stops the
worker.

### NodeSplat records

NodeSplat runs are kept in their own store (`splat.storeDir`, default
`data/splat-tasks`), not in the node list, so the vacuum above never sees them.
A record is *removable* when its state is `ready`, `failed` or `canceled`, or its
worker lease (`splat.workerLeaseSeconds`) has expired. The admin page shows a
Delete button on removable rows, backed by `DELETE /r/splat` with `{"uuid": ...}`
(404 unknown record, 409 still active). Removable records untouched for
`splat.retentionDays` (default 7) are deleted automatically every 10 minutes and
at startup. Output files under the output root are never deleted.

### Configuration keys

All under the private Tapis ASR configuration file.

| Key | Default | Meaning |
|---|---|---|
| `tapis.submitTimeoutMs` | `120000` | HTTP timeout for `POST /v3/jobs/submit` |
| `tapis.submitReconcileSeconds` | `120` | How long to look a timed-out submission up by name |
| `tapis.reconcilePollMs` | `10000` | First poll interval (grows 1.5× to 30 s) |
| `tapis.maxReconcileConcurrency` | `5` | Concurrent name lookups allowed |
| `tapis.cancelReissueSeconds` | `30` | Minimum time before a task's cancel is sent to Tapis again |
| `tapis.cancelWaitSeconds` | `5` | How long a cancel request waits for Tapis before answering `requested` |
| `tapis.unconfirmedNoLookupMinutes` | `30` | Close an unconfirmed submission with no usable token this long after the failed submit |
| `tapis.registryPath` | `data/tapis-jobs.json` | Job registry file |
| `tapis.vacuumIntervalSeconds` | `120` | Sweep interval; `0` disables the timer |
| `tapis.vacuumDryRun` | `false` | Log intended actions only |
| `tapis.maxQueueWaitMinutes` | `{vm-small:240, normal:720, default:480}` | Pre-run wait before a queued job is cancelled |
| `tapis.registrationGraceMinutes` | `20` | RUNNING without registration before cancel |
| `tapis.consecutiveIdleTicks` | `3` | Idle/offline observations before a worker is removed |
| `tapis.registryRetentionDays` | `7` | Keep closed records this long |
| `tapis.maxUnauthorizedCancelRetries` | `3` | 401/403 cancel outcomes before a job is marked `unreachable` |
| `tapis.instanceId` | unset | Tag in job names (`clusterodx-<n>-<id>-…`) |
| `tapis.jobTokenKeeper.enabled` | `false` | Mint one token per job at submit (see Job token) |
| `tapis.jobTokenKeeper.graceMinutes` | `60` | Added to queue wait plus maximum run time when sizing the token lifetime |
| `tapis.jobTokenKeeper.targetSitePrefix` | unset | Required when enabled; prefix of the `target_site_id` sent to Tapis. When missing, ClusterODX logs an error and keeps per-job tokens off |
| `maxUploadTime` | `3600` | Seconds a registered worker may sit idle (now live for Tapis) |
| `worker.cancelUnknownJobs` | `false` | Cancel verified unknown jobs at registration |

### Job token

With `tapis.jobTokenKeeper.enabled: true`, ClusterODX mints one Tapis token per job at
submit (`POST /v3/tokens`, authorised by the owner's token, same user, tenant
`tapis.tenantId`). Its lifetime is `min(48 h, queue wait bound + maximum run time +
graceMinutes)`. The token is held in memory only, beside the owner token.

- It is used only for ClusterODX's own Tapis calls on that job: the vacuum's status
  read, cancels (WebODM cancel, vacuum retry, aborted submit) and `destroyNode`. This lets
  the vacuum read a job that reached its wall limit, and cancel it, after the owner's own
  token has expired. The expiry check uses the expiry of the token in use.
- It is never given to the worker, never stored in the route table, the task table or the
  job registry, and never replaces the owner token in the refresh paths.
- It is revoked (`POST /v3/tokens/revoke`, best effort) when the job ends or its cancel is
  confirmed, and on a graceful shutdown.
- It is lost on a restart, as the owner token is; a restored job uses the owner token.
- If the mint fails, the job is submitted with the owner token as before. ClusterODX logs a
  `job token not minted` warning with the user and job name, and the admin page shows the
  count of such fallbacks since start.

Log lines for the token carry the user and job name, never a token.

### Operator procedure for `unreachable` orphans

Search the log for `orphan requires operator action`. Each line gives the Slurm
job name (`clusterodx-…`), Tapis UUID, owner and queue. Cancel it as the owner
with `scancel` on the login node, or with the owner's token:
`POST https://portals.tapis.io/v3/jobs/<uuid>/cancel`. ClusterODX cannot do this
itself because it keeps no tokens on disk.

## Checkpoint resume

Re-run a finished task from the checkpoint its `nodeodx-ls6` worker left on Corral,
instead of from scratch. Off by default (`tapis.resume.enabled: false`); with the
flag off every route below answers `disabled` and `POST /task/restart` keeps its old
"Please create a new task" answer. Design:
`docs/design/2026-11-06-task-versions-and-resumable-reruns.md` (Part B).

### Configuration keys

Under the private Tapis ASR configuration file.

| Key | Default | Meaning |
|---|---|---|
| `tapis.resume.enabled` | `false` | Master switch |
| `tapis.resume.syncTimeoutSeconds` | `600` | How long teardown waits for the worker's terminal checkpoint |
| `tapis.resume.syncPollSeconds` | `5` | Manifest poll interval during that wait |
| `tapis.checkpointRoot` | `/corral/webodm/media/.nodeodm-checkpoints` | Checkpoint root as ClusterODX reads it (host path) |
| `tapis.checkpointNodeRoot` | `/corral/utexas/BCS26030/webodm/media/.nodeodm-checkpoints` | The same directory as the worker sees it |
| `tapis.checkpointScratchRoots` | `["/scratch", "/work"]` | Passed to the worker as `NODEODM_RESUME_ALLOWED_ROOTS` |
| `tapis.checkpointIntervalSeconds` | `900` | Passed as `NODEODM_CHECKPOINT_INTERVAL_SECONDS` |
| `tapis.checkpointRetentionSeconds` | `604800` | Passed as `NODEODM_CHECKPOINT_RETENTION_SECONDS` |

ClusterODX reads `<checkpointRoot>/<uuid>/manifest.json` as its own user; the root
and manifests must be world- or group-readable. It never writes the checkpoint.

### Routes

All three need the token that owns the task: the route table's token while a worker
holds the task, else the task-table entry's. Anything else gets the usual
`Invalid route … no task found for this token` error. Errors are `{"error": "<text>"}`
with the reason code in the text.

**`GET /task/<uuid>/resume`** answers from the manifest (cached 60 s per uuid; the
resume enforces the cached decision):

```
{ resumable, reason, expiresAt, engineVersion, stagesCompleted,
  checkpointBytes, split, resumableClasses, schemaVersion }
```

`expiresAt` is epoch milliseconds (the worker writes epoch seconds; seconds, milliseconds and ISO text are all accepted and normalised).
`reason` is `null` when resumable, else one of `no_manifest`, `legacy_manifest`
(schema below 2 or a required field missing), `partial` (any state other than
`synced`, or `dataComplete` false), `write_failed`, `expired`, `optimize_disk_space`,
`inconsistent`, `no_data` (state `manifest_only`: copying was off), `disabled`, `not_owner`, or `not_tapis` (another ASR provider).
`resumable` is true only for `state == synced && dataComplete && not expired &&
!optimizeDiskSpace`. The worker re-checks engine version, image digest and stage
prerequisites at restore and reports `resumeFallbackReason`; the lookup does not
know the worker image. `resumableClasses` is `[]` for a non-split task, `["M","O"]`
for a split task whose manifest says every submodel kept its point cloud
(the boolean `submodelCloudsPresent`, else all values of the `submodelClouds` map), and `["M"]` otherwise (with `classReason:
"submodel_clouds_missing"`).

**`POST /task/resume`** with `{uuid, options, newVersion, resumeClass?, imagesCount?}`.
`options` is the task option list (array of `{name, value}`) as an array or a JSON
string; `tapis-queue`, `tapis-max-run-time`, `tapis-node` and `tapis-allocation` in it
shape the job as for any task. With `newVersion` the task runs under a new uuid
(`crypto.randomUUID()`, the checkpoint is never modified); otherwise it replaces
`uuid`. Answers `{uuid: <target>, resumedFromStage, resumeMode: "resume",
checkpointEngineVersion, checkpointUuid: <source uuid>}` as soon as Tapis accepted the
job. Refused (text carries the code) when the lookup says not resumable, the task still
has a live worker (`task_active`), a resume of that target is pending
(`resume_in_progress`), or the class/node-count rules below fail.

Split tasks are re-run by class. The class is the `resumeClass` field (`"M"` or
`"O"`) when present; otherwise it is inferred from the `rerun-from` option: `merge`
is M, `odm_meshing` or any later stage (`mvs_texturing`, `odm_georeferencing`,
`odm_dem`, `odm_orthophoto`, `odm_report`, `odm_postprocess`) is O, and an earlier
stage or none is refused (`class_unavailable`; the change needs a full run). The same
inference applies to `POST /task/restart`. A class missing from `resumableClasses` is
refused with `class_unavailable` too. Non-split checkpoints pass the options through
unchanged. Class M runs the primary with `rerun-from merge`; class O adds
the internal `submodel-rerun-from odm_meshing`. Any caller-supplied value for those two
options is replaced. A split resume needs the original node count (manifest
`nodeCount`, else the largest `nodeCount` in the job registry for the task); fewer
is refused (`node_count_too_small`), an absent `tapis-node` defaults to the original,
and when neither the manifest nor the registry knows the original, the requested
`tapis-node` is accepted without enforcing it.

**`POST /task/restart`** on a task with no worker: when the lookup says resumable it
resumes in place (no new uuid) and answers `{success: true, resumed: true}`; otherwise
(including flag off) the legacy "Please create a new task" error.

### Worker environment

Added to the job for every resume (the usual credentials and configured
`job.envVariables` are unchanged and cannot be overridden):

| Variable | Value |
|---|---|
| `NODEODM_CHECKPOINT_ROOT` | `tapis.checkpointNodeRoot` |
| `NODEODM_CHECKPOINT_INTERVAL_SECONDS` / `_RETENTION_SECONDS` | config |
| `NODEODM_RESUME_TASK_UUID` | source uuid |
| `NODEODM_RESUME_AS_UUID` | new uuid, only with `newVersion` |
| `NODEODM_RESUME_CHECKPOINT_PATH` | `<nodeRoot>/<source uuid>` |
| `NODEODM_RESUME_OPTIONS_JSON` | the options above, without `tapis-*` |
| `NODEODM_RESUME_ALLOW_COLD_START` | `0` always |
| `NODEODM_RESUME_ALLOWED_ROOTS` | `tapis.checkpointScratchRoots` joined by `:` |
| `NODEODM_RESUME_IMPORT_PATH` | only when the manifest records `importPath` (path-mapped) |

### Flow

1. The route checks ownership, then `resumeTaskFromCheckpoint` validates the cached
   lookup, builds options and environment, and calls `createNode`, which writes the
   registry record `{resumeOf, newUuid, class, stage, state: submitting, checkpointResume}`
   **before** the Tapis submit.
2. ClusterODX replaces the task-table entry for the target uuid with `QUEUED`,
   output `Restoring checkpoint…`. Cancelling the task meanwhile cancels the pending
   job through the Tapis API (never `scancel`).
3. The worker registers. A registration for a resume job carries `checkpointResume`,
   `resumeTaskUuid`, `resumeMode`, `resumeFallbackReason` and `schemaVersion`.
   - No fallback reason: the route for the target uuid is added, **then** the task-table
     entry is deleted. No upload happens.
   - A `resumeFallbackReason` (the worker sends `resumeMode: "failed"`, then exits by itself, so a cancel Tapis refuses because the job is ending is treated as done), or a worker that does not acknowledge the resume at all
     (`resume_not_acknowledged`, e.g. an old image): the task is marked `FAILED` in the
     task table with `errorMessage: "Resume failed: <reason>"`, the registry records
     `resumeFailure`, the job is cancelled via Tapis and nothing is handed off. The
     registration is answered `200 {resumeFailed: true, terminate: true, reason}`.
   After a ClusterODX restart a restored pending resume still hands off by routing.
4. **Teardown waits.** `onCommit` snapshots the task into the task table immediately,
   then, for a worker that registered with `schemaVersion >= 2` while
   `tapis.resume.enabled`, polls the manifest until its state is `synced`,
   `write_failed` or `partial` or `syncTimeoutSeconds` passes, and only then destroys
   the node. A manifest naming a different `writerJobUuid` than the worker's Tapis job
   (a stale checkpoint from the earlier run of an in-place resume) does not count.

### Failure forwarding

When the vacuum finds that the Tapis job behind a task ended `FAILED` or `CANCELLED`
(for example a Slurm time-limit kill) it fetches the job record and fails each task
routed to that worker, or still waiting for it, in the task table: `status.code`
`FAILED` and `status.errorMessage` = `<remoteOutcome>: <lastMessage>` (300 characters
at most, token-like strings redacted). WebODM's `last_error` then shows the real reason
instead of a lost node. A task already `COMPLETED`/`FAILED`/`CANCELED` in the table
is left alone. `remoteOutcome` is also stored in the registry record. Failed-task answers carry `imagesCount: 0` and `options: []` when the entry had none. A task failed by the offline-worker sweep reports `tapisStatus: UNKNOWN` (no Tapis read backs that failure) until the vacuum reads the job again. Only the
vacuum sees this, so the message appears within `tapis.vacuumIntervalSeconds`.

### Known limits

- The task-table entry is in memory; after a ClusterODX restart a queued resume has
  no entry until its worker registers.
- A task whose route and task-table entry are both gone (task table entries expire
  after two days) cannot be looked up or resumed, though the checkpoint lives
  seven days.
- Uploaded `images/` stay in the checkpoint in this release.

## Split-merge coordinator behind nginx

Set `--public-address https://clusterodm.tacc.utexas.edu` when starting the
TACC cluster proxy so generated `sm-cluster` URLs use the public HTTPS endpoint.
Without an explicit address, ClusterODX accepts `X-Forwarded-Proto: http` or
`https` only from a loopback reverse proxy; nginx must overwrite that header
with `$scheme`. Native TLS still selects HTTPS. Other proxy topologies should
use an explicit public address. This avoids HTTP-to-HTTPS 301 redirects that
can change split-task POST requests into GET requests.

NodeODX multi-host allocations use the same admin/worker model as NodeODM LS6:
one primary claims the original task; the other hosts register as ordinary
workers and can receive submodel tasks without claiming the parent. Worker
registration IDs and endpoints are distinct even though the Tapis job is shared.

## Shared submodel protocol v1

An authenticated `/info` request advertises
`capabilities.shared_submodel_v1` only for a caller with an owned parent route
and a capable worker in that route's allocation. NodeODX must be explicitly
configured for shared mode with a compatible engine image.

The submodel request uses `shared_submodel_version=1`, an image-directory
`import_path`, immutable `seed_path`, `parent_task_uuid`, and `attempt_id`.
The `set-uuid` header must equal the attempt UUID. Existing `options`, `outputs`
and `skipPostProcessing=true` are preserved. ClusterODX derives
`shared_source_job_uuid` from the owned parent route; clients cannot supply it.
Only capable workers with matching registration allocation metadata are eligible.
Shared requests cannot autoscale into an unrelated allocation or run when
split-merge support is disabled. Worker validation and task-owned copies remain
required; filesystem visibility alone is not authorization.

The ordinary image-only `import_path` API is unchanged. V1 removes HTTP image
uploads, not shared-filesystem copying or result downloads. Existing pending
submission descriptors preserve the optional fields for handoff compatibility;
process-local pending tasks still do not survive a restart.

## Which Tapis job ran a task

`GET /task/<uuid>/tapis?token=<task owner token>` returns the Tapis job behind a
ClusterODX task, so a client (WebODM's run records) can store the job id for
provenance and look the rest up in Tapis later:

```json
{"uuid": "<task uuid>", "tapisJobId": "<Tapis job uuid>", "jobName": "<ClusterODX job name>",
 "state": "registered", "queue": "normal", "nodeCount": 2, "maxMinutes": 360, "submittedAt": 1700000000000}
```

While the worker is still routed the id comes from the node; afterwards it comes from
the job registry, which keeps closed records for `tapis.registryRetentionDays` (default
7). Only the token that created the task is answered; any other token, or an unknown
task, gets an `error` object. Fields are `null` when unknown.

