/** Controller operations shared by the CLI (ratchet.ts) and the demo (demo.ts). */
import fs from "node:fs";
import path from "node:path";
import { msg, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import { BaseError, ContractFunctionRevertedError, bytesToHex, encodeFunctionData, hexToBytes, type Hex } from "viem";

import { approvalText, signedBytes, type Approval, type ApprovalContext } from "./approval.ts";
import { COSMOS_CHAIN_ID, EVM_CHAIN_ID, FEES, artifact, deployment, nativeTx, pub, wallet } from "./chain.ts";

export const CTL_ABI = artifact("RatchetController").abi;
export const POOL_ABI = artifact("MockPool").abi;

export function ctx(): ApprovalContext {
  return { controller: deployment().RatchetController, evmChainId: EVM_CHAIN_ID, cosmosChainId: COSMOS_CHAIN_ID };
}

/** An approval file carries everything the offline signer needs, nothing secret. */
export interface ApprovalFile {
  controller: string;
  evmChainId: number;
  cosmosChainId: string;
  approval: Record<keyof Approval, string | number>;
  text: string;
  signature?: Hex;
}

export function toFile(a: Approval, c: ApprovalContext): ApprovalFile {
  return {
    controller: c.controller,
    evmChainId: Number(c.evmChainId),
    cosmosChainId: c.cosmosChainId,
    approval: {
      op: a.op,
      param: a.param,
      from: a.from.toString(),
      to: a.to.toString(),
      account: a.account,
      nonce: a.nonce.toString(),
      validUntil: a.validUntil.toString(),
    },
    text: approvalText(a, c),
  };
}

export function fromFile(f: ApprovalFile): { a: Approval; c: ApprovalContext } {
  const x = f.approval;
  return {
    a: {
      op: Number(x.op),
      param: Number(x.param),
      from: BigInt(x.from),
      to: BigInt(x.to),
      account: x.account as Hex,
      nonce: BigInt(x.nonce),
      validUntil: BigInt(x.validUntil),
    },
    c: { controller: f.controller, evmChainId: f.evmChainId, cosmosChainId: f.cosmosChainId },
  };
}

export function saveApproval(f: ApprovalFile, file?: string) {
  const a = f.approval;
  const what = Number(a.op) === 0 ? `loosen-p${a.param}-to-${a.to}` : `${Number(a.op) === 1 ? "set-steward" : "set-guardian"}-${a.account}`;
  const out = file ?? path.join("approvals", `nonce${a.nonce}-${what}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(f, null, 2) + "\n");
  return out;
}

/** Offline: rebuild the bytes from the fields (never trust a file's text), sign with ML-DSA-87. */
export function signApproval(f: ApprovalFile, secretKey: Uint8Array): Hex {
  const { a, c } = fromFile(f);
  if (approvalText(a, c) !== f.text) throw new Error("the file's text does not match its fields: refusing to sign");
  return bytesToHex(pqcSign(secretKey, signedBytes(a, c)));
}

export function tuple(a: Approval) {
  return { ...a };
}

/** "StepOverCap(0, 3500, 500)" from a viem error, or the short message. */
export function describe(e: unknown): string {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev?.data?.errorName) return `${rev.data.errorName}(${(rev.data.args ?? []).map(String).join(", ")})`;
    return (e as any).details || e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

/** What the call would do now (eth_call), as "ok" or the decoded revert. */
export async function simulate(from: Hex, address: Hex, abi: any[], functionName: string, args: unknown[]) {
  try {
    await pub.simulateContract({ account: from, address, abi, functionName, args });
    return "ok";
  } catch (e) {
    return describe(e);
  }
}

export interface Sent {
  hash: string;
  status: string;
  gasUsed?: string;
  block?: number;
  reason?: string;
  lane: "evm" | "native";
}

/**
 * Send an EVM call. With `expectRevert`, a fixed gas limit skips estimation so
 * the refused call still lands on chain as a failed transaction, and the
 * decoded reason comes from an eth_call just before.
 */
export async function sendEvm(
  acc: UnifiedAccount,
  address: Hex,
  abi: any[],
  functionName: string,
  args: unknown[],
  o: { gas?: bigint; expectRevert?: boolean } = {},
): Promise<Sent> {
  const w = wallet(acc);
  const reason = await simulate(w.account.address, address, abi, functionName, args);
  if (reason !== "ok" && !o.expectRevert) throw new Error(`${functionName} would revert: ${reason}`);
  let gas = o.gas;
  if (!gas) gas = ((await pub.estimateContractGas({ account: w.account, address, abi, functionName, args })) * 13n) / 10n;
  const hash = await w.writeContract({ address, abi, functionName, args, gas, ...FEES, chain: w.chain, account: w.account });
  const r = await pub.waitForTransactionReceipt({ hash });
  return {
    hash,
    status: r.status,
    gasUsed: r.gasUsed.toString(),
    block: Number(r.blockNumber),
    lane: "evm",
    ...(reason !== "ok" ? { reason } : {}),
  };
}

/**
 * Relay a call through a native, hybrid-signed MsgCrossVMCall: no EVM window
 * needed, the ML-DSA-87 half of the relayer's signature is checked by the chain.
 * (sourceVm must name a non-EVM VM; "cosmwasm" is what the chain accepts.)
 */
export async function sendNative(acc: UnifiedAccount, address: Hex, abi: any[], functionName: string, args: unknown[]): Promise<Sent> {
  const reason = await simulate(acc.evm as Hex, address, abi, functionName, args);
  if (reason !== "ok") throw new Error(`${functionName} would revert: ${reason}`);
  const m = msg.crossvm.crossVmCall({
    sender: acc.cosmos,
    sourceVm: "cosmwasm",
    targetVm: "evm",
    targetContract: address,
    payload: hexToBytes(encodeFunctionData({ abi, functionName, args })),
    funds: [],
    async: false,
  });
  const r = await nativeTx(acc, [m], { gas: "4000000", fee: "400000" });
  if (r.code !== 0) throw new Error(`native relay failed (code ${r.code}): ${r.rawLog.slice(0, 300)}`);
  return { hash: r.hash, status: "success", gasUsed: r.gasUsed, block: r.height, lane: "native" };
}

export async function readCtl<T = any>(functionName: string, args: unknown[] = []): Promise<T> {
  return pub.readContract({ address: deployment().RatchetController, abi: CTL_ABI, functionName, args }) as Promise<T>;
}
