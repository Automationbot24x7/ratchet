import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

import { network } from "hardhat";
import { generatePqcKeypair, pqcSign, pqcVerify } from "@qorechain/sdk";
import { bytesToHex, hexToBytes, numberToHex, type Hex } from "viem";

import { OP, approvalText, loosen, setRole, signedBytes, type Approval } from "../scripts/lib/approval.ts";

const PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
const PQC_KEY_STATUS = "0x0000000000000000000000000000000000000a02";
const COSMOS_CHAIN_ID = "qorechain-diana";
const E18 = 10n ** 18n;

const LTV = 0, CAP = 1, FEE = 2, PAUSED = 3;
const DELAY = 20n, GRACE = 200n, EPOCH = 1000n;
// name, saferUp, tightest, loosest, maxStep
const RULES = [
  { name: "ltv_bps", saferUp: false, tightest: 0n, loosest: 9000n, maxStep: 500n },
  { name: "borrow_cap", saferUp: false, tightest: 0n, loosest: 5_000_000n * E18, maxStep: 250_000n * E18 },
  { name: "fee_floor_bps", saferUp: true, tightest: 2000n, loosest: 0n, maxStep: 25n },
  { name: "paused", saferUp: true, tightest: 1n, loosest: 0n, maxStep: 1n },
];
const START = [8000n, 1_000_000n * E18, 50n, 0n];

/** Small seeded PRNG so a failing property run can be replayed. */
function prng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    big: (n: bigint) => (n <= 0n ? 0n : (BigInt(Math.floor(next() * 2 ** 52)) * n) / 2n ** 52n),
  };
}

/** True when `after` is the same as `before` or on the safe side of it. */
function sameOrSafer(param: number, before: bigint, after: bigint) {
  return RULES[param].saferUp ? after >= before : after <= before;
}

