# Architecture

[← Back to Seed](../README.md)

Seed is a local coordinator for image and video generation. The Fastify server,
React interface, SQLite database, credentials, chat history, job history, and
Library all live on the user's computer. Generation runs on GPU workers that the
user explicitly rents from Vast or RunPod.

## Request flow

1. The user selects an Image or Video offer and confirms the quoted rental.
2. Seed records launch intent before asking the provider to create the rental.
3. Seed connects to the worker through a private SSH tunnel and verifies its
   identity, role, protocol version, and pinned container release.
4. The worker downloads its pinned base models and the enabled LoRAs for its
   immutable launch manifest. Credentials are supplied in memory and are not
   written to worker logs or job history.
5. Seed durably assigns compatible requests. Each worker processes one output
   at a time; additional compatible workers allow parallel outputs.
6. The coordinator downloads each result, verifies it, saves it into the local
   Library, and only then acknowledges deletion of the remote copy.
7. The user explicitly drains or cancels work before Seed releases the rental.

Seed never rents or replaces a GPU automatically. Closing the browser or
stopping the local server does not terminate a provider rental.

## Worker roles

- **Image** runs text-to-image with Krea 2 Turbo and image-to-image with MiniMax H3 Image
  on an RTX 5090 or RTX PRO 6000.
- **Video** runs text-to-video and reference-to-video with MiniMax H3.

A rented worker has one role. A local worker runs one engine process that serves
both roles, and ComfyUI swaps models itself.

## One engine

One software spec, [`worker/engine.json`](../worker/engine.json), defines the
engine for cloud and local, image and video, with one lockfile per OS generated
from it. One entry point, `worker/run.py`, starts the gateway and engine on every
host, and one builder, `server/jobs/graphs.ts`, makes every graph. Host
differences stay in configuration.

Hardware profiles in [`worker/hardware.json`](../worker/hardware.json) are
selected by the detected GPU. A profile picks model files and attention tuning.
Only profiled GPUs run video: the RTX 5090, local or rented, and the rented
RTX PRO 6000.

## Stopping a local engine

Seed asks the engine to stop through an authenticated route. The engine ends any
job, unloads models through ComfyUI's model management, and exits normally, and
Seed waits for that exit. A Windows Job Object held by a small supervisor ends the
engine only if Seed itself dies. See [Use your own GPU](local-worker.md).

The application pins the deployable images by digest in
[`worker/releases.json`](../worker/releases.json). The worker protocol and
container layout are documented in [`worker/README.md`](../worker/README.md).

## Persistence and recovery

SQLite is the durable coordinator. Provider launches, worker assignments,
submissions, receipts, output transfers, and release intent are recorded before
irreversible external actions. On restart, Seed reconciles provider resources
and worker receipts rather than repeating an uncertain launch or generation.

The database schema has one baseline and an ordered list of one-time
migrations. A new profile gets the current schema directly. An existing profile
must be at least schema version 10; older or newer schemas are refused. Before
each migration runs on an existing profile, Seed saves a copy of the database as
`studio-before-v<version>.sqlite` in the data directory. Config
files are normalised once at startup and marked with `config-version.json`.
Read paths do not carry compatibility code for older records.

## Server modules

The server is grouped by domain under [`server/`](../server/). `main.ts` and
`cli.ts` are the entry points. Each module may import only the modules in its
row, all listed above it, and `oxlint` enforces this with `no-restricted-imports` overrides in
[`.oxlintrc.json`](../.oxlintrc.json):

| Module      | Owns                                                                                         | May import                                          |
| ----------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `core/`     | storage paths, settings, credentials, database, diagnostics journal, route and state helpers | nothing (types only)                                |
| `requests/` | validation of generation requests                                                            | core                                                |
| `loras/`    | the LoRA catalogue and Civitai imports                                                       | core                                                |
| `library/`  | media uploads, previews, notes, collections, frames                                          | core, requests                                      |
| `worker/`   | the worker HTTP protocol, transfers and contracts                                            | core                                                |
| `local/`    | the local engine, its setup and adapters                                                     | core, requests, loras, worker                       |
| `pool/`     | rented workers, providers and executors                                                      | core, requests, loras, worker, local                |
| `jobs/`     | the job queue, graphs, activity and preferences                                              | core, requests, loras, library, worker, local, pool |
| `chat/`     | chat turns and request cards                                                                 | core, requests, library, jobs                       |
| `admin/`    | credentials, remote access and diagnostics routes                                            | core                                                |
| `app/`      | the Fastify app, lifecycle, startup checks and upgrades                                      | everything; nothing imports `app/`                  |

Every module also may import [`shared/`](../shared/). Each module with HTTP
routes registers them from its `routes.ts`; `app/http.ts` only assembles the app.

Records with a lifecycle change state only through a transition table checked by
`transition()` in `core/states.ts`: jobs (`jobTransitions`), rented workers
(`rentalTransitions`), the local worker (`localTransitions`) and chat request
groups (`groupTransitions`). An illegal move throws.

## Web app

[`web/`](../web/) is one React page built by Vite into `dist/web`. The server
serves it for every client route (`/`, `/chat`, `/chat/:id`, `/library`,
`/admin`), so deep links and reloads open the same view; any other path is a JSON 404. Each page load gets a fresh CSP style nonce, which `main.tsx` passes to the
dialog scroll lock.

- **Styling:** Tailwind CSS v4. Design tokens and base styles live in
  `styles.css`; `ui.tsx` and `overlays.tsx` hold the shared primitives, built on
  Radix (dialog, popover, menus, tabs, tooltip, checkbox).
- **Server state:** TanStack Query. `api.ts` holds the fetch helper, query keys
  and shared queries; `chat-api.ts` and `library-api.ts` cover their pages.
- **Client state:** one zustand store in `store.ts` (mode, dialogs, Library
  filters, Generate drafts). `drafts.ts` restores saved drafts.
- **Routing:** `router.ts` maps the address to a page with the History API.
  `shell.tsx` lays out the sidebar and page; each page has its own file
  (`generate.tsx`, `chat.tsx`, `library.tsx`, `admin.tsx`) with feature files
  beside it, such as `workers.tsx`, `preview.tsx` and `inputs.tsx`.

## Interfaces

The HTTP API is internal to the bundled web application. Its authoritative
routes live in the `routes.ts` file of each server module. Shared request and
response types live under [`shared/`](../shared/). This document intentionally
describes system boundaries instead of duplicating every internal route.
