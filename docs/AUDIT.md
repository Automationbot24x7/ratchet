# Audit

Two-stage QCAI audit, setting **"Ethereum (EVM/Solidity)"** for both stages (the QoreChain CosmWasm setting does not apply to Solidity, and EVM settings show quantum readiness as "Not scored", which the Builder FAQ says is expected).

| Stage | Date | Report | Scope |
|---|---|---|---|
| 1 | _pending_ | `docs/audit/` | `RatchetController.sol`, `MockPool.sol` |
| 2 | _pending_ | `docs/audit/` | same files after working through Stage 1 |

## Stage 1 findings and what was done

_To be filled after the Stage 1 run: one line per finding with the action taken (fixed in commit X, regression test "name", or false positive and why)._

## PQC design (what the auditor cannot score yet)

| Where | Precompile | What it protects | Tests |
|---|---|---|---|
| `RatchetController._verify` | `pqcKeyStatus(guardian)` at `0x...0a02` | Reads the guardian account's registered key at the moment of use. Requires `registered` and algorithm id 1 (ML-DSA-87); anything else reverts `GuardianKeyUnavailable`. No public key is pinned in the contract, so a key rotation on chain is followed without a redeploy. | *refuses when the guardian has no registered ML-DSA-87 key* |
| `RatchetController._verify` | `pqcVerify(pubkey, signature, message)` at `0x...0a01` | Every loosening, steward rotation and guardian rotation. The message is `qorechain-msg-v1\|<cosmos chain id>\|<approval text>`: the QoreX `signArbitrary` envelope, so the same bytes can be signed by the offline CLI or by the wallet. Low-level `staticcall`: a precompile that reverts on malformed input reads as `BadSignature`, never as an unexplained revert. | *refuses forged, altered, replayed, expired and cross-contract approvals*; *builds the exact approval text*; both property runs |
| `RatchetController.approvalText` | (none) | Domain separation in readable form: op, parameter name, current value (`from`), new value, controller address, EVM chain id, nonce, expiry block. The signer reads exactly what the contract will check. | *builds the exact approval text, mirrored byte for byte by the offline signer* |
| Steward path | EVM window (chain) | The steward's EVM transactions need a window opened by a hybrid (secp256k1 + ML-DSA-87) native message, scoped with `allowed_targets = [controller]`. The contract adds the direction check the window cannot make. | demo steps `bypass` and `steward-loosen` |

A post-quantum signature alone is not trusted with a large change: queue delay, grace period, a per-epoch cap per dial and hard bounds apply to every guardian approval (see [THREAT-MODEL.md](THREAT-MODEL.md)).
