# pi-review-relay

A plan-first review relay for [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`
**1.9.x**). A read-only planner drafts a step plan, you approve the exact plan by
its visible **plan ID**, and the relay runs one scoped worker step at a time
behind an independent reviewer and operator-configured checks.

```
/relay-plan add a --json flag to the CLI
   ↳ read-only planner drafts a plan; nothing is executed
relay: plan 4f2a9c1d8e70 ready
Run /relay-run 4f2a9c1d8e70 to approve this exact plan.
/relay-run 4f2a9c1d8e70
   ↳ approve that plan and start
```

This is the Pi port of the host-neutral core used by
[opencode-review-relay](https://git.evsyukov.org/juev/opencode-review-relay).
The relay core, Git fingerprinting, checks and prompt text are shared snapshots;
only the Pi adapter and command glue are host-specific. See
[ATTRIBUTION.md](./ATTRIBUTION.md).

## Install (source only)

The package is **not published on npm**. Install from the Forgejo repository or a
local checkout:

```bash
# trusted source checkout
git clone ssh://git@git.evsyukov.org:443/juev/pi-review-relay.git

# Point settings.json at the checkout
# "extensions": ["/absolute/path/to/pi-review-relay"]
```

For a one-off launch, load the entry point directly:

```bash
pi -e /absolute/path/to/pi-review-relay/src/index.js
```

The manifest in `package.json` declares `pi.extensions: ["./src/index.js"]`.
There are **no runtime npm dependencies**; the extension entry imports the SDK
from the running Pi host. Do not install `@earendil-works/pi-coding-agent` as a
runtime dependency of this package.

## Configuration

Create `.pi/review-relay.json` at the repository root. Pi must trust the project
first; the plugin refuses to read the file for an untrusted project.

```json
{
  "roles": {
    "planner":      { "provider": "mock", "model": "mock-planner" },
    "orchestrator": { "provider": "mock", "model": "mock-orchestrator" },
    "worker":       { "provider": "mock", "model": "mock-worker" },
    "reviewer":     { "provider": "mock", "model": "mock-reviewer" }
  },
  "checks": [
    { "name": "unit", "command": "npm test" }
  ],
  "maxFixRounds": 3,
  "maxDiffBytes": 120000,
  "maxSteps": 12,
  "sessionTimeoutMs": 1800000
}
```

Every role is configured independently. **The exact host model is looked up by
`provider` + `model` in the parent's `modelRegistry`; there is no fallback.** The
returned model metadata (`provider`, `id`, `api`, `contextWindow`, `maxTokens`)
is verified before a child session starts.

`fixer` is optional and defaults to the worker's provider/model. A fix still runs
in its own fresh fixer session with only the selected blockers. Roles may share a
model; independence comes from a separate role and a fresh session, not from a
different model.

`checks` is required and non-empty. Approval requires at least one operator check
to run and pass. Checks execute out of band in the plugin (never inside a child
model session) with the plugin process's permissions. Keep local checks lightweight; put heavy
verification on your CI runners.

The relay needs a clean working tree at `HEAD`. Put `review-relay.json` under
`.gitignore` (recommended for a local file) or commit it; an untracked config file
otherwise makes every `/relay-plan` refuse to start.

## What a run guarantees

- `/relay-plan` only reads. The planner gets `read`, `grep`, `find`, `ls`.
- The approved plan is bound to a **plan ID and full SHA-256** over canonical
  plan bytes. `/relay-run` requires that exact visible plan ID and re-verifies
  the stored bytes and hash.
- The candidate is bound to Git tree SHAs. A run starts only when the working
  tree is clean and identical to the recorded baseline.
- Steps run **sequentially** in one working tree. Each role call creates a fresh
  `createAgentSession()` with `SessionManager.inMemory()`; no parent history or
  previous role transcript is included.
- The orchestrator is a fresh child session with **zero tools**. It drafts a
  bounded JSON brief for each worker or fixer, or stops with a reason. The plugin
  follows the approved step order and supplies the original scope and acceptance
  criteria alongside the brief.
- Planners and reviewers have no `bash`, `edit` or `write` tools. Workers and
  fixers have `read`, `edit`, `write`, `grep`, `find`, `ls`, and **no shell by
  default**.
- Child resource loaders disable inherited extensions, MCP, skills, prompt
  templates, themes and project context files. The parent's extensions are not
  loaded into a role.
- The reviewer receives the cumulative `git diff` from the baseline and the
  acceptance criteria, never a worker transcript.
- `approved` is emitted only when every plan step is done, every configured
  check passes, the reviewer approved with **no blocking findings**, the diff
  was not truncated, and the candidate tree differs from the baseline. `minor`
  and `nit` are shown as recommendations for the approved candidate.
- The parent session receives only bounded `ui.notify` receipts. Approval state
  is stored with `pi.appendEntry()` as a custom entry, which does **not** enter
  model context and survives `/reload`/resume of the same parent session.
- The relay never commits, pushes, resets, checks out, cleans or stashes, and
  never writes your real Git index.

## Workflow

1. `/relay-plan <task>` checks the repo is clean at `HEAD`, loads
   `.pi/review-relay.json`, runs the read-only planner, validates the plan and
   appends a pending record to the parent session. The receipt starts with
   `relay: plan <plan-id> ready` and the exact `/relay-run <plan-id>` line.
2. `/relay-run <plan-id>` in the same parent session re-checks trust, config,
   the exact plan bytes/hash, the baseline commit and a clean tree. Only then is
   the plan marked consumed (single use) and the relay starts. Typing the wrong
   ID is rejected without consuming the plan.
3. The plugin takes the next approved step in order. The orchestrator writes
   its objective, approach, guardrails, and verification plan. A fresh worker
   receives that brief, the exact tree ID, and the original approved scope and
   acceptance criteria. No tree change is a failure.
4. Checks run. A fresh reviewer reads the cumulative diff and acceptance
   criteria. `changes_requested` requires a blocking finding: a defect,
   regression, missed requirement or concrete risk. An `approve` may still
   include advisory `minor` and `nit` findings.
5. For blockers, the orchestrator sees only short summaries and may group a
   subset into a new brief. The fresh fixer gets the exact tree, approved
   contract and evidence for the chosen blockers; a fresh reviewer then
   reviews the new candidate. Total fixes are capped by `maxFixRounds`.
6. A stale tree, truncated diff, inconsistent review, remaining blocker or
   failed mandatory final check prevents approval. Advisories do not trigger a
   fix. The brief cannot change the plan or override the gate.

## Roles and tools

| Role | Purpose | Tools | Session |
| --- | --- | --- | --- |
| planner | inspect the repo and draft steps | `read`, `grep`, `find`, `ls` | fresh in-memory per `/relay-plan` |
| orchestrator | draft implementation and repair briefs | none (`noTools: "all"`) | fresh in-memory per brief |
| worker | implement one scoped step | `read`, `edit`, `write`, `grep`, `find`, `ls` | fresh in-memory per step |
| fixer | resolve selected blockers | same as worker | fresh in-memory per fix (model defaults to worker) |
| reviewer | judge the cumulative diff | `read`, `grep`, `find`, `ls` | fresh in-memory per review |

## Approval state

Pending plans are stored in the **parent session** as a custom entry
(`customType: "review-relay.pending.v1"`) via `pi.appendEntry`. This entry is not
part of LLM context. `/relay-run` reads the latest entry for this session, so the
plan survives `/reload` and resume of the same session. Starting a run appends a
`consumed` tombstone before dispatch, making the approved plan single-use. A new
`/relay-plan` appends a new record. There is no separate state file and no
cross-session approval.

The receipt is bounded to 1500 characters. The plan ID and the
`/relay-run <plan-id>` line are always first, so a long plan is still
approvable; only later step lines may be elided.

## Git behaviour

The working-tree tree SHA is computed with a **throwaway index**
(`GIT_INDEX_FILE` in a temporary directory): seed from the baseline tree,
`git add -A` into the temporary index, then `git write-tree`. Your real
`.git/index`, working tree, refs and stash are never written.

Covered: tracked edits/additions/deletions and untracked, non-ignored files.
Not covered: ignored files (invisible to the fingerprint, diff and reviewer),
binary content beyond `Binary files differ`, submodule contents, changes outside
the repository top level, and changes made and reverted between observations.
The relay covers the whole repository top level even when Pi was started in a
subdirectory.

## Limits and trust boundaries

- **No OS sandbox.** A worker/fixer can read any file the Pi process can read and
  modify anything inside the checkout. Use a dedicated worktree for untrusted
  tasks.
- Tool restrictions are SDK tool allowlists, not an OS sandbox.
- Checks are arbitrary operator-configured shell commands and are trusted code.
- `git add` can honour repository clean/smudge and textconv attributes; the
  relay disables textconv and external diffs for its own diff, but only run it in
  repositories you trust.
- **Cancellation:** each child role call is bounded by `sessionTimeoutMs`; on
  timeout the adapter calls `session.abort()` and disposes the session. A run
  is not resumable after failure; inspect the tree and run `/relay-plan` again.
- **No auto-commit** and no automatic branching, worktrees or stash management.
- Diff truncation is a hard blocker; approval never happens on a truncated diff.
- The parent session only sees receipts; role transcripts live in short-lived
  in-memory sessions and are not copied into the parent.

## Failure codes

| Code | Meaning |
| --- | --- |
| `invalid_config` | options missing or inconsistent |
| `config_missing` / `config_unreadable` | `.pi/review-relay.json` absent or unreadable |
| `project_untrusted` | project trust not granted |
| `model_registry_unavailable` / `model_not_found` | configured model is not in the host registry |
| `model_metadata_invalid` / `model_mismatch` | host model metadata does not match the config |
| `not_a_git_repository` / `git_missing` / `git_failed` | Git inspection failed |
| `no_baseline_commit` | repository has no `HEAD` |
| `malformed_plan` | planner output is not a valid step plan |
| `stale_baseline` / `stale_tree` | tree changed outside a role dispatch |
| `no_progress` | a worker or fixer changed nothing |
| `malformed_brief` | orchestrator output does not match the brief protocol |
| `malformed_review` | reviewer output is malformed or self-contradictory |
| `fix_exhausted` | fix budget exhausted |
| `gate_blocked` | final gate rejected the candidate |
| `session_timeout` / `session_error` / `incomplete_result` / `empty_result` | a child role failed |
| `diff_failed` / `fingerprint_failed` | Git plumbing failed |

## Development

```bash
npm test        # node --test test/  (no npm install needed)
runtime=$(mktemp -d)
npm install --prefix "$runtime" @earendil-works/pi-coding-agent@1.9.0
PI_RUNTIME="$runtime" python3 integration/verify-pi.py
```

The offline suite covers the shared core (plan/brief/review protocols, gate,
Git fingerprinting, checks, relay state machine), the Pi adapter with an injected
fake host (fresh in-memory sessions, exact model, tool allowlists, isolation,
timeouts, final-message handling) and command/approval glue (visible plan ID,
wrong-ID rejection, byte/hash binding, baseline moves, trust, config, bounded
receipts, single-use approval).

Unit tests load the adapter with an injected host. The integration check loads
the shipped extension from a clean checkout in actual Pi RPC, using only local
scripted OpenAI-compatible endpoints. It covers role routing, tool allowlists,
fresh contexts, plan approval, the fix/re-review cycle and rejection on failed
checks. It does not call production providers.

## License

MIT. The shared core is copied from the same author's
`opencode-review-relay`; see [ATTRIBUTION.md](./ATTRIBUTION.md).
