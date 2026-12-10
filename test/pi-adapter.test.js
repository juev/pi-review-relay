import test from "node:test"
import assert from "node:assert/strict"

import {
  CHILD_LOADER_OPTIONS,
  ROLE_TOOLS,
  createPiHost,
  extractFinalText,
  resolveRoleModel,
} from "../src/adapter/pi.js"

const repoRoot = "/tmp/fake-repo"

function model(provider, id) {
  return {
    provider,
    id,
    api: "openai-completions",
    contextWindow: 128000,
    maxTokens: 4096,
  }
}

const catalog = {
  planner: model("mock", "planner"),
  orchestrator: model("mock", "orchestrator"),
  worker: model("mock", "worker"),
  reviewer: model("mock", "reviewer"),
}

const registry = {
  runtime: { fake: "model-runtime" },
  find(provider, id) {
    return Object.values(catalog).find((item) => item.provider === provider && item.id === id)
  },
}

function config(overrides = {}) {
  return {
    planner: { provider: "mock", model: "planner" },
    orchestrator: { provider: "mock", model: "orchestrator" },
    worker: { provider: "mock", model: "worker" },
    reviewer: { provider: "mock", model: "reviewer" },
    fixer: { provider: "mock", model: "worker" },
    checks: [{ name: "unit", command: "true" }],
    maxFixRounds: 3,
    maxDiffBytes: 120000,
    maxSteps: 12,
    sessionTimeoutMs: 5000,
    ...overrides,
  }
}

function makeHost({ responses = [], sessionFactory } = {}) {
  const created = []
  const queue = [...responses]

  class FakeLoader {
    constructor(options) {
      this.options = options
      this.reloads = 0
    }
    async reload() {
      this.reloads += 1
    }
    getExtensions() {
      return { extensions: [], errors: [], runtime: {} }
    }
  }

  const host = {
    getAgentDir: () => "/fake/agent",
    SettingsManager: { create: () => ({ fake: "settings" }) },
    DefaultResourceLoader: FakeLoader,
    SessionManager: {
      inMemory: (cwd) => ({ cwd, entries: [], fake: true }),
    },
    createAgentSession: async (options) => {
      created.push({ options })
      if (sessionFactory) return sessionFactory(options, created)
      const session = {
        model: options.model,
        messages: [],
        aborted: false,
        disposed: false,
        async prompt(text) {
          this.promptText = text
          this.messages.push({ role: "user", content: text })
          const next = queue.shift()
          if (next instanceof Error) throw next
          if (typeof next === "function") {
            await next(this)
            return
          }
          this.messages.push({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: next ?? "ok" }],
          })
        },
        async abort() {
          this.aborted = true
        },
        dispose() {
          this.disposed = true
        },
      }
      return { session }
    },
  }
  return { host, created }
}

const plan = {
  format: "relay.plan.v1",
  task: "do a thing",
  steps: [{ id: "S1", title: "one", scope: "a.js", acceptance: ["works"] }],
}
const step = plan.steps[0]
const brief = { action: "proceed", objective: "Implement the change", approach: ["Edit a.js"],
  guardrails: ["Keep scope"], verification: ["Inspect the result"] }
const candidateTree = "1234567890abcdef"

test("every role gets a fresh in-memory child session with the exact model", async () => {
  const responses = [
    JSON.stringify({ steps: [{ id: "S1", title: "one", scope: "a.js", acceptance: ["works"] }] }),
    JSON.stringify(brief),
    "worker summary",
    JSON.stringify({ verdict: "approve", findings: [] }),
    "fixer summary",
  ]
  const { host, created } = makeHost({ responses })
  const piHost = await createPiHost({ ctx: { modelRegistry: registry }, config: config(), repoRoot, host })

  assert.equal(
    await piHost.plan({ task: "do a thing" }),
    JSON.stringify({ steps: [{ id: "S1", title: "one", scope: "a.js", acceptance: ["works"] }] }),
  )
  await piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree })
  await piHost.work({ kind: "step", step, plan, brief, candidateTree })
  await piHost.review({ plan, steps: [step], diff: "diff --git", truncated: false, files: [] })
  await piHost.work({ kind: "fix", step, plan, findings: [], brief, candidateTree })

  assert.equal(created.length, 5)
  assert.equal(new Set(created.map((item) => item.options.sessionManager)).size, 5)
  for (const { options } of created) {
    assert.equal(options.cwd, repoRoot)
    assert.deepEqual(options.modelRuntime, registry.runtime)
    assert.equal(options.sessionManager.cwd, repoRoot)
    assert.deepEqual(options.sessionManager.entries, [])
    assert.equal(options.resourceLoader.options.noExtensions, true)
    assert.equal(options.resourceLoader.options.noSkills, true)
    assert.equal(options.resourceLoader.options.noContextFiles, true)
    assert.deepEqual(options.resourceLoader.options.disabledBuiltinExtensions, CHILD_LOADER_OPTIONS.disabledBuiltinExtensions)
    assert.equal(options.resourceLoader.reloads, 1)
    assert.deepEqual(options.settingsManager, { fake: "settings" })
  }

  assert.deepEqual(created[0].options.model, catalog.planner)
  assert.deepEqual(created[1].options.model, catalog.orchestrator)
  assert.deepEqual(created[2].options.model, catalog.worker)
  assert.deepEqual(created[3].options.model, catalog.reviewer)
  assert.deepEqual(created[4].options.model, catalog.worker)

  assert.deepEqual(created[0].options.tools, [...ROLE_TOOLS.planner])
  assert.equal(created[1].options.noTools, "all")
  assert.equal(created[1].options.tools, undefined)
  assert.deepEqual(created[2].options.tools, [...ROLE_TOOLS.worker])
  assert.deepEqual(created[3].options.tools, [...ROLE_TOOLS.reviewer])
  assert.deepEqual(created[4].options.tools, [...ROLE_TOOLS.fixer])

  assert.ok(!ROLE_TOOLS.planner.includes("bash"))
  assert.ok(!ROLE_TOOLS.reviewer.includes("bash"))
  assert.ok(!ROLE_TOOLS.reviewer.includes("edit"))
  assert.ok(!ROLE_TOOLS.reviewer.includes("write"))
  assert.ok(!ROLE_TOOLS.worker.includes("bash"))
  assert.ok(ROLE_TOOLS.worker.includes("read"))
  assert.ok(ROLE_TOOLS.worker.includes("edit"))
  assert.ok(ROLE_TOOLS.worker.includes("write"))
})

