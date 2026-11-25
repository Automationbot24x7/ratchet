/**
 * The scripted testnet demo. Every step is a real transaction on
 * qorechain-diana (refusals included, sent with a fixed gas limit so they land
 * as failed transactions), except the window refusal, which the chain turns
 * away before it is mined, and the early-execute check, which is an eth_call.
 * Writes deployments/demo.json for the README and the web page.
 *
 *   npm run demo
 */
import fs from "node:fs";
import { generatePqcKeypair } from "@qorechain/sdk";
import type { Hex } from "viem";

import { deployment, pub, role, settle, waitForBlock, wallet, FEES } from "./lib/chain.ts";
import { CTL_ABI, POOL_ABI, describe, readCtl, sendEvm, sendNative, signApproval, simulate, type Sent } from "./lib/ops.ts";
import { prepare, stewardWindow } from "./ratchet.ts";
import { fromFile } from "./lib/ops.ts";

const OUT = "deployments/demo.json";
const d = deployment();
const CTL = d.RatchetController as Hex;
const POOL = d.MockPool as Hex;
const steps: any[] = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")).steps : [];

function record(id: string, title: string, expect: string, r: Partial<Sent> & { error?: string; note?: string }) {
  const entry = { id, title, expect, ...r, at: new Date().toISOString() };
  const i = steps.findIndex((s) => s.id === id);
  if (i >= 0) steps[i] = entry;
  else steps.push(entry);
  fs.writeFileSync(OUT, JSON.stringify({ controller: CTL, pool: POOL, network: d.network, steps }, null, 2) + "\n");
  console.log(`\n[${id}] ${title}\n   ${r.status ?? ""} ${r.hash ?? ""} ${r.reason ?? r.error ?? ""}`);
}

const done = (id: string) => steps.some((s) => s.id === id);
const load = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file: string, f: any) => fs.writeFileSync(file, JSON.stringify(f, null, 2) + "\n");

const deployer = await role("deployer");
const steward = await role("steward");
const guardian = await role("guardian");

// 1. The steward's window: one target (the controller), a handful of txs.
if (!done("window")) {
  const t = await stewardWindow(8n);
  record("window", "Steward opens an EVM window scoped to the controller only", "admitted", { hash: t.hash, status: "success", lane: "native" });
}

// 2. Emergency: LTV 80% -> 70% and pause, in one tx through the scoped window.
if (!done("tighten")) {
  const r = await sendEvm(steward, CTL, CTL_ABI, "tightenMany", [[0, 3], [7000n, 1n]]);
  record("tighten", "Steward lowers LTV 80% -> 70% and pauses new borrows", "admitted", r);
}

// 3. The hot key tries to loosen: the contract refuses.
if (!done("steward-loosen")) {
  const r = await sendEvm(steward, CTL, CTL_ABI, "tighten", [0, 7500n], { gas: 200_000n, expectRevert: true });
  record("steward-loosen", "Steward key tries to raise LTV back to 75%", "refused by the contract", r);
}

// 4. The hot key tries to go around the controller: the chain's window refuses.
if (!done("bypass")) {
  const w = wallet(steward);
  const contractSays = await simulate(w.account.address, POOL, POOL_ABI, "setRiskParam", [0, 9000n]);
  try {
    const hash = await w.writeContract({ address: POOL, abi: POOL_ABI, functionName: "setRiskParam", args: [0, 9000n], gas: 100_000n, ...FEES, chain: w.chain, account: w.account });
    record("bypass", "Steward key calls the pool directly", "refused by the scoped window", { hash, status: "UNEXPECTED: admitted", lane: "evm" });
  } catch (e) {
    record("bypass", "Steward key calls the pool directly (LTV 90%)", "refused by the scoped window", {
      status: "rejected by chain",
      error: describe(e),
      note: `not mined; even if it were, the pool would refuse: ${contractSays}`,
      lane: "evm",
    });
  }
}

// 5. A genuine guardian signature asks 70% -> 105% (+35 points): the cap refuses.
if (!done("cap")) {
  const { file } = await prepare("loosen", ["ltv_bps", "10500"]);
  const f = load(file);
  f.signature = signApproval(f, guardian.pqc.secretKey);
  save(file, f);
  const { a } = fromFile(f);
  const r = await sendEvm(deployer, CTL, CTL_ABI, "queue", [a, f.signature], { gas: 1_500_000n, expectRevert: true });
  record("cap", "Valid guardian ML-DSA-87 signature asks LTV 70% -> 105%", "refused: over the per-epoch cap", { ...r, note: file });
}

