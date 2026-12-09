/** Pi extension entry point. */

import * as host from "@earendil-works/pi-coding-agent"
import { createPiHost } from "./adapter/pi.js"
import { register } from "./plugin.js"

/**
 * @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi
 */
export default function relayExtension(pi) {
  register(pi, { hostFactory: (input) => createPiHost({ ...input, host }) })
}
