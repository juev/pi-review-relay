import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  PLAN_CHOICES,
  PLAN_COMMAND,
  PLAN_CONTEXT_TYPE,
  PLAN_SHORTCUT,
  PLAN_STATE_CUSTOM_TYPE,
  PLAN_STATE_FORMAT,
  PLAN_TOOLS,
  register,
  selectPiPlan,
  selectPiPlanEntries,
} from "../src/plugin.js"

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv }).trim()

const steps = [{ id: "S1", title: "Do it", scope: "app.txt", acceptance: ["app.txt contains v2"], dependsOn: [] }]
const planText = planBlock(steps)
const otherPlanText = planBlock([
  { id: "S1", title: "Different", scope: "other.txt", acceptance: ["other.txt exists"], dependsOn: [] },
])

function planBlock(value) {
  return `Here is the plan.\n\n\`\`\`relay-plan\n${JSON.stringify({ steps: value })}\n\`\`\``
}

async function makeRepo(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pi-plan-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  git(root, "init", "-b", "main")
  git(root, "config", "user.email", "relay@example.com")
  git(root, "config", "user.name", "Relay Test")
  await writeFile(path.join(root, "app.txt"), "v1\n")
  await writeFile(path.join(root, ".gitignore"), ".pi/review-relay.json\n")
  git(root, "add", "-A")
  git(root, "commit", "-m", "baseline")
  await writeConfig(root)
  return root
}

async function makePlainDir(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pi-plan-plain-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, "app.txt"), "v1\n")
  await writeConfig(root)
  return root
}

async function writeConfig(root) {
  const value = {
    roles: {
      orchestrator: { provider: "mock", model: "orchestrator" },
      worker: { provider: "mock", model: "worker" },
      reviewer: { provider: "mock", model: "reviewer" },
    },
    checks: [{ name: "marker", command: "true" }],
  }
  await mkdir(path.join(root, ".pi"), { recursive: true })
  await writeFile(path.join(root, ".pi", "review-relay.json"), JSON.stringify(value, null, 2))
}

function relayResult() {
  return {
    status: "approved",
    candidateTree: "a".repeat(40),
    baselineTree: "b".repeat(40),
    steps: [{ id: "S1", status: "done", fixes: 0 }],
    receipts: [],
    checks: [{ name: "marker", ok: true, tail: "" }],
    review: { verdict: "approve", findings: [] },
    advisories: [],
    fixRounds: 0,
    diffTruncated: false,
  }
}

