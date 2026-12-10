/**
 * Minimal Pi Plan adapter with a review-relay handoff.
 *
 * Pi 1.9.0 ships Plan Mode as an example extension, not a built-in agent, and
 * exposes no public plan-approval event. The relay therefore owns a small
 * Plan adapter built only from official extension hooks:
 *
 * - `--plan` / `ctrl+alt+r` / `/plan-relay` switch the *parent* session into a
 *   read-only plan mode. The selected main model does the planning; there is no
 *   second planner role or planner model.
 * - A `before_agent_start` hook appends the shared machine-readable plan
 *   contract (`nativePlanInstructions`). The final assistant text must end with
 *   one complete ```relay-plan fenced block. Pi admits a prompt (the `input`
 *   hook) before it awaits model/auth validation and only then runs this hook,
 *   so a Plan entry started concurrently can land in that gap. The hook waits
 *   for a pending entry capture and withholds the contract if the entry has no
 *   captured context and workspace baseline; the model never receives planning
 *   instructions before the snapshot exists.
 * - Entering Plan mode captures the workspace snapshot and the original
 *   project/global AGENTS.md files *before* any planning turn. A plan produced
 *   before that entry point is never offered.
 * - When the agent settles with a valid plan, the plugin shows an explicit
 *   Execute / Continue / Cancel selector. Only Execute (single use) starts the
 *   relay; prose, a mode toggle, or switching away never approves anything. The
 *   parent stays read-only until the run has finished.
 *
 * The relay itself runs in fresh child sessions against a workspace created by
 * `openWorkspace()` and is driven by `runWorkspaceRelay()`. This file contains
 * no Git or child-work-directory wiring; those are shared-core concerns.
 *
 * Coexistence caveat: the official `examples/extensions/plan-mode` extension has
 * no public approval event, and its "Execute" action resumes the parent model.
 * Loading both adapters is not supported: they both act on the parent tool set
 * and can both answer a plan. Use unique command/shortcut/status IDs here, keep
 * `--plan` semantically compatible, and load only one Plan adapter at a time.
 */

import { readFile, realpath } from "node:fs/promises"
import path from "node:path"

import { parseConfig } from "./config.js"
import { resolveRepoRoot } from "./core/git.js"
import { nativePlanInstructions, parseNativePlan, planHash } from "./core/plan.js"
import { approvalMessages } from "./core/relay.js"
import { RelayError, RelayStop } from "./errors.js"

export const PLUGIN_ID = "review-relay"
export const CONFIG_DIR = ".pi"
export const CONFIG_FILE = "review-relay.json"
export const STORAGE_LIMIT = 1500
export const PLAN_STATE_CUSTOM_TYPE = "review-relay.plan.v1"
export const PLAN_STATE_FORMAT = "review-relay.plan-state.v1"
export const PLAN_CONTEXT_TYPE = "review-relay.plan-context"
export const PLAN_COMMAND = "plan-relay"
export const PLAN_SHORTCUT = "ctrl+alt+r"
export const PLAN_STATUS_KEY = "review-relay-plan"

/** Read-only tools while Plan is active. No shell, edit or write tool. */
export const PLAN_TOOLS = Object.freeze(["read", "grep", "find", "ls"])
export const PLAN_CHOICES = Object.freeze({
  execute: "Execute plan with the review relay",
  continue: "Continue planning",
  cancel: "Cancel and leave Plan mode",
})

