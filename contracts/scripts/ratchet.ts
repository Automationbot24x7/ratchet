/**
 * ratchet: the command line for the testnet deployment.
 *
 *   npm run ratchet accounts                  fund steward + guardian from the deployer, register their ML-DSA-87 keys
 *   npm run ratchet deploy                    deploy MockPool + RatchetController (deployer, unscoped window)
 *   npm run ratchet window                    open the steward's window, scoped to the controller only
 *   npm run ratchet status                    dials, queue, history
 *   npm run ratchet tighten <param> <value>   steward, at once
 *   npm run ratchet prepare loosen <param> <to> [validBlocks]
 *   npm run ratchet prepare set-steward|set-guardian <0x..> [validBlocks]
 *   npm run ratchet sign <approval.json>      OFFLINE: guardian's ML-DSA-87 key signs the file
 *   npm run ratchet relay <approval.json> [evm]   anyone queues it (native hybrid tx by default)
 *   npm run ratchet execute <id>              anyone, after the delay
 *   npm run ratchet veto <id>                 steward
 *
 * <param> is a name (ltv_bps, borrow_cap, fee_floor_bps, paused) or its index.
 */
import fs from "node:fs";
import path from "node:path";
import { buildRegisterPqcKeyMsg, fetchPqcStatus, msg, signProofOfPossession } from "@qorechain/sdk";
import { encodeDeployData, getAddress, type Hex } from "viem";

import { OP, PARAM_NAMES, loosen, setRole, type Approval } from "./lib/approval.ts";
import {
  COSMOS_CHAIN_ID,
  DEPLOYMENT,
  EVM_CHAIN_ID,
  FEES,
  artifact,
  balanceUqor,
  deployment,
  nativeTx,
  net,
  openWindow,
  pub,
  role,
  settle,
  wallet,
  windowStatus,
} from "./lib/chain.ts";
import { CTL_ABI, POOL_ABI, ctx, fromFile, readCtl, saveApproval, sendEvm, sendNative, signApproval, toFile } from "./lib/ops.ts";

const E18 = 10n ** 18n;
/** Testnet configuration: ~1.5 s blocks, so the delay is about 90 s and an epoch about a day. */
export const CONFIG = {
  start: { ltvBps: 8000n, borrowCap: 1_000_000n * E18, feeFloorBps: 50n },
  delayBlocks: 60n,
  graceBlocks: 57_600n,
  epochBlocks: 57_600n,
  rules: [
    { name: "ltv_bps", saferUp: false, tightest: 0n, loosest: 9000n, maxStep: 500n },
    { name: "borrow_cap", saferUp: false, tightest: 0n, loosest: 5_000_000n * E18, maxStep: 250_000n * E18 },
    { name: "fee_floor_bps", saferUp: true, tightest: 2000n, loosest: 0n, maxStep: 25n },
    { name: "paused", saferUp: true, tightest: 1n, loosest: 0n, maxStep: 1n },
  ],
};

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

export function paramIndex(p: string): number {
  const i = /^\d+$/.test(p) ? Number(p) : PARAM_NAMES.indexOf(p as any);
  if (i < 0 || i >= PARAM_NAMES.length) throw new Error(`unknown parameter "${p}" (use ${PARAM_NAMES.join(", ")})`);
  return i;
}

async function accounts() {
  const dep = await role("deployer");
  for (const [r, amount] of [["steward", 8_000_000n], ["guardian", 1_000_000n]] as const) {
    const acc = await role(r);
    const bal = await balanceUqor(acc.cosmos);
    if (bal < amount / 2n) {
      const t = await nativeTx(dep, [msg.bank.send({ fromAddress: dep.cosmos, toAddress: acc.cosmos, amount: [{ denom: "uqor", amount: amount.toString() }] })]);
      console.log(`${r}: funded ${amount} uqor, tx ${t.hash} code ${t.code}`);
      await settle();
    }
    const st = await fetchPqcStatus({ rest: net.endpoints.rest, address: acc.cosmos });
    if (!st.registered) {
      const pop = signProofOfPossession({ chainId: net.chainId, account: acc.cosmos, keypair: acc.pqc });
      // Registration is the one message the chain accepts signed classically.
      const t = await nativeTx(acc, [buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop })], { mode: "classical" });
      console.log(`${r}: ML-DSA-87 key registered, tx ${t.hash} code ${t.code} ${t.code ? t.rawLog : ""}`);
      await settle();
    }
    console.log(`${r}: ${acc.cosmos} / ${acc.evm}, ${await balanceUqor(acc.cosmos)} uqor, pq key ${st.registered ? "was" : "now"} registered`);
  }
}

