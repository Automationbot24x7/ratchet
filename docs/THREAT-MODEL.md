# Threat model

Ratchet guards the risk settings ("dials") of a lending pool: loan-to-value (LTV), borrow cap, fee floor and pause. A dial that is too loose lets borrowers take out more than the collateral can cover, so **loosening is the dangerous direction**. Tightening can hurt business (fewer loans), never solvency.

The design gives the two directions to two different keys at two different speeds.

| | Steward (hot key) | Guardian (cold key) |
|---|---|---|
| Key | secp256k1 account that sends EVM transactions | ML-DSA-87 key registered on chain for a QoreChain account (read with `pqcKeyStatus`) |
| Where it lives | an operator's machine, online | an offline machine; approvals are carried to it as files and back |
| How it acts | EVM tx through an **EVM window scoped to the controller** (one allowed target, few txs, fees bounded) | signs a readable approval; **anyone** relays it; the contract checks it with `pqcVerify` |
| What it can do | tighten any dial, at once; `panic()` (every dial to its tightest bound); veto a waiting loosening or guardian change | loosen a dial, rotate the steward, rotate the guardian |
| Brakes | none needed: it can only make things safer | delay (60 blocks on testnet), grace period, per-epoch cap per dial, hard bounds, sequential nonce, expiry block |

## What each layer checks

1. **Chain, EVM window** (QoreChain). The steward account can only send EVM transactions while it has a window open, opened by a hybrid-signed (secp256k1 + ML-DSA-87) native message. Ratchet scopes it with `allowed_targets = [controller]`. A transaction to any other address is turned away before it is mined (demo step `bypass`: *"the window does not list 0x8556...f8Dc as an allowed recipient"*). The window also caps the number of transactions and the total value plus fees.
2. **Contract, direction**. The window only checks the recipient, not what the call does, so the controller enforces direction itself: every steward function moves a dial strictly toward safety or reverts (`NotTighter`, `OutOfBounds`).
3. **Contract, post-quantum approval**. A loosening carries an ML-DSA-87 signature over the exact bytes `qorechain-msg-v1|qorechain-diana|<approval text>`. The controller asks `pqcKeyStatus(guardian)` for the registered key, requires algorithm 1 (ML-DSA-87), and calls `pqcVerify(key, signature, bytes)` at `0x...0a01`. The text names the operation, the dial, its current value, the new value, the controller address, the EVM chain id, a nonce and an expiry block.
4. **Contract, time and size**. A verified approval only enters a queue. It can be executed after `delayBlocks`, within `graceBlocks`, if the dial still has the approved `from` value, and if the dial's budget for the current epoch (`maxStep`, summed over every loosening executed in that epoch) covers it. Hard bounds (`loosest`) can never be crossed.

## What it stops

| Attack | Stopped by | Shown in |
|---|---|---|
| Stolen steward key raises LTV, cap or unpauses | contract direction check | test *refuses every steward attempt to loosen*; demo `steward-loosen` (`NotTighter(0, 7000, 7500)`) |
| Stolen steward key calls the pool, or anything else, directly | scoped window (chain) and pool `onlyController` | demo `bypass`; test *only the steward may ...* |
| Stolen steward key drains the account through fees | window `max_value` covers value plus gas x fee cap | chain behaviour |
| Quantum attacker forges the classical half of any key | the loosening path needs ML-DSA-87, checked on chain | tests *refuses forged ...*; demo `forged` (`BadSignature`) |
| Stolen guardian key jumps a dial (+35 LTV points in one go) | per-epoch cap, checked at queue time | test *refuses a valid post-quantum signature that asks for more than the per-epoch cap*; demo `cap` (`StepOverCap(0, 3500, 500)`) |
| Stolen guardian key takes many small steps in one epoch | the budget sums every executed loosening in the epoch | test *spends the epoch budget ...*; demo `budget` (`EpochCapSpent`) |
| Tighten-then-loosen cycles to refill the budget | the budget counts loosenings only, never nets them | test *tighten-then-loosen cycles cannot launder the budget* |
| Replay of a used approval | sequential nonce | test *refuses ... replayed*; demo `replay` (`BadNonce(1, 0)`) |
| Approval reused on another Ratchet deployment | controller address in the signed text | test *refuses ... cross-contract* |
| Approval reused on another chain | EVM chain id in the text and the cosmos chain id in the wallet envelope | test *refuses ... wrong wallet envelope* |
| Old approval kept and used much later | expiry block, grace period, `from` value must still match | tests *expired*, *lapses*, *goes stale* |
| Approval signed by a retired guardian | `generation` bumps on guardian change; queued items are superseded; new approvals verify against the new key only | test *a guardian change retires the old key* |
| Guardian account loses its registered key, or registers a non-ML-DSA-87 key | `GuardianKeyUnavailable` | test *refuses when the guardian has no registered ML-DSA-87 key* |
| A signer approves something other than what they read | the signed text is human-readable; the offline CLI rebuilds it from the fields and refuses a mismatching file; the contract builds the same text itself | test *builds the exact approval text ...* |

## What it does not stop (by design, stated plainly)

- **A stolen steward key can pause the pool, push every dial to its tightest bound and veto loosenings.** That is the point of a steward: safety moves must be instant. The damage is to liveness and business, not to solvency. Recovery: the guardian rotates the steward (`SetSteward`). The steward cannot veto its own replacement, so a thief cannot keep the job.
- **A stolen guardian key can still loosen**, slowly: at most `maxStep` per dial per epoch, after a public delay, and only inside the hard bounds. Every queued approval is visible on chain (`pendingAt`) during the delay, and the steward can veto it.
- **Both keys stolen**: the thief can walk dials toward their hard bounds at `maxStep` per epoch (for LTV on testnet: 5 points a day, never past 90%). The hard bounds are the last line; choose them as the loosest settings the pool can survive.
- **The guardian's key comes from the chain's registry.** If the chain lets the guardian account rotate its registered ML-DSA-87 key, the controller follows the new key. That is a feature (key rotation without redeploying) and a trust assumption in the chain's key-rotation path.
- **The deployer** sets the rules (bounds, caps, delay, epoch) at deployment; they are immutable afterwards. A bad configuration is caught only partly (`BadConfig` rejects a tight bound on the loose side).
- **Liveness of relaying** is not guaranteed: anyone can relay and execute, but someone has to.
- **The mock pool is a mock.** Ratchet is the controller; a real pool would implement the same two-function `IRiskTarget` interface.

## Why the delay and the cap even with a post-quantum key

Most post-quantum designs treat a valid ML-DSA-87 signature as the end of the story. Keys still leak: through a compromised offline machine, a careless backup, an insider. Ratchet assumes the cold key can be stolen too, so a valid signature buys a small, slow, visible change, never a large instant one. A thief with the guardian key gets 5 LTV points after a 60-block wait, during which the steward can veto it.
