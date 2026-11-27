# Audit

Two-stage QCAI audit, setting **"Ethereum (EVM/Solidity)"** for both stages (the QoreChain CosmWasm setting does not apply to Solidity, and EVM settings show quantum readiness as "Not scored", which the Builder FAQ says is expected).

| Stage | Run (UTC) | Report | Score | Findings |
|---|---|---|---|---|
| 1 | 2026-11-27 08:38 | [public report QCAIA-1795768715373-9C47CDD2](https://dashboard.qorechain.io/audits/QCAIA-1795768715373-9C47CDD2), PDF [QCAI-stage1-2026-11-27.pdf](audit/QCAI-stage1-2026-11-27.pdf), input [stage1-input-Ratchet.flat.sol](audit/stage1-input-Ratchet.flat.sol) | 72 (medium) | 0 critical, 1 high, 2 medium, 1 low, 1 info |
| 2 | _pending_ | | | |

Input for both stages: `MockPool.sol` and `RatchetController.sol` flattened into one file, no other changes. The run time comes from the report id (milliseconds since 1970); the PDF is the public report page printed on the same day.

## Stage 1 findings and what was done

| # | Severity | Finding (QCAI wording, short) | Verdict | What was done | Test |
|---|---|---|---|---|---|
| S1-1 | High | Missing access control on critical functions (`MockPool.sol:39`): `attach` and `setRiskParam` | False positive | `setRiskParam` already reverts unless `msg.sender` is the attached controller, and with no controller attached nobody can write; `attach` is deployer-only and one-time. No contract change; added an explicit regression test of every writer before and after attach. | `audit S1-1: the pool takes no writes before attach, and only the controller's after` |
| S1-2 | Medium | Potential overflow in epoch calculation (`currentEpoch`) | Partly valid, fixed | `block.number / epochBlocks` cannot overflow, and `epochBlocks` is never zero (constructor check). Following the finding showed a real neighbour: the deployer could set `graceBlocks` near `2^64`, and then `eta + graceBlocks` would overflow and make every `execute` (and the status view) revert. The constructor now bounds delay, grace and epoch to `MAX_BLOCKS` (10,000,000). | `audit S1-2: delay, grace and epoch lengths are bounded, so eta + grace can never overflow` |
| S1-3 | Medium | Race condition in queue execution (`execute`) | False positive (by design) | A transaction executes atomically; the item is marked `Executed` before the external call, so a second `execute` of the same id reverts `NotQueued`. Two approvals for the same dial both carry the `from` value they were signed against: whichever executes first moves the dial and the other becomes `Stale` and can never apply. Added a regression test of exactly that race. | `audit S1-3: two approvals racing for one dial ...`; existing *an approval goes stale when the steward tightens during the delay* |
| S1-4 | Low | Unbounded range in `historyRange` | Valid, fixed | The view is already clipped to the history length, but one call could still return the whole history. It now returns at most `MAX_PAGE` (200) lines per call and checks `start` before adding, so `start + count` cannot overflow. The status page pages through. | `audit S1-4: historyRange returns at most MAX_PAGE lines per call and pages cleanly` |
| S1-5 | Info | No ERC compliance | False positive | Ratchet is an access-control module for risk settings, not a token; no ERC standard applies. The target is reached through a two-function interface (`IRiskTarget`) so any pool can plug in. | none needed |

Other notes in the report:

- *Cache `target.riskParam` in `_checkLoosen`*: it is read once per call already.
- *Bound the `queue_` array*: every entry needs a fresh nonce and a valid guardian ML-DSA-87 signature, so only the guardian key can grow it, and reads go by id (`pendingAt`). No change.
- *Assembly for `_hex`*: it runs only when an approval is built or checked; readability wins over a few hundred gas.

The fixes changed the contract, so it was **redeployed (v2)** and the whole demo was run again on the v2 addresses; the v1 deployment and its demo record are kept in `contracts/deployments/v1/`.

## PQC design (what the auditor cannot score yet)

| Where | Precompile | What it protects | Tests |
|---|---|---|---|
| `RatchetController._verify` | `pqcKeyStatus(guardian)` at `0x...0a02` | Reads the guardian account's registered key at the moment of use. Requires `registered` and algorithm id 1 (ML-DSA-87); anything else reverts `GuardianKeyUnavailable`. No public key is pinned in the contract, so a key rotation on chain is followed without a redeploy. | *refuses when the guardian has no registered ML-DSA-87 key* |
| `RatchetController._verify` | `pqcVerify(pubkey, signature, message)` at `0x...0a01` | Every loosening, steward rotation and guardian rotation. The message is `qorechain-msg-v1\|<cosmos chain id>\|<approval text>`: the QoreX `signArbitrary` envelope, so the same bytes can be signed by the offline CLI or by the wallet. Low-level `staticcall`: a precompile that reverts on malformed input reads as `BadSignature`, never as an unexplained revert. | *refuses forged, altered, replayed, expired and cross-contract approvals*; *builds the exact approval text*; both property runs |
| `RatchetController.approvalText` | (none) | Domain separation in readable form: op, parameter name, current value (`from`), new value, controller address, EVM chain id, nonce, expiry block. The signer reads exactly what the contract will check. | *builds the exact approval text, mirrored byte for byte by the offline signer* |
| Steward path | EVM window (chain) | The steward's EVM transactions need a window opened by a hybrid (secp256k1 + ML-DSA-87) native message, scoped with `allowed_targets = [controller]`. The contract adds the direction check the window cannot make. | demo steps `bypass` and `steward-loosen` |

A post-quantum signature alone is not trusted with a large change: queue delay, grace period, a per-epoch cap per dial and hard bounds apply to every guardian approval (see [THREAT-MODEL.md](THREAT-MODEL.md)).
