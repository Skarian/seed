# Operations and development

[← Back to Seed](../README.md)

Seed is a local image and video studio with a server-owned GPU worker pool.
Your PC stores the Library, chat history, job records, credentials, and rental
history. Image and video workers run on GPUs you choose from Vast or RunPod.

## Run locally

Use Node 24 or later and an OpenSSH client. On Windows, `npm ci` also needs
Python and the Visual Studio C++ build tools; see [Development](development.md).

```sh
npm ci
npm run build
node dist/server/cli.js setup
node dist/server/cli.js start
```

Setup works without keys. Open the printed address and enter your provider,
OpenRouter, Civitai, and optional Hugging Face keys in **Admin → Credentials**.
Saved keys take precedence over environment values and never return to the
browser. Provider keys cannot be removed while their rentals are unresolved;
replacement keys must still see every active rental.

`seed start` launches a detached local server. Closing the browser leaves
workers, jobs, transfers, and cost tracking running. Keep this PC awake and
connected. `seed stop` stops the coordinator, not your rentals: restart Seed to
resume reconciliation, or explicitly quit workers before stopping the server.
Use `seed setup --host <LAN IPv4>` while stopped to select a local-network
address. Remote access requires an authenticated reverse proxy; see below.
To start Seed at boot without signing in, see the
[Windows service guide](windows-service.md).

## MiniMax H3 Image edit guide