async function harness(t, options = {}) {
  const root = options.plain ? await makePlainDir(t) : await makeRepo(t)
  const baseline = options.plain ? "c".repeat(40) : git(root, "rev-parse", "HEAD^{tree}")
  const entries = []
  const transcript = options.transcript ?? [
    { role: "user", content: [{ type: "text", text: "Add the v2 marker" }], timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: options.planText ?? planText }], timestamp: 2 },
  ]
  for (const message of transcript) entries.push({ type: "message", id: `entry-${message.timestamp}`, message })
  if (options.seedState) {
    entries.push({ type: "custom", customType: PLAN_STATE_CUSTOM_TYPE, data: options.seedState })
  }

  const handlers = new Map()
  const commands = new Map()
  const flags = new Map()
  const shortcuts = new Map()
  const notifications = []
  const selects = []
  const runs = []
  const runActive = []
  const hostCalls = []
  const openCalls = []
  const disposals = []
  const toolSets = []
  const captureCalls = []
  let active = [...(options.activeTools ?? ["read", "bash", "edit", "write"])]
  let selectImpl = options.select ?? (async () => undefined)
  let runImpl = options.run ?? (async () => relayResult())
  let verifyImpl = options.verify ?? null
  let openImpl = options.open ?? null
  let flagValue = options.planFlag === true
  const abortController = new AbortController()

  const pi = {
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
    registerCommand(name, value) {
      commands.set(name, value)
    },
    registerFlag(name, value) {
      flags.set(name, value)
    },
    registerShortcut(key, value) {
      shortcuts.set(key, value)
    },
    getFlag(name) {
      return name === "plan" ? flagValue : undefined
    },
    getActiveTools() {
      return [...active]
    },
    setActiveTools(names) {
      active = [...names]
      toolSets.push([...names])
    },
    getCommands() {
      return [...commands.keys()].map((name) => ({ name, source: "extension", sourceInfo: {} }))
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data })
    },
  }

  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => options.trusted !== false,
    get signal() {
      return abortController.signal
    },
    abort: () => abortController.abort(),
    ui: {
      notify(message, type = "info") {
        notifications.push({ message, type })
      },
      async select(title, choices, opts) {
        selects.push({ title, choices, opts })
        return await selectImpl({ title, choices, opts, ctx, entries, transcript })
      },
      setStatus() {},
    },
    sessionManager: {
      entries,
      getEntries: () => entries,
      getBranch: () => entries,
      getSessionId: () => "parent-session",
      getSessionFile: () => "/tmp/parent-session.jsonl",
    },
    modelRegistry: {},
    mode: "tui",
    isIdle: () => true,
  }

  const hostFactory = async ({ repoRoot, config, note, sourceRoot, sourceCwd, agentsFiles }) => {
    hostCalls.push({ repoRoot, config, note, sourceRoot, sourceCwd, agentsFiles })
    return {
      root: repoRoot,
      async brief() { return "{}" },
      async work() {},
      async review() { return '{"verdict":"approve","findings":[]}' },
      env: { checks: async () => [{ name: "marker", ok: true, tail: "" }] },
    }
  }

  const extension = register(pi, {
    hostFactory,
    captureContext: async (context) => {
      if (options.contextFails) throw new Error("cannot read instructions")
      captureCalls.push(context.cwd)
      // A test may hold the capture open to exercise the input→before_agent_start
      // gap in which a concurrent Plan entry starts.
      if (typeof options.capture === "function") return await options.capture(context)
      return options.agentsFiles ?? [{ path: "/original/AGENTS.md", content: "PROJECT_RULE" }]
    },
    openWorkspace: async (directory) => {
      openCalls.push(directory)
      if (openImpl) return await openImpl({ directory, ctx: null })
      if (options.openFails) throw new Error("snapshot too large")
      const workspace = {
        root,
        git: !options.plain,
        baseline,
        disposed: false,
        async verifySource() {
          if (verifyImpl) await verifyImpl({ workspace, ctx, entries })
        },
        async dispose() {
          workspace.disposed = true
          disposals.push(workspace)
        },
      }
      return workspace
    },
    runWorkspaceRelay: async (input) => {
      runs.push(input)
      runActive.push([...active])
      await input.createHost("stage-root")
      return await runImpl(input)
    },
  })

  async function emit(name, event, context = ctx) {
    const listeners = handlers.get(name) ?? []
    const results = []
    for (const listener of listeners) results.push(await listener(event, context))
    return results
  }

  function setSelect(handler) {
    selectImpl = handler
  }

  function setRun(handler) {
    runImpl = handler
  }

  function setVerify(handler) {
    verifyImpl = handler
  }

  return {
    root,
    baseline,
    entries,
    transcript,
    handlers,
    commands,
    flags,
    shortcuts,
    notifications,
    selects,
    runs,
    runActive,
    hostCalls,
    openCalls,
    captureCalls,
    disposals,
    toolSets,
    pi,
    ctx,
    extension,
    emit,
    setSelect,
    setRun,
    setVerify,
    get active() {
      return [...active]
    },
    get flag() {
      return flagValue
    },
    setFlag(value) {
      flagValue = value
    },
  }
}

async function start(h) {
  await h.emit("session_start", { type: "session_start", reason: "startup" })
}

async function enablePlan(h) {
  await h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
}

function planEvent(h, text = planText, timestamp = Date.now()) {
  const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp }
  // Pi persists message_end before agent_end, so the session branch already
  // contains the new assistant message when the approval selector opens.
  h.entries.push({ type: "message", id: `entry-${timestamp}`, message })
  return {
    type: "agent_end",
    messages: [
      ...h.transcript.filter((message) => message.role !== "assistant" || message.timestamp !== timestamp),
      message,
    ],
  }
}

test("Plan mode is exposed without /relay-* commands and uses a distinct shortcut", async (t) => {
  const h = await harness(t)
  await start(h)

  assert.ok(h.commands.has(PLAN_COMMAND))
  assert.ok(h.flags.has("plan"))
  assert.equal(h.flags.get("plan").default, false)
  assert.ok(h.shortcuts.has(PLAN_SHORTCUT))
  assert.ok(![...h.commands.keys()].some((name) => name.startsWith("relay-")))
  assert.notEqual(PLAN_SHORTCUT, "ctrl+alt+p")
  for (const name of ["session_start", "session_shutdown", "before_agent_start", "context", "tool_call", "input", "user_bash", "agent_end"]) {
    assert.ok(h.handlers.has(name), name)
  }
})