const ASSISTANT_TEXT_LIMIT = 400_000
const PLAN_FENCE = /```relay-plan[ \t]*\r?\n/
const activeRuns = new Set()

/**
 * Load and validate `.pi/review-relay.json` from the repository root.
 * The caller must check project trust before calling this.
 *
 * @param {string} repoRoot
 * @returns {Promise<import("./config.js").RelayConfig>}
 */
export async function loadProjectConfig(repoRoot) {
  const file = path.join(repoRoot, CONFIG_DIR, CONFIG_FILE)
  let text
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new RelayError("config_missing", `no ${CONFIG_DIR}/${CONFIG_FILE} in ${repoRoot}`)
    }
    throw new RelayError("config_unreadable", `could not read ${file}: ${error?.message ?? error}`)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new RelayError("invalid_config", `${file} is not valid JSON: ${error.message}`)
  }
  return parseConfig(raw)
}

/** @param {string} text */
export function boundMessage(text, limit = STORAGE_LIMIT) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * @param {string} text
 * @param {"info" | "warning" | "error"} [type]
 * @param {any} ctx
 */
export function notify(ctx, text, type = "info") {
  const body = boundMessage(text)
  try {
    if (ctx.hasUI === false) {
      console.log(body)
      return
    }
    ctx.ui.notify(body, type)
  } catch (error) {
    console.warn(`relay: could not show receipt: ${error?.message ?? error}`)
  }
}

/** @param {any} ctx */
function sessionID(ctx) {
  return ctx.sessionManager?.getSessionId?.() ?? "session"
}

/**
 * Current branch entries, so a plan from an abandoned branch is not restored.
 * @param {any} ctx
 * @returns {any[]}
 */
function sessionEntries(ctx) {
  return ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? []
}

/**
 * Reconstruct the parent transcript from persisted message entries.
 * @param {any} ctx
 * @returns {any[]}
 */
export function sessionMessages(ctx) {
  const messages = []
  for (const entry of sessionEntries(ctx)) {
    if (entry?.type === "message" && entry.message) messages.push(entry.message)
  }
  return messages
}

/**
 * @param {unknown} content
 * @returns {string}
 */
function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
}

/**
 * Visible assistant text only. Thinking blocks are deliberately excluded: an
 * approval must bind a complete user-visible plan, not hidden reasoning.
 * @param {any} message
 * @returns {string | null}
 */
export function assistantText(message) {
  if (!message || message.role !== "assistant") return null
  if (message.stopReason !== undefined && message.stopReason !== "stop") return null
  const text = contentText(message.content).trim()
  if (!text) return null
  return text.slice(0, ASSISTANT_TEXT_LIMIT)
}

/**
 * The task bound to a plan is the user message that asked for it, never the
 * model's echo inside the plan block.
 * @param {any[]} messages
 * @param {number} index
 * @param {string} fallback
 */
function taskBefore(messages, index, fallback) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor]
    if (message?.role !== "user") continue
    const text = contentText(message.content).trim()
    if (text) return text
  }
  return fallback
}

/**
 * Pick the current structured Plan response. Only the final assistant message
 * can be the live plan: any later user turn supersedes an earlier plan, and a
 * message without a fence is post-plan chatter, not a fallback trigger. A final
 * message whose fence is present but not a unique, final, valid plan
 * invalidates the handoff instead of falling back to an older plan.
 *
 * `identities` is parallel to `messages` and carries the persisted session
 * entry id where one exists. The offered and approved plan are bound to that
 * identity: two entries with identical text and timestamp are still distinct.
 *
 * @param {any[]} messages
 * @param {{ maxSteps?: number, fallbackTask?: string, since?: number }} [options]
 * @param {Array<string | null | undefined>} [identities]
 * @returns {{ key: string, entryId: string | null, text: string, task: string, plan: any, planHash: string } | null}
 */
function selectPiPlanFrom(messages, options = {}, identities = []) {
  const maxSteps = options.maxSteps ?? 12
  const fallbackTask = options.fallbackTask?.trim() || "relay plan"
  const since = options.since ?? -Infinity
  if (!Array.isArray(messages)) return null

  // The plan must be the latest assistant output. When Pi drains a queued
  // follow-up in the same agent_end, the withdrawal/acknowledgement turn is the
  // final assistant message; the older plan is then superseded, not current.
  let index = -1
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    if (messages[cursor]?.role === "assistant") {
      index = cursor
      break
    }
  }
  if (index < 0) return null

  // A user message after that assistant turn means the operator moved on; the
  // earlier plan must be re-derived from the newest turn instead of approved.
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    if (messages[cursor]?.role === "user") return null
  }

  const candidate = messages[index]
  // Only a plan produced after Plan mode was entered can be offered, so a
  // plan from an earlier turn, session or restored history is never reused.
  if (since > -Infinity && typeof candidate?.timestamp === "number" && candidate.timestamp < since) return null

  const text = assistantText(candidate)
  if (!text || !PLAN_FENCE.test(text)) return null
  const task = taskBefore(messages, index, fallbackTask)
  let plan
  try {
    plan = parseNativePlan(text, { task, maxSteps })
  } catch (error) {
    throw new RelayError("invalid_plan", `the latest relay-plan block is not usable: ${error.message}`)
  }
  const entryId = identities[index] ?? null
  return {
    // Prefer the persisted entry id; fall back to the timestamp only for
    // hosts/tests that expose messages without entry identity.
    key: `${entryId ?? String(candidate.timestamp ?? "none")}:${planHash(plan)}`,
    entryId,
    text,
    task,
    plan,
    planHash: planHash(plan),
  }
}

/**
 * @param {any[]} messages
 * @param {{ maxSteps?: number, fallbackTask?: string, since?: number }} [options]
 */
export function selectPiPlan(messages, options = {}) {
  return selectPiPlanFrom(messages, options)
}

/**
 * Select the plan from persisted session entries so its entry identity is
 * retained. Custom and non-message entries are skipped in place; ids stay
 * aligned with the messages passed to the selector.
 *
 * @param {any[]} entries
 * @param {{ maxSteps?: number, fallbackTask?: string, since?: number }} [options]
 */
export function selectPiPlanEntries(entries, options = {}) {
  const messages = []
  const identities = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type !== "message" || !entry.message) continue
    messages.push(entry.message)
    identities.push(entry.id)
  }
  return selectPiPlanFrom(messages, options, identities)
}

/**
 * Resolve the directory the relay operates on. A Git checkout is widened to its
 * top level; a plain directory (no repository) is used as-is. The workspace
 * adapter repeats this detection, so both must agree.
 *
 * @param {string} cwd
 * @returns {Promise<string>}
 */
async function resolveWorkspaceRoot(cwd) {
  try {
    return await resolveRepoRoot(cwd)
  } catch (error) {
    if (error instanceof RelayError && error.code === "not_a_git_repository") {
      return await realpath(cwd)
    }
    throw error
  }
}

/** @param {unknown} error */
function errorLine(error) {
  if (error instanceof RelayError) return `relay: failed (${error.code}) — ${error.message}`
  if (error instanceof Error) return `relay: failed — ${error.message}`
  return `relay: failed — ${String(error)}`
}

/**
 * The Plan-only contract. The shared instruction is added verbatim so the
 * parser and prompt stay in one place.
 * @param {number} maxSteps
 */
export function planContext(maxSteps) {
  return [
    "[REVIEW RELAY PLAN MODE ACTIVE]",
    "You are planning read-only. Edit, write and shell tools are disabled; do not claim that changes were made.",
    "Explore the repository, ask clarifying questions, and refine the plan. A relay run starts only after the operator explicitly chooses Execute.",
    "",
    nativePlanInstructions(maxSteps),
  ].join("\n")
}

async function defaultOpenWorkspace(directory) {
  const { openWorkspace } = await import("./core/workspace.js")
  return await openWorkspace(directory)
}

async function defaultRunWorkspaceRelay(input) {
  const { runWorkspaceRelay } = await import("./core/workspace-relay.js")
  return await runWorkspaceRelay(input)
}

/**
 * Check trust, resolve the repository and load config.
 * @param {any} ctx
 * @returns {Promise<{ repoRoot: string, config: import("./config.js").RelayConfig }>}
 */
async function prepare(ctx) {
  if (!ctx.isProjectTrusted?.()) {
    throw new RelayError(
      "project_untrusted",
      "this project is not trusted; reload and trust the project before reading .pi/review-relay.json",
    )
  }
  const repoRoot = await resolveWorkspaceRoot(ctx.cwd)
  const config = await loadProjectConfig(repoRoot)
  return { repoRoot, config }
}

/**
 * Register the extension with Pi.
 *
 * Dependencies are injectable so event tests can exercise the handoff without a
 * real workspace adapter. Production callers use the dynamic shared-core
 * imports above.
 *
 * @param {any} pi
 * @param {{
 *   hostFactory: Function,
 *   openWorkspace?: (directory: string) => Promise<any>,
 *   runWorkspaceRelay?: (input: object) => Promise<any>,
 * }} deps
 */
export function register(pi, deps) {
  if (!deps || typeof deps.hostFactory !== "function") {
    throw new Error("review-relay: register() needs a hostFactory dependency")
  }
  const openWorkspace = deps.openWorkspace ?? defaultOpenWorkspace
  const runWorkspaceRelay = deps.runWorkspaceRelay ?? defaultRunWorkspaceRelay
  const captureContext = deps.captureContext ?? (() => [])

  const state = {
    sessionID: null,
    enabled: false,
    running: false,
    /** Generation of the current Plan entry; stale snapshots are discarded. */
    planEpoch: 0,
    /** Monotonic token; a late approval resolution from an old grant cannot run. */
    approvalToken: 0,
    /** @type {string[] | undefined} */
    toolsBeforePlanMode: undefined,
    /** @type {string[]} */
    defaultTools: [],
    maxSteps: 12,
    /** @type {any | null} */
    workspace: null,
    /** Context files captured when Plan mode was entered. @type {any[] | null} */
    agentsFiles: null,
    /** True only after this entry captured a validated context list. */
    contextCaptured: false,
    /** One receipt per entry when a turn got no plan contract. */
    contextWarningShown: false,
    /** Number of Plan entries whose context/snapshot capture is in flight. */
    entryDepth: 0,
    /** Epoch ms of the current Plan-mode entry; older plans are never offered. */
    planStartedAt: 0,
    /** Key of the plan that already started a run (single use). @type {string | null} */
    consumedKey: null,
    /** True while Plan mode may change the workspace or while a selector is open. */
    awaitingApproval: false,
    lastPrompt: "",
    lastOfferedKey: null,
    warnedCoexistence: false,
  }

  // Plan entry/exit and snapshot creation are serialized. Off/on dispatched in
  // the same tick (Pi runs extension commands before `input`) cannot interleave
  // and leave an orphan workspace behind. `transitionPending` also gates input
  // while a queued change has not taken effect yet.
  let transitionChain = Promise.resolve()
  let transitionPending = 0
  // The session_start restore runs its entry capture outside the serialized
  // chain, so entry completion needs its own signal. Without it a waiter that
  // saw `entryDepth > 0` and only had an already-resolved chain to await would
  // spin and starve the capture's I/O.
  let entryIdleWaiters = []
  const entryIdle = () => new Promise((resolve) => entryIdleWaiters.push(resolve))
  /** @param {() => Promise<any>} task */
  const serializeTransition = (task) => {
    transitionPending += 1
    const run = transitionChain.then(task, task)
    transitionChain = run.then(
      () => {
        transitionPending -= 1
      },
      () => {
        transitionPending -= 1
      },
    )
    return run
  }

  /** @param {any} ctx */
  const persist = (ctx) => {
    try {
      pi.appendEntry(PLAN_STATE_CUSTOM_TYPE, {
        format: PLAN_STATE_FORMAT,
        enabled: state.enabled,
        toolsBeforePlanMode: state.toolsBeforePlanMode ?? null,
        sessionID: sessionID(ctx),
      })
    } catch (error) {
      console.warn(`relay: could not persist Plan state: ${error?.message ?? error}`)
    }
  }

  /** @param {any} ctx */
  const updateStatus = (ctx) => {
    try {
      ctx.ui?.setStatus?.(PLAN_STATUS_KEY, state.enabled ? "⏸ relay plan" : undefined)
    } catch (error) {
      console.warn(`relay: could not update Plan status: ${error?.message ?? error}`)
    }
  }

  const setPlanTools = () => {
    pi.setActiveTools([...PLAN_TOOLS])
  }

  const restoreTools = () => {
    const original = state.toolsBeforePlanMode ?? state.defaultTools
    pi.setActiveTools([...original])
    state.toolsBeforePlanMode = undefined
  }

  /**
   * Dispose one workspace exactly once. An active relay run keeps ownership of
   * its workspace until it has finished; Plan commands are also locked then, so
   * this guard is a second line of defence against an early teardown.
   * @param {any} [target]
   */
  const disposeWorkspace = async (target = state.workspace) => {
    if (!target) return
    if (state.running && target === state.workspace) return
    if (state.workspace === target) state.workspace = null
    if (typeof target.dispose !== "function") return
    try {
      await target.dispose()
    } catch (error) {
      console.warn(`relay: could not dispose workspace: ${error?.message ?? error}`)
    }
  }

  /**
   * Open (or reuse) the snapshot for a Plan entry. The workspace is assigned
   * only while the entry epoch is still current; a snapshot that finishes after
   * off/on superseded the entry is disposed instead of being resurrected.
   *
   * @param {string} repoRoot
   * @param {any} ctx
   * @param {number} epoch
   * @returns {Promise<any | null>}
   */
  const ensureWorkspace = async (repoRoot, ctx, epoch) => {
    if (state.workspace) {
      if (state.workspace.root === repoRoot) return state.workspace
      await disposeWorkspace()
    }
    const workspace = await openWorkspace(repoRoot)
    if (!workspace?.root || typeof workspace?.baseline !== "string" || !workspace.baseline ||
        typeof workspace.verifySource !== "function") {
      await disposeWorkspace(workspace)
      throw new RelayError("invalid_workspace", "the workspace adapter returned no root, baseline tree or source verification")
    }
    if (epoch !== state.planEpoch || !state.enabled) {
      await disposeWorkspace(workspace)
      return null
    }
    state.workspace = workspace
    return workspace
  }

  /**
   * Load maxSteps for the prompt without failing plan mode when the project is
   * untrusted or the config is missing. Approval re-checks both.
   * @param {any} ctx
   */
  const rememberMaxSteps = async (ctx) => {
    try {
      const { config } = await prepare(ctx)
      state.maxSteps = config.maxSteps
    } catch {
      state.maxSteps = 12
    }
  }

  /**
   * Mark Plan mode inactive without touching the active tool set. Used when a
   * relay starts: the parent must stay read-only (not regain shell/edit) until
   * the run has fully finished.
   * @param {any} ctx
   */
  const markPlanInactive = (ctx) => {
    state.enabled = false
    updateStatus(ctx)
    persist(ctx)
  }

  /**
   * Capture the snapshot the plan will be bound to, and the original context
   * files roles will receive. Both happen when Plan mode is entered, before any
   * planning turn, never after a plan has been drafted.
   * @param {any} ctx
   * @param {number} epoch
   */
  const enterPlan = async (ctx, epoch) => {
    state.planStartedAt = Date.now()
    state.consumedKey = null
    state.lastOfferedKey = null
    state.contextCaptured = false
    state.contextWarningShown = false
    // Input and approval are gated while this is non-zero: the capture and the
    // workspace snapshot must be attached before any turn can produce a plan.
    state.entryDepth += 1
    try {
      try {
        const captured = await captureContext(ctx)
        // off/on may have superseded this entry while context capture was in
        // flight. Do not attach its files to the new (or disabled) entry.
        if (epoch !== state.planEpoch || !state.enabled) return
        if (!Array.isArray(captured)) throw new TypeError("invalid project context snapshot")
        state.agentsFiles = captured
        state.contextCaptured = true
      } catch (error) {
        if (epoch !== state.planEpoch || !state.enabled) return
        state.agentsFiles = null
        state.contextCaptured = false
        await disposeWorkspace()
        notify(ctx, `relay: cannot execute without project context — ${error?.message ?? error}`, "warning")
        return
      }
      try {
        const root = await resolveWorkspaceRoot(ctx.cwd)
        if (epoch !== state.planEpoch || !state.enabled) return
        await ensureWorkspace(root, ctx, epoch)
      } catch (error) {
        if (epoch !== state.planEpoch || !state.enabled) return
        await disposeWorkspace()
        notify(
          ctx,
          `relay: cannot snapshot this directory for a plan — ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        )
      }
    } finally {
      state.entryDepth -= 1
      if (state.entryDepth === 0 && entryIdleWaiters.length > 0) {
        const waiters = entryIdleWaiters
        entryIdleWaiters = []
        for (const resolve of waiters) resolve()
      }
    }
  }

  /**
   * Enter Plan mode without the command lock. Only called through
   * serializeTransition or one-time session startup.
   * @param {any} ctx
   * @param {string} [reason]
   */
  const enablePlanUnlocked = async (ctx, reason = "relay: Plan mode enabled — planning is read-only.") => {
    if (state.running || state.awaitingApproval) {
      notify(ctx, "relay: a run or approval is active; wait for it to finish before entering Plan mode.", "warning")
      return
    }
    if (!state.enabled) {
      state.enabled = true
      state.planEpoch += 1
      const epoch = state.planEpoch
      if (state.toolsBeforePlanMode === undefined) {
        state.toolsBeforePlanMode = pi.getActiveTools()
      }
      setPlanTools()
      await enterPlan(ctx, epoch)
      if (epoch !== state.planEpoch || !state.enabled) return
    }
    state.lastOfferedKey = null
    await rememberMaxSteps(ctx)
    if (!state.enabled) return
    updateStatus(ctx)
    persist(ctx)
    notify(ctx, reason)
  }

  /**
   * Leave Plan mode without the command lock. Serialized by the public wrapper.
   * @param {any} ctx
   * @param {string | null} [reason]
   */
  const disablePlanUnlocked = async (ctx, reason = "relay: Plan mode disabled — full tool access restored; no relay was started.") => {
    const wasEnabled = state.enabled
    state.enabled = false
    // Invalidate any in-flight entry so its snapshot is discarded, never
    // assigned after this point.
    state.planEpoch += 1
    state.lastOfferedKey = null
    if (wasEnabled) restoreTools()
    updateStatus(ctx)
    persist(ctx)
    // disposeWorkspace refuses to tear down the workspace owned by a live run.
    await disposeWorkspace()
    if (reason) notify(ctx, reason)
  }

  /** @param {any} ctx */
  const planChangeBlocked = (ctx) => {
    if (state.running || state.awaitingApproval) {
      notify(ctx, "relay: an approval or run is active; Plan mode cannot change until it finishes.", "warning")
      return true
    }
    return false
  }

  // The guard is re-evaluated when the serialized change actually runs, not
  // only when the command was admitted. Pi processes RPC lines concurrently, so
  // an off/toggle can be queued before a selector opens and execute behind it.
  /** @param {any} ctx */
  const enablePlan = (ctx, reason) =>
    serializeTransition(async () => {
      if (planChangeBlocked(ctx)) return
      await enablePlanUnlocked(ctx, reason)
    })
  /** @param {any} ctx */
  const disablePlan = (ctx, reason) =>
    serializeTransition(async () => {
      if (planChangeBlocked(ctx)) return
      await disablePlanUnlocked(ctx, reason)
    })
  /** @param {any} ctx */
  const togglePlan = (ctx) =>
    serializeTransition(async () => {
      if (planChangeBlocked(ctx)) return
      if (state.enabled) await disablePlanUnlocked(ctx)
      else await enablePlanUnlocked(ctx)
    })
  /**
   * Turn Plan mode off from inside the approval flow (Cancel or a stale
   * baseline). The caller owns that transition, so the public guard does not
   * apply; it is still serialized and never tears down a live run.
   * @param {any} ctx
   * @param {string | null} reason
   */
  const forceDisablePlan = (ctx, reason) => serializeTransition(() => disablePlanUnlocked(ctx, reason))

  /**
   * @param {any} ctx
   * @param {any} prepared
   * @param {any} selected
   * @param {AbortSignal | undefined} signal
   */
  const executePlan = async (ctx, prepared, selected, signal) => {
    // Approval binds the exact persisted entry (id + content), not just an
    // equal-looking transient event. There is deliberately no fallback to the
    // agent_end messages: when the persisted plan is missing, the approval is
    // stale and must fail closed.
    const persisted = sessionEntries(ctx)

    // Re-read the persisted branch at confirmation time. A newer plan, a
    // changed block, or a re-persisted entry with the same text but a different
    // identity invalidates the offered selector.
    let current
    try {
      current = selectPiPlanEntries(persisted, {
        maxSteps: prepared.config.maxSteps,
        fallbackTask: state.lastPrompt,
        since: state.planStartedAt,
      })
    } catch (error) {
      notify(ctx, errorLine(error), "error")
      return
    }
    if (
      !current ||
      current.key !== selected.key ||
      current.entryId !== selected.entryId ||
      current.planHash !== selected.planHash ||
      current.text !== selected.text
    ) {
      notify(
        ctx,
        "relay: the approved plan is no longer the persisted current plan entry; nothing was run. Ask for the final plan and choose Execute again.",
        "warning",
      )
      return
    }
    if (signal?.aborted) {
      notify(ctx, "relay: the turn was aborted; nothing was run.", "warning")
      return
    }

    // The workspace baseline is the snapshot taken when the plan was offered.
    // Comparing snapshots (not HEAD or a clean status) lets a dirty or staged
    // tree be planned and reviewed without ever writing the user's index.
    try {
      await prepared.workspace.verifySource()
    } catch (error) {
      notify(
        ctx,
        [
          `relay: refusing to start — ${error instanceof Error && error.message ? error.message : "the source directory could not be verified"}.`,
          "Nothing was run. Ask for a fresh plan against the current files.",
        ].join("\n"),
        "warning",
      )
      // The baseline is stale, so this Plan-mode entry cannot execute
      // anything. Leave Plan mode so the next entry takes a fresh snapshot.
      await forceDisablePlan(ctx, null)
      return
    }

    if (activeRuns.has(prepared.workspace.root)) {
      notify(ctx, "relay: a run is already active in this working tree", "warning")
      return
    }
    // The source check is the last await before the lock is taken. If the
    // operator aborted while it ran, the late Execute must not dispatch.
    if (signal?.aborted) {
      notify(ctx, "relay: the turn was aborted; nothing was run.", "warning")
      return
    }

    // Restore the operator's original tools only after the run has finished.
    // Until then the parent stays read-only, so no competing stock write can
    // race the stages or the final apply.
    state.consumedKey = selected.key
    markPlanInactive(ctx)
    state.running = true
    activeRuns.add(prepared.workspace.root)
    try {
      notify(
        ctx,
        `relay: run started — ${selected.plan.steps.length} step(s), baseline tree ${prepared.workspace.baseline.slice(0, 12)}`,
      )
      const result = await runWorkspaceRelay({
        workspace: prepared.workspace,
        plan: selected.plan,
        config: prepared.config,
        createHost: (root) =>
          deps.hostFactory({
            ctx,
            config: prepared.config,
            repoRoot: root,
            // The stage root is temporary. Roles get the context files
            // captured when Plan mode was entered, never a re-read from the
            // stage or the live working tree.
            sourceRoot: prepared.repoRoot,
            sourceCwd: ctx.cwd,
            agentsFiles: state.agentsFiles,
            note: (text) => notify(ctx, text),
          }),
        note: (text) => notify(ctx, text),
      })
      for (const message of approvalMessages(result)) notify(ctx, message)
    } catch (error) {
      if (error instanceof RelayStop) {
        notify(ctx, `relay: stopped — ${error.reason}`, "warning")
      } else {
        console.error("relay: run failed", error)
        notify(ctx, errorLine(error), "error")
      }
    } finally {
      state.running = false
      activeRuns.delete(prepared.workspace.root)
      restoreTools()
      // Dispose exactly the run's workspace, not whatever state.workspace may
      // point at after a transition raced the finish.
      await disposeWorkspace(prepared.workspace)
    }
  }

  /**
   * @param {any} event
   * @param {any} ctx
   */
  const handleAgentEnd = async (event, ctx) => {
    if (!state.enabled || state.running || state.awaitingApproval || !ctx.hasUI) return

    // Claim the approval slot before the first await. Pi processes RPC input
    // concurrently, so this is what stops an off/toggle admitted in the same
    // window from running behind the selector, and what makes an input during
    // an in-flight entry snapshot wait instead of starting another turn.
    state.awaitingApproval = true
    const approvalToken = ++state.approvalToken
    try {
      // An entry snapshot may still be capturing context or the workspace.
      // Wait for the serialized transition to finish so the plan is evaluated
      // against a complete entry, not an empty one.
      await transitionChain
      if (!state.enabled || state.running || approvalToken !== state.approvalToken) return

      let selected
      try {
        selected = selectPiPlan(event.messages, {
          maxSteps: state.maxSteps,
          fallbackTask: state.lastPrompt,
          since: state.planStartedAt,
        })
      } catch (error) {
        notify(ctx, errorLine(error), "error")
        return
      }
      if (!selected || state.lastOfferedKey === selected.key || state.consumedKey === selected.key) return

      // Bind the offered plan to the persisted entry, not just the transient
      // event. The same text in a re-persisted entry is a different approval
      // target and must not be executable.
      let persisted
      try {
        persisted = selectPiPlanEntries(sessionEntries(ctx), {
          maxSteps: state.maxSteps,
          fallbackTask: state.lastPrompt,
          since: state.planStartedAt,
        })
      } catch (error) {
        notify(ctx, errorLine(error), "error")
        return
      }
      if (!persisted || persisted.planHash !== selected.planHash || persisted.text !== selected.text) {
        notify(
          ctx,
          "relay: the plan is not persisted as the current session entry; nothing was offered. Ask for the final plan and choose Execute again.",
          "warning",
        )
        return
      }
      selected = { ...selected, entryId: persisted.entryId, key: persisted.key }
      if (state.lastOfferedKey === selected.key || state.consumedKey === selected.key) return

      // This handler runs while the run is still active, so ctx.signal is the
      // live signal for this turn. Without one an outstanding selector cannot
      // be dismissed on abort; fail closed by not offering Execute at all.
      const signal = typeof ctx.signal?.addEventListener === "function" ? ctx.signal : undefined
      if (signal?.aborted) {
        notify(ctx, "relay: the turn was aborted; no plan was offered.", "warning")
        return
      }

      let prepared
      try {
        prepared = await prepare(ctx)
      } catch (error) {
        notify(ctx, errorLine(error), "error")
        return
      }
      if (signal?.aborted) {
        notify(ctx, "relay: the turn was aborted; no plan was offered.", "warning")
        return
      }
      if (!state.enabled || approvalToken !== state.approvalToken) return
      if (selected.plan.steps.length > prepared.config.maxSteps) {
        notify(
          ctx,
          `relay: the plan has ${selected.plan.steps.length} steps but maxSteps is ${prepared.config.maxSteps}; ask for a shorter plan.`,
          "warning",
        )
        return
      }

      // The workspace (and its baseline snapshot) was captured when Plan mode
      // was entered. Never open a new snapshot after the plan has been drafted.
      const workspace = state.workspace
      if (!state.contextCaptured || !workspace || workspace.root !== prepared.repoRoot) {
        state.lastOfferedKey = selected.key
        notify(
          ctx,
          !state.contextCaptured
            ? "relay: Plan mode has no captured project context; leave and re-enter Plan mode before executing."
            : "relay: Plan mode has no workspace snapshot for this directory; leave and re-enter Plan mode before executing.",
          "warning",
        )
        return
      }

      state.lastOfferedKey = selected.key
      const planId = selected.planHash.slice(0, 12)
      notify(
        ctx,
        `relay: plan ${planId} ready on baseline tree ${workspace.baseline.slice(0, 12)} — nothing has run.`,
      )

      const choices = signal
        ? [PLAN_CHOICES.execute, PLAN_CHOICES.continue, PLAN_CHOICES.cancel]
        : [PLAN_CHOICES.continue, PLAN_CHOICES.cancel]
      if (!signal) {
        notify(
          ctx,
          "relay: this host exposes no abort signal for dialogs; Execute is disabled so a late approval cannot dispatch after an abort.",
          "warning",
        )
      }

      let choice
      try {
        // Passing the live turn signal makes both the TUI and RPC selectors
        // dismiss on abort; the pending RPC request is removed, so a late
        // extension_ui_response cannot resolve this promise.
        choice = await ctx.ui.select(
          `Run review relay plan ${planId}?`,
          choices,
          signal ? { signal } : undefined,
        )
      } catch (error) {
        notify(ctx, `relay: could not show the plan selector — ${error?.message ?? error}`, "error")
        return
      }

      if (signal?.aborted || approvalToken !== state.approvalToken) {
        notify(ctx, "relay: approval cancelled by abort; nothing was run.", "warning")
        return
      }

      if (choice === PLAN_CHOICES.execute) {
        await executePlan(ctx, { ...prepared, workspace }, selected, signal)
        return
      }
      if (choice === PLAN_CHOICES.cancel) {
        // Leave Plan mode and dispose the snapshot taken at Plan entry. The
        // approval flow owns this transition, so it bypasses the public guard.
        await forceDisablePlan(ctx)
        notify(ctx, "relay: plan discarded; nothing was run.")
        return
      }
      if (choice === PLAN_CHOICES.continue || choice === undefined) {
        // Keep the entry snapshot so the same source remains executable.
        notify(ctx, "relay: staying in Plan mode. Refine the plan, then Execute when it is complete.")
        return
      }
    } finally {
      state.awaitingApproval = false
    }
  }

  /** @param {any} ctx */
  const warnCoexistence = (ctx) => {
    if (state.warnedCoexistence) return
    state.warnedCoexistence = true
    const commands = typeof pi.getCommands === "function" ? pi.getCommands() : []
    const hasOfficialPlanCommand = Array.isArray(commands)
      && commands.some((command) => command?.name === "plan" || String(command?.name).startsWith("plan:"))
    const hasOfficialEntry = sessionEntries(ctx).some(
      (entry) => entry?.type === "custom" && entry.customType === "plan-mode",
    )
    if (hasOfficialPlanCommand || hasOfficialEntry) {
      notify(
        ctx,
        "relay: the official Plan Mode example also appears to be loaded. Its Execute action resumes the parent model and this adapter has no public approval event to share; disable one of the two Plan adapters.",
        "warning",
      )
    }
  }

  pi.registerFlag("plan", {
    description: "Start in review-relay Plan mode (read-only planning; relay starts only after explicit Execute)",
    type: "boolean",
    default: false,
  })

  pi.registerCommand(PLAN_COMMAND, {
    description: "Toggle review-relay Plan mode; no relay starts until you explicitly choose Execute",
    handler: async (args, ctx) => {
      try {
        // Pi dispatches extension commands before `input`, so off/on must be
        // refused here while an approval prompt or relay run owns the session.
        if (state.running || state.awaitingApproval) {
          notify(ctx, "relay: an approval or run is active; Plan mode cannot change until it finishes.", "warning")
          return
        }
        const value = String(args ?? "").trim().toLowerCase()
        if (value === "on") await enablePlan(ctx)
        else if (value === "off") await disablePlan(ctx)
        else await togglePlan(ctx)
      } catch (error) {
        console.error("relay: plan mode failed", error)
        notify(ctx, errorLine(error), "error")
      }
    },
  })

  pi.registerShortcut(PLAN_SHORTCUT, {
    description: "Toggle review-relay Plan mode",
    handler: async (ctx) => {
      try {
        if (state.running || state.awaitingApproval) {
          notify(ctx, "relay: an approval or run is active; Plan mode cannot change until it finishes.", "warning")
          return
        }
        await togglePlan(ctx)
      } catch (error) {
        console.error("relay: plan mode failed", error)
        notify(ctx, errorLine(error), "error")
      }
    },
  })

  pi.on("session_start", async (event, ctx) => {
    state.sessionID = sessionID(ctx)
    state.defaultTools = pi.getActiveTools()

    const saved = [...sessionEntries(ctx)]
      .reverse()
      .find((entry) => entry?.type === "custom" && entry.customType === PLAN_STATE_CUSTOM_TYPE)?.data

    if (saved?.format === PLAN_STATE_FORMAT) {
      state.toolsBeforePlanMode = Array.isArray(saved.toolsBeforePlanMode)
        ? [...saved.toolsBeforePlanMode]
        : saved.toolsBeforePlanMode === null
          ? undefined
          : state.toolsBeforePlanMode
      state.enabled = saved.enabled === true
    }

    if (pi.getFlag("plan") === true) state.enabled = true

    if (state.enabled) {
      setPlanTools()
      state.planEpoch += 1
      await enterPlan(ctx, state.planEpoch)
      await rememberMaxSteps(ctx)
      if (!saved || saved.format !== PLAN_STATE_FORMAT || saved.enabled !== true) persist(ctx)
    }
    updateStatus(ctx)
    warnCoexistence(ctx)

    if (state.enabled) {
      notify(ctx, "relay: Plan mode restored — planning is read-only; choose Execute only when the plan is complete.")
    }
  })

  pi.on("session_shutdown", async () => {
    state.enabled = false
    state.running = false
    state.awaitingApproval = false
    // Invalidate any selector still awaiting a late response.
    state.approvalToken += 1
    state.planEpoch += 1
    await disposeWorkspace()
  })

  /**
   * Wait until no Plan transition and no entry capture is in flight.
   *
   * Pi 1.9.0 admits a prompt through `input` and only then awaits
   * model/auth validation before `before_agent_start` runs
   * (`prompt()` → `_preparePrompt` → `_validateModelAndAuth` → `_startRun` →
   * `_prepareRun` → `emitBeforeAgentStart`). Extension commands are dispatched
   * ahead of `input` and run immediately, so a `/plan-relay` line processed
   * concurrently in that gap can enable Plan mode after the prompt was
   * admitted but before this hook. Waiting here, at the last point before Pi
   * builds the request, keeps the model from receiving the plan contract
   * before the entry captured its context files and workspace baseline.
   *
   * Transitions are serialized, so awaiting the current chain drains every
   * queued change. An entry that is still capturing (including the one-time
   * session_start restore, which is not on that chain) is awaited through its
   * own completion signal; the loop only re-checks a change enqueued while this
   * waited. A capture that never settles leaves this prompt pending instead of
   * sending a contract without a snapshot, the same liveness the `input` gate
   * already imposes while an entry is in flight.
   */
  const settlePlanEntry = async () => {
    while (state.entryDepth > 0 || transitionPending > 0) {
      if (state.entryDepth > 0) await entryIdle()
      else await transitionChain
    }
  }

  pi.on("before_agent_start", async (event, ctx) => {
    if (!state.enabled) return
    if (event?.messageType !== "user") return

    await settlePlanEntry()

    // off/on can supersede the entry while this turn waited: decide against
    // the live state, never against what was observed before the await.
    if (!state.enabled) return

    // A throw here cannot block the turn: Pi 1.9.0 catches it, reports it
    // through `emitError` and still sends the request, applying only a
    // returned `message`/`systemPrompt`. So failing closed means returning no
    // contract at all. The turn stays a read-only normal turn and the offer
    // gate refuses any plan it produces: without a captured context list and
    // workspace snapshot there is nothing an Execute could bind to.
    if (!state.contextCaptured || !state.workspace) {
      if (!state.contextWarningShown) {
        state.contextWarningShown = true
        notify(
          ctx,
          "relay: Plan mode has no captured project context and workspace snapshot for this turn, so no plan contract was sent. Leave and re-enter Plan mode before asking for a plan.",
          "warning",
        )
      }
      return
    }

    state.lastPrompt = String(event.prompt ?? "").slice(0, 8000)
    return {
      message: {
        customType: PLAN_CONTEXT_TYPE,
        content: planContext(state.maxSteps),
        display: false,
      },
    }
  })

  // Remove stale plan instructions only when Plan is inactive. While active the
  // hidden context stays in the transcript so each refinement turn sees it.
  pi.on("context", async (event) => {
    if (state.enabled) return
    if (!Array.isArray(event?.messages)) return
    const messages = event.messages.filter(
      (message) => !(message?.role === "custom" && message.customType === PLAN_CONTEXT_TYPE),
    )
    if (messages.length === event.messages.length) return
    return { messages }
  })

  pi.on("tool_call", async (event) => {
    if (state.running) {
      return { block: true, reason: "review relay: the parent session is locked while the relay runs." }
    }
    if (!state.enabled) return
    if (PLAN_TOOLS.includes(event?.toolName)) return
    return {
      block: true,
      reason: `review-relay Plan mode is read-only; ${String(event?.toolName)} is disabled. Choose Continue planning or Cancel before editing.`,
    }
  })

  pi.on("input", async (event, ctx) => {
    // Pi delivers prompts independently of the extension command that is still
    // creating the entry snapshot. Without the transition/entry gate an RPC
    // prompt can be admitted before the context and baseline exist.
    const entryPending = state.entryDepth > 0 || transitionPending > 0
    const missingSnapshot = state.enabled && (!state.contextCaptured || !state.workspace)
    if (!state.running && !state.awaitingApproval && !entryPending && !missingSnapshot) return
    notify(
      ctx,
      state.awaitingApproval
        ? "relay: answer the open approval selector before sending another prompt."
        : state.running
          ? "relay: a run is active in this session; wait for the approval receipt before sending another prompt."
          : entryPending
            ? "relay: Plan mode is still capturing its entry snapshot; wait for the receipt before sending another prompt."
            : "relay: Plan mode has no captured project context and workspace snapshot. Leave and re-enter Plan mode before asking for a plan.",
      "warning",
    )
    return { action: "handled" }
  })

  // Operator `!`/`!!` commands bypass the model tool allowlist and the `input`
  // hook, so they need their own gate. Throw (Pi treats a user_bash error as a
  // block) rather than returning operations that would execute the command.
  pi.on("user_bash", async () => {
    if (state.running || state.awaitingApproval) {
      throw new Error("review relay: operator shell is locked while an approval or relay run is active.")
    }
    if (state.enabled) {
      throw new Error("review relay: operator shell is disabled while Plan mode is read-only.")
    }
  })

  pi.on("agent_end", handleAgentEnd)
}
