/**
 * `/relay-plan` captures a plan and `/relay-run <plan-id>` executes it.
 *
 * The parent session receives only bounded `ui.notify` receipts. Approval state
 * is stored in the parent session as a custom entry (`appendEntry`), which does
 * not enter the model context, so it survives a reload of the same session.
 */

import { readFile } from "node:fs/promises"
import path from "node:path"

import { parseConfig } from "./config.js"
import { headInfo, inspectBaseline, resolveRepoRoot } from "./core/git.js"
import { parsePlan, pendingRecord, planHash, verifyPending } from "./core/plan.js"
import { runRelay } from "./core/relay.js"
import { RelayError, RelayStop } from "./errors.js"

export const PLUGIN_ID = "review-relay"
export const CONFIG_DIR = ".pi"
export const CONFIG_FILE = "review-relay.json"
export const PENDING_CUSTOM_TYPE = "review-relay.pending.v1"
export const PENDING_FORMAT = "relay.pending.v1"
export const STORAGE_LIMIT = 1500
export const PLAN_ID_CHARS = 12

/** Runs are single-flight per working tree. */
const active = new Set()

/**
 * @param {unknown} text
 * @param {string} name
 * @returns {string}
 */
export function commandArgs(text, name) {
  const value = String(text ?? "").trim()
  if (!value) return ""
  const pattern = new RegExp(`^/?${name}(?:\\s+|$)`, "i")
  return value.replace(pattern, "").trim()
}

/** @param {string} repoRoot */
export function configPath(repoRoot) {
  return path.join(repoRoot, CONFIG_DIR, CONFIG_FILE)
}

/**
 * Load and validate `.pi/review-relay.json` from the repository root.
 * The caller must check project trust before calling this.
 *
 * @param {string} repoRoot
 * @returns {Promise<import("./config.js").RelayConfig>}
 */
export async function loadProjectConfig(repoRoot) {
  const file = configPath(repoRoot)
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

/**
 * @param {import("./core/plan.js").Plan} plan
 * @param {{ commit: string, tree: string }} baseline
 * @param {string} hash
 * @param {string} planId
 */
export function planMessage(plan, baseline, hash, planId) {
  const lines = plan.steps.map((step) => {
    const scope =
      typeof step.scope === "string"
        ? ` — ${step.scope.length > 100 ? `${step.scope.slice(0, 100)}…` : step.scope}`
        : ""
    return `${step.id} — ${step.title}${scope}`
  })
  return [
    `relay: plan ${planId} ready`,
    `Run /relay-run ${planId} to approve this exact plan.`,
    `baseline commit ${baseline.commit.slice(0, 12)} (tree ${baseline.tree.slice(0, 12)}); ${plan.steps.length} step(s)`,
    `plan hash ${hash}`,
    ...lines,
  ].join("\n")
}

/**
 * Latest pending record in this parent session, including a consumed tombstone.
 * @param {any} ctx
 * @returns {any | null}
 */
export function latestPending(ctx) {
  // Prefer the active branch so a plan from an abandoned branch cannot be
  // approved after /tree navigation or a fork.
  const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? []
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.type === "custom" && entry.customType === PENDING_CUSTOM_TYPE && entry.data) {
      return entry.data
    }
  }
  return null
}

/**
 * @param {any} pi
 * @param {any} ctx
 * @param {object} input
 */
function appendPending(pi, ctx, input) {
  pi.appendEntry(PENDING_CUSTOM_TYPE, {
    format: PENDING_FORMAT,
    ...input,
    sessionID: ctx.sessionManager.getSessionId(),
    createdAt: Date.now(),
  })
}

/**
 * @param {any} pi
 * @param {any} ctx
 * @param {string} planHash
 * @param {string} planId
 */
function appendConsumed(pi, ctx, planHash, planId) {
  pi.appendEntry(PENDING_CUSTOM_TYPE, {
    format: PENDING_FORMAT,
    consumed: true,
    planHash,
    planId,
    sessionID: ctx.sessionManager.getSessionId(),
    consumedAt: Date.now(),
  })
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorLine(error) {
  if (error instanceof RelayError) return `relay: failed (${error.code}) — ${error.message}`
  if (error instanceof Error) return `relay: failed — ${error.message}`
  return `relay: failed — ${String(error)}`
}

/**
 * @param {string} status
 * @returns {string}
 */
function summarizeStatus(status) {
  const lines = status
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8)
  if (lines.length === 0) return "working tree is clean"
  const more = status.split("\n").filter((line) => line.trim()).length - lines.length
  return [...lines.map((line) => `  ${line}`), ...(more > 0 ? [`  … ${more} more`] : [])].join("\n")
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
  const repoRoot = await resolveRepoRoot(ctx.cwd)
  const config = await loadProjectConfig(repoRoot)
  return { repoRoot, config }
}

/**
 * @param {any} pi
 * @param {any} ctx
 * @param {string} args
 * @param {{ hostFactory: Function }} deps
 */
