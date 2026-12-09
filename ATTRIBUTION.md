# Attribution

`pi-review-relay` reuses the host-neutral relay core from the same author's
`opencode-review-relay` (version 0.1.0, targeting OpenCode 2.5.1). The files
below are copied byte-for-byte as a shared-source snapshot of commit
`26bfb9e990e5d4b729c2ae93e6733041484451b2` of that repository. They are not a
new external dependency and are covered by the MIT license in
[LICENSE](./LICENSE).

| File | SHA-256 |
| --- | --- |
| `src/errors.js` | `d06cfa2054ca2b8021cdf44a2d8bad6440703295845b7c87bf2d184f7ce91d5f` |
| `src/config.js` | `4e465e6d26fb5b638652bf5d1f39f48366e8d7806ff4c8683f65a03257f10bb9` |
| `src/core/checks.js` | `853710ce923fdf624f9cd9420b690a5db0c55b05e4c9d249788973fa8a209aae` |
| `src/core/decision.js` | `7489db347313cc4b4e7683f595a0c3456e21af46dcdd62555fb81fff15bc64a2` |
| `src/core/gate.js` | `fe02c71438ed6ff7036a322f1b3e4d71fbcfd9cdd0901785c5868c0a3e23d023` |
| `src/core/git.js` | `cec6034c3c27779cc2025c7ec632b6ba69cb8e1a0dfd9348f7f276e060e8cad5` |
| `src/core/json.js` | `83b4f505fb0d60c97ff07265bf1379467ae3d2064fb2183942f40bada2cc08de` |
| `src/core/plan.js` | `debc06ed7f2798ee524fc808bf481e664c5c3a3c1125c2feba6942360400dc38` |
| `src/core/prompts.js` | `9abb304bd43694f56cfa0036413e6a2790f0d945a080a9b3284da970faed16a9` |
| `src/core/relay.js` | `33825229a10baf5714785fa3ce390bc5f3c2674af0d01ecc4d809da5f6025a88` |
| `src/core/review.js` | `b65860871e2a786c6f8db03b60a82447a1bb7f633dbcf9abce8eaab2a54f0a75` |

The following core tests are copied verbatim from the same snapshot:

| File | SHA-256 |
| --- | --- |
| `test/checks.test.js` | `d2b343c58de3008feca7f2a07dc610d3ba7afcd6fabc125832d56c8c5ce094ad` |
| `test/config.test.js` | `26f1dab96c325e34bd7529d11f630f8595543e51638326de1b8361d8212eb855` |
| `test/decision-review.test.js` | `a6fa92601054c636c99f22a0e649dbac7572e637477c85fee753d05e27c7dd2b` |
| `test/gate.test.js` | `56bbfa43ad01671b0e33cfa5d524a515b734be6793e983afb78b4ecf902f3003` |
| `test/git.test.js` | `899c3b0f124cf46f5712ae4c137371e688ee5f3d05129b5c9fe2860d265e4678` |
| `test/plan.test.js` | `9012aec035ddf9140dc2233c516c5fe821f622f97fb1f771f11d42bfe82a16c3` |
| `test/relay.test.js` | `b485f8f38968b9cfa923ad79f1c0a63f5996c2804c275fceb5a0ce4b886702a2` |

The Pi adapter, command glue, package manifest, configuration example,
`test/pi-adapter.test.js`, `test/pi-plugin.test.js` and documentation are
original to this repository. If the shared core changes
upstream, this table and the copied files are updated together.
