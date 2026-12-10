/** Pi extension entry point. */

import * as host from "@earendil-works/pi-coding-agent"
import { captureAgentsFiles, createPiHost } from "./adapter/pi.js"
import { register } from "./plugin.js"

/**
 * @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi
 */
export default function relayExtension(pi) {
  register(pi, {
    hostFactory: (input) => createPiHost({ ...input, host }),
    // Snapshot the trusted project/global AGENTS.md once, when Plan mode is
    // entered, so a later candidate cannot change what fresh roles see.
    captureContext: (ctx) => captureAgentsFiles({ cwd: ctx.cwd, host }),
  })
}