test("Plan mode sets the read-only allowlist and restores the exact original tools", async (t) => {
  const h = await harness(t)
  await start(h)
  const original = h.active

  await enablePlan(h)
  assert.deepEqual(h.active, [...PLAN_TOOLS])
  assert.ok(!h.active.includes("bash"))
  assert.ok(!h.active.includes("edit"))
  assert.ok(!h.active.includes("write"))

  const [blockedBash] = await h.emit("tool_call", { type: "tool_call", toolName: "bash", input: {} })
  assert.equal(blockedBash.block, true)
  assert.match(blockedBash.reason, /read-only/)
  const [blockedEdit] = await h.emit("tool_call", { type: "tool_call", toolName: "edit", input: {} })
  assert.equal(blockedEdit.block, true)
  const [allowedRead] = await h.emit("tool_call", { type: "tool_call", toolName: "read", input: {} })
  assert.equal(allowedRead, undefined)

  await h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  assert.deepEqual(h.active, original)
  assert.ok(h.notifications.some(({ message }) => /full tool access restored/.test(message)))
})

test("the Plan contract is injected only for user turns and is removed when Plan is inactive", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)

  const [result] = await h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Add the v2 marker",
  })
  assert.equal(result.message.customType, PLAN_CONTEXT_TYPE)
  assert.equal(result.message.display, false)
  assert.match(result.message.content, /```relay-plan/)
  assert.match(result.message.content, /dependsOn/)
  assert.match(result.message.content, /read-only/)

  const [custom] = await h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "custom",
    message: { customType: "other", content: "hello" },
  })
  assert.equal(custom, undefined)

  await h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  const [filtered] = await h.emit("context", {
    type: "context",
    messages: [
      { role: "custom", customType: PLAN_CONTEXT_TYPE, content: "contract" },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ],
  })
  assert.equal(filtered.messages.length, 1)
  assert.equal(filtered.messages[0].role, "user")
})

test("a valid plan offers exactly Execute, Continue and Cancel; Execute runs the relay without resuming the parent", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.execute)

  await h.emit("agent_end", planEvent(h))

  assert.equal(h.selects.length, 1)
  assert.deepEqual(h.selects[0].choices, [PLAN_CHOICES.execute, PLAN_CHOICES.continue, PLAN_CHOICES.cancel])
  assert.equal(h.runs.length, 1)
  const run = h.runs[0]
  assert.equal(run.workspace.root, h.root)
  assert.equal(run.workspace.baseline, h.baseline)
  assert.equal(run.plan.task, "Add the v2 marker")
  assert.deepEqual(run.plan.steps[0].dependsOn, [])
  assert.equal(run.config.orchestrator.model, "orchestrator")
  assert.equal(typeof run.createHost, "function")
  assert.equal(typeof run.note, "function")
  assert.deepEqual(h.hostCalls.map(({ repoRoot }) => repoRoot), ["stage-root"])
  assert.deepEqual(h.hostCalls.map(({ sourceRoot }) => sourceRoot), [h.root])
  assert.deepEqual(h.hostCalls.map(({ sourceCwd }) => sourceCwd), [h.root])
  assert.deepEqual(h.hostCalls[0].agentsFiles, [{ path: "/original/AGENTS.md", content: "PROJECT_RULE" }])
  assert.deepEqual(h.captureCalls, [h.root])

  // Read-only tools stay active for the whole run; the originals return only
  // after the relay has finished. No parent turn is triggered by approval.
  assert.deepEqual(h.runActive[0], [...PLAN_TOOLS])
  assert.deepEqual(h.active, ["read", "bash", "edit", "write"])
  assert.equal(h.toolSets.at(-1).includes("edit"), true)
  assert.ok(h.notifications.some(({ message }) => /relay: approved/.test(message)))
  assert.ok(h.disposals.length >= 1 && h.disposals.every(({ disposed }) => disposed))
})

test("Continue keeps Plan mode, does not run, and does not re-ask for the same response", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.continue)

  const event = planEvent(h)
  await h.emit("agent_end", event)
  assert.equal(h.runs.length, 0)
  assert.deepEqual(h.active, [...PLAN_TOOLS])
  assert.ok(h.notifications.some(({ message }) => /staying in Plan mode/.test(message)))

  await h.emit("agent_end", event)
  assert.equal(h.selects.length, 1)
})

test("Cancel leaves Plan mode and never starts a run", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.cancel)

  await h.emit("agent_end", planEvent(h))
  assert.equal(h.runs.length, 0)
  assert.deepEqual(h.active, ["read", "bash", "edit", "write"])
  assert.ok(h.notifications.some(({ message }) => /plan discarded/.test(message)))
})

test("a plan drafted before Plan mode is entered is never offered", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  // The seeded transcript already contains a valid plan block from before the
  // entry timestamp; a new turn without a plan must not revive it.
  await h.emit("agent_end", planEvent(h, "Still refining the approach. No final plan yet."))
  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
})

test("without an entry snapshot a plan is not executable", async (t) => {
  const h = await harness(t, { openFails: true })
  await start(h)
  await enablePlan(h)
  assert.ok(h.notifications.some(({ message }) => /cannot snapshot/.test(message)))
  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /no workspace snapshot/.test(message)))
})

test("an unreadable instruction snapshot blocks dispatch", async (t) => {
  const h = await harness(t, { contextFails: true })
  await start(h)
  await enablePlan(h)
  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /cannot execute without project context/.test(message)))
})

test("an approved plan is single-use", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.execute)
  const event = planEvent(h)

  await h.emit("agent_end", event)
  assert.equal(h.runs.length, 1)
  await h.emit("agent_end", event)
  assert.equal(h.selects.length, 1)
  assert.equal(h.runs.length, 1)
})

test("arbitrary prose is not an approval", async (t) => {
  const h = await harness(t, {
    transcript: [
      { role: "user", content: [{ type: "text", text: "Add the v2 marker" }], timestamp: 1 },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Execute the plan" }], timestamp: 2 },
    ],
  })
  await start(h)
  await enablePlan(h)

  const [input] = await h.emit("input", { type: "input", text: "Execute the plan", source: "interactive" })
  assert.equal(input, undefined)
  await h.emit("agent_end", planEvent(h, "Execute the plan"))
  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
  assert.deepEqual(h.active, [...PLAN_TOOLS])
})

test("an invalid latest relay-plan block is refused instead of falling back to an older plan", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.entries.push({
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "```relay-plan\n{not json}\n```" }],
    },
  })
  await h.emit("agent_end", {
    type: "agent_end",
    messages: [...h.transcript, h.entries.at(-1).message],
  })

  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /invalid_plan/.test(message)))
})

test("the workspace is snapshotted when Plan mode is entered, before the approval prompt", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  // The entry snapshot exists before any planning turn or selector.
  assert.equal(h.openCalls.length, 1)
  assert.equal(h.openCalls[0], h.root)
  const order = []
  h.setSelect(async () => {
    order.push("select")
    return PLAN_CHOICES.continue
  })

  await h.emit("agent_end", planEvent(h))
  assert.deepEqual(order, ["select"])
  // Continue keeps the entry snapshot so the same source can still execute.
  assert.equal(h.disposals.length, 0)
})

test("the parent stays locked and read-only while a run is active", async (t) => {
  let release
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const h = await harness(t, {
    run: async () => {
      await blocked
      return relayResult()
    },
  })
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.execute)

  const pending = h.emit("agent_end", planEvent(h))
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(h.active, [...PLAN_TOOLS])
  const [tool] = await h.emit("tool_call", { type: "tool_call", toolName: "write", input: { path: "x" } })
  assert.equal(tool.block, true)
  const [input] = await h.emit("input", { type: "input", text: "hello", source: "interactive" })
  assert.deepEqual(input, { action: "handled" })
  // Pi runs extension commands before input and operator shell through a
  // separate hook; both must be locked, not just the model tool set.
  await h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  assert.deepEqual(h.active, [...PLAN_TOOLS])
  assert.equal(h.disposals.length, 0)
  assert.ok(h.notifications.some(({ message }) => /cannot change until it finishes/.test(message)))
  await assert.rejects(
    h.emit("user_bash", { type: "user_bash", command: "rm -rf .", excludeFromContext: false }),
    /operator shell is locked/,
  )

  release()
  await pending
  assert.deepEqual(h.active, ["read", "bash", "edit", "write"])
})

test("a withdrawal queued in one agent_end supersedes the earlier plan", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)

  await h.emit("agent_end", {
    type: "agent_end",
    messages: [
      ...h.transcript,
      { role: "user", content: [{ type: "text", text: "Forget it" }], timestamp: 3 },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Okay, no plan." }], timestamp: 4 },
    ],
  })

  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
})

test("approval never falls back to the transient agent_end transcript", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => {
    // Adapter-only probe: the persisted branch lost the plan after the event.
    h.entries.length = 0
    return PLAN_CHOICES.execute
  })

  await h.emit("agent_end", planEvent(h))

  assert.equal(h.selects.length, 1)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /no longer the persisted current plan/.test(message)))
})

test("abort dismisses the selector and revokes a late Execute", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async ({ opts }) => {
    const live = opts.signal
    // Even if a late extension_ui_response still resolves the selector with
    // Execute, the live turn signal is already aborted and must win.
    h.ctx.abort()
    assert.equal(live.aborted, true)
    return PLAN_CHOICES.execute
  })

  await h.emit("agent_end", planEvent(h))

  assert.equal(h.selects.length, 1)
  assert.equal(h.selects[0].opts.signal, h.ctx.signal)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /approval cancelled by abort/.test(message)))
  assert.deepEqual(h.active, [...PLAN_TOOLS])
})

test("abort during the last source check never dispatches the run", async (t) => {
  let markStarted
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const h = await harness(t, {
    verify: async () => {
      markStarted()
      await gate
    },
  })
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.execute)

  const pending = h.emit("agent_end", planEvent(h))
  await started
  h.ctx.abort()
  release()
  await pending

  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /aborted; nothing was run/.test(message)))
})

test("commands, input and operator shell are locked while the approval selector is open", async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => {
    await gate
    return PLAN_CHOICES.continue
  })

  const pending = h.emit("agent_end", planEvent(h))
  for (let i = 0; i < 100 && h.selects.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(h.selects.length, 1)

  await h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  assert.deepEqual(h.active, [...PLAN_TOOLS])
  assert.equal(h.disposals.length, 0)
  assert.ok(h.notifications.some(({ message }) => /cannot change until it finishes/.test(message)))
  const [input] = await h.emit("input", { type: "input", text: "hello", source: "interactive" })
  assert.deepEqual(input, { action: "handled" })
  await assert.rejects(
    h.emit("user_bash", { type: "user_bash", command: "touch x", excludeFromContext: false }),
    /operator shell is locked/,
  )

  release()
  await pending
  assert.deepEqual(h.active, [...PLAN_TOOLS])
})

test("off during a pending snapshot disposes the late workspace and the next on opens fresh", async (t) => {
  const opened = []
  let releaseFirst
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  const h = await harness(t, {
    open: async ({ directory }) => {
      calls += 1
      if (calls === 1) await firstGate
      const workspace = {
        root: directory,
        baseline: "e".repeat(40),
        disposed: false,
        async verifySource() {},
        async dispose() {
          workspace.disposed = true
        },
      }
      opened.push(workspace)
      return workspace
    },
  })
  await start(h)

  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  for (let i = 0; i < 100 && h.openCalls.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(h.openCalls.length, 1)

  // Off is serialized behind the paused entry; when the snapshot finally
  // arrives it must be disposed, not adopted by the next on.
  const disabling = h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  releaseFirst()
  await enabling
  await disabling

  assert.equal(opened.length, 1)
  assert.equal(opened[0].disposed, true)
  assert.deepEqual(h.active, ["read", "bash", "edit", "write"])

  await h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  assert.equal(h.openCalls.length, 2)
  assert.equal(opened.length, 2)
  assert.equal(opened[1].disposed, false)
})

test("a source that changed after the plan approval prompt refuses the run", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setVerify(async () => {
    throw new Error("the source directory changed since the workspace baseline")
  })
  h.setSelect(async () => PLAN_CHOICES.execute)

  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 1)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /refusing to start — the source directory changed/.test(message)))
  assert.ok(h.disposals.every(({ disposed }) => disposed))
})

test("a dirty baseline is included in the snapshot and still offered", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  await writeFile(path.join(h.root, "app.txt"), "dirty\n")
  h.setSelect(async () => PLAN_CHOICES.continue)

  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 1)
  assert.ok(h.notifications.some(({ message }) => /ready on baseline tree/.test(message)))
})

test("a plain directory outside Git is accepted", async (t) => {
  const h = await harness(t, { plain: true })
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => PLAN_CHOICES.execute)

  await h.emit("agent_end", planEvent(h))
  assert.equal(h.openCalls[0], h.root)
  assert.equal(h.runs.length, 1)
  assert.equal(h.runs[0].workspace.root, h.root)
  assert.equal(h.runs[0].workspace.git, false)
})

test("a newer plan invalidates the open approval", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => {
    h.entries.push({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        timestamp: Date.now() + 1000,
        content: [{ type: "text", text: otherPlanText }],
      },
    })
    return PLAN_CHOICES.execute
  })

  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 1)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /no longer the persisted current plan/.test(message)))
})

test("session_start restores --plan and persisted Plan state", async (t) => {
  const flagged = await harness(t, { planFlag: true, transcript: [] })
  await start(flagged)
  assert.deepEqual(flagged.active, [...PLAN_TOOLS])
  assert.ok(flagged.notifications.some(({ message }) => /Plan mode restored/.test(message)))

  const persisted = await harness(t, {
    transcript: [],
    seedState: {
      format: PLAN_STATE_FORMAT,
      enabled: true,
      toolsBeforePlanMode: ["read", "bash", "edit", "write"],
    },
  })
  await start(persisted)
  assert.deepEqual(persisted.active, [...PLAN_TOOLS])
  await persisted.commands.get(PLAN_COMMAND).handler("off", persisted.ctx)
  assert.deepEqual(persisted.active, ["read", "bash", "edit", "write"])
})

test("untrusted projects and missing config are reported instead of offering a run", async (t) => {
  const untrusted = await harness(t, { trusted: false })
  await start(untrusted)
  await enablePlan(untrusted)
  await untrusted.emit("agent_end", planEvent(untrusted))
  assert.equal(untrusted.selects.length, 0)
  assert.equal(untrusted.runs.length, 0)
  assert.ok(untrusted.notifications.some(({ message }) => /project is not trusted/.test(message)))

  const missing = await harness(t)
  await rm(path.join(missing.root, ".pi", "review-relay.json"))
  await start(missing)
  await enablePlan(missing)
  await missing.emit("agent_end", planEvent(missing))
  assert.equal(missing.selects.length, 0)
  assert.equal(missing.runs.length, 0)
  assert.ok(missing.notifications.some(({ message }) => /config_missing/.test(message)))
})

test("selection binds the current final plan and rejects a superseded one", () => {
  const selected = selectPiPlan(
    [
      { role: "user", content: [{ type: "text", text: "First task" }], timestamp: 1 },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: planText }], timestamp: 2 },
    ],
    { maxSteps: 12 },
  )
  assert.equal(selected.task, "First task")
  assert.deepEqual(selected.plan.steps[0].dependsOn, [])

  // Once the operator speaks again, the earlier plan is stale even when the
  // assistant only acknowledges the withdrawal. This is the queued-follow-up
  // shape Pi can deliver in a single agent_end.
  assert.equal(
    selectPiPlan(
      [
        { role: "user", content: [{ type: "text", text: "First task" }], timestamp: 1 },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: planText }], timestamp: 2 },
        { role: "user", content: [{ type: "text", text: "Forget the plan" }], timestamp: 3 },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Okay, no plan." }], timestamp: 4 },
      ],
      { maxSteps: 12 },
    ),
    null,
  )

  // Assistant chatter after the plan is not a plan either; never scan back.
  assert.equal(
    selectPiPlan(
      [
        { role: "user", content: [{ type: "text", text: "First task" }], timestamp: 1 },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: planText }], timestamp: 2 },
        { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ready when you are." }], timestamp: 3 },
      ],
      { maxSteps: 12 },
    ),
    null,
  )

  const twoSteps = planBlock([
    { id: "S1", title: "One", scope: "a", acceptance: ["a"], dependsOn: [] },
    { id: "S2", title: "Two", scope: "b", acceptance: ["b"], dependsOn: ["S1"] },
  ])
  assert.deepEqual(
    selectPiPlan([{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: twoSteps }] }], {
      fallbackTask: "Two-step task",
    }).plan.steps[1].dependsOn,
    ["S1"],
  )

  assert.throws(
    () => selectPiPlan([
      {
        role: "assistant",
        stopReason: "stop",
        content: [{
          type: "text",
          text: `\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\`\n\`\`\`relay-plan\n${JSON.stringify({ steps })}\n\`\`\``,
        }],
      },
    ]),
    (error) => error.code === "invalid_plan" && /unique/.test(error.message),
  )
})