async function handlePlan(pi, ctx, args, deps) {
  const task = commandArgs(args, "relay-plan")
  if (!task) {
    notify(ctx, "relay: /relay-plan needs a task description")
    return
  }
  const { repoRoot, config } = await prepare(ctx)

  const baseline = await headInfo(repoRoot)
  const current = await inspectBaseline(repoRoot, baseline.tree)
  if (!current.ok) {
    notify(
      ctx,
      [
        "relay: refusing to plan — the working tree is not clean at HEAD.",
        "Commit or stash your changes first; the relay must bind an exact baseline.",
        summarizeStatus(current.status),
      ].join("\n"),
      "warning",
    )
    return
  }

  notify(ctx, "relay: planning with the read-only planner…")
  const host = await deps.hostFactory({ ctx, config, repoRoot, note: (text) => notify(ctx, text) })
  const plannerText = await host.plan({ task })

  let plan
  try {
    plan = parsePlan(plannerText, { task, maxSteps: config.maxSteps })
  } catch (error) {
    throw new RelayError("malformed_plan", `planner output rejected: ${error.message}`)
  }

  const record = pendingRecord(plan, baseline, repoRoot, Date.now())
  const planId = record.planHash.slice(0, PLAN_ID_CHARS)
  appendPending(pi, ctx, {
    plan: record.plan,
    planHash: record.planHash,
    planId,
    canonicalPlan: record.canonicalPlan,
    baseline: record.baseline,
    directory: record.directory,
  })
  notify(ctx, planMessage(plan, baseline, record.planHash, planId))
}

/**
 * @param {any} pi
 * @param {any} ctx
 * @param {string} args
 * @param {{ hostFactory: Function }} deps
 */
async function handleRun(pi, ctx, args, deps) {
  const approval = commandArgs(args, "relay-run")
  const { repoRoot, config } = await prepare(ctx)
  if (active.has(repoRoot)) {
    notify(ctx, "relay: a run is already active in this working tree")
    return
  }

  active.add(repoRoot)
  try {
    const stored = latestPending(ctx)
    if (!stored || stored.consumed) {
      notify(ctx, "relay: no approved plan in this session; run /relay-plan <task> first")
      return
    }

    let pending
    try {
      pending = verifyPending(stored, {
        sessionID: ctx.sessionManager.getSessionId(),
        directory: repoRoot,
      })
    } catch (error) {
      notify(ctx, `relay: plan binding failed (${error.message}); run /relay-plan again`)
      return
    }

    if (approval !== stored.planId) {
      notify(
        ctx,
        `relay: plan approval did not match; use /relay-run ${stored.planId} from the current plan receipt`,
      )
      return
    }
    if (planHash(pending.plan) !== stored.planHash) {
      notify(ctx, "relay: plan hash mismatch; run /relay-plan again")
      return
    }

    const current = await headInfo(repoRoot)
    if (current.commit !== pending.baseline.commit) {
      notify(
        ctx,
        `relay: baseline changed — HEAD is ${current.commit.slice(0, 12)} but the approved plan is bound to ${pending.baseline.commit.slice(0, 12)}; run /relay-plan again`,
      )
      return
    }
    const state = await inspectBaseline(repoRoot, pending.baseline.tree)
    if (!state.ok) {
      notify(
        ctx,
        [
          "relay: refusing to start — the working tree no longer matches the approved baseline.",
          "Commit, stash, or revert your changes and run /relay-plan again.",
          summarizeStatus(state.status),
        ].join("\n"),
        "warning",
      )
      return
    }

    // Single use: record consumption before the first dispatch.
    appendConsumed(pi, ctx, stored.planHash, stored.planId)
    notify(
      ctx,
      `relay: run started — ${pending.plan.steps.length} step(s), baseline tree ${pending.baseline.tree.slice(0, 12)}`,
    )
    const host = await deps.hostFactory({ ctx, config, repoRoot, note: (text) => notify(ctx, text) })
    const result = await runRelay({
      plan: pending.plan,
      baseline: pending.baseline,
      config: {
        maxFixRounds: config.maxFixRounds,
        maxDiffBytes: config.maxDiffBytes,
        fixer: Boolean(config.fixer),
      },
      env: host.env,
      ports: {
        decide: host.decide,
        work: host.work,
        review: host.review,
        note: host.note,
      },
    })
    notify(
      ctx,
      [
        `relay: approved — ${result.steps.length} step(s), ${result.fixRounds} fix round(s)`,
        `candidate tree ${result.candidateTree.slice(0, 12)}; checks passed; reviewer approved with no findings.`,
        "Changes are uncommitted in your working tree. The relay never commits.",
      ].join("\n"),
    )
  } finally {
    active.delete(repoRoot)
  }
}

/**
 * Register the extension with Pi.
 *
 * @param {any} pi
 * @param {{ hostFactory: Function }} deps
 */
export function register(pi, deps) {
  pi.registerCommand("relay-plan", {
    description: "Explore read-only and draft a step plan; nothing runs until /relay-run <plan-id>",
    handler: async (args, ctx) => {
      try {
        await handlePlan(pi, ctx, args, deps)
      } catch (error) {
        console.error("relay: plan failed", error)
        notify(ctx, errorLine(error), "error")
      }
    },
  })
  pi.registerCommand("relay-run", {
    description: "Approve the pending plan by its visible plan ID and run the guarded relay",
    handler: async (args, ctx) => {
      try {
        await handleRun(pi, ctx, args, deps)
      } catch (error) {
        if (error instanceof RelayStop) {
          notify(ctx, `relay: stopped — ${error.reason}`, "warning")
        } else {
          console.error("relay: run failed", error)
          notify(ctx, errorLine(error), "error")
        }
      }
    },
  })
}
