/**
 * Compare the extension's fail-closed context capture with the installed Pi
 * 1.9.0 SDK loader on the same real filesystem tree.
 *
 * Run from the checkout with the disposable runtime:
 *
 *   PI_RUNTIME=/path/to/runtime node integration/verify-context.mjs
 *
 * The normal and lower-priority-skip controls must return byte-identical
 * path/content lists from `captureAgentsFiles` and `loadProjectContextFiles`.
 * When an applicable file is unreadable or invalid, the SDK silently skips it;
 * the extension must reject the capture instead of running with partial policy.
 */

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { captureAgentsFiles } from "../src/adapter/pi.js"

if (!process.env.PI_RUNTIME) throw new Error("PI_RUNTIME is required")
const host = await import(
  pathToFileURL(path.join(process.env.PI_RUNTIME, "node_modules/@earendil-works/pi-coding-agent/dist/index.js"))
)

const base = await mkdtemp(path.join(os.tmpdir(), "relay-context-"))
const agent = path.join(base, "agent")
const project = path.join(base, "project")
const nested = path.join(project, "nested")
const privateDir = path.join(base, "private")
await mkdir(agent, { recursive: true })
await mkdir(nested, { recursive: true })
// captureAgentsFiles resolves the global directory through the host, so point
// the SDK at this fixture exactly as a real Pi process would.
process.env.PI_CODING_AGENT_DIR = agent

const globalFile = path.join(agent, "AGENTS.md")
const projectFile = path.join(project, "AGENTS.md")
const lowerFile = path.join(project, "CLAUDE.md")
await writeFile(globalFile, "GLOBAL_RULE\n")
await writeFile(projectFile, "PROJECT_RULE\n")
await writeFile(lowerFile, "LOWER_PRIORITY_RULE\n")

function capture() {
  return captureAgentsFiles({ cwd: nested, host })
}

function reference() {
  return host.loadProjectContextFiles({ cwd: nested, agentDir: agent })
}

try {
  // 1. Exact discovery order/content parity on a readable tree.
  const expected = reference()
  const actual = capture()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`normal parity mismatch: ${JSON.stringify({ actual, expected })}`)
  }
  console.log("PASS normal parity", actual.map((file) => file.path))

  // 2. A skipped lower-priority file is not applicable: the selected
  //    AGENTS.md still wins and parity holds.
  await chmod(lowerFile, 0o000)
  if (JSON.stringify(capture()) !== JSON.stringify(reference())) {
    throw new Error("lower-priority skip changed the capture")
  }
  console.log("PASS lower-priority skip parity")
  await chmod(lowerFile, 0o644)

  // 3. An unreadable applicable AGENTS.md: the SDK falls back to CLAUDE.md,
  //    the extension must refuse instead of silently using the fallback.
  if (process.getuid?.() === 0) {
    console.log("SKIP fail-closed unreadable/invalid controls (root can read mode-000 files)")
  } else {
  await chmod(projectFile, 0o000)
  const fallback = reference()
  if (!fallback.some((file) => file.path === lowerFile)) {
    throw new Error(`expected the SDK fallback control to select ${lowerFile}, got ${JSON.stringify(fallback)}`)
  }
  let rejected = false
  try {
    capture()
  } catch (error) {
    rejected = error.code === "context_unreadable"
  }
  if (!rejected) throw new Error("unreadable applicable AGENTS.md was not rejected")
  console.log("PASS fail-closed unreadable applicable file", { sdkFallback: fallback.map((file) => file.path) })
  await chmod(projectFile, 0o644)

  // 4. An invalid applicable higher-priority path (a directory): the SDK
  //    skips it, the extension must refuse.
  const override = path.join(project, "AGENTS.override.md")
  await mkdir(override)
  if (!reference().some((file) => file.path === projectFile)) {
    throw new Error("expected the SDK to skip the AGENTS.override.md directory")
  }
  rejected = false
  try {
    capture()
  } catch (error) {
    rejected = error.code === "context_unreadable" && /not a regular file/.test(error.message)
  }
  if (!rejected) throw new Error("invalid applicable AGENTS.override.md was not rejected")
  console.log("PASS fail-closed invalid applicable path")

  await rm(override, { recursive: true })
  await mkdir(privateDir)
  const target = path.join(privateDir, "AGENTS.md")
  await writeFile(target, "LINKED_RULE\n")
  await symlink(target, override)
  if (!capture().some((file) => file.path === override && file.content.includes("LINKED_RULE"))) {
    throw new Error("readable symlink was not selected")
  }
  await chmod(privateDir, 0o600)
  if (!reference().some((file) => file.path === projectFile)) {
    throw new Error("expected the SDK to skip the symlink with an inaccessible target")
  }
  rejected = false
  try {
    capture()
  } catch (error) {
    rejected = error.code === "context_unreadable" && error.message.includes(override)
  }
  if (!rejected) throw new Error("applicable symlink with an inaccessible target was not rejected")
  console.log("PASS fail-closed applicable symlink with an inaccessible target")
  }
} finally {
  await chmod(privateDir, 0o700).catch(() => {})
  await chmod(projectFile, 0o644).catch(() => {})
  await chmod(lowerFile, 0o644).catch(() => {})
  await rm(base, { recursive: true, force: true })
}