test("an RPC prompt is handled while the Plan entry snapshot is still being captured", async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const h = await harness(t, {
    open: async ({ directory }) => {
      await gate
      return {
        root: directory,
        baseline: "f".repeat(40),
        async verifySource() {},
        async dispose() {},
      }
    },
  })
  await start(h)

  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  for (let i = 0; i < 100 && h.openCalls.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(h.openCalls.length, 1)

  // Pi delivers this independently of the command handler that is still
  // creating the entry. It must not reach the model before context and
  // baseline exist.
  const [input] = await h.emit("input", { type: "input", text: "start planning", source: "rpc" })
  assert.deepEqual(input, { action: "handled" })
  assert.ok(h.notifications.some(({ message }) => /still capturing its entry snapshot/.test(message)))
  const [tool] = await h.emit("tool_call", { type: "tool_call", toolName: "write", input: {} })
  assert.equal(tool.block, true)

  release()
  await enabling
  assert.deepEqual(h.active, [...PLAN_TOOLS])
  // Once the entry is complete a normal prompt is admitted again.
  const [after] = await h.emit("input", { type: "input", text: "now plan", source: "rpc" })
  assert.equal(after, undefined)
})

async function waitFor(predicate, label) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("a prompt admitted just before Plan entry gets the contract only after the snapshot", async (t) => {
  let releaseCapture
  const captureGate = new Promise((resolve) => {
    releaseCapture = resolve
  })
  const h = await harness(t, {
    capture: async () => {
      await captureGate
      return [{ path: "/original/AGENTS.md", content: "PROJECT_RULE" }]
    },
  })
  await start(h)

  // Pi 1.9.0 admits this prompt (input hook) and only then awaits model/auth
  // validation before before_agent_start; the Plan entry starts in that gap.
  const [admitted] = await h.emit("input", { type: "input", text: "Plan the change", source: "rpc" })
  assert.equal(admitted, undefined)

  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  await waitFor(() => h.captureCalls.length === 1, "entry context capture")

  let settled = false
  const starting = h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Plan the change",
  }).then((results) => {
    settled = true
    return results
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  // The model must not be handed planning instructions while the entry is
  // still capturing context and the workspace baseline.
  assert.equal(settled, false)
  assert.equal(h.openCalls.length, 0)

  releaseCapture()
  const [contract] = await starting
  await enabling
  assert.equal(contract.message.customType, PLAN_CONTEXT_TYPE)
  assert.equal(h.openCalls.length, 1)

  // The synchronized turn is a real planning turn: its plan is offered against
  // the snapshot taken at entry.
  h.setSelect(async () => PLAN_CHOICES.continue)
  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 1)
  assert.ok(h.notifications.some(({ message }) => /ready on baseline tree/.test(message)))
})

