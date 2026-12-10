import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { PENDING_CUSTOM_TYPE, STORAGE_LIMIT, loadProjectConfig, register } from "../src/plugin.js"

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv }).trim()
}

async function makeRepo(t, { config = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-relay-"))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  git(root, "init", "-b", "main")
  git(root, "config", "user.email", "relay@example.com")
  git(root, "config", "user.name", "Relay Test")
  await writeFile(path.join(root, "app.txt"), "v1\n")
  await writeFile(path.join(root, ".gitignore"), ".pi/review-relay.json\n")
  git(root, "add", "-A")
  git(root, "commit", "-m", "baseline")
  if (config) await writeConfig(root)
  return root
}

async function writeConfig(root, overrides = {}) {
  const value = {
    roles: {
      planner: { provider: "mock", model: "planner" },
      orchestrator: { provider: "mock", model: "orchestrator" },
      worker: { provider: "mock", model: "worker" },
      reviewer: { provider: "mock", model: "reviewer" },
    },
    checks: [{ name: "marker", command: "grep -q v2 app.txt" }],
    ...overrides,
  }
  await mkdir(path.join(root, ".pi"), { recursive: true })
  await writeFile(path.join(root, ".pi", "review-relay.json"), JSON.stringify(value, null, 2))
}

function planJson(stepCount = 1) {
  return JSON.stringify({
    steps: Array.from({ length: stepCount }, (_, index) => ({
      id: `S${index + 1}`,
      title: `Step ${index + 1}`,
      scope: `app.txt part ${index + 1}`,
      acceptance: [`part ${index + 1} works`],
    })),
  })
}

function makeExtension({ trusted = true, plan = planJson(1), onPlan, onWork } = {}) {
  const commands = new Map()
  const entries = []
  const notifications = []
  const calls = { plan: 0, work: [], review: 0 }

  const pi = {
    registerCommand(name, options) {
      commands.set(name, options)
    },
    on() {},
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data })
    },
  }

  const ref = { tree: "" }
  let changes = 0
  const hostFactory = async ({ repoRoot, note }) => ({
    async plan({ task }) {
      calls.plan += 1
      if (onPlan) await onPlan({ task, repoRoot })
      return plan
    },
    async brief() {
      return JSON.stringify({ action: "proceed", objective: "Change the marker", approach: ["Edit app.txt"],
        guardrails: ["Keep scope"], verification: ["Check the marker"] })
    },
    async work(input) {
      calls.work.push(input)
      if (onWork) await onWork(input)
      changes += 1
      ref.tree = `tree${changes}`
    },
    async review() {
      calls.review += 1
      return JSON.stringify({ verdict: "approve", findings: [{ severity: "minor", summary: "Optional follow-up" }] })
    },
    note,
    env: {
      tree: async () => ref.tree,
      snapshot: async () => ({
        tree: ref.tree,
        diff: { text: "diff --git a/app.txt b/app.txt\n+v2\n", truncated: false, files: [] },
      }),
      checks: async () => [{ name: "marker", ok: true, tail: "" }],
    },
  })

  const ctx = {
    cwd: "",
    hasUI: true,
    isProjectTrusted: () => trusted,
    ui: {
      notify(message, type = "info") {
        notifications.push({ message, type })
      },
    },
    sessionManager: {
      entries,
      getEntries: () => entries,
      getSessionId: () => "parent-session",
      getSessionFile: () => "/tmp/parent-session.jsonl",
    },
    modelRegistry: {},
  }

  register(pi, { hostFactory })
  return { pi, ctx, commands, entries, notifications, calls, ref, hostFactory }
}

function lastPlanId(notifications) {
  for (const { message } of [...notifications].reverse()) {
    const match = /relay: plan ([0-9a-f]{12}) ready/.exec(message)
    if (match) return match[1]
  }
  throw new Error("no plan id in notifications")
}

