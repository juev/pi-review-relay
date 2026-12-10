# Attribution

`pi-review-relay` reuses the host-neutral relay core from the same author's
`opencode-review-relay` (version 0.2.0, targeting OpenCode 2.5.1). The files
below are copied byte-for-byte as a shared-source snapshot of commit
`b783b6c0a3061245a22af54729173cf3098a779c` of that repository. They are not a
new external dependency and are covered by the MIT license in
[LICENSE](./LICENSE).

| File | SHA-256 |
| --- | --- |
| `src/errors.js` | `d06cfa2054ca2b8021cdf44a2d8bad6440703295845b7c87bf2d184f7ce91d5f` |
| `src/config.js` | `4e465e6d26fb5b638652bf5d1f39f48366e8d7806ff4c8683f65a03257f10bb9` |
| `src/core/checks.js` | `853710ce923fdf624f9cd9420b690a5db0c55b05e4c9d249788973fa8a209aae` |
| `src/core/brief.js` | `72c53fc4ce5afb7a1b0e26d01f4784e557094b7bc6098c25e5fd72891d142bab` |
| `src/core/gate.js` | `cd9e76171ab46f5cf50070528c18fd2ae9553a714b69a65618db30e12b050836` |
| `src/core/git.js` | `cec6034c3c27779cc2025c7ec632b6ba69cb8e1a0dfd9348f7f276e060e8cad5` |
| `src/core/json.js` | `83b4f505fb0d60c97ff07265bf1379467ae3d2064fb2183942f40bada2cc08de` |
| `src/core/plan.js` | `debc06ed7f2798ee524fc808bf481e664c5c3a3c1125c2feba6942360400dc38` |
| `src/core/prompts.js` | `898ecab6392145a74abe87f579ffb68f0d10716c3f3e6c2398a508776be879e2` |
| `src/core/relay.js` | `37bee39086c3fb928b1cb6813c048632fbae5db61245a64578ffd23f74dfacb2` |
| `src/core/review.js` | `ddf8b2523374f6933696aa0b3214a23cb4d5238542998f752f39b3fe1687cd14` |

The following core tests are copied verbatim from the same snapshot:

| File | SHA-256 |
| --- | --- |
| `test/checks.test.js` | `d2b343c58de3008feca7f2a07dc610d3ba7afcd6fabc125832d56c8c5ce094ad` |
| `test/config.test.js` | `26f1dab96c325e34bd7529d11f630f8595543e51638326de1b8361d8212eb855` |
| `test/brief-review.test.js` | `f82c3af7da4c5a16e05cb34c80a596f44ca80ef34ee76f427d271f6623109a12` |
| `test/gate.test.js` | `ed4fae05b01c7dfd16f58de6a664d9a83d37864a3a08972685b7cd95c473f3f0` |
| `test/git.test.js` | `899c3b0f124cf46f5712ae4c137371e688ee5f3d05129b5c9fe2860d265e4678` |
| `test/plan.test.js` | `9012aec035ddf9140dc2233c516c5fe821f622f97fb1f771f11d42bfe82a16c3` |
| `test/relay.test.js` | `1be2efe384b7b99b86b2742899434dbefc880689835a33a8c6a2c9bd6e66849b` |

The Pi adapter, command glue, package manifest, configuration example,
`test/pi-adapter.test.js`, `test/pi-plugin.test.js` and documentation are
original to this repository. If the shared core changes
upstream, this table and the copied files are updated together.
