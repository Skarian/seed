# User privacy

The user forbids agents from inspecting their generated or uploaded images and
their prompt text. This restriction applies to debugging, verification, browser
previews, logs, API responses, and delegated work. Do not open image files or
image previews, display prompt text, or request either from another agent.

Use metadata only: job IDs and states, timing and resource measurements, download
progress, hashes, sizes, and technical errors that do not contain prompt text.
Prefer endpoints and diagnostic exports that omit private content at the source.
Do not inspect raw user job snapshots or raw logs that may include prompts.
Tests may use agent-authored synthetic fixtures that contain no user content.

# New feature threads

When a new thread starts with a feature request, check `git status` before editing.
If the worktree is clean, create a feature branch there. If it is dirty, create
a separate worktree with a new feature branch and leave the original worktree
untouched. When the feature is complete, merge the latest target branch into
the feature branch if you used a separate worktree. In either case, push the
feature branch and open a pull request against the target branch.