async function deploy() {
  if (fs.existsSync(DEPLOYMENT)) throw new Error(`${DEPLOYMENT} exists: move it away to deploy again`);
  const dep = await role("deployer");
  const steward = await role("steward");
  const guardian = await role("guardian");
  const w = await windowStatus(dep);
  const txs: Record<string, string> = {};
  if (!w.found || !w.live || Number(w.remainingTxs) < 4) {
    const t = await openWindow(dep, { blocks: 17_280n, maxTxs: 25n, gasPerTx: 3_000_000n });
    txs.deployerWindow = t.hash;
    console.log("deployer window:", t.hash);
  }
  const wal = wallet(dep);
  const deployOne = async (name: string, args: unknown[]) => {
    const a = artifact(name);
    const data = encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args });
    const gas = ((await pub.estimateGas({ account: wal.account, data })) * 15n) / 10n;
    const hash = await wal.sendTransaction({ data, gas, ...FEES, chain: wal.chain, account: wal.account });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${name} deploy failed: ${hash}`);
    console.log(`${name}: ${r.contractAddress} (tx ${hash}, gas ${r.gasUsed})`);
    txs[name] = hash;
    return { address: getAddress(r.contractAddress), block: Number(r.blockNumber) };
  };
  const pool = await deployOne("MockPool", [CONFIG.start.ltvBps, CONFIG.start.borrowCap, CONFIG.start.feeFloorBps]);
  const ctl = await deployOne("RatchetController", [
    pool.address,
    steward.evm,
    guardian.evm,
    COSMOS_CHAIN_ID,
    CONFIG.delayBlocks,
    CONFIG.graceBlocks,
    CONFIG.epochBlocks,
    CONFIG.rules,
  ]);
  const hash = await wal.writeContract({ address: pool.address, abi: POOL_ABI, functionName: "attach", args: [ctl.address], gas: 120_000n, ...FEES, chain: wal.chain, account: wal.account });
  await pub.waitForTransactionReceipt({ hash });
  txs.attach = hash;
  fs.mkdirSync("deployments", { recursive: true });
  const record = {
    network: COSMOS_CHAIN_ID,
    evmChainId: EVM_CHAIN_ID,
    evmRpc: "https://evm-testnet.qore.host",
    MockPool: pool.address,
    RatchetController: ctl.address,
    deployBlock: pool.block,
    deployer: { evm: dep.evm, cosmos: dep.cosmos },
    steward: { evm: steward.evm, cosmos: steward.cosmos },
    guardian: { evm: guardian.evm, cosmos: guardian.cosmos },
    config: CONFIG,
    txs,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(DEPLOYMENT, json(record) + "\n");
  console.log(`wrote ${DEPLOYMENT}`);
}

export async function stewardWindow(maxTxs = 8n) {
  const steward = await role("steward");
  const t = await openWindow(steward, {
    blocks: 17_280n,
    maxTxs,
    gasPerTx: 600_000n,
    allowedTargets: [deployment().RatchetController],
  });
  console.log(`steward window scoped to ${deployment().RatchetController}: ${t.hash}`);
  return t;
}

async function status() {
  const d = deployment();
  const dials = await readCtl<any[]>("dials");
  console.log(`controller ${d.RatchetController}   pool ${d.MockPool}   block ${await pub.getBlockNumber()}`);
  console.log(`steward ${await readCtl("steward")}   guardian ${await readCtl("guardian")}   nonce ${await readCtl("nonce")}`);
  for (const x of dials) {
    console.log(`  ${x.name.padEnd(14)} ${String(x.value).padStart(26)}   tight ${x.tightest}  loose ${x.loosest}  step ${x.usedThisEpoch}/${x.maxStep} this epoch`);
  }
  const n = await readCtl<bigint>("queueLength");
  const names = ["None", "Waiting", "Ready", "Lapsed", "Superseded", "Stale", "Executed", "Vetoed"];
  for (let i = 0n; i < n; i++) {
    const [p, s] = await readCtl<[any, number]>("pendingAt", [i]);
    console.log(`  queue #${i}: op ${p.approval.op} param ${p.approval.param} ${p.approval.from} -> ${p.approval.to} eta ${p.eta}  ${names[s]}`);
  }
  console.log(`  history: ${await readCtl("historyLength")} lines`);
}