// 6. A genuine guardian signature asks 70% -> 75%: queued (relayed by a hybrid native tx).
let queueFile = steps.find((s) => s.id === "queue")?.note as string | undefined;
if (!done("queue")) {
  const { file } = await prepare("loosen", ["ltv_bps", "7500"]);
  const f = load(file);
  f.signature = signApproval(f, guardian.pqc.secretKey);
  save(file, f);
  const { a } = fromFile(f);
  const r = await sendNative(deployer, CTL, CTL_ABI, "queue", [a, f.signature]);
  queueFile = file;
  record("queue", "Valid guardian signature asks LTV 70% -> 75%: queued", "admitted, waits for the delay", { ...r, note: file });
  await settle();
}

// 7. Executing before the delay: refused (eth_call).
if (!done("early")) {
  const reason = await simulate(deployer.evm as Hex, CTL, CTL_ABI, "execute", [0n]);
  record("early", "Anyone tries to execute it before the delay", "refused: too early", { status: "eth_call", reason });
}

// 8. After the delay: executed.
if (!done("execute")) {
  const [p] = await readCtl<[any, number]>("pendingAt", [0n]);
  await waitForBlock(BigInt(p.eta));
  const r = await sendEvm(deployer, CTL, CTL_ABI, "execute", [0n]);
  record("execute", "Delay passed: the 70% -> 75% change is executed", "admitted", r);
}

// 9. A forged approval: right text, wrong ML-DSA-87 key.
let nextFile = steps.find((s) => s.id === "forged")?.note as string | undefined;
if (!done("forged")) {
  const { file } = await prepare("loosen", ["ltv_bps", "7600"]);
  const f = load(file);
  const forger = generatePqcKeypair();
  const forgedSig = signApproval(f, forger.secretKey);
  const { a } = fromFile(f);
  const r = await sendEvm(deployer, CTL, CTL_ABI, "queue", [a, forgedSig], { gas: 1_500_000n, expectRevert: true });
  nextFile = file;
  record("forged", "Approval signed by a different ML-DSA-87 key", "refused: bad signature", { ...r, note: file });
}

// 10. Replay of the approval already used in step 6.
if (!done("replay")) {
  const f = load(queueFile!);
  const { a } = fromFile(f);
  const r = await sendEvm(deployer, CTL, CTL_ABI, "queue", [a, f.signature], { gas: 1_500_000n, expectRevert: true });
  record("replay", "The used 70% -> 75% approval is sent again", "refused: nonce already spent", r);
}

// 11. Two small steps cannot add up past the cap: 75% -> 76% in the same epoch.
if (!done("budget-queue")) {
  const f = load(nextFile!);
  f.signature = signApproval(f, guardian.pqc.secretKey);
  save(nextFile!, f);
  const { a } = fromFile(f);
  const r = await sendNative(deployer, CTL, CTL_ABI, "queue", [a, f.signature]);
  record("budget-queue", "Genuine approval for LTV 75% -> 76% is queued", "admitted, waits for the delay", { ...r, note: nextFile });
  await settle();
}
if (!done("budget")) {
  const [p] = await readCtl<[any, number]>("pendingAt", [1n]);
  await waitForBlock(BigInt(p.eta));
  const r = await sendEvm(deployer, CTL, CTL_ABI, "execute", [1n], { gas: 400_000n, expectRevert: true });
  record("budget", "Executing 75% -> 76% after the delay", "refused: this epoch's 5-point budget is spent", r);
}

// 12. The steward vetoes the waiting loosening.
if (!done("veto")) {
  const r = await sendEvm(steward, CTL, CTL_ABI, "veto", [1n]);
  record("veto", "Steward vetoes the waiting 75% -> 76% loosening", "admitted", r);
}

const dials = await readCtl<any[]>("dials");
console.log("\nfinal dials:", dials.map((x) => `${x.name}=${x.value} (${x.usedThisEpoch}/${x.maxStep})`).join("  "));
console.log(`block ${await pub.getBlockNumber()}; wrote ${OUT}`);