The [MiniMax community license](https://huggingface.co/MiniMaxAI/MiniMax-H3-Image/blob/8ced60068623def5b74b4d10558117cb61d6482d/LICENSE) excludes the United States, European Union, United Kingdom and South Korea. Check your authorization before using the model or guide.

For an authorized installation, save the [official English edit guide](https://huggingface.co/MiniMaxAI/MiniMax-H3-Image-PE/resolve/35603d4b63949afa12cb098227fffefedf081afa/prompt/edit/task_prompt.txt) unchanged as `prompting/minimax-h3-image-edit.txt` under the profile's config directory. Seed checks its SHA-256 after normalizing line endings. The guide adds about 7,500 Gemma tokens only when Chat loads an image edit. Seed appends its editable `image-to-image.md` instructions for request tools, labels and LoRAs. Without the local file, only the Seed instructions apply.

## Remote access

In **Admin → Access**, save a **Remote URL**, for example
`https://seed.example.com`. Seed accepts that exact HTTPS address in addition to
its existing local address. It is stored as `publicOrigin` in the normal user
`settings.json`. Saving or removing it takes effect for new requests without
restarting Seed or its workers. Local access remains available for recovery.

The setting permits an address; it does not create a tunnel or provide a login.
For Cloudflare, create an Access application restricted to your account **before**
publishing the tunnel route. Protect the whole hostname, including API and media
paths, and enable **Protect with Access** so `cloudflared` validates Access tokens.
Use a named tunnel: Quick Tunnels do not support the chat event stream.
See [Cloudflare's authenticated application guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).

Point the tunnel at Seed's configured local URL (for example
`http://<LAN_IP>:4310`). Preserve the public HTTP Host header; do not override
it with the local IP. Seed does not trust forwarded headers to grant access.
Keep the tunnel and Seed running, and keep the PC awake. No router port forwarding
is needed for Cloudflare Tunnel. Keep lifecycle control ports and the QA gallery
outside the tunnel, and bypass caching for Seed's private API/media responses.

Only a full HTTPS origin is supported: no wildcard, credentials, query, fragment,
or subpath such as `/seed`. Removing an address blocks new requests through it;
use Cloudflare Access or stop the tunnel to revoke remote sessions, including
already-open streams. Cloudflare credentials belong to `cloudflared`, not Seed.

## Workers

The sidebar GPU status opens the pool. Browse both providers, choose Image or
Video workers, select quantities, and review the combined hourly quote before
launching. The app provisions each rental, connects through a private SSH
tunnel, prepares its models and adapters, and dispatches compatible queued jobs.
No chat agent or external provisioning script is involved.

- **Image:** Krea 2 Turbo for text to image, plus MiniMax H3 Image for editing on an RTX 5090 or RTX PRO 6000.
  Generate and Chat accept one source and up to fifteen reference images, Quantity
  and Seed. One ComfyUI engine manages both image workflows.
- **Video:** MiniMax H3 for text and reference generation, including optional
  generated audio. Both FL and Ref tasks share one logical Video worker.

Each worker executes one output at a time. Quantity fans outputs across
compatible workers, or runs them sequentially when only one worker fits.
Image jobs never take over a rented Video worker. Requests can queue with no workers;
Seed never rents or replaces a GPU without an explicit launch.

Rentals stay up until you quit them. Every rental and the cloud pool support:

- **Finish jobs and quit:** drain compatible requests already queued when you
  click, save and acknowledge outputs, then terminate the rental.
- **Cancel jobs and quit now:** terminate without waiting for generation,
  preparation, or output transfers. Unsaved work may be lost. The pool action
  also cancels queued requests.

The sidebar and popup show hourly rates and estimated spend for active rentals.
Released rentals remain in Activity. Estimates include quoted compute and
provisioned disposable storage. Vast transfer charges are shown where supplied
but are not included in elapsed-time spend. These are estimates, not invoice
reconciliation. Charges remain visible while termination is unconfirmed.
There are no per-generation cost estimates or approval price gates.

**This PC** is a separate native Windows executor, off by default. Its one GPU
reservation spans image/video role changes, saving, and acknowledgement. It
unloads 20 minutes after the last output is saved. Auto / This PC / Cloud is saved per request;
local-only work does not keep a draining rental alive. See the
[local worker guide](local-worker.md) for setup, qualified combinations,
process containment, recovery, and cleanup.

## Worker image releases

Build targets, protocol, pinned model sources, and publication instructions
are in [worker/README.md](../worker/README.md). `worker/releases.json` must contain
published image references pinned by registry digest before live rentals are
enabled. A local Docker build alone is not a deployable provider release.
Unpublished releases fail before any provider create call. The package includes
these release records and each role's base-model manifest.

The current Image and Video releases are public on GHCR and pinned in
`worker/releases.json`. Verify every pinned digest through anonymous registry
access before enabling it for live rentals.

## Generate and Chat

- Images: 864×480, 1344×768, 1920×1080, or 2560×1440 PNG, in either orientation.
- Video: 864×480 or 1344×768 in either orientation, 5–15 seconds, generated audio or silent.
- Text to video, reference to video, and first/last-frame image guides.
  General references and frame guides can be combined.
- Quantity 1–16, with persisted output seeds.
- Pick Frame in the video preview saves a full-resolution image to the Library.

Generate and Chat use the same persisted request and job pipeline. Chat prepares
requests for approval and receives eligible LoRA descriptions, trigger words,
and strengths. It generally chooses one adapter or none. Generation can continue
without an open chat or browser tab.

## LoRAs

In **Admin → LoRAs**, paste a Civitai URL. Seed checks the model family, lists
versions/files, and lets you map each file to supported workflows. The same
file can be mapped to both H3 routes when appropriate. Filenames never determine
compatibility. Set a name, description, trigger words, and preferred strength.
Apply records pinned Civitai file/version IDs, URL, size, and SHA-256 locally.

The actual files download directly to a **new worker** from Civitai/CDN using
your saved credentials. Seed does not relay binaries through the PC or upload
them to another inference service. Every new worker receives all enabled,
source-ready adapters for its role; the launch manifest is immutable. Existing
workers do not receive later additions. A request needing an absent adapter
waits for a compatible new worker.

A failed optional adapter can be retried or omitted before readiness. Once
ready, the installed adapter inventory is frozen. Generation supports up to
three explicitly selected adapters, each at strength 0–4. Successful worker
outputs record compatibility evidence; old provider tests do not imply worker
compatibility. Adapters without a proven original source are marked for
reimport rather than silently downloading different bytes.

## Recovery and storage

The server journals launch intent before provider creation and job assignment
before submission. Uncertain provider creates are reconciled by the unique
recorded launch name; they are never blindly repeated. Quit intent also applies
to rentals discovered after a delayed create response. One coordinator owns a
profile, and the database enforces one active job attempt per worker and per job.

Outputs are downloaded to partial files, checked by size/SHA-256, decoded,
saved to the Library, and only then acknowledged for worker cleanup. A failed
save retains the remote output and offers a retry without generating it again.
A missing job receipt never triggers an automatic duplicate generation.

Use the standard user data/config directories (shown in Admin). In development,
`STUDIO_DEV_ROOT` selects an isolated profile. Seed opens profiles at schema
version 10 or later. Upgrading to version 11 removes job history from the
retired API provider, fails pool requests saved before submission envelopes
(create them again), and turns frame sequences into ordinary Library images.
Saved media files, Library assets, notes and chat history remain.

## Acquisition history and diagnostics

Seed retains worker acquisition summaries and lifecycle milestones in its normal
user data directory (`studio.sqlite`), including released and rejected attempts.
History records the provider, GPU/host when supplied, pinned image, hourly rate,
first readiness time, recovery actions and release confirmation. Rentals that
predate history capture are marked `not_captured`; missing readiness timestamps
are unknown, not evidence that a historical worker failed.

`seed diagnostics --since YYYY-MM-DD --provider vast --class image` prints the
acquisition report. `seed diagnostics --worker WORKER_ID` prints the timeline,
retained failure explanations and the first page of detailed exchanges. This
works while the server is stopped and never rents or modifies provider resources.

The same reports are available from `GET /api/v1/pool/history` (optional `from`,
`to`, `provider`, `worker_class`), and `GET /api/v1/pool/workers/:id/history`
(`after` follows `next_cursor`). `GET /api/v1/diagnostics?level=error` exposes
sanitized server exceptions with cursor pagination. Query dates use ISO timestamps.
The normal application same-origin restrictions apply to all these routes.

Detailed exchanges retain status, timing, correlation IDs and bounded sanitized
response content for 90 days, capped at 10,000 events. Request credentials,
environment values, prompts and references are excluded. Long-term acquisition
summaries, milestones and grouped failure explanations survive detail expiry.
Errors are sanitized before local storage. During container startup, Seed samples
RunPod system/container logs and Vast's provider-managed S3 daemon-log exports at
most once per worker every five minutes. Reachable worker download/engine log
tails are collected after stalls or failures. Collection failures are recorded
too. Log collection never delays immediate release. Provider rate limits preserve
their Retry-After delay when retrying termination.

For qualification, `POST /api/v1/pool/workers/:id/history` can attach a campaign,
note and a sticky `manual_intervention` flag. A repaired attempt must remain
marked; reaching readiness is distinct from qualification without manual repair.
Spend figures are elapsed-rate estimates, not invoices or transfer-inclusive totals.

## Running verification

```sh
npm run check
npm run build
npm run test:e2e
```

Tests use injected provider and worker transports, isolated local profiles and
real persisted app state. Journey tests reject outside network calls; they
cannot rent a GPU or submit paid inference. Worker CPU tests and local container
smoke checks are documented in `worker/README.md`.

Live GPU inference and provider purchases require a separate test
run; passing offline tests does not establish generation latency or quality.
