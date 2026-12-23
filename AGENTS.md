# User privacy

The user forbids agents from inspecting their generated or uploaded images and
their prompt text. This restriction applies to debugging, verification, browser
previews, logs, API responses, and delegated work. Do not open image files or
image previews, display prompt text, or request either from another agent.

Use metadata only: job IDs and states, timing and resource measurements, download
progress, hashes, sizes, and technical errors that do not contain prompt text.
Prefer endpoints and diagnostic exports that omit private content at the source.
For live debugging, run `npm run diagnose -- --profile C:/Services/Seed/profile --since 2h`
from a worktree with dependencies installed. Use the actual profile directory.
Never query snapshot or chat JSON by hand or inspect raw logs. The report uses
fixed error descriptions and estimates local engine launches from log creation
times without reading log contents.
Tests may use agent-authored synthetic fixtures that contain no user content.

## Synthetic test instances are exempt

Instances that agents start with `npm run test:e2e` or `npm run demo` use a fresh
isolated profile under `.local/`. They hold only agent-written synthetic prompts and fixture media, never
user content. Agents may capture, open and inspect screenshots, browser previews,
images, prompts and API responses from those instances, including in delegated
work. The rules above still apply to every other Seed profile.

# New feature threads

When a new thread starts with a feature request, check `git status` before editing.
If the worktree is clean, create a feature branch there. If it is dirty, create
a separate worktree with a new feature branch and leave the original worktree
untouched. When the feature is complete, merge the latest target branch into
the feature branch if you used a separate worktree. In either case, push the
feature branch and open a pull request against the target branch.

The live Seed service runs from the `E:\projects\seed` checkout and serves its
`dist/`. Never build, install packages or switch branches there. Do feature work
in a separate worktree.

# Engineering rules

CI enforces these on every pull request. Run `npm run check` before pushing.

- **Smaller is better.** `budget.json` caps files and non-blank lines per area.
  Prefer deleting and reusing code to adding it. Raising a budget needs a reason
  in the pull request description. Lower it with `npm run budget -- --write` after
  a cut.
- **Zero lint violations.** `npm run lint` runs oxlint with type information and
  fails on any violation. Fix the cause: type data where it enters (TypeBox
  schemas), restructure code that trips complexity or size limits. Never add
  disable comments, `@ts-` directives or casts that hide unvalidated data.
- **No dead code.** `npm run knip` fails on unused files, exports and
  dependencies. Delete them; do not export something only for later.
- **No new dependencies** without the owner's approval in the pull request.
- **No abstraction without two callers.** Inline single-use helpers, wrappers and
  files. Do not split code into small files that only one place imports.
- **Typed boundaries.** No `any`, no non-null `!`, no unchecked casts of
  `response.json()`. `web/` reaches the server only over HTTP, and `shared/`
  imports nothing from `web/` or `server/`.
- **Formatting is automatic.** Prettier for TypeScript, CSS, JSON and Markdown;
  Ruff for Python. Never hand-format. `prompting/` is runtime prompt text and is
  not formatted.
- **Delete compatibility code** for retired behaviour instead of keeping shims.
