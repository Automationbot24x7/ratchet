# contracts

Hardhat 3 project for Ratchet (scaffolded with `create-qorechain-dapp`, Hardhat template). See the [main README](../README.md).

| Path | What |
|---|---|
| `contracts/RatchetController.sol` | the controller: steward tightens, guardian approvals checked with `pqcVerify` / `pqcKeyStatus`, delay, per-epoch cap |
| `contracts/MockPool.sol` | the risk target (four dials) |
| `contracts/test/MockQorePQC.sol` | test double placed at both precompile addresses on Hardhat's network |
| `test/Ratchet.ts` | 20 tests, including two seeded property runs |
| `scripts/ratchet.ts` | CLI: accounts, deploy, window, status, tighten, prepare / sign (offline) / relay / execute, veto |
| `scripts/demo.ts` | the 12-step testnet demo, writes `deployments/demo.json` |
| `scripts/lib/approval.ts` | the approval text, mirrored byte for byte from the contract |
| `scripts/window.ts` | the template's EVM window helper |
| `deployments/` | testnet addresses and the demo record |
| `approvals/` | approval files from the demo (public data: text, fields, signature) |

Both build profiles use the optimizer with `viaIR`, so the tested bytecode is the deployed bytecode.