test("a Plan entry without captured context sends the prompt without a plan contract", async (t) => {
  const h = await harness(t, { contextFails: true })
  await start(h)
  await enablePlan(h)

  const [first] = await h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Plan it",
  })
  assert.equal(first, undefined)
  // Pi swallows a thrown before_agent_start error and still sends the request,
  // so the gate is "no contract", reported once per entry, never a throw.
  const [second] = await h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Plan it again",
  })
  assert.equal(second, undefined)
  const warnings = h.notifications.filter(({ message }) => /no plan contract was sent/.test(message))
  assert.equal(warnings.length, 1)

  // A fence the model might emit anyway is still refused for lack of context.
  await h.emit("agent_end", planEvent(h))
  assert.equal(h.selects.length, 0)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /no captured project context/.test(message)))
})

test("a prompt whose Plan entry is disabled while it waits gets no plan contract", async (t) => {
  let releaseCapture
  const captureGate = new Promise((resolve) => {
    releaseCapture = resolve
  })
  const h = await harness(t, {
    capture: async () => {
      await captureGate
      return [{ path: "/original/AGENTS.md", content: "PROJECT_RULE" }]
    },
  })
  await start(h)

  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  await waitFor(() => h.captureCalls.length === 1, "entry context capture")
  const starting = h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Plan the change",
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  // Off is queued behind the pending entry; when the wait finishes Plan mode is
  // gone and the hook must not inject a contract for the dead entry.
  const disabling = h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  releaseCapture()
  const [contract] = await starting
  await enabling
  await disabling
  assert.equal(contract, undefined)
  assert.deepEqual(h.active, ["read", "bash", "edit", "write"])
})

