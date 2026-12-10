# Development

[← Back to Seed](../README.md)

Use Node.js 24 or later. On Windows, `npm ci` also needs Python and the C++
build tools, because npm runs node-gyp for `better-sqlite3`:

```powershell
winget install --id astral-sh.uv --exact --scope machine
uv python install 3.12 --default
uv python update-shell
winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --override "--quiet --wait --norestart --nocache --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Open a new terminal afterwards so the updated PATH applies.

```sh
npm ci
npm run build
npm test
```

The web app in `web/` uses React, Tailwind CSS, Radix, TanStack Query and
zustand; see the [architecture](architecture.md#web-app) for its layout. Vite
builds it into `dist/web`, which the server serves.

`npm run dev` builds and starts Seed. Set `STUDIO_DEV_ROOT` to an isolated
directory when developing against disposable application data. Provider and
worker tests use injected transports and fixtures unless a command explicitly
states that it performs paid live qualification.

## Checks

`npm run check` runs everything CI runs on a pull request, except the worker
tests:

| Command                     | What it enforces                                                                                                                                                   |
| :-------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run format:check`      | Prettier for TypeScript, CSS, JSON and Markdown; Ruff for Python. `npm run format` fixes it.                                                                       |
| `npm run lint`              | oxlint with type information. Older violations are listed in `lint-baseline.json`; a file's count may only fall. `npm run lint -- --update` lowers it after fixes. |
| `npm run lint:py`           | Ruff lint rules for the worker.                                                                                                                                    |
| `npm run typecheck`         | TypeScript, strict.                                                                                                                                                |
| `npm run knip`              | No unused files, exports or dependencies.                                                                                                                          |
| `npm run budget`            | File and line budgets per area in `budget.json`. `npm run budget -- --write` lowers them after a cut.                                                              |
| `npm test`                  | Unit tests.                                                                                                                                                        |
| `npm run check:publication` | No credentials, personal details or local paths in tracked files.                                                                                                  |

Ruff runs through `uvx`, so install [uv](https://docs.astral.sh/uv/). Run the
worker tests with:

```sh
uv run --no-project --with-requirements worker/requirements-test.txt python -m pytest worker
```

## Journey tests

```sh
npm run build
npx playwright install chromium
npm run test:e2e
```

Journey tests drive the built web app in Chromium through whole user flows:
renting and quitting workers, generating, chat requests, the Library, inputs,
Admin and recovery after a restart. Each test starts its own Seed server from
source with a fresh profile under `.local/e2e/`, fake GPU providers and workers,
a fake Civitai and a fake OpenRouter. The server and the browser reject every
outside call. Tests run in parallel; the suite takes about 15 seconds.

The fakes live in `tests/e2e/support/`. Set a scenario on `seed.gpu.scenario`
(for example `preparation = 'lora_failure'` or `generation = 'failure'`) to
exercise failure paths. Passing journeys does not qualify GPU compatibility,
generation speed, output quality or provider availability. See the
[operations guide](operations.md) for live qualification.

## Demo instance

```powershell
npm run build
npm run demo
```

This starts the same fake-GPU server on `http://127.0.0.1:4312` (set
`SEED_DEMO_PORT` to change it) with a fresh profile under `.local/e2e/`. If
`OPENROUTER_API_KEY` is set in your shell, chat goes to the real OpenRouter and
uses real credit; otherwise chat uses the fake. Every other outside call is
blocked. Use only synthetic prompts. Press Ctrl+C to stop and remove the
profile.

Native Windows GPU tests are documented in the [local worker guide](local-worker.md).
They use real models and run serially; normal unit tests do not load a GPU.
To run Python fixtures without public model downloads, set `HF_HUB_OFFLINE=1`.
In a restricted workspace, pass a fresh `--basetemp` below `.local/tests` and
`-p no:cacheprovider` to pytest. The missing-source preparation fixtures should
fail immediately offline rather than waiting for network retries.