test("a missing or malformed host model is rejected without fallback", () => {
  assert.throws(
    () => resolveRoleModel(registry, "planner", { provider: "mock", model: "missing" }),
    (error) => error.code === "model_not_found",
  )
  assert.throws(
    () => resolveRoleModel({ find: () => ({ provider: "mock", id: "other", api: "x", contextWindow: 1, maxTokens: 1 }) }, "worker", { provider: "mock", model: "worker" }),
    (error) => error.code === "model_metadata_invalid",
  )
  assert.throws(
    () => resolveRoleModel({ find: () => ({ provider: "mock", id: "worker", api: "x", contextWindow: 0, maxTokens: 1 }) }, "worker", { provider: "mock", model: "worker" }),
    (error) => error.code === "model_metadata_invalid",
  )
  assert.deepEqual(resolveRoleModel(registry, "worker", { provider: "mock", model: "worker" }), catalog.worker)
})

test("final text must be a completed stop with content", () => {
  const text = (value) => [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: value }] }]
  assert.equal(extractFinalText(text("hello")), "hello")
  assert.throws(() => extractFinalText([]), (error) => error.code === "empty_result")
  assert.throws(
    () => extractFinalText([{ role: "assistant", stopReason: "length", content: [] }]),
    (error) => error.code === "incomplete_result",
  )
  assert.throws(
    () => extractFinalText([{ role: "assistant", stopReason: "error", errorMessage: "boom", content: [] }]),
    (error) => error.code === "session_error" && /boom/.test(error.message),
  )
  assert.throws(
    () => extractFinalText([{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "  " }] }]),
    (error) => error.code === "empty_result",
  )
})

test("a hanging child session is aborted and fails with session_timeout", async () => {
  const { host } = makeHost({
    sessionFactory: (options) => ({
      session: {
        model: options.model,
        messages: [],
        aborted: false,
        disposed: false,
        prompt: () => new Promise(() => {}),
        async abort() {
          this.aborted = true
        },
        dispose() {
          this.disposed = true
        },
      },
    }),
  })
  const piHost = await createPiHost({
    ctx: { modelRegistry: registry },
    config: config({ sessionTimeoutMs: 20 }),
    repoRoot,
    host,
  })
  await assert.rejects(piHost.plan({ task: "x" }), (error) => error.code === "session_timeout")
})

test("the child session model must match the configured model", async () => {
  const { host } = makeHost({
    sessionFactory: (options) => ({
      session: {
        model: { ...options.model, id: "swapped" },
        messages: [],
        prompt: async () => {},
        abort: async () => {},
        dispose: () => {},
      },
    }),
  })
  const piHost = await createPiHost({ ctx: { modelRegistry: registry }, config: config(), repoRoot, host })
  await assert.rejects(piHost.plan({ task: "x" }), (error) => error.code === "model_mismatch")
})

test("provider failures become session_error, not raw exceptions", async () => {
  const { host } = makeHost({ responses: [new Error("provider exploded")] })
  const piHost = await createPiHost({ ctx: { modelRegistry: registry }, config: config(), repoRoot, host })
  await assert.rejects(
    piHost.plan({ task: "x" }),
    (error) => error.code === "session_error" && /provider exploded/.test(error.message),
  )
})
