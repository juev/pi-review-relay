/**
 * Pi.dev adapter for @earendil-works/pi-coding-agent 1.9.x.
 *
 * Everything host-specific lives here: model lookup through the host registry,
 * fresh in-memory child sessions, tool allowlists, prompt running and timeouts.
 * The relay core stays host-neutral.
 */

import { runChecks } from "../core/checks.js"
import { diffTrees, worktreeTree } from "../core/git.js"
import {
  fixerPrompt,
  orchestratorFixPrompt,
  orchestratorStepPrompt,
  plannerPrompt,
  reviewerPrompt,
  workerPrompt,
} from "../core/prompts.js"
import { RelayError } from "../errors.js"

/** Tool allowlists by role. Pi has no glob tool; `find`/`grep`/`ls` cover it. */
export const ROLE_TOOLS = Object.freeze({
  planner: Object.freeze(["read", "grep", "find", "ls"]),
  orchestrator: Object.freeze([]),
  worker: Object.freeze(["read", "edit", "write", "grep", "find", "ls"]),
  fixer: Object.freeze(["read", "edit", "write", "grep", "find", "ls"]),
  reviewer: Object.freeze(["read", "grep", "find", "ls"]),
})

/**
 * Child resource loader is deliberately closed: no inherited extensions,
 * skills, prompt templates, themes, project context files or MCP. The host's
 * model/auth/settings are still used through the normal SDK defaults.
 */
export const CHILD_LOADER_OPTIONS = Object.freeze({
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  disabledBuiltinExtensions: ["mcp", "codemode", "tool_search"],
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
 * Create a Pi host for one relay run.
 *
 * @param {{
 *   ctx: any,
 *   config: import("../config.js").RelayConfig,
 *   repoRoot: string,
 *   note?: (text: string) => void,
 *   host: any,
 * }} input
 */
export async function createPiHost({ ctx, config, repoRoot, note = () => {}, host: mod }) {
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
    const agentDir = mod.getAgentDir()
    const settingsManager = mod.SettingsManager.create(repoRoot, agentDir)
    const loader = new mod.DefaultResourceLoader({
      cwd: repoRoot,
      agentDir,
      settingsManager,
      ...CHILD_LOADER_OPTIONS,
    })
    try {
      await loader.reload()
    } catch (error) {
      throw new RelayError("session_error", `role ${role}: child resource loader failed: ${error?.message ?? error}`)
    }

    // A fresh in-memory manager per role call means no parent transcript and no
    // conversation shared with another role.
    const sessionManager = mod.SessionManager.inMemory(repoRoot)
    // Reuse the parent model runtime when the registry exposes it, so providers
    // registered at runtime by the host remain usable in the child.
    const sharedRuntime = ctx.modelRegistry?.runtime
    let session
    try {
      const created = await mod.createAgentSession({
        cwd: repoRoot,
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

    /** @param {{ task: string }} input */
    async plan({ task }) {
      return await runRole({
        role: "planner",
        prompt: plannerPrompt({ task, maxSteps: config.maxSteps }),
        tools: ROLE_TOOLS.planner,
      })
    },

    /** @param {any} input */
    async decide(input) {
      const prompt =
        input.phase === "step"
          ? orchestratorStepPrompt({
              task: input.plan.task,
              steps: input.plan.steps,
              receipts: input.receipts,
              allowedSteps: input.allowedSteps,
            })
          : orchestratorFixPrompt({
              task: input.plan.task,
              receipts: input.receipts,
              blockers: input.blockers,
              allowedFindings: input.allowedFindings,
            })
      // Zero tools: the orchestrator only returns a JSON decision.
      return await runRole({ role: "orchestrator", prompt, noTools: true })
    },

    /** @param {any} input */
    async work({ kind, step, plan, findings, checks }) {
      if (kind === "fix") {
        return await runRole({
          role: "fixer",
          prompt: fixerPrompt({ task: plan.task, step, findings, checks }),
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
      /** @returns {Promise<string>} */
      tree: async (baseTree) => await worktreeTree(repoRoot, { baseTree }),
      /**
       * @param {{ baseTree: string, maxBytes: number }} input
       */
      snapshot: async ({ baseTree, maxBytes }) => {
        const tree = await worktreeTree(repoRoot, { baseTree })
        const diff = await diffTrees(repoRoot, baseTree, tree, { maxBytes })
        return { tree, diff }
      },
      /** @returns {Promise<Array<{ name: string, ok: boolean, tail: string }>>} */
      checks: async () => await runChecks({ root: repoRoot, checks: config.checks }),
    },
  }
}