test("off and on queued while a prompt waits bind the contract to the fresh snapshot", async (t) => {
  const opened = []
  let releaseFirst
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  const h = await harness(t, {
    open: async ({ directory }) => {
      calls += 1
      if (calls === 1) await firstGate
      const workspace = {
        root: directory,
        baseline: String(calls).repeat(40),
        disposed: false,
        async verifySource() {},
        async dispose() {
          workspace.disposed = true
        },
      }
      opened.push(workspace)
      return workspace
    },
  })
  await start(h)

  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  await waitFor(() => h.openCalls.length === 1, "first entry snapshot")
  const starting = h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Plan the change",
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  // Queue a full off/on cycle while the prompt waits: the stale snapshot is
  // discarded and the contract may only bind the entry that is still current.
  const disabling = h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  const secondOn = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  releaseFirst()
  const [contract] = await starting
  await Promise.all([enabling, disabling, secondOn])

  assert.equal(contract.message.customType, PLAN_CONTEXT_TYPE)
  assert.equal(h.openCalls.length, 2)
  assert.equal(opened.length, 2)
  assert.equal(opened[0].disposed, true)
  assert.equal(opened[1].disposed, false)
})

test("a startup Plan restore that is still capturing settles before the contract", async (t) => {
  let releaseCapture
  const captureGate = new Promise((resolve) => {
    releaseCapture = resolve
  })
  const h = await harness(t, {
    planFlag: true,
    transcript: [],
    capture: async () => {
      await captureGate
      return [{ path: "/original/AGENTS.md", content: "PROJECT_RULE" }]
    },
  })

  // session_start restores --plan and captures outside the serialized command
  // chain; a prompt must still wait for that capture rather than spin on an
  // already-resolved chain.
  const starting = h.emit("session_start", { type: "session_start", reason: "startup" })
  await waitFor(() => h.captureCalls.length === 1, "startup capture")

  let settled = false
  const injecting = h.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Plan the change",
  }).then((results) => {
    settled = true
    return results
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false)

  releaseCapture()
  const [contract] = await injecting
  await starting
  assert.equal(contract.message.customType, PLAN_CONTEXT_TYPE)
  assert.equal(h.openCalls.length, 1)
})

