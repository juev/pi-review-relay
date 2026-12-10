/**
 * Pi.dev adapter for @earendil-works/pi-coding-agent 1.9.x.
 *
 * Everything host-specific lives here: model lookup through the host registry,
 * fresh in-memory child sessions, tool allowlists, prompt running and timeouts.
 * The relay core stays host-neutral.
 */

import { lstatSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

import { runChecks } from "../core/checks.js"
import {
  briefFixPrompt,
  briefStepPrompt,
  fixerPrompt,
  reviewerPrompt,
  workerPrompt,
} from "../core/prompts.js"
import { RelayError } from "../errors.js"

/**
 * Tool allowlists by role. Pi has no glob tool; `find`/`grep`/`ls` cover it.
 * Planning is done by the parent session's selected model in Plan mode, so
 * there is no planner child session and no planner role here.
 */
export const ROLE_TOOLS = Object.freeze({
  orchestrator: Object.freeze([]),
  worker: Object.freeze(["read", "edit", "write", "grep", "find", "ls"]),
  fixer: Object.freeze(["read", "edit", "write", "grep", "find", "ls"]),
  reviewer: Object.freeze(["read", "grep", "find", "ls"]),
})

/**
 * Child resource loader is deliberately closed: no inherited extensions,
 * skills, prompt templates, themes, project context files, system prompt or
 * append-system prompt. The host's model/auth/settings are still used through
 * the normal SDK defaults.
 *
 * `noContextFiles` only disables AGENTS.md discovery. Pi still discovers a
 * candidate `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md` from the stage root, so
 * both prompt overrides are required. The captured AGENTS files are injected
 * separately by `agentsFilesOverride` for every role, including the reviewer.
 */
export const CHILD_LOADER_OPTIONS = Object.freeze({
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  disabledBuiltinExtensions: ["mcp", "codemode", "tool_search"],
  systemPromptOverride: () => undefined,
  appendSystemPromptOverride: () => [],
})

const MAX_ASSISTANT_TEXT = 200_000
const ABORT_GRACE_MS = 5_000

/**
 * Resolve the exact configured provider/model through the host registry.
 * Metadata is checked against the returned object and there is no fallback to
 * the parent model or to another provider.
 *
 * @param {any} registry ctx.modelRegistry
 * @param {string} role
 * @param {{ provider: string, model: string }} roleConfig
 * @returns {any} the host Model object
 */
export function resolveRoleModel(registry, role, roleConfig) {
  if (!registry || typeof registry.find !== "function") {
    throw new RelayError("model_registry_unavailable", "the host did not expose a model registry")
  }
  if (!roleConfig || typeof roleConfig.provider !== "string" || typeof roleConfig.model !== "string") {
    throw new RelayError("invalid_config", `role ${role} has no provider/model`)
  }
  const { provider, model } = roleConfig
  let found
  try {
    found = registry.find(provider, model)
  } catch (error) {
    throw new RelayError(
      "model_lookup_failed",
      `role ${role}: host model lookup for ${provider}/${model} failed: ${error?.message ?? error}`,
    )
  }
  if (!found) {
    throw new RelayError(
      "model_not_found",
      `role ${role}: ${provider}/${model} is not registered in the host model registry`,
    )
  }
  if (found.provider !== provider || found.id !== model) {
    throw new RelayError(
      "model_metadata_invalid",
      `role ${role}: host registry returned ${String(found.provider)}/${String(found.id)} for ${provider}/${model}`,
    )
  }
  if (typeof found.api !== "string" || !found.api) {
    throw new RelayError("model_metadata_invalid", `role ${role}: ${provider}/${model} has no API metadata`)
  }
  if (!Number.isFinite(found.contextWindow) || found.contextWindow <= 0) {
    throw new RelayError("model_metadata_invalid", `role ${role}: ${provider}/${model} has no context window metadata`)
  }
  if (!Number.isFinite(found.maxTokens) || found.maxTokens <= 0) {
    throw new RelayError("model_metadata_invalid", `role ${role}: ${provider}/${model} has no max-tokens metadata`)
  }
  return found
}

/**
 * Read the final assistant message of a fresh child session.
 *
 * @param {Array<any>} messages
 * @returns {string}
 */
export function extractFinalText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new RelayError("empty_result", "the session produced no messages")
  }
  let last
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") {
      last = messages[index]
      break
    }
  }
  if (!last) throw new RelayError("empty_result", "the session produced no final assistant message")
  if (last.stopReason === "error") {
    throw new RelayError("session_error", `the model reported an error: ${summarize(last.errorMessage)}`)
  }
  if (last.stopReason === "aborted") {
    throw new RelayError("incomplete_result", "the model response was aborted")
  }
  if (last.stopReason !== "stop") {
    throw new RelayError("incomplete_result", `the model finished with ${JSON.stringify(last.stopReason)}`)
  }
  const text = (Array.isArray(last.content) ? last.content : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
  if (!text) throw new RelayError("empty_result", "the final assistant message contained no text")
  return text.slice(0, MAX_ASSISTANT_TEXT)
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function summarize(error) {
  if (typeof error === "string") return error.slice(0, 500)
  if (!error || typeof error !== "object") return String(error)
  const record = /** @type {Record<string, unknown>} */ (error)
  return (typeof record.message === "string" ? record.message : JSON.stringify(record)).slice(0, 500)
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * @param {any} session
 * @param {string} prompt
 * @param {number} timeoutMs
 */
async function promptWithTimeout(session, prompt, timeoutMs) {
  const run = session.prompt(prompt)
  // Keep a rejection handler attached so losing the race cannot become an
  // unhandled rejection later.
  run.catch(() => {})
  let timer
  try {
    await Promise.race([
      run,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new RelayError("session_timeout", `the child session did not finish within ${timeoutMs} ms`),
            ),
          timeoutMs,
        )
      }),
    ])
  } catch (error) {
    if (error instanceof RelayError && error.code === "session_timeout") {
      // Abort can itself wait for a provider; never let cleanup hang the command.
      try {
        await Promise.race([session.abort(), sleep(ABORT_GRACE_MS)])
      } catch {
        // best effort; dispose() follows
      }
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Pi 1.9.0's context-file precedence within a directory. Kept in the same order
 * as `loadContextFileFromDir` so the fail-closed audit below inspects exactly
 * the candidates the host would have selected or silently skipped.
 */
export const CONTEXT_FILE_CANDIDATES = Object.freeze([
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
])

/**
 * @param {string} file
 * @returns {string | null} reason the file is not a readable regular file
 */
function unreadableReason(file) {
  let stats
  try {
    stats = statSync(file)
  } catch (error) {
    return `cannot stat: ${error?.message ?? error}`
  }
  if (!stats.isFile()) return "not a regular file"
  try {
    readFileSync(file, "utf8")
  } catch (error) {
    return `cannot read: ${error?.message ?? error}`
  }
  return null
}

function hasContextEntry(file) {
  try {
    // Check the directory entry without following an unreadable link target.
    lstatSync(file)
    return true
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw new RelayError("context_unreadable", `cannot inspect project instructions ${file}: ${error.message}`)
  }
}

/**
 * The Pi SDK silently skips an instruction file it cannot read. For a trusted
 * Plan entry that would mean a role runs without policy the operator wrote, or
 * with a lower-priority file instead. Audit exactly the host's discovery order
 * after it loaded the files: if a candidate the host should have selected was
 * skipped, fail instead of proceeding with a partial context.
 *
 * The host result itself remains the source of truth for content and order, so
 * this only adds the fail-closed check; discovery is not duplicated for loading.
 *
 * @param {{ cwd: string, agentDir: string, files: any[] }} input
 */
export function assertContextDiscoveryComplete({ cwd, agentDir, files }) {
  const loaded = Array.isArray(files) ? files : []
  const chosenByDir = new Map()
  for (const file of loaded) {
    if (typeof file?.path !== "string") continue
    const resolved = path.resolve(file.path)
    const dir = path.dirname(resolved)
    if (!chosenByDir.has(dir)) chosenByDir.set(dir, resolved)
  }

  const dirs = []
  const seen = new Set()
  const addDir = (dir) => {
    const resolved = path.resolve(dir)
    if (seen.has(resolved)) return
    seen.add(resolved)
    dirs.push(resolved)
  }
  addDir(agentDir)
  let current = path.resolve(cwd)
  while (true) {
    addDir(current)
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  for (const dir of dirs) {
    const candidates = CONTEXT_FILE_CANDIDATES.map((name) => path.join(dir, name))
    const chosen = chosenByDir.get(dir)
    if (chosen) {
      const index = candidates.indexOf(chosen)
      if (index < 0) continue
      // The host could only pick a later candidate after skipping an earlier
      // existing one as unreadable or not a regular file.
      for (const earlier of candidates.slice(0, index)) {
        if (!hasContextEntry(earlier)) continue
        const reason = unreadableReason(earlier) ?? "was skipped by the host"
        throw new RelayError("context_unreadable", `cannot use project instructions ${earlier}: ${reason}`)
      }
      continue
    }
    // No loaded file from this directory. The host stops at the first existing
    // candidate. If it is a readable regular file it was a shadowed worktree
    // copy (the host deliberately ignores it); anything else was skipped.
    for (const candidate of candidates) {
      if (!hasContextEntry(candidate)) continue
      const reason = unreadableReason(candidate)
      if (reason) {
        throw new RelayError("context_unreadable", `cannot use project instructions ${candidate}: ${reason}`)
      }
      break
    }
  }
}

/**
 * Load the context files a child role may see: the global agent AGENTS.md plus
 * the project chain rooted at the operator's original directory. Exported so the
 * plugin can capture them once when Plan mode is entered.
 *
 * @param {{ cwd: string, host: any }} input
 * @returns {Array<{ path: string, content: string }>}
 */
export function captureAgentsFiles({ cwd, host: mod }) {
  const agentDir = mod.getAgentDir()
  const files = mod.loadProjectContextFiles({ cwd, agentDir })
  // The SDK skips unreadable instruction files and returns the rest. Reject a
  // partial capture before it can become role context.
  assertContextDiscoveryComplete({ cwd, agentDir, files })
  return files
}

/**
 * Create a Pi host for one relay run.
 *
 * @param {{
 *   ctx: any,
 *   config: import("../config.js").RelayConfig,
 *   repoRoot: string,
 *   sourceCwd?: string,
 *   agentsFiles?: Array<{ path: string, content: string }> | null,
 *   note?: (text: string) => void,
 *   host: any,
 * }} input
 */
export async function createPiHost({ ctx, config, repoRoot, sourceCwd = ctx.cwd ?? repoRoot, agentsFiles: captured = null, note = () => {}, host: mod }) {
  const agentDir = mod.getAgentDir()
  // Context files were captured when Plan mode was entered. Only a direct
  // adapter caller without that capture loads them from the original cwd.
  const agentsFiles = Array.isArray(captured) ? captured : captureAgentsFiles({ cwd: sourceCwd, host: mod })
  // One runtime per relay host, created through the public factory so no
  // private registry field is read. Roles still authenticate through the same
  // agent directory (models.json / auth.json) as the parent process.
  const sharedRuntime = typeof mod.ModelRuntime?.create === "function" ? await mod.ModelRuntime.create() : undefined
  /** @param {string} role */
  const modelFor = (role) => {
    const roleConfig = config[role]
    if (!roleConfig) throw new RelayError("invalid_config", `role ${role} is not configured`)
    return resolveRoleModel(ctx.modelRegistry, role, roleConfig)
  }

  /**
   * @param {{ role: string, prompt: string, tools?: readonly string[], noTools?: boolean }} input
   * @returns {Promise<string>}
   */
  const runRole = async ({ role, prompt, tools, noTools }) => {
    const model = modelFor(role)

    const settingsManager = mod.SettingsManager.create(repoRoot, agentDir)
    const loader = new mod.DefaultResourceLoader({
      cwd: repoRoot,
      agentDir,
      settingsManager,
      ...CHILD_LOADER_OPTIONS,
      agentsFilesOverride: () => ({ agentsFiles }),
    })
    try {
      await loader.reload()
    } catch (error) {
      throw new RelayError("session_error", `role ${role}: child resource loader failed: ${error?.message ?? error}`)
    }

    // A fresh in-memory manager per role call means no parent transcript and no
    // conversation shared with another role.
    const sessionManager = mod.SessionManager.inMemory(repoRoot)
    let session
    try {
      const created = await mod.createAgentSession({
        cwd: repoRoot,
        agentDir,
        model,
        ...(sharedRuntime ? { modelRuntime: sharedRuntime } : {}),
        sessionManager,
        resourceLoader: loader,
        settingsManager,
        ...(noTools ? { noTools: "all" } : { tools: [...(tools ?? [])] }),
      })
      session = created.session
    } catch (error) {
      if (error instanceof RelayError) throw error
      throw new RelayError("session_error", `role ${role}: could not create a child session: ${error?.message ?? error}`)
    }

    try {
      if (session.model?.provider !== model.provider || session.model?.id !== model.id) {
        throw new RelayError(
          "model_mismatch",
          `role ${role}: the child session used ${String(session.model?.provider)}/${String(session.model?.id)} instead of ${model.provider}/${model.id}`,
        )
      }
      try {
        await promptWithTimeout(session, prompt, config.sessionTimeoutMs)
      } catch (error) {
        if (error instanceof RelayError) throw error
        throw new RelayError("session_error", `role ${role}: ${error?.message ?? error}`)
      }
      return extractFinalText(session.messages)
    } finally {
      try {
        session.dispose()
      } catch (error) {
        console.warn(`relay: could not dispose ${role} session: ${error?.message ?? error}`)
      }
    }
  }

  return {
    modelFor,
    note,

    /** @param {any} input */
    async brief(input) {
      const params = { ...input, task: input.plan.task }
      const prompt = input.phase === "step" ? briefStepPrompt(params) : briefFixPrompt(params)
      return await runRole({ role: "orchestrator", prompt, noTools: true })
    },

    /** @param {any} input */
    async work({ kind, step, plan, findings, brief, candidateTree }) {
      if (kind === "fix") {
        return await runRole({
          role: "fixer",
          prompt: fixerPrompt({ task: plan.task, step, steps: plan.steps, findings, brief, candidateTree }),
          tools: ROLE_TOOLS.fixer,
        })
      }
      return await runRole({
        role: "worker",
        prompt: workerPrompt({
          task: plan.task,
          step,
          index: plan.steps.findIndex((item) => item.id === step.id) + 1,
          total: plan.steps.length,
          brief,
          candidateTree,
        }),
        tools: ROLE_TOOLS.worker,
      })
    },

    /** @param {any} input */
    async review({ plan, steps, diff, truncated, files }) {
      return await runRole({
        role: "reviewer",
        prompt: reviewerPrompt({ task: plan.task, steps, diff, truncated, files }),
        tools: ROLE_TOOLS.reviewer,
      })
    },

    env: {
      /** @returns {Promise<Array<{ name: string, ok: boolean, tail: string }>>} */
      checks: async () => await runChecks({ root: repoRoot, checks: config.checks }),
    },
  }
}
