# Chat benchmark

Run `npm run bench:chat` from the repository root with OPENROUTER_API_KEY in the environment. This spends OpenRouter credits on chat and synthetic pictures. Each scenario uses a fresh temporary studio. The normal Vitest configuration excludes this directory.

The default is one run of all 164 scenarios. Set EVAL_REPS to 3 for 492 runs. EVAL_ONLY accepts comma-separated substrings of scenario names. For example, set it to "held:" for the held-out cases.

The command prints per-scenario scores and a timestamped JSONL path under .local/bench. It caches generated pictures and clips in .local/bench/pics. The adjacent .pics file tracks image charges separately. A scenario that cannot run is recorded in .err and fails the command. Failed quality checks count toward the score.

## Reviewing results

- Run `node bench/grade.ts score <results.jsonl>` to recompute scores offline.
- Run `node bench/grade.ts judge <results.jsonl>` to check prompt quality and write the findings beside the results in a .seen file.
- Run `node bench/grade.ts compare <a.jsonl> <b.jsonl>` for a blind comparison. The judge sees the two prompts in random order. A and B refer to the file order on the command line.

Judge and compare use the same environment key and incur additional charges. Use only synthetic benchmark output. They send the eligible prompt pairs or individual prompts and notes to OpenRouter.