test("an approval that arrives during entry capture waits for the snapshot and is offered", async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const h = await harness(t, {
    open: async ({ directory }) => {
      await gate
      return {
        root: directory,
        baseline: "a".repeat(40),
        async verifySource() {},
        async dispose() {},
      }
    },
  })
  await start(h)
  h.setSelect(async () => PLAN_CHOICES.continue)

  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  for (let i = 0; i < 100 && h.openCalls.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(h.openCalls.length, 1)

  // The selector must wait for the in-flight entry instead of concluding that
  // Plan mode has no workspace snapshot and dropping the plan.
  const approval = h.emit("agent_end", planEvent(h))
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  await enabling
  await approval

  assert.equal(h.selects.length, 1)
  assert.ok(h.notifications.some(({ message }) => /ready on baseline tree/.test(message)))
  assert.ok(!h.notifications.some(({ message }) => /no workspace snapshot/.test(message)))
})

test("an off queued before the selector cannot execute behind the active approval", async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let calls = 0
  const workspaces = []
  const h = await harness(t, {
    open: async ({ directory }) => {
      calls += 1
      if (calls === 2) await gate
      const workspace = {
        root: directory,
        baseline: "d".repeat(40),
        disposed: false,
        async verifySource() {},
        async dispose() {
          this.disposed = true
        },
      }
      workspaces.push(workspace)
      return workspace
    },
  })
  await start(h)
  await enablePlan(h)
  // Leave and re-enter so the second entry is slow and a second off can queue
  // behind it while the first workspace is already disposed.
  await h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  const enabling = h.commands.get(PLAN_COMMAND).handler("on", h.ctx)
  for (let i = 0; i < 100 && h.openCalls.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(h.openCalls.length, 2)

  // Admitted before the selector exists: awaitingApproval is still false at
  // this point, so the handler queues it behind the pending entry.
  const queuedOff = h.commands.get(PLAN_COMMAND).handler("off", h.ctx)
  h.setSelect(async () => PLAN_CHOICES.continue)
  const approval = h.emit("agent_end", planEvent(h))
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  await enabling
  await queuedOff
  await approval

  // The queued off is re-checked when it runs, sees the active approval, and
  // must not restore write tools or dispose the entry snapshot.
  assert.ok(h.notifications.some(({ message }) => /cannot change until it finishes/.test(message)))
  assert.deepEqual(h.active, [...PLAN_TOOLS])
  assert.equal(h.selects.length, 1)
  assert.ok(h.notifications.some(({ message }) => /ready on baseline tree/.test(message)))
  assert.equal(workspaces.length, 2)
  assert.equal(workspaces[0].disposed, true)
  assert.equal(workspaces[1].disposed, false)
})

test("identical plan text re-persisted under a different entry id cannot execute", async (t) => {
  const h = await harness(t)
  await start(h)
  await enablePlan(h)
  h.setSelect(async () => {
    // Same timestamp, same text and therefore the same plan hash, but a new
    // session entry identity. Content equality alone must not authorize a run.
    const last = h.entries.at(-1)
    h.entries[h.entries.length - 1] = { ...last, id: "entry-replayed" }
    return PLAN_CHOICES.execute
  })

  await h.emit("agent_end", planEvent(h))

  assert.equal(h.selects.length, 1)
  assert.equal(h.runs.length, 0)
  assert.ok(h.notifications.some(({ message }) => /persisted current plan entry/.test(message)))
})

test("plan selection keeps the persisted entry identity separate from its content", () => {
  const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: planText }], timestamp: 7 }
  const first = selectPiPlanEntries([{ type: "message", id: "entry-a", message }])
  const second = selectPiPlanEntries([{ type: "message", id: "entry-b", message }])

  assert.equal(first.planHash, second.planHash)
  assert.equal(first.text, second.text)
  assert.equal(first.entryId, "entry-a")
  assert.equal(second.entryId, "entry-b")
  assert.notEqual(first.key, second.key)
})
