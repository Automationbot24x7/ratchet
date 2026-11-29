# Ratchet

![Ratchet: a valid guardian signature asks LTV 70% to 105% and is refused by the per-epoch cap](docs/cover.jpg)

**Easy to tighten. Hard to loosen.** Risk settings for a lending pool on the QoreChain EVM, guarded by two keys at two speeds.

- A hot **steward** key sends EVM transactions through an **EVM window scoped to the controller**. Every call it can make moves a dial toward safety: lower the loan-to-value (LTV), lower the borrow cap, raise the fee floor, pause. It acts at once.
- Loosening needs the cold **guardian**'s **ML-DSA-87** signature over a readable approval, checked in the contract with **`pqcVerify`** against the key **`pqcKeyStatus`** reports. Then the change waits out a **delay**, and even then a dial moves at most a fixed step **per epoch**.

The headline: on testnet, a *valid* guardian signature asking to take LTV from 70% to 105% was refused (`StepOverCap(0, 3500, 500)`). A post-quantum key is not a blank cheque: Ratchet assumes the cold key can be stolen too, so a valid signature buys a small, slow, visible change, never a large instant one.

**Video (1:50):** [youtu.be/8mhXj3SpdMA](https://youtu.be/8mhXj3SpdMA). **Fest page:** [build.qorechain.io/p/ratchet](https://build.qorechain.io/p/ratchet).

**Invariant, tested:** without a guardian approval, no sequence of calls by the steward or anyone else loosens any dial.

## Live on qorechain-diana (testnet, EVM chain 9800)

| What | Address |
|---|---|
| RatchetController (v2) | `0x8EcB8C41aF0EFdb650f8797774140144aE2493a9` (`qor13m9ccsd0pm7mv58c09mhg9qpgjhzfyafu2yd48`) |
| MockPool (v2) | `0x9221df33e0204F0417ec4df962BE3F959C4c02b3` (`qor1jgsa7vlqyp8sg9lvfhuk903ljkwycq4nm2c2qt`) |
| Steward (hot key) | `qor1k7d4ddzqn82uhllqqglenwxkfyf4q5lxnmsgg9` / `0xb79b56b44099d5CbfFe0023f99B8D649135053E6` |
| Guardian (cold key, ML-DSA-87 registered) | `qor1dum03zsarl64lp4l6tvfj7c24wjuacep8jz3rs` / `0x6F36F88a1d1Ff55f86bfd2d8997b0aaBa5cEe321` |
| Deployer and relayer | `qor15wn84ske4dyqfj493uuh8uknwklprw4wstxswu` / `0xa3a67aC2d9aB4804Caa58f3973f2d375be11baaE` |

**Status page:** [automationbot24x7.github.io/ratchet](https://automationbot24x7.github.io/ratchet/) reads the dials, the waiting room, the on-chain history and the guardian's registered ML-DSA-87 key straight from the testnet EVM RPC. No wallet needed. Source in [`web/`](web/).

### The demo, as real transactions

v1 (before the audit fixes) is kept in `contracts/deployments/v1/`. All from `npm run demo` ([`scripts/demo.ts`](contracts/scripts/demo.ts)); the full record with EVM and native hashes is [`contracts/deployments/demo.json`](contracts/deployments/demo.json). Hashes below are native transaction hashes, which the explorer indexes ([explore.qore.network](https://explore.qore.network), choose **Testnet** in its header). Note: the explorer shows the native wrapper of an EVM call as "success" even when the EVM call reverted; the EVM receipt (`eth_getTransactionReceipt`) has status 0, and the reasons below are the decoded reverts.

| # | Step | Result | Tx |
|---|---|---|---|
| 1 | Steward opens an EVM window with `allowed_targets = [controller]` (hybrid-signed native tx) | admitted | `BFCE6B09...` |
| 2 | Steward lowers LTV 80% to 70% and pauses, one tx through the window | admitted | `1C6FB27D...` |
| 3 | Steward key tries to raise LTV back to 75% | refused by the contract: `NotTighter(0, 7000, 7500)` | `34D9C039...` |
| 4 | Steward key calls the pool directly (LTV 90%) | refused by the chain before mining: *"the window does not list 0x9221...02b3 as an allowed recipient"* | not mined |
| 5 | **Valid** guardian ML-DSA-87 signature asks LTV 70% to 105% | refused: `StepOverCap(0, 3500, 500)` | `3B842BAB...` |
| 6 | Valid guardian signature asks LTV 70% to 75%, relayed by a hybrid-signed native `MsgCrossVMCall` | queued | `758F018D...` |
| 7 | Anyone tries to execute it before the delay | refused: `TooEarly` (eth_call) | |
| 8 | After 60 blocks, executed | LTV is 75% | `D9D18649...` |
| 9 | Same kind of approval signed by a different ML-DSA-87 key | refused: `BadSignature()` | `A4751324...` |
| 10 | The approval from step 6 sent again | refused: `BadNonce(1, 0)` | `EB9B38E2...` |
| 11 | Valid approval for 75% to 76% queued, then executed after the delay | refused at execution: `EpochCapSpent(0, 500, 100, 500)`, this epoch's 5 points are spent | `67652FE6...`, `03A96FE7...` |
| 12 | Steward vetoes the waiting 75% to 76% loosening | vetoed | `CF9EA49F...` |

## How it works

```
 steward (secp256k1)                         guardian (ML-DSA-87, offline)
   |  EVM tx, window scoped to controller       |  signs "Ratchet approval ..." text
   v                                            v  (file carried to/from the offline machine)
 tighten / tightenMany / panic / veto        queue(approval, signature)   <- anyone relays
   |  strictly safer or revert                  |  pqcKeyStatus(guardian) -> ML-DSA-87 key
   |                                            |  pqcVerify(key, sig, "qorechain-msg-v1|qorechain-diana|" + text)
   |                                            |  nonce, expiry, from == live value, step <= cap, bound
   |                                            v
   |                                         waiting room (public, steward may veto)
   |                                            |  delay passed, within grace,
   |                                            |  epoch budget covers the step
   v                                            v
            RatchetController  --setRiskParam-->  MockPool (any IRiskTarget)
```

The approval the guardian reads and signs (from step 6):

```
Ratchet approval
op: loosen
parameter: ltv_bps
from: 7000
to: 7500
controller: 0x8ecb8c41af0efdb650f8797774140144ae2493a9
evm chain: 9800
nonce: 0
valid until block: 10842483
```

It is signed inside the QoreX `signArbitrary` envelope (`qorechain-msg-v1|qorechain-diana|` + text), so the offline CLI and the QoreX wallet produce signatures over the same bytes. The contract builds the same text itself (`approvalText`) and the CLI refuses a file whose text does not match its fields.

Testnet settings: delay 60 blocks (about 90 s), grace and epoch 57,600 blocks (about a day). Dials: LTV (bound 90%, 5 points per epoch), borrow cap (bound 5,000,000, 250,000 per epoch), fee floor (bound 0%, 0.25 points per epoch), pause (unpause once per epoch).

## QoreChain features used

| Feature | Where |
|---|---|
| `pqcVerify` precompile (`0x...0a01`) | `RatchetController._verify`, every guardian approval |
| `pqcKeyStatus` precompile (`0x...0a02`) | `RatchetController._verify` reads the guardian's registered ML-DSA-87 key; the status page shows it live |
| Scoped EVM window (`allowed_targets`) | steward window, [`scripts/lib/chain.ts`](contracts/scripts/lib/chain.ts) `openWindow`; demo steps 1 and 4 |
| Hybrid-signed native transactions (`EthNativeSigner`) | window opening, funding, approvals relayed through `MsgCrossVMCall` (demo steps 6 and 11) |
| ML-DSA-87 key registration with proof of possession | `npm run ratchet accounts` for the steward and guardian accounts |
| QoreX message envelope `qorechain-msg-v1|<chain id>|` | the signed approval bytes |
| `create-qorechain-dapp` (Hardhat template) | the project scaffold, including the window helper |

## Tests

```
cd contracts
npm install
npm test        # 24 passing
```

[`test/Ratchet.ts`](contracts/test/Ratchet.ts) signs with real ML-DSA-87 keys from `@qorechain/sdk`. Hardhat's simulated network has no ML-DSA-87 precompile, so a mock sits at both precompile addresses and accepts only (key, signature, message) triples that the real library verified first. Highlights:

- every steward attempt to loosen or hold a dial is refused; a batch with one loosening fails whole;
- a valid guardian signature over the cap (+20 and +35 points) is refused; the epoch budget sums loosenings and refills next epoch; tighten-then-loosen cycles cannot launder it;
- forged, altered, replayed, expired, cross-contract and wrong-chain approvals are refused; a missing or non-ML-DSA-87 guardian key is refused;
- stale approvals (steward tightened during the delay), lapsed approvals, veto rules, steward and guardian rotation;
- two seeded property runs: 300 random calls by steward, stranger and deployer (including forged-key approvals and direct pool writes) never loosen a dial; 60 random genuine guardian loosenings never exceed the per-epoch cap or cross a hard bound.

## Security docs

- [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md): what Ratchet stops and, plainly, what it does not (a stolen steward key can still pause: that is the design).
- **Audit:** two-stage QCAI audit (setting "Ethereum (EVM/Solidity)"): Stage 1 scored 72 with 5 findings, each worked through in [docs/AUDIT.md](docs/AUDIT.md) (two fixes with regression tests, three documented false positives, then a v2 redeploy); Stage 2 on the fixed code scored 78, answered line by line in the same file. Both reports are in [docs/audit/](docs/audit/).

## Run it yourself

```
cd contracts
cp .env.example .env        # three testnet mnemonics: deployer (funded, ML-DSA-87 key registered), steward, guardian
npm run build
npm run ratchet accounts    # fund steward + guardian, register their ML-DSA-87 keys
npm run ratchet deploy      # pool + controller (deployer, unscoped window)
npm run demo                # the 12 steps above, writes deployments/demo.json
npm run web:data            # copy addresses, demo record and ABI to web/data
```

The guardian flow by hand: `npm run ratchet prepare loosen ltv_bps 7500` (online, writes an approval file), `npm run ratchet sign <file>` (offline: only the guardian mnemonic, no network), `npm run ratchet relay <file>` (anyone), `npm run ratchet execute <id>` after the delay.

## Chain notes found while building

- Contract creation inside a scoped window is refused, so deploy from an unscoped window first, then scope the steward's.
- `max_value` of a window counts value plus gas limit x fee cap, so refused-on-purpose transactions use a fixed gas limit to stay inside it.
- A relayed `MsgCrossVMCall` needs `sourceVm` set to a non-EVM VM (`cosmwasm`); `evm` is rejected as "source and target VM must differ".
- The explorer indexes native hashes; find the native hash of an EVM tx with Tendermint `tx_search` on `ethereum_tx.ethereumTxHash`.

## Credits

Scaffolded with [`create-qorechain-dapp`](https://www.npmjs.com/package/create-qorechain-dapp) (Hardhat template). Built with [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk) and [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm) (ML-DSA-87 keys and signatures, hybrid signing, EVM windows, key registration), [Hardhat 3](https://hardhat.org) with viem, [viem](https://viem.sh), [CosmJS](https://github.com/cosmos/cosmjs), and IBM Plex fonts for the page.

## How it was built

Built by one person with an AI coding agent; the workflow, what the AI produced and what the human did are in [AI_USAGE.md](AI_USAGE.md).

## License

MIT, see [LICENSE](LICENSE).
