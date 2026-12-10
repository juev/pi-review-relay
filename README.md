# pi-review-relay

A plan-first review relay for [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`
**1.9.x**). The parent model plans read-only inside Plan mode. A plan starts a run
only after the operator selects **Execute** in Pi's own confirmation dialog; the
relay then works in isolated workspace snapshots behind an independent reviewer
and operator-configured checks, and writes back only an approved candidate.

```
/plan-relay add a --json flag to the CLI
   ↳ parent model plans read-only; nothing runs
relay: plan 4f2a9c1d8e70 ready on baseline tree b31c0e77a411 — nothing has run.
   ↳ Pi shows: Execute / Continue / Cancel
Execute plan with the review relay
   ↳ verify the entry snapshot, run the approved steps, review, check, apply
```

This is the Pi port of the host-neutral core used by
[opencode-review-relay](https://git.evsyukov.org/juev/opencode-review-relay).
The relay core, plan/brief/review protocols and checks are shared snapshots; the
Pi adapter, Plan UX and workspace handoff are host-specific. See
[ATTRIBUTION.md](./ATTRIBUTION.md).

## Install

Install the published package from npm:

```bash
pi install npm:pi-review-relay
```

To try the GitHub checkout without installing the package, load the entry point
directly:

```bash
git clone https://github.com/juev/pi-review-relay.git
pi -e "$PWD/pi-review-relay/src/index.js"
```

The manifest in `package.json` declares `pi.extensions: ["./src/index.js"]`.
There are **no runtime npm dependencies**; the extension entry imports the SDK
from the running Pi host. Do not install `@earendil-works/pi-coding-agent` as a
runtime dependency of this package.

## Configuration

Create `.pi/review-relay.json` at the workspace root (the Git top level, or the
current directory when it is not a repository). Pi must trust the project first;
the plugin refuses to read the file for an untrusted project.

```json
{
  "roles": {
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
  "maxParallel": 2,
  "sessionTimeoutMs": 1800000
}
```

Every configured role is looked up by `provider` + `model` in the parent's
`modelRegistry`; there is no fallback. The returned model metadata (`provider`,
`id`, `api`, `contextWindow`, `maxTokens`) is verified before a child session
starts. Child sessions authenticate through the same agent directory
(`models.json` / `auth.json`) as the host, using the public `ModelRuntime`
factory.

`fixer` is optional and defaults to the worker's provider/model. A fix still runs
in its own fresh fixer session with only the selected blockers. Roles may share a
model; independence comes from a separate role and a fresh session.

`checks` is required and non-empty. Approval requires at least one operator check
to run and pass. Checks execute out of band in the plugin (never inside a child
model session) with the plugin process's permissions, in the final combined
stage. Keep local checks lightweight; put heavy verification on your CI runners.

The config file may be committed or left untracked. An untracked config is
invisible to the snapshot, so it does not change the baseline.

## Plan mode

The plugin registers no `/relay-plan` or `/relay-run` commands. Planning and
approval use Pi's normal Plan UX:

- `/plan-relay` toggles Plan mode; `ctrl+alt+r` is the shortcut; `--plan` starts
  a session in Plan mode. The status key is `review-relay-plan`.
- Entering Plan mode captures the workspace snapshot **first**, then the
  original project/global `AGENTS.md` context. Nothing is snapshotted after a
  plan has been drafted, and a plan produced before the entry timestamp is never
  offered.
- The parent model plans with read-only tools (`read`, `grep`, `find`, `ls`).
  Its final visible assistant text must end with exactly one complete
  ` ```relay-plan ` block.
- When a valid plan settles, the plugin shows Pi's selector with exactly
  **Execute plan with the review relay**, **Continue planning** and **Cancel and
  leave Plan mode**. Prose, a mode toggle, or a hidden plan block never approves.
  Only the final assistant message can be the live plan: a later user turn
  supersedes an earlier plan, so a queued withdrawal/acknowledgement never
  revives it.
- **Continue** keeps Plan mode and the entry snapshot. **Cancel** discards the
  snapshot, restores the original tools and writes nothing.
- **Execute** is single-use and re-reads the **persisted session branch** first:
  the offered plan is bound to its persisted entry id and content, not merely an
  equal-looking `agent_end` message. A newer plan, a missing entry, a different
  entry identity with identical text or a changed block invalidates the
  selector; there is no fallback to the transient event. It then compares the
  live directory with the entry snapshot. A changed source exits Plan mode with
  nothing run, so the next entry takes a fresh baseline.
- Abort dismisses the open selector through the live turn signal and revokes a
  late Execute: no run starts. Commands (`/plan-relay on|off`, the shortcut),
  typed prompts and operator `!`/`!!` shell are locked while an approval or run
  is active. Prompts are also held while an entry snapshot is still being
  captured, approval waits for a pending entry, and a queued off/toggle is
  re-checked when it executes so it cannot restore write tools or dispose the
  snapshot behind an active selector.

Plan mode restores across `/reload` and resume of the same session through a
custom `review-relay.plan.v1` entry; the entry does not enter model context.

## What a run guarantees

- Plan requires a **clean, checked-out Git branch** with an existing commit.
  Staged, unstaged and non-ignored untracked files block the relay before any
  role runs. The relay does not stash or reset user changes.
- Each stage uses a detached Git worktree in a private scratch repository.
- Steps with `dependsOn: []` on disjoint files may run in parallel in separate
  stages (up to `maxParallel`); their trees are merged by path. Two stages that
  change the same path differently fail closed.
- After combined review and checks, Git fast-forwards the original branch,
  index and working tree to the exact reviewed commit. A changed source branch
  or commit, new local edits, or an ignored-path collision blocks the merge.
- Each role call creates a fresh `createAgentSession()` with
  `SessionManager.inMemory()`; no parent history or previous role transcript is
  included. Every role session uses the stage as its working directory.
- Context files are captured when Plan mode is entered: the global
  `AGENTS.md` from the agent directory plus the project chain rooted at the
  operator's original directory. The SDK's own discovery order and content are
  kept, but an existing instruction file the SDK would silently skip because it
  is unreadable or not a regular file makes the entry fail closed instead of
  running with partial or fallback policy. Fresh roles receive that captured
  content; roles never re-read it from the live tree or the stage, and nothing
  in it can change their tool allowlists.
- The orchestrator is a fresh child session with **zero tools**. It authors a
  bounded JSON brief for each worker or fixer, or stops with a reason. It never
  sees the diff, role transcripts or raw check logs, and cannot change the plan
  or the gate.
- Reviewers have no `bash`, `edit` or `write` tools. Workers and fixers have
  `read`, `edit`, `write`, `grep`, `find`, `ls`, and no shell. Tool rights are
  SDK allowlists, not an OS sandbox.
- The reviewer receives the cumulative `git diff` from the approved snapshot and
  the acceptance criteria, never a worker transcript.
- The parent stays **read-only for the whole run**, including while the selector
  is open and while stages execute. Original tool rights return only after the
  run has finished or was cancelled. Input is locked while a run is active.
- `approved` is emitted only when every step is done, every configured check
  passes, the reviewer approved with no blocking findings, the diff was not
  truncated, and the candidate differs from the baseline. `minor` and `nit` are
  shown as recommendations for the approved candidate.
- The parent session receives only bounded `ui.notify` receipts. Role
  transcripts and raw check output never enter the parent model history.

## Workflow

1. Enter Plan mode. The plugin snapshots the workspace and captures context.
2. The parent model investigates and ends a turn with one final
   ` ```relay-plan ` block.
3. Pi offers Execute / Continue / Cancel. Execute binds that exact plan and
   snapshot; the same plan cannot start a second run.
4. The plan's first ready steps start in isolated stages. The orchestrator writes
   the objective, approach, guardrails and verification plan; a fresh worker
   gets that brief, the exact candidate tree ID and the original scope and
   acceptance criteria. No tree change is a failure.
5. After each step's review, completed trees are joined. Once all steps are
   done, a fresh final stage runs the operator checks and one cumulative review
   against the original snapshot.
6. A blocking finding gets a bounded fix brief and a fresh fixer; a fresh review
   judges the new candidate. Total fixes are capped by `maxFixRounds`.
7. A stale source, truncated diff, inconsistent review, remaining blocker or
   failed mandatory check prevents approval and prevents `apply`. Advisories do
   not trigger a fix.

## Roles and tools

| Role | Purpose | Tools | Session |
| --- | --- | --- | --- |
| parent (Plan) | read-only planning and the plan artifact | `read`, `grep`, `find`, `ls` | the parent session |
| orchestrator | draft implementation and repair briefs | none (`noTools: "all"`) | fresh in-memory per brief |
| worker | implement one scoped step | `read`, `edit`, `write`, `grep`, `find`, `ls` | fresh in-memory per step |
| fixer | resolve selected blockers | same as worker | fresh in-memory per fix (model defaults to worker) |
| reviewer | judge the cumulative diff | `read`, `grep`, `find`, `ls` | fresh in-memory per review |

Child resource loaders disable inherited extensions, MCP, skills, prompt
templates, themes and live context discovery. The parent's extensions are not
loaded into a role.

## Workspace details

The relay seeds a private scratch Git repository from the approved base commit.
It removes scratch when a run ends normally; a merge refusal after review retains
the approved commit and reports its hash and private Git store.

Automatic integration targets Linux x86-64 or arm64 on ext-family filesystems
and Apple Silicon macOS on local, writable APFS with ownership enabled. Both
require `python3` for the metadata preflight. The relay refuses ambiguous APFS
spellings and paths where Git could change access or lose metadata. On APFS, the
sole `com.apple.provenance` attribute is accepted if it matches the OS-assigned
value on the fresh scratch directory on the same filesystem. ACLs and other
extended attributes still block automatic integration. Plain directories, bare
repositories, detached or unborn branches, sparse checkouts, and submodules are
not supported.

## Limits and trust boundaries

- **No OS sandbox.** A worker/fixer can modify anything inside its stage and read
  what the Pi process can read. Use a dedicated checkout for untrusted tasks.
- Tool restrictions are SDK tool allowlists, not an OS sandbox.
- Checks are arbitrary operator-configured shell commands and are trusted code.
- Diff truncation is a hard blocker; approval never happens on a truncated diff.
- Snapshot size limits (`maxFiles`, `maxBytes`, `maxFileBytes`) fail closed rather
  than silently omitting content.
- **Cancellation:** each child role call is bounded by `sessionTimeoutMs`; on
  timeout the adapter aborts and disposes the session. A run is not resumable
  after failure; inspect the tree and enter Plan mode again.
- The final commit is local. The relay does not push or change the stash.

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
| `malformed_plan` / `invalid_plan` | the plan block is not a valid, unique, final plan |
| `invalid_workspace` / `not_a_directory` | the workspace adapter returned no usable snapshot |
| `unsupported_source` / `unsupported_gitlink` / `nested_repository` | unsupported repository layout |
| `snapshot_too_large` / `snapshot_failed` / `ambiguous_snapshot` | the snapshot could not be represented safely |
| `unknown_tree` / `base_mismatch` / `stage_conflict` / `stage_busy` | stages do not compose |
| `source_changed` / `stale_source` | the user's directory moved away from the approved snapshot |
| `ignored_collision` / `untracked_collision` / `apply_conflict` | applying would overwrite something it must not |
| `apply_failed` / `apply_rollback_failed` / `apply_verification_failed` | a write-back failed and was rolled back |
| `stale_tree` | a stage changed outside a role dispatch |
| `no_progress` | a worker or fixer changed nothing |
| `malformed_brief` | orchestrator output does not match the brief protocol |
| `malformed_review` | reviewer output is malformed or self-contradictory |
| `fix_exhausted` | fix budget exhausted |
| `gate_blocked` | final gate rejected the candidate |
| `session_timeout` / `session_error` / `incomplete_result` / `empty_result` | a child role failed |
| `diff_failed` / `fingerprint_failed` | Git plumbing failed |

## Development

```bash
npm test        # no npm install needed
runtime=$(mktemp -d)
npm install --prefix "$runtime" @earendil-works/pi-coding-agent@1.9.0
PI_RUNTIME="$runtime" node integration/verify-context.mjs
PI_RUNTIME="$runtime" python3 integration/verify-pi.py
```

The offline suite covers the shared core (plan/brief/review protocols, gate,
Git and workspace snapshots, checks, relay state machine), the Pi adapter with
an injected fake host (fresh in-memory sessions, exact model, tool allowlists,
stage cwd, captured context, suppressed candidate system/append prompts,
timeouts, final-message handling) and Plan glue (entry snapshot, current final
plan only, superseded-plan rejection, persisted exact approval, explicit
Execute/Cancel, single-use approval, abort revocation, command/shell lock,
serialized snapshot creation, source verification, bounded receipts, plain
directories).

The integration check loads the shipped extension from a clean checkout in real
Pi RPC with only local scripted OpenAI-compatible endpoints. It answers the real
Plan selector over RPC and covers:

- advisory-only approval with a real `write` tool and no fixer;
- a blocking review followed by a real fix in a fresh fixer session and a fresh
  review;
- a final-candidate fix, where the adapter forwards the full plan (`steps`) to
  the fixer prompt rather than only the null step;
- a failed mandatory check that blocks approval and write-back;
- Cancel that leaves the working tree, index and snapshots untouched;
- abort that dismisses the held selector, ignores a late Execute response and
  leaves the working tree untouched;
- candidate-owned `.pi/SYSTEM.md`/`.pi/APPEND_SYSTEM.md` in the stage that must
  not reach any role (including the reviewer), while captured `AGENTS.md` rules
  must reach all of them;
- a skipped lower-priority unreadable instruction file that must not disturb
  that policy, and an unreadable applicable `AGENTS.md` that fails closed before
  planning;
- the same flow in a directory that is not a Git repository.

`integration/verify-context.mjs` also compares the fail-closed capture with the
installed 1.9.0 loader on a real tree: exact order/content parity when readable,
and rejection of the SDK's silent fallback for an unreadable or invalid
applicable file.

Every scripted request is checked for its role, tool allowlist, exact candidate
tree, unchanged scope/acceptance, and the absence of diffs, role transcripts and
raw check output. It does not call production providers.

## Releases

GitHub Actions runs the unit and Pi integration tests on Linux and Apple Silicon
macOS for every branch push and pull request. The Linux job builds the npm
tarball as a workflow artifact.

Push a `vMAJOR.MINOR.PATCH` tag that matches the version in `package.json` to
release it. The release workflow repeats CI, then publishes its tarball to npm
using Trusted Publishing. Configure the npm publisher as `juev/pi-review-relay`,
workflow `release.yml`, with no environment and `npm publish` allowed.

## License

MIT. The shared core is copied from the same author's
`opencode-review-relay`; see [ATTRIBUTION.md](./ATTRIBUTION.md).
