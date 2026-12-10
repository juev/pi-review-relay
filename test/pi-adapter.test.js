import test from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  CHILD_LOADER_OPTIONS,
  ROLE_TOOLS,
  captureAgentsFiles,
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
  orchestrator: model("mock", "orchestrator"),
  worker: model("mock", "worker"),
  reviewer: model("mock", "reviewer"),
}

const registry = {
  find(provider, id) {
    return Object.values(catalog).find((item) => item.provider === provider && item.id === id)
  },
}

const modelRuntime = { fake: "model-runtime" }

function config(overrides = {}) {
  return {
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
    ModelRuntime: { create: async () => modelRuntime },
    loadProjectContextFiles: ({ cwd, agentDir }) => [
      { path: `${agentDir}/AGENTS.md`, content: "global policy" },
      { path: `${cwd}/AGENTS.md`, content: "repository policy" },
    ],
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
    JSON.stringify(brief),
    "worker summary",
    JSON.stringify({ verdict: "approve", findings: [] }),
    "fixer summary",
  ]
  const { host, created } = makeHost({ responses })
  const piHost = await createPiHost({
    ctx: { modelRegistry: registry, cwd: "/tmp/original" },
    config: config(),
    repoRoot,
    host,
  })

  await piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree })
  await piHost.work({ kind: "step", step, plan, brief, candidateTree })
  await piHost.review({ plan, steps: [step], diff: "diff --git", truncated: false, files: [] })
  await piHost.work({ kind: "fix", step, plan, findings: [], brief, candidateTree })

  assert.equal(created.length, 4)
  assert.equal(new Set(created.map((item) => item.options.sessionManager)).size, 4)
  for (const { options } of created) {
    assert.equal(options.cwd, repoRoot)
    assert.equal(options.agentDir, "/fake/agent")
    assert.deepEqual(options.modelRuntime, modelRuntime)
    assert.equal(options.sessionManager.cwd, repoRoot)
    assert.deepEqual(options.sessionManager.entries, [])
    assert.equal(options.resourceLoader.options.noExtensions, true)
    assert.equal(options.resourceLoader.options.noSkills, true)
    assert.equal(options.resourceLoader.options.noContextFiles, true)
    // noContextFiles does not stop SYSTEM.md / APPEND_SYSTEM.md discovery from
    // the stage root; both overrides must suppress it for every role.
    assert.equal(typeof options.resourceLoader.options.systemPromptOverride, "function")
    assert.equal(options.resourceLoader.options.systemPromptOverride("FIXTURE_CANDIDATE_SYSTEM"), undefined)
    assert.equal(typeof options.resourceLoader.options.appendSystemPromptOverride, "function")
    assert.deepEqual(options.resourceLoader.options.appendSystemPromptOverride(["FIXTURE_CANDIDATE_APPEND"]), [])
    assert.deepEqual(options.resourceLoader.options.agentsFilesOverride().agentsFiles, [
      { path: "/fake/agent/AGENTS.md", content: "global policy" },
      { path: "/tmp/original/AGENTS.md", content: "repository policy" },
    ])
    assert.deepEqual(options.resourceLoader.options.disabledBuiltinExtensions, CHILD_LOADER_OPTIONS.disabledBuiltinExtensions)
    assert.equal(options.resourceLoader.reloads, 1)
    assert.deepEqual(options.settingsManager, { fake: "settings" })
  }

  assert.deepEqual(created[0].options.model, catalog.orchestrator)
  assert.deepEqual(created[1].options.model, catalog.worker)
  assert.deepEqual(created[2].options.model, catalog.reviewer)
  assert.deepEqual(created[3].options.model, catalog.worker)

  assert.equal(created[0].options.noTools, "all")
  assert.equal(created[0].options.tools, undefined)
  assert.deepEqual(created[1].options.tools, [...ROLE_TOOLS.worker])
  assert.deepEqual(created[2].options.tools, [...ROLE_TOOLS.reviewer])
  assert.deepEqual(created[3].options.tools, [...ROLE_TOOLS.fixer])

  assert.equal(ROLE_TOOLS.planner, undefined)
  assert.ok(!ROLE_TOOLS.reviewer.includes("bash"))
  assert.ok(!ROLE_TOOLS.reviewer.includes("edit"))
  assert.ok(!ROLE_TOOLS.reviewer.includes("write"))
  assert.ok(!ROLE_TOOLS.worker.includes("bash"))
  assert.ok(ROLE_TOOLS.worker.includes("read"))
  assert.ok(ROLE_TOOLS.worker.includes("edit"))
  assert.ok(ROLE_TOOLS.worker.includes("write"))
})

test("checks run in the stage root and a host without ModelRuntime still works", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "pi-adapter-"))
  t.after(async () => await rm(base, { recursive: true, force: true }))
  const original = path.join(base, "original")
  const stage = path.join(base, "stage")
  await mkdir(original)
  await mkdir(stage)
  await writeFile(path.join(original, "AGENTS.md"), "repository policy\n")
  await writeFile(path.join(stage, "marker.txt"), "ok\n")

  const { host, created } = makeHost({ responses: [JSON.stringify(brief)] })
  delete host.ModelRuntime
  const piHost = await createPiHost({
    ctx: { modelRegistry: registry, cwd: original },
    config: config({ checks: [{ name: "marker", command: "test -f marker.txt" }] }),
    repoRoot: stage,
    host,
  })

  const results = await piHost.env.checks()
  assert.deepEqual(results.map(({ name, ok }) => ({ name, ok })), [{ name: "marker", ok: true }])

  await piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree })
  assert.equal(created[0].options.cwd, stage)
  assert.equal(created[0].options.modelRuntime, undefined)
  assert.deepEqual(
    created[0].options.resourceLoader.options.agentsFilesOverride().agentsFiles.map(({ path: file }) => file),
    ["/fake/agent/AGENTS.md", path.join(original, "AGENTS.md")],
  )
})