export async function prepare(op: string, args: string[]): Promise<{ file: string; a: Approval }> {
  const d = deployment();
  const nonce = await readCtl<bigint>("nonce");
  const block = await pub.getBlockNumber();
  let a: Approval;
  if (op === "loosen") {
    const p = paramIndex(args[0]);
    const from = (await pub.readContract({ address: d.MockPool, abi: POOL_ABI, functionName: "riskParam", args: [p] })) as bigint;
    a = loosen(p, from, BigInt(args[1]), nonce, block + BigInt(args[2] ?? 3000));
  } else if (op === "set-steward" || op === "set-guardian") {
    a = setRole(op === "set-steward" ? OP.SetSteward : OP.SetGuardian, getAddress(args[0]), nonce, block + BigInt(args[1] ?? 3000));
  } else throw new Error(`prepare loosen|set-steward|set-guardian, got "${op}"`);
  const f = toFile(a, ctx());
  const onChain = await readCtl<string>("approvalText", [a]);
  if (onChain !== f.text) throw new Error("local approval text differs from the contract's: refusing");
  const file = saveApproval(f);
  console.log(f.text);
  console.log(`\nwrote ${file}: take it to the offline signer (npm run ratchet sign ${file})`);
  return { file, a };
}

async function sign(file: string) {
  const f = JSON.parse(fs.readFileSync(file, "utf8"));
  const guardian = await role("guardian"); // local derivation only: no network
  console.log(`You are approving, as ${guardian.evm}:\n\n${f.text}\n`);
  f.signature = signApproval(f, guardian.pqc.secretKey);
  saveApproval(f, file);
  console.log(`signed (ML-DSA-87, ${(f.signature.length - 2) / 2} bytes) -> ${file}`);
}

async function relay(file: string, lane = "native") {
  const f = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!f.signature) throw new Error("the file is not signed yet");
  const { a } = fromFile(f);
  const dep = await role("deployer");
  const addr = deployment().RatchetController;
  const r = lane === "evm" ? await sendEvm(dep, addr, CTL_ABI, "queue", [a, f.signature]) : await sendNative(dep, addr, CTL_ABI, "queue", [a, f.signature]);
  console.log(`queued via ${r.lane}: ${r.hash} (gas ${r.gasUsed}); queue length now ${await readCtl("queueLength")}`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const steward = () => role("steward");
  switch (cmd) {
    case "accounts":
      return accounts();
    case "deploy":
      return deploy();
    case "window":
      return void (await stewardWindow());
    case "status":
      return status();
    case "tighten": {
      const r = await sendEvm(await steward(), deployment().RatchetController, CTL_ABI, "tighten", [paramIndex(args[0]), BigInt(args[1])]);
      return console.log("tightened:", r.hash);
    }
    case "prepare":
      return void (await prepare(args[0], args.slice(1)));
    case "sign":
      return sign(args[0]);
    case "relay":
      return relay(args[0], args[1]);
    case "execute": {
      const r = await sendEvm(await role("deployer"), deployment().RatchetController, CTL_ABI, "execute", [BigInt(args[0])]);
      return console.log("executed:", r.hash);
    }
    case "veto": {
      const r = await sendEvm(await steward(), deployment().RatchetController, CTL_ABI, "veto", [BigInt(args[0])]);
      return console.log("vetoed:", r.hash);
    }
    default:
      console.log(fs.readFileSync(path.resolve(import.meta.dirname, "ratchet.ts"), "utf8").split("*/")[0]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
