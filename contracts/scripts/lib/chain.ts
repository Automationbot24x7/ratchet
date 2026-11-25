/**
 * Shared helpers for the testnet scripts: accounts from .env, hybrid native
 * transactions, EVM windows, viem clients, the deployment record.
 *
 * .env (git-ignored) holds three testnet-only mnemonics:
 *   DEPLOYER_MNEMONIC  pays for deploys and relays approvals
 *   STEWARD_MNEMONIC   the hot key (EVM txs through a window scoped to the controller)
 *   GUARDIAN_MNEMONIC  the cold key (only its ML-DSA-87 half is used, offline)
 */
import fs from "node:fs";
import path from "node:path";
import { StargateClient } from "@cosmjs/stargate";
import { EthNativeSigner, deriveUnifiedAccount, getNetwork, openEvmWindowMsg, type UnifiedAccount } from "@qorechain/sdk";
import { evmWindowCost, evmWindowStatus, qorechainTestnet } from "@qorechain/evm";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

try {
  process.loadEnvFile();
} catch {
  // no .env: rely on the environment
}

export const net = getNetwork("testnet");
export const EVM_RPC = "https://evm-testnet.qore.host";
export const COSMOS_CHAIN_ID = net.chainId; // "qorechain-diana"
export const EVM_CHAIN_ID = 9800;
export const pub = createPublicClient({ chain: qorechainTestnet, transport: http(EVM_RPC) });

/** Fee cap used for every EVM tx (base fee is about 100 gwei); windows are sized with it. */
export const FEES = { maxFeePerGas: 250_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n } as const;

export type Role = "deployer" | "steward" | "guardian";

export async function role(r: Role): Promise<UnifiedAccount> {
  const m = process.env[`${r.toUpperCase()}_MNEMONIC`]?.trim();
  if (!m) throw new Error(`${r.toUpperCase()}_MNEMONIC is not set (see .env.example)`);
  return deriveUnifiedAccount(m, 0);
}

export function wallet(acc: UnifiedAccount) {
  const pk = (acc.privateKey.startsWith("0x") ? acc.privateKey : `0x${acc.privateKey}`) as Hex;
  return createWalletClient({ account: privateKeyToAccount(pk), chain: qorechainTestnet, transport: http(EVM_RPC) });
}

export function artifact(name: string): { abi: any[]; bytecode: Hex } {
  return JSON.parse(fs.readFileSync(path.join("artifacts", "contracts", `${name}.sol`, `${name}.json`), "utf8"));
}

/** A native-lane transaction, hybrid-signed (secp256k1 + ML-DSA-87) unless told otherwise. */
export async function nativeTx(
  acc: UnifiedAccount,
  messages: Parameters<EthNativeSigner["sign"]>[0]["messages"],
  opts: { mode?: "hybrid" | "classical"; gas?: string; fee?: string } = {},
) {
  const res = await fetch(`${net.endpoints.rest}/cosmos/auth/v1beta1/accounts/${acc.cosmos}`).then((x) => x.json());
  if (!res.account) throw new Error(`${acc.cosmos} does not exist on chain yet: fund it first`);
  const base = res.account.base_account ?? res.account;
  const signer = new EthNativeSigner(acc, { signMode: opts.mode ?? "hybrid", rest: net.endpoints.rest });
  const client = await StargateClient.connect(net.endpoints.rpc);
  try {
    const out: any = await signer.signAndBroadcast(client, {
      chainId: net.chainId,
      accountNumber: BigInt(base.account_number),
      sequence: BigInt(base.sequence),
      fee: { amount: [{ denom: "uqor", amount: opts.fee ?? "100000" }], gas: opts.gas ?? "800000" },
      messages,
    });
    return {
      hash: out.transactionHash as string,
      code: Number(out.code ?? 0),
      rawLog: String(out.rawLog ?? ""),
      gasUsed: String(out.gasUsed ?? ""),
      height: Number(out.height ?? 0),
    };
  } finally {
    client.disconnect();
  }
}

/** Open an EVM window: `allowedTargets` scopes it (no contract creation then). */
export async function openWindow(
  acc: UnifiedAccount,
  o: { blocks: bigint; maxTxs: bigint; gasPerTx: bigint; allowedTargets?: string[] },
) {
  const perTx = evmWindowCost({ gas: o.gasPerTx, maxFeePerGas: FEES.maxFeePerGas });
  const m = openEvmWindowMsg({
    sender: acc.cosmos,
    blocks: o.blocks,
    maxTxs: o.maxTxs,
    maxValue: perTx * o.maxTxs,
    ...(o.allowedTargets ? { allowedTargets: o.allowedTargets } : {}),
  });
  const r = await nativeTx(acc, [m]);
  if (r.code !== 0) throw new Error(`window open failed: ${r.rawLog}`);
  await settle();
  return r;
}

export function windowStatus(acc: UnifiedAccount) {
  return evmWindowStatus({ rest: net.endpoints.rest, address: acc.cosmos });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Give the node a moment so the next nonce read sees the last tx. */
export async function settle() {
  await sleep(6000);
}

export async function waitForBlock(target: bigint) {
  for (;;) {
    const n = await pub.getBlockNumber();
    if (n >= target) return n;
    process.stdout.write(`\r  waiting: block ${n} of ${target}   `);
    await sleep(3000);
  }
}

export const DEPLOYMENT = path.join("deployments", "testnet.json");

export function deployment(): { MockPool: Hex; RatchetController: Hex; [k: string]: any } {
  if (!fs.existsSync(DEPLOYMENT)) throw new Error("not deployed yet: run `npm run deploy`");
  return JSON.parse(fs.readFileSync(DEPLOYMENT, "utf8"));
}

export function balanceUqor(address: string): Promise<bigint> {
  return fetch(`${net.endpoints.rest}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=uqor`)
    .then((x) => x.json())
    .then((j: any) => BigInt(j.balance?.amount ?? "0"));
}