test("captured context files are reused instead of re-read from the live tree", async () => {
  const captured = [{ path: "/snapshot/AGENTS.md", content: "CAPTURED AT ENTRY" }]
  let loads = 0
  const { host, created } = makeHost({ responses: [JSON.stringify(brief)] })
  const load = host.loadProjectContextFiles
  host.loadProjectContextFiles = (options) => {
    loads += 1
    return load(options)
  }
  const piHost = await createPiHost({
    ctx: { modelRegistry: registry, cwd: "/tmp/live" },
    config: config(),
    repoRoot,
    agentsFiles: captured,
    host,
  })
  await piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree })

  assert.equal(loads, 0, "the live context must not be re-read during a run")
  assert.deepEqual(created[0].options.resourceLoader.options.agentsFilesOverride().agentsFiles, captured)
})

test("captureAgentsFiles reads global and project context through the host loader", () => {
  const { host } = makeHost()
  const files = captureAgentsFiles({ cwd: "/tmp/original", host })
  assert.deepEqual(files.map(({ path: file }) => file), [
    "/fake/agent/AGENTS.md",
    "/tmp/original/AGENTS.md",
  ])
})

test("a missing or malformed host model is rejected without fallback", () => {
  assert.throws(
    () => resolveRoleModel(registry, "worker", { provider: "mock", model: "missing" }),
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
  await assert.rejects(piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree }), (error) => error.code === "session_timeout")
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
  await assert.rejects(piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree }), (error) => error.code === "model_mismatch")
})

test("provider failures become session_error, not raw exceptions", async () => {
  const { host } = makeHost({ responses: [new Error("provider exploded")] })
  const piHost = await createPiHost({ ctx: { modelRegistry: registry }, config: config(), repoRoot, host })
  await assert.rejects(
    piHost.brief({ phase: "step", plan, step, index: 1, total: 1, receipts: [], candidateTree }),
    (error) => error.code === "session_error" && /provider exploded/.test(error.message),
  )
})

async function contextFixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "pi-context-"))
  t.after(async () => await rm(base, { recursive: true, force: true }))
  const agent = path.join(base, "agent")
  const repo = path.join(base, "repo")
  await mkdir(agent, { recursive: true })
  await mkdir(repo, { recursive: true })
  return { base, agent, repo }
}

function captureHost(agent, files) {
  return {
    getAgentDir: () => agent,
    loadProjectContextFiles: () => files,
  }
}

test("capture fails closed when the host silently skipped an unreadable applicable instruction file", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root can read mode-000 files")
  const { agent, repo } = await contextFixture(t)
  const file = path.join(repo, "AGENTS.md")
  await writeFile(file, "PROJECT RULE\n")
  await chmod(file, 0o000)

  // This is exactly what Pi 1.9.0 returns: no file, because reading failed.
  const host = captureHost(agent, [])
  assert.throws(
    () => captureAgentsFiles({ cwd: repo, host }),
    (error) => error.code === "context_unreadable" && error.message.includes(file),
  )
})

test("capture refuses the host's silent fallback to a lower-priority file", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root can read mode-000 files")
  const { agent, repo } = await contextFixture(t)
  const agents = path.join(repo, "AGENTS.md")
  const claude = path.join(repo, "CLAUDE.md")
  await writeFile(agents, "PROJECT RULE\n")
  await writeFile(claude, "FALLBACK RULE\n")
  await chmod(agents, 0o000)

  // Pi would skip the unreadable AGENTS.md and return CLAUDE.md instead.
  const host = captureHost(agent, [{ path: claude, content: "FALLBACK RULE\n" }])
  assert.throws(
    () => captureAgentsFiles({ cwd: repo, host }),
    (error) => error.code === "context_unreadable" && error.message.includes(agents),
  )
})

test("capture fails closed when an applicable instruction path is not a regular file", async (t) => {
  const { agent, repo } = await contextFixture(t)
  const agents = path.join(repo, "AGENTS.md")
  await mkdir(path.join(repo, "AGENTS.override.md"))
  await writeFile(agents, "PROJECT RULE\n")

  // Pi skips the directory and would accept the lower-priority AGENTS.md.
  const host = captureHost(agent, [{ path: agents, content: "PROJECT RULE\n" }])
  assert.throws(
    () => captureAgentsFiles({ cwd: repo, host }),
    (error) => error.code === "context_unreadable" && error.message.includes("not a regular file"),
  )
})

test("capture keeps the host's exact files and order and ignores skip-only lower-priority entries", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX file modes required")
  if (process.getuid?.() === 0) return t.skip("root can read mode-000 files")
  const { agent, repo } = await contextFixture(t)
  const global = path.join(agent, "AGENTS.md")
  const project = path.join(repo, "AGENTS.md")
  const lower = path.join(repo, "CLAUDE.md")
  await writeFile(global, "GLOBAL RULE\n")
  await writeFile(project, "PROJECT RULE\n")
  await writeFile(lower, "UNUSED RULE\n")
  await chmod(lower, 0o000)

  const files = [
    { path: global, content: "GLOBAL RULE\n" },
    { path: project, content: "PROJECT RULE\n" },
  ]
  const host = captureHost(agent, files)
  assert.deepEqual(captureAgentsFiles({ cwd: repo, host }), files)
})