test("plan shows a plan ID first, wrong approval is rejected, exact approval runs", async (t) => {
  const root = await makeRepo(t)
  const commitBefore = git(root, "rev-parse", "HEAD")
  const fake = makeExtension({
    onWork: async () => {
      await writeFile(path.join(root, "app.txt"), "v2\n")
    },
  })
  fake.ctx.cwd = root

  await fake.commands.get("relay-plan").handler("bump the marker", fake.ctx)
  const planNotice = fake.notifications.find((item) => /plan [0-9a-f]{12} ready/.test(item.message))
  assert.ok(planNotice, fake.notifications.map((item) => item.message).join("\n---\n"))
  assert.match(planNotice.message.split("\n")[0], /^relay: plan [0-9a-f]{12} ready$/)
  assert.match(planNotice.message, /Run \/relay-run [0-9a-f]{12} to approve/)
  assert.equal(fake.entries.length, 1)
  assert.equal(fake.entries[0].customType, PENDING_CUSTOM_TYPE)
  assert.equal(git(root, "status", "--porcelain"), "")

  const id = lastPlanId(fake.notifications)
  await fake.commands.get("relay-run").handler("wrong", fake.ctx)
  assert.ok(fake.notifications.some((item) => /approval did not match/.test(item.message)))
  assert.equal(fake.calls.work.length, 0)
  assert.equal(fake.entries.length, 1)

  fake.ref.tree = git(root, "rev-parse", "HEAD^{tree}")
  await fake.commands.get("relay-run").handler(id, fake.ctx)
  assert.ok(
    fake.notifications.some((item) => /relay: approved/.test(item.message)),
    fake.notifications.map((item) => item.message).join("\n---\n"),
  )
  assert.equal(fake.calls.work.length, 1)
  assert.equal(fake.calls.review, 1)
  assert.equal(fake.entries.at(-1).data.consumed, true)
  assert.equal(git(root, "rev-parse", "HEAD"), commitBefore)
  assert.equal(git(root, "rev-list", "--count", "HEAD"), "1")
  assert.equal(git(root, "status", "--porcelain"), "M app.txt")

  await fake.commands.get("relay-run").handler(id, fake.ctx)
  assert.ok(fake.notifications.some((item) => /no approved plan/.test(item.message)))
  assert.equal(fake.calls.work.length, 1)
})

test("a dirty tree cannot be planned", async (t) => {
  const root = await makeRepo(t)
  await writeFile(path.join(root, "app.txt"), "dirty\n")
  const fake = makeExtension()
  fake.ctx.cwd = root

  await fake.commands.get("relay-plan").handler("bump", fake.ctx)
  assert.ok(fake.notifications.some((item) => /refusing to plan/.test(item.message)))
  assert.equal(fake.entries.length, 0)
  assert.equal(fake.calls.plan, 0)
})

test("a moved baseline invalidates the pending plan", async (t) => {
  const root = await makeRepo(t)
  const fake = makeExtension()
  fake.ctx.cwd = root
  await fake.commands.get("relay-plan").handler("bump", fake.ctx)
  const id = lastPlanId(fake.notifications)

  git(root, "commit", "--allow-empty", "-m", "move HEAD")
  await fake.commands.get("relay-run").handler(id, fake.ctx)
  assert.ok(fake.notifications.some((item) => /baseline changed/.test(item.message)))
  assert.equal(fake.calls.work.length, 0)
  assert.equal(fake.entries.at(-1).data.consumed, undefined)
})

test("the approved plan bytes are verified, not just the ID", async (t) => {
  const root = await makeRepo(t)
  const fake = makeExtension()
  fake.ctx.cwd = root
  await fake.commands.get("relay-plan").handler("bump", fake.ctx)
  const id = lastPlanId(fake.notifications)
  const pending = fake.entries[0].data
  assert.equal(pending.planId, id)
  assert.equal(pending.planHash.slice(0, 12), id)

  pending.plan.steps[0].scope = "somewhere else"
  await fake.commands.get("relay-run").handler(id, fake.ctx)
  assert.ok(fake.notifications.some((item) => /plan binding failed/.test(item.message)))
  assert.equal(fake.calls.work.length, 0)
})

test("an untrusted project is refused before reading config", async (t) => {
  const root = await makeRepo(t)
  const fake = makeExtension({ trusted: false })
  fake.ctx.cwd = root
  await fake.commands.get("relay-plan").handler("bump", fake.ctx)
  assert.ok(fake.notifications.some((item) => /project is not trusted/.test(item.message)))
  assert.equal(fake.calls.plan, 0)
  assert.equal(fake.entries.length, 0)
})

test("a missing config fails with a stable code", async (t) => {
  const root = await makeRepo(t, { config: false })
  const fake = makeExtension()
  fake.ctx.cwd = root
  await fake.commands.get("relay-plan").handler("bump", fake.ctx)
  assert.ok(fake.notifications.some((item) => /config_missing/.test(item.message)))
  assert.equal(fake.calls.plan, 0)
})

test("a long plan keeps the plan ID and approval line inside the bounded receipt", async (t) => {
  const root = await makeRepo(t)
  const fake = makeExtension({ plan: planJson(12) })
  fake.ctx.cwd = root
  await fake.commands.get("relay-plan").handler("bump", fake.ctx)
  const notice = fake.notifications.at(-1)
  assert.ok(notice.message.length <= STORAGE_LIMIT + 1, `length ${notice.message.length}`)
  const id = lastPlanId(fake.notifications)
  assert.ok(notice.message.startsWith(`relay: plan ${id} ready\nRun /relay-run ${id} to approve`))
})

test("loadProjectConfig validates the documented file shape", async (t) => {
  const root = await makeRepo(t)
  const parsed = await loadProjectConfig(root)
  assert.equal(parsed.planner.provider, "mock")
  assert.equal(parsed.fixer.provider, "mock")
  assert.equal(parsed.checks[0].name, "marker")
})
