/**
 * The guardian approval, built exactly as RatchetController.approvalText /
 * signedBytes build it, so an offline signer never needs the network.
 * The tests check this mirror against the contract byte for byte.
 */
export const OP = { Loosen: 0, SetSteward: 1, SetGuardian: 2 } as const;
export const PARAM_NAMES = ["ltv_bps", "borrow_cap", "fee_floor_bps", "paused"] as const;
export const WALLET_PREFIX = "qorechain-msg-v1|";

export interface Approval {
  op: number;
  param: number;
  from: bigint;
  to: bigint;
  account: `0x${string}`;
  nonce: bigint;
  validUntil: bigint;
}

export interface ApprovalContext {
  controller: string;
  evmChainId: bigint | number;
  cosmosChainId: string;
  paramNames?: readonly string[];
}

export const ZERO = "0x0000000000000000000000000000000000000000" as const;

export function approvalText(a: Approval, ctx: ApprovalContext): string {
  const names = ctx.paramNames ?? PARAM_NAMES;
  const lines = ["Ratchet approval"];
  if (a.op === OP.Loosen) {
    const name = names[a.param];
    if (name === undefined) throw new Error(`unknown parameter ${a.param}`);
    lines.push("op: loosen", `parameter: ${name}`, `from: ${a.from}`, `to: ${a.to}`);
  } else {
    lines.push(a.op === OP.SetSteward ? "op: set steward" : "op: set guardian", `account: ${a.account.toLowerCase()}`);
  }
  lines.push(
    `controller: ${ctx.controller.toLowerCase()}`,
    `evm chain: ${BigInt(ctx.evmChainId)}`,
    `nonce: ${a.nonce}`,
    `valid until block: ${a.validUntil}`,
  );
  return lines.join("\n");
}

/** What ML-DSA-87 signs: the QoreX signArbitrary envelope around the text. */
export function signedBytes(a: Approval, ctx: ApprovalContext): Uint8Array {
  return new TextEncoder().encode(`${WALLET_PREFIX}${ctx.cosmosChainId}|${approvalText(a, ctx)}`);
}

export function loosen(param: number, from: bigint, to: bigint, nonce: bigint, validUntil: bigint): Approval {
  return { op: OP.Loosen, param, from, to, account: ZERO, nonce, validUntil };
}

export function setRole(op: 1 | 2, account: `0x${string}`, nonce: bigint, validUntil: bigint): Approval {
  return { op, param: 0, from: 0n, to: 0n, account, nonce, validUntil };
}
