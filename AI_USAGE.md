# How AI was used to build Ratchet

Ratchet was built by one person working with an AI coding agent. This file describes the workflow, what the AI produced, and what the human did.

## Workflow

1. **Reading the contest.** The agent read the rules, the Post-Quantum dApp requirements (scoped EVM window, `pqcVerify`, two-stage QCAI audit, tests) and the list of projects already entered, so the idea could avoid what was taken (vaults a leaked key cannot drain, spending-limit agents, escrows, readiness checkers and more).
2. **Choosing the idea, blind.** Two different AI models each proposed ideas from the same brief (rules, limits and the list of taken ideas, but none of our own ideas). A third model, in a fresh context, judged both lists without knowing which model wrote which, struck ideas that clashed with existing entries, and merged two of them into Ratchet. The human picked it.
3. **Design before code.** The agent wrote the threat model first: what a stolen hot key, a stolen cold key, a replay or a cross-contract replay could do, and what Ratchet should refuse in each case. The invariant came from that: no sequence of hot-key calls loosens a dial, and even a valid post-quantum key loosens slowly.
4. **Build and test loop.** The agent wrote the controller, the mock pool and 24 Hardhat tests (real ML-DSA-87 signatures from the SDK, a mock precompile that accepts only signatures the real library verified, two seeded property runs for the invariant), then a command line for the offline signer and a scripted demo.
5. **Letting the chain correct the build.** Running on `qorechain-diana` found things the documentation did not: the unoptimised build was too large to deploy, the explorer indexes native hashes only and shows a reverted EVM call as "success", and a relayed cross-VM call needs a non-EVM source VM. Each one changed the scripts or the docs.
6. **Audit, then fix, then redeploy.** The agent ran QCAI Stage 1, worked through every finding (two fixes with regression tests, three documented false positives), redeployed as v2 and ran the whole demo again, so the chain matches the code.
7. **Video and docs.** The agent wrote the README, the threat model and the audit mapping, and drew the video frame by frame in code (motion graphics from real chain data: the real signature bytes, the real revert reasons and transaction hashes; synthesised music and sound), after a short style test the human reviewed.

## What the AI produced

- All code: `contracts/` (contracts, tests, CLI, demo script), `web/` (the status page).
- The README, `docs/THREAT-MODEL.md`, `docs/AUDIT.md`, this file and the project page text.
- The video (code-drawn animation, no generated footage, no generated voice).

## What the human did

- Chose Ratchet from the blind shortlist and set the scope: only mandatory publishing, no popularity work.
- Created and controls every account: GitHub, the QoreChain dashboard login (faucet and auditor), the dashboard wallet that paid the audit fees.
- Approved everything public before it happened: the testnet deployment, the public audit reports, the repository and its page, the project page and the video.
- Reviewed and approved the video style test.

## Guardrails

- Nothing is claimed without a check on chain. Every address and transaction in the README can be verified on `qorechain-diana`; refusals are real failed transactions with decoded reasons.
- Keys stay out of the repository: testnet-only keys live in git-ignored files, and the repository was scanned for them before it was made public.
- The audit findings are answered one by one, including the ones judged false positives, with the test that covers each.