describe("Ratchet", async () => {
  // Hardhat's simulated network has no ML-DSA-87 precompile, so a mock sits at
  // both precompile addresses. It accepts only (key, signature, message)
  // triples that the real ML-DSA-87 library verified first (see sign()).
  const { viem, provider } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [deployer, steward, guardian, stranger, newSteward, newGuardian] = await viem.getWalletClients();

  const guardianKey = generatePqcKeypair();
  const forgerKey = generatePqcKeypair();
  const newGuardianKey = generatePqcKeypair();

  let verifyMock: any;
  let statusMock: any;

  before(async () => {
    const template = await viem.deployContract("MockQorePQC");
    const code = await publicClient.getCode({ address: template.address });
    for (const addr of [PQC_VERIFY, PQC_KEY_STATUS]) {
      await provider.request({ method: "hardhat_setCode", params: [addr, code] });
    }
    verifyMock = await viem.getContractAt("MockQorePQC", PQC_VERIFY);
    statusMock = await viem.getContractAt("MockQorePQC", PQC_KEY_STATUS);
    await statusMock.write.setKey([guardian.account.address, 1, bytesToHex(guardianKey.publicKey)]);
    await statusMock.write.setKey([newGuardian.account.address, 1, bytesToHex(newGuardianKey.publicKey)]);
  });

  async function mine(blocks: bigint) {
    await provider.request({ method: "hardhat_mine", params: [numberToHex(blocks)] });
  }

  async function blockNumber() {
    return publicClient.getBlockNumber();
  }

  async function deploy(opts: { delay?: bigint; epoch?: bigint; start?: bigint[] } = {}) {
    const s = opts.start ?? START;
    const pool = await viem.deployContract("MockPool", [s[0], s[1], s[2]]);
    const ctl = await viem.deployContract("RatchetController", [
      pool.address,
      steward.account.address,
      guardian.account.address,
      COSMOS_CHAIN_ID,
      opts.delay ?? DELAY,
      GRACE,
      opts.epoch ?? EPOCH,
      RULES,
    ]);
    await pool.write.attach([ctl.address]);
    // Start each fixture at the beginning of an epoch so budget tests are exact.
    const epoch = opts.epoch ?? EPOCH;
    const n = await blockNumber();
    await mine(epoch - (n % epoch) + 1n);
    return { pool, ctl, asSteward: { account: steward.account }, asStranger: { account: stranger.account } };
  }

  /** Sign like the offline CLI (or QoreX signArbitrary) does; teach the mock
   *  only what the real ML-DSA-87 library accepts under the registered key. */
  async function sign(ctl: any, a: Approval, key = guardianKey, registeredPub = guardianKey.publicKey): Promise<Hex> {
    const signed = hexToBytes(await ctl.read.signedBytes([a]));
    const sig = pqcSign(key.secretKey, signed);
    if (pqcVerify(registeredPub, signed, sig)) {
      await verifyMock.write.setValid([bytesToHex(registeredPub), bytesToHex(sig), bytesToHex(signed)]);
    }
    return bytesToHex(sig);
  }

  async function values(pool: any) {
    return Promise.all([0, 1, 2, 3].map((i) => pool.read.riskParam([i]) as Promise<bigint>));
  }

  async function freshLoosen(ctl: any, pool: any, param: number, to: bigint, validFor = 500n) {
    const from = (await pool.read.riskParam([param])) as bigint;
    return loosen(param, from, to, await ctl.read.nonce(), (await blockNumber()) + validFor);
  }

  // ------------------------------------------------------------ the message

  it("builds the exact approval text, mirrored byte for byte by the offline signer", async () => {
    const { ctl } = await deploy();
    const ctx = { controller: ctl.address, evmChainId: await publicClient.getChainId(), cosmosChainId: COSMOS_CHAIN_ID };
    const cases: Approval[] = [
      loosen(LTV, 7000n, 7500n, 3n, 123456n),
      loosen(CAP, 10n * E18, 11n * E18, 0n, 1n),
      setRole(OP.SetSteward, newSteward.account.address, 9n, 77n),
      setRole(OP.SetGuardian, newGuardian.account.address, 10n, 78n),
    ];
    for (const a of cases) {
      assert.equal(await ctl.read.approvalText([a]), approvalText(a, ctx));
      assert.equal(await ctl.read.signedBytes([a]), bytesToHex(signedBytes(a, ctx)));
    }
    assert.equal(
      approvalText(cases[0], ctx),
      [
        "Ratchet approval",
        "op: loosen",
        "parameter: ltv_bps",
        "from: 7000",
        "to: 7500",
        `controller: ${ctl.address.toLowerCase()}`,
        "evm chain: 31337",
        "nonce: 3",
        "valid until block: 123456",
      ].join("\n"),
    );
  });

  // --------------------------------------------------------------- steward

  it("lets the steward tighten at once, one dial or several, and logs it", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await viem.assertions.emitWithArgs(ctl.write.tighten([LTV, 7000n], asSteward), ctl, "Tightened", [
      LTV,
      8000n,
      7000n,
      steward.account.address,
    ]);
    await ctl.write.tightenMany([[CAP, FEE, PAUSED], [600_000n * E18, 80n, 1n]], asSteward);
    assert.deepEqual(await values(pool), [7000n, 600_000n * E18, 80n, 1n]);
    assert.equal(await ctl.read.historyLength(), 4n);
    const h = await ctl.read.historyRange([0n, 10n]);
    assert.equal(h.length, 4);
    assert.equal(h[3].param, PAUSED);
    assert.equal(h[3].to, 1n);
  });

  it("panic puts every dial at its tightest bound in one call", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await ctl.write.tighten([FEE, 2000n], asSteward); // already tightest: panic must skip it, not revert
    await ctl.write.panic(asSteward);
    assert.deepEqual(await values(pool), [0n, 0n, 2000n, 1n]);
  });

  it("refuses every steward attempt to loosen, or to hold a dial where it is", async () => {
    const { ctl, asSteward } = await deploy();
    const tries: [number, bigint][] = [
      [LTV, 8001n],
      [LTV, 8000n],
      [CAP, 1_000_001n * E18],
      [FEE, 49n],
      [FEE, 50n],
      [PAUSED, 0n],
    ];
    for (const [p, v] of tries) {
      await viem.assertions.revertWithCustomError(ctl.write.tighten([p, v], asSteward), ctl, "NotTighter");
    }
    await ctl.write.tighten([PAUSED, 1n], asSteward);
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.tighten([PAUSED, 0n], asSteward), ctl, "NotTighter", [
      PAUSED,
      1n,
      0n,
    ]);
    // A batch with one loosening in it fails as a whole.
    await viem.assertions.revertWithCustomError(
      ctl.write.tightenMany([[LTV, CAP], [7000n, 2_000_000n * E18]], asSteward),
      ctl,
      "NotTighter",
    );
  });

  it("refuses tightening past the tight bound and unknown dials", async () => {
    const { ctl, asSteward } = await deploy();
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.tighten([FEE, 2001n], asSteward), ctl, "OutOfBounds", [
      FEE,
      2001n,
    ]);
    await viem.assertions.revertWithCustomError(ctl.write.tighten([PAUSED, 2n], asSteward), ctl, "OutOfBounds");
    await viem.assertions.revertWithCustomError(ctl.write.tighten([4, 0n], asSteward), ctl, "UnknownParam");
  });

  it("only the steward may tighten, veto or panic; only the controller may touch the pool", async () => {
    const { pool, ctl, asStranger } = await deploy();
    await viem.assertions.revertWithCustomError(ctl.write.tighten([LTV, 1n], asStranger), ctl, "NotSteward");
    await viem.assertions.revertWithCustomError(ctl.write.panic(asStranger), ctl, "NotSteward");
    await viem.assertions.revertWithCustomError(ctl.write.veto([0n], asStranger), ctl, "NotSteward");
    for (const who of [steward, stranger, deployer]) {
      await viem.assertions.revertWithCustomError(
        pool.write.setRiskParam([LTV, 9000n], { account: who.account }),
        pool,
        "NotController",
      );
    }
    await viem.assertions.revertWithCustomError(pool.write.attach([stranger.account.address]), pool, "AlreadyAttached");
  });

  // -------------------------------------------------------------- guardian

  it("queues a guardian-signed loosening, holds it for the delay, then applies it", async () => {
    const { pool, ctl, asSteward, asStranger } = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    const a = await freshLoosen(ctl, pool, LTV, 7500n);
    const sig = await sign(ctl, a);
    // Anyone may relay: the signature is the authority.
    await ctl.write.queue([a, sig], asStranger);
    assert.equal(await ctl.read.nonce(), 1n);
    const [p, status] = await ctl.read.pendingAt([0n]);
    assert.equal(status, 1); // Waiting
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.execute([0n]), ctl, "TooEarly", [p.eta]);
    await mine(DELAY);
    assert.equal((await ctl.read.pendingAt([0n]))[1], 2); // Ready
    await viem.assertions.emitWithArgs(ctl.write.execute([0n], asStranger), ctl, "Executed", [0n, stranger.account.address]);
    assert.equal(await pool.read.riskParam([LTV]), 7500n);
    assert.equal((await ctl.read.dials())[LTV].usedThisEpoch, 500n);
    await viem.assertions.revertWithCustomError(ctl.write.execute([0n]), ctl, "NotQueued");
  });

  it("refuses a valid post-quantum signature that asks for more than the per-epoch cap (+35 points)", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    // 70% -> 105%: beyond the hard bound too, so ask 70% -> 90% as well.
    const big = await freshLoosen(ctl, pool, LTV, 9000n);
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.queue([big, await sign(ctl, big)]), ctl, "StepOverCap", [
      LTV,
      2000n,
      500n,
    ]);
    // The headline case: a genuine guardian signature asking 70% -> 105% (+35 points).
    const huge = await freshLoosen(ctl, pool, LTV, 10500n);
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.queue([huge, await sign(ctl, huge)]), ctl, "StepOverCap", [
      LTV,
      3500n,
      500n,
    ]);
    assert.equal(await ctl.read.nonce(), 0n);
  });

  it("refuses a small loosening that would cross the hard bound", async () => {
    const { pool, ctl } = await deploy({ start: [8800n, START[1], START[2]] });
    const a = await freshLoosen(ctl, pool, LTV, 9100n); // +300 is inside the cap, 9100 is past 9000
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.queue([a, await sign(ctl, a)]), ctl, "OutOfBounds", [
      LTV,
      9100n,
    ]);
  });

  it("spends the epoch budget across several loosenings and refills it next epoch", async () => {
    const epoch = 100n; // shorter than the grace period, so a queued approval can wait for the next epoch
    const { pool, ctl, asSteward } = await deploy({ epoch });
    await ctl.write.tighten([LTV, 6000n], asSteward);
    const a1 = await freshLoosen(ctl, pool, LTV, 6300n);
    await ctl.write.queue([a1, await sign(ctl, a1)]);
    await mine(DELAY);
    await ctl.write.execute([0n]);
    const a2 = await freshLoosen(ctl, pool, LTV, 6600n); // 300 + 300 > 500
    await ctl.write.queue([a2, await sign(ctl, a2)]);
    await mine(DELAY);
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.execute([1n]), ctl, "EpochCapSpent", [
      LTV,
      300n,
      300n,
      500n,
    ]);
    // Next epoch the budget is fresh and the same queued approval goes through
    // (still inside its grace period, dial still at the approved `from`).
    const n = await blockNumber();
    await mine(epoch - (n % epoch));
    await ctl.write.execute([1n]);
    assert.equal(await pool.read.riskParam([LTV]), 6600n);
  });

  it("tighten-then-loosen cycles cannot launder the budget", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await ctl.write.tighten([LTV, 6000n], asSteward);
    for (let i = 0; i < 2; i++) {
      const a = await freshLoosen(ctl, pool, LTV, 6250n);
      await ctl.write.queue([a, await sign(ctl, a)]);
      await mine(DELAY);
      if (i === 0) {
        await ctl.write.execute([0n]);
        await ctl.write.tighten([LTV, 6000n], asSteward); // back down, budget stays spent
      } else {
        await ctl.write.execute([1n]); // 250 + 250 = 500: allowed exactly
      }
    }
    const a = await freshLoosen(ctl, pool, LTV, 6251n);
    await ctl.write.tighten([LTV, 6250n], asSteward).catch(() => {}); // no-op guard
    await ctl.write.queue([a, await sign(ctl, a)]);
    await mine(DELAY);
    await viem.assertions.revertWithCustomError(ctl.write.execute([2n]), ctl, "EpochCapSpent");
  });

  it("refuses forged, altered, replayed, expired and cross-contract approvals", async () => {
    const { pool, ctl, asSteward } = await deploy();
    const other = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    await other.ctl.write.tighten([LTV, 7000n], asSteward);
    const a = await freshLoosen(ctl, pool, LTV, 7500n);

    // Forged: a different ML-DSA-87 key signs the right bytes.
    const forged = await sign(ctl, a, forgerKey);
    await viem.assertions.revertWithCustomError(ctl.write.queue([a, forged]), ctl, "BadSignature");
    // Garbage and empty signatures.
    await viem.assertions.revertWithCustomError(ctl.write.queue([a, "0x"]), ctl, "BadSignature");
    await viem.assertions.revertWithCustomError(ctl.write.queue([a, "0xdeadbeef"]), ctl, "BadSignature");

    const sig = await sign(ctl, a);
    // Altered: same signature, a different target value.
    await viem.assertions.revertWithCustomError(ctl.write.queue([{ ...a, to: 7400n }, sig]), ctl, "BadSignature");
    // Cross-contract: the same approval relayed to another controller.
    await viem.assertions.revertWithCustomError(other.ctl.write.queue([a, sig]), other.ctl, "BadSignature");
    // Wrong wallet envelope (another cosmos chain id) does not verify either.
    const wrongChain = hexToBytes(await ctl.read.signedBytes([a]));
    const text = new TextDecoder().decode(wrongChain).replace("qorechain-diana", "qorechain-vladi");
    const sigOtherChain = bytesToHex(pqcSign(guardianKey.secretKey, new TextEncoder().encode(text)));
    await viem.assertions.revertWithCustomError(ctl.write.queue([a, sigOtherChain]), ctl, "BadSignature");

    // Genuine: accepted once.
    await ctl.write.queue([a, sig]);
    // Replay: nonce is spent.
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.queue([a, sig]), ctl, "BadNonce", [1n, 0n]);
    // Expired.
    const b = loosen(FEE, 50n, 40n, 1n, (await blockNumber()) + 1n);
    const sigB = await sign(ctl, b);
    await mine(3n);
    await viem.assertions.revertWithCustomError(ctl.write.queue([b, sigB]), ctl, "ApprovalExpired");
  });

  it("refuses when the guardian has no registered ML-DSA-87 key", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    const a = await freshLoosen(ctl, pool, LTV, 7500n);
    const sig = await sign(ctl, a);
    await statusMock.write.setKey([guardian.account.address, 2, bytesToHex(guardianKey.publicKey)]); // other algorithm
    await viem.assertions.revertWithCustomError(ctl.write.queue([a, sig]), ctl, "GuardianKeyUnavailable");
    await statusMock.write.setKey([guardian.account.address, 1, "0x"]); // not registered
    await viem.assertions.revertWithCustomError(ctl.write.queue([a, sig]), ctl, "GuardianKeyUnavailable");
    await statusMock.write.setKey([guardian.account.address, 1, bytesToHex(guardianKey.publicKey)]);
    await ctl.write.queue([a, sig]);
  });

  it("an approval goes stale when the steward tightens during the delay", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    const a = await freshLoosen(ctl, pool, LTV, 7500n);
    await ctl.write.queue([a, await sign(ctl, a)]);
    await ctl.write.tighten([LTV, 6500n], asSteward); // emergency during the delay
    await mine(DELAY);
    assert.equal((await ctl.read.pendingAt([0n]))[1], 5); // Stale
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.execute([0n]), ctl, "StaleApproval", [LTV, 6500n, 7000n]);
    assert.equal(await pool.read.riskParam([LTV]), 6500n);
  });

  it("lapses an approval not executed within the grace period", async () => {
    const { pool, ctl } = await deploy();
    const a = await freshLoosen(ctl, pool, FEE, 40n);
    await ctl.write.queue([a, await sign(ctl, a)]);
    await mine(DELAY + GRACE + 1n);
    assert.equal((await ctl.read.pendingAt([0n]))[1], 3); // Lapsed
    await viem.assertions.revertWithCustomError(ctl.write.execute([0n]), ctl, "Lapsed");
  });

  it("the steward can veto a loosening or a guardian change, but not its own replacement", async () => {
    const { pool, ctl, asSteward } = await deploy();
    const a = await freshLoosen(ctl, pool, FEE, 30n);
    await ctl.write.queue([a, await sign(ctl, a)]);
    await viem.assertions.emitWithArgs(ctl.write.veto([0n], asSteward), ctl, "Vetoed", [0n, steward.account.address]);
    await mine(DELAY);
    await viem.assertions.revertWithCustomError(ctl.write.execute([0n]), ctl, "NotQueued");

    const g = setRole(OP.SetGuardian, newGuardian.account.address, 1n, (await blockNumber()) + 500n);
    await ctl.write.queue([g, await sign(ctl, g)]);
    await ctl.write.veto([1n], asSteward);

    const s = setRole(OP.SetSteward, newSteward.account.address, 2n, (await blockNumber()) + 500n);
    await ctl.write.queue([s, await sign(ctl, s)]);
    await viem.assertions.revertWithCustomError(ctl.write.veto([2n], asSteward), ctl, "VetoNotAllowed");
    await mine(DELAY);
    await ctl.write.execute([2n]);
    assert.equal((await ctl.read.steward()).toLowerCase(), newSteward.account.address.toLowerCase());
    await viem.assertions.revertWithCustomError(ctl.write.tighten([LTV, 1n], asSteward), ctl, "NotSteward");
    await ctl.write.tighten([LTV, 1n], { account: newSteward.account });
  });

  it("a guardian change retires the old key and supersedes everything it queued", async () => {
    const { pool, ctl, asSteward } = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    const g = setRole(OP.SetGuardian, newGuardian.account.address, 0n, (await blockNumber()) + 500n);
    await ctl.write.queue([g, await sign(ctl, g)]);
    const a = await freshLoosen(ctl, pool, LTV, 7500n);
    await ctl.write.queue([a, await sign(ctl, a)]);
    await mine(DELAY);
    await ctl.write.execute([0n]);
    assert.equal(await ctl.read.generation(), 1n);
    assert.equal((await ctl.read.pendingAt([1n]))[1], 4); // Superseded
    await viem.assertions.revertWithCustomError(ctl.write.execute([1n]), ctl, "Superseded");
    // The old key no longer verifies; the new one does.
    const b = await freshLoosen(ctl, pool, LTV, 7500n);
    await viem.assertions.revertWithCustomError(ctl.write.queue([b, await sign(ctl, b)]), ctl, "BadSignature");
    await ctl.write.queue([b, await sign(ctl, b, newGuardianKey, newGuardianKey.publicKey)]);
  });

  it("rejects malformed approvals and bad configuration", async () => {
    const { pool, ctl, asSteward } = await deploy();
    const n = (await blockNumber()) + 100n;
    const bad: Approval[] = [
      { ...loosen(LTV, 8000n, 8100n, 0n, n), account: stranger.account.address },
      { ...setRole(OP.SetSteward, newSteward.account.address, 0n, n), to: 1n },
      setRole(OP.SetSteward, "0x0000000000000000000000000000000000000000", 0n, n),
    ];
    for (const a of bad) await viem.assertions.revertWithCustomError(ctl.write.queue([a, "0x"]), ctl, "BadApproval");
    await viem.assertions.revertWithCustomError(
      ctl.write.queue([loosen(LTV, 8000n, 7900n, 0n, n), "0x"]),
      ctl,
      "NotLooser",
    );
    await viem.assertions.revertWithCustomError(
      ctl.write.tightenMany([[LTV], [1n, 2n]], asSteward),
      ctl,
      "LengthMismatch",
    );
    const badRules = [{ ...RULES[0], tightest: 9500n }];
    await viem.assertions.revertWithCustomError(
      viem.deployContract("RatchetController", [
        pool.address,
        steward.account.address,
        guardian.account.address,
        COSMOS_CHAIN_ID,
        DELAY,
        GRACE,
        EPOCH,
        badRules,
      ]),
      ctl,
      "BadConfig",
    );
  });

  // ------------------------------------------------- QCAI stage 1 follow-ups

  it("audit S1-1: the pool takes no writes before attach, and only the controller's after", async () => {
    const pool = await viem.deployContract("MockPool", [START[0], START[1], START[2]]);
    for (const who of [deployer, steward, stranger]) {
      await viem.assertions.revertWithCustomError(pool.write.setRiskParam([LTV, 9000n], { account: who.account }), pool, "NotController");
    }
    await viem.assertions.revertWithCustomError(pool.write.attach([stranger.account.address], { account: stranger.account }), pool, "NotController");
    await pool.write.attach([steward.account.address]); // any controller address; here an EOA stands in
    await pool.write.setRiskParam([LTV, 7000n], { account: steward.account });
    for (const who of [deployer, stranger]) {
      await viem.assertions.revertWithCustomError(pool.write.setRiskParam([LTV, 9000n], { account: who.account }), pool, "NotController");
    }
    await viem.assertions.revertWithCustomError(pool.write.attach([deployer.account.address]), pool, "AlreadyAttached");
    await viem.assertions.revertWithCustomError(pool.read.riskParam([4]), pool, "UnknownParam");
  });

  it("audit S1-2: delay, grace and epoch lengths are bounded, so eta + grace can never overflow", async () => {
    const pool = await viem.deployContract("MockPool", [START[0], START[1], START[2]]);
    const max = 10_000_000n;
    const make = (d: bigint, g: bigint, e: bigint) =>
      viem.deployContract("RatchetController", [pool.address, steward.account.address, guardian.account.address, COSMOS_CHAIN_ID, d, g, e, RULES]);
    const ok = await make(max, max, max);
    assert.equal(await ok.read.MAX_BLOCKS(), max);
    const huge = 2n ** 64n - 1n;
    for (const [d, g, e] of [[huge, GRACE, EPOCH], [DELAY, huge, EPOCH], [DELAY, GRACE, huge], [max + 1n, GRACE, EPOCH], [DELAY, 0n, EPOCH], [DELAY, GRACE, 0n]]) {
      await viem.assertions.revertWithCustomError(make(d, g, e), ok, "BadConfig");
    }
  });

  it("audit S1-3: two approvals racing for one dial: the first executed wins, the other goes stale; no double execution", async () => {
    const { pool, ctl, asSteward, asStranger } = await deploy();
    await ctl.write.tighten([LTV, 7000n], asSteward);
    const a = await freshLoosen(ctl, pool, LTV, 7300n);
    await ctl.write.queue([a, await sign(ctl, a)]);
    const b = loosen(LTV, 7000n, 7200n, 1n, (await blockNumber()) + 500n); // signed against the same starting value
    await ctl.write.queue([b, await sign(ctl, b)]);
    await mine(DELAY);
    await ctl.write.execute([1n], asStranger);
    await viem.assertions.revertWithCustomError(ctl.write.execute([1n]), ctl, "NotQueued");
    await viem.assertions.revertWithCustomErrorWithArgs(ctl.write.execute([0n]), ctl, "StaleApproval", [LTV, 7200n, 7000n]);
    assert.equal((await ctl.read.pendingAt([0n]))[1], 5); // Stale
    assert.equal(await pool.read.riskParam([LTV]), 7200n);
    assert.equal((await ctl.read.dials())[LTV].usedThisEpoch, 200n);
  });

  it("audit S1-4: historyRange returns at most MAX_PAGE lines per call and pages cleanly", async () => {
    const { ctl, asSteward } = await deploy();
    const n = 230;
    const caps = Array.from({ length: n }, (_, i) => START[1] - BigInt(i + 1));
    for (let i = 0; i < n; i += 50) {
      const chunk = caps.slice(i, i + 50);
      await ctl.write.tightenMany([Array(chunk.length).fill(CAP), chunk], asSteward);
    }
    assert.equal(await ctl.read.historyLength(), BigInt(n));
    const page1 = await ctl.read.historyRange([0n, 10_000n]);
    assert.equal(page1.length, 200);
    const page2 = await ctl.read.historyRange([200n, 200n]);
    assert.equal(page2.length, n - 200);
    assert.equal(page2[page2.length - 1].to, caps[n - 1]);
    assert.equal((await ctl.read.historyRange([BigInt(n), 5n])).length, 0);
    assert.equal((await ctl.read.historyRange([2n ** 255n, 2n ** 255n])).length, 0); // no overflow on start + count
  });

  // ----------------------------------------------------------- properties

  it("property: with no guardian approval, no sequence of calls by anyone loosens any dial", async () => {
    const { pool, ctl } = await deploy();
    const rnd = prng(0x5eed);
    const actors = [steward, steward, steward, stranger, deployer];
    let admitted = 0;
    let refused = 0;
    let prev = await values(pool);
    for (let step = 0; step < 300; step++) {
      const who = actors[rnd.int(actors.length)];
      const as = { account: who.account };
      const p = rnd.int(4);
      const roll = rnd.int(100);
      // Half the guesses land near the current value (either side), so many
      // tightenings are admitted and many loosenings are tried.
      const near = (q: number) => {
        const d = [200n, 50_000n * E18, 40n, 1n][q];
        const v = prev[q] + rnd.big(2n * d + 1n) - d;
        return v < 0n ? 0n : v;
      };
      const guess = (q: number) => (rnd.int(2) === 0 ? near(q) : rnd.big([10_000n, 2_000_000n * E18, 3000n, 3n][q]));
      try {
        if (roll < 50) await ctl.write.tighten([p, guess(p)], as);
        else if (roll < 65) {
          const k = 1 + rnd.int(3);
          const ps = Array.from({ length: k }, () => rnd.int(4));
          await ctl.write.tightenMany([ps, ps.map(guess)], as);
        } else if (roll < 70) await ctl.write.veto([BigInt(rnd.int(3))], as);
        else if (roll < 75) await ctl.write.execute([BigInt(rnd.int(3))], as);
        else if (roll < 85) {
          // A loosening signed by a key that is not the guardian's.
          const cur = prev[p];
          const to = RULES[p].saferUp ? (cur > 0n ? cur - 1n : 0n) : cur + 1n;
          const a = loosen(p, cur, to, await ctl.read.nonce(), (await blockNumber()) + 50n);
          await ctl.write.queue([a, await sign(ctl, a, forgerKey)], as);
        } else if (roll < 95) await pool.write.setRiskParam([p, guess(p)], as);
        else await mine(BigInt(1 + rnd.int(50)));
        admitted++;
      } catch {
        refused++;
      }
      const now = await values(pool);
      for (let i = 0; i < 4; i++) {
        assert.ok(sameOrSafer(i, prev[i], now[i]), `step ${step}: dial ${i} loosened ${prev[i]} -> ${now[i]}`);
      }
      prev = now;
    }
    // The run must exercise both sides, or it proves nothing.
    assert.ok(admitted > 30, `only ${admitted} calls admitted`);
    assert.ok(refused > 30, `only ${refused} calls refused`);
    assert.equal(await ctl.read.queueLength(), 0n);
  });

  it("property: even a valid guardian key loosens each dial by at most maxStep per epoch, inside the hard bounds", async () => {
    const epoch = 200n;
    const { pool, ctl, asSteward } = await deploy({ delay: 5n, epoch });
    await ctl.write.tightenMany([[LTV, CAP, FEE, PAUSED], [5000n, 100_000n * E18, 400n, 1n]], asSteward);
    const rnd = prng(0xa11ce);
    const loosened = new Map<string, bigint>(); // `${epoch}:${param}` -> total loosened
    let executed = 0;
    for (let round = 0; round < 60; round++) {
      const p = rnd.int(4);
      const cur = (await pool.read.riskParam([p])) as bigint;
      const ask = 1n + rnd.big(RULES[p].maxStep * 2n);
      const to = RULES[p].saferUp ? (cur > ask ? cur - ask : 0n) : cur + ask;
      const a = loosen(p, cur, to, await ctl.read.nonce(), (await blockNumber()) + 100n);
      try {
        await ctl.write.queue([a, await sign(ctl, a)]);
      } catch {
        continue; // over the cap, past the bound or not a loosening: refused at the door
      }
      const id = (await ctl.read.queueLength()) - 1n;
      if (rnd.int(5) === 0) await ctl.write.tighten([p, RULES[p].saferUp ? cur + 1n : cur - 1n], asSteward).catch(() => {});
      await mine(5n + BigInt(rnd.int(40)));
      const before = (await pool.read.riskParam([p])) as bigint;
      try {
        await ctl.write.execute([id]);
      } catch {
        continue;
      }
      const after = (await pool.read.riskParam([p])) as bigint;
      const e = (await blockNumber()) / epoch;
      const delta = RULES[p].saferUp ? before - after : after - before;
      const key = `${e}:${p}`;
      const total = (loosened.get(key) ?? 0n) + delta;
      loosened.set(key, total);
      executed++;
      assert.ok(total <= RULES[p].maxStep, `epoch ${e} dial ${p} loosened ${total} > ${RULES[p].maxStep}`);
      assert.ok(RULES[p].saferUp ? after >= RULES[p].loosest : after <= RULES[p].loosest, "crossed the hard bound");
    }
    assert.ok(executed >= 5, `only ${executed} loosenings executed`);
  });
});
