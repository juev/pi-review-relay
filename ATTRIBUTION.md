# Attribution

`pi-review-relay` reuses the host-neutral relay core from the same author's
`opencode-review-relay` (targeting OpenCode 2.5.1). The tables list the original
files and hashes from commit `7982231503dfc3eebb0f5dee982358756db7fc4d`. This code
is covered by the MIT license in [LICENSE](./LICENSE).

| File | SHA-256 |
| --- | --- |
| `src/config.js` | `5733f325a3610dfd7acaf54c8161f1b77d8fc80972ac4891459b246f87477480` |
| `src/core/brief.js` | `72c53fc4ce5afb7a1b0e26d01f4784e557094b7bc6098c25e5fd72891d142bab` |
| `src/core/checks.js` | `853710ce923fdf624f9cd9420b690a5db0c55b05e4c9d249788973fa8a209aae` |
| `src/core/gate.js` | `8b25290268b772da136f67df624ff91504270c82dd56d91a450c079877968ae0` |
| `src/core/git.js` | `cec6034c3c27779cc2025c7ec632b6ba69cb8e1a0dfd9348f7f276e060e8cad5` |
| `src/core/json.js` | `83b4f505fb0d60c97ff07265bf1379467ae3d2064fb2183942f40bada2cc08de` |
| `src/core/plan.js` | `fe46d80f6b4b4b55baf4663da9dcf1784d24462125c00ecde003a1a9fbd59727` |
| `src/core/prompts.js` | `f0104c9a3f588e46759f300b15d5c4e62a55c59c9bc0bce23031d8a72ed3eaf8` |
| `src/core/relay.js` | `dfb40b7638f059f032d96540be05b410e68739f1b8990e070d49e4e69773574d` |
| `src/core/review.js` | `ddf8b2523374f6933696aa0b3214a23cb4d5238542998f752f39b3fe1687cd14` |
| `src/core/workspace-darwin.py` | `0f5cdcbb6d651dfa15bc7d3092b8c1a34feddea7ec4e61f2452ddb78f9c0a9bc` |
| `src/core/workspace-relay.js` | `743328dd81a6e985a2a8a0c7d5a22cd417445715b847c005e1170112e70bcbc6` |
| `src/core/workspace.js` | `55b089894b52c4de5e95c55281f06f0fdeb0eac091f4484cfb394d37dd7682c6` |
| `src/errors.js` | `d06cfa2054ca2b8021cdf44a2d8bad6440703295845b7c87bf2d184f7ce91d5f` |

The core tests came from the same snapshot:

| File | SHA-256 |
| --- | --- |
| `test/brief-review.test.js` | `f82c3af7da4c5a16e05cb34c80a596f44ca80ef34ee76f427d271f6623109a12` |
| `test/checks.test.js` | `d2b343c58de3008feca7f2a07dc610d3ba7afcd6fabc125832d56c8c5ce094ad` |
| `test/config.test.js` | `e4084dc84ee9508178767454df982d93d974944b0564fb6f6953a3485194c3f2` |
| `test/gate.test.js` | `ed4fae05b01c7dfd16f58de6a664d9a83d37864a3a08972685b7cd95c473f3f0` |
| `test/git.test.js` | `899c3b0f124cf46f5712ae4c137371e688ee5f3d05129b5c9fe2860d265e4678` |
| `test/plan.test.js` | `9d416f1ad986e012cfe2007c74fbc9f733586105f6f029994bf3a48f92561550` |
| `test/relay.test.js` | `1be2efe384b7b99b86b2742899434dbefc880689835a33a8c6a2c9bd6e66849b` |
| `test/workspace-darwin.test.js` | `cfd506e0aa3cc10c8aef98eb6011d2057d564cc0c27f162a2fe098dd8f7f838c` |
| `test/workspace-relay.test.js` | `2eea04e71a64b0768320ddfd93be5d9e3c7b5fc61d2b9e8415c611be476f5e20` |
| `test/workspace.test.js` | `2b724896a907c95695578f4fbfb0b1ed5c68bd087c035398657d0754856bf419` |

The Pi adapter, command glue, package manifest, configuration example,
`test/pi-adapter.test.js`, `test/pi-plugin.test.js` and documentation are
original to this repository. The Pi port has since changed the APFS metadata
probe and Git workspace integration in `src/core/workspace-darwin.py` and
`src/core/workspace.js`, along with their tests.
