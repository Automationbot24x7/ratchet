/** Copy what the static page needs into ../web/data (addresses, demo record, ABIs). */
import fs from "node:fs";

const controller = JSON.parse(fs.readFileSync("artifacts/contracts/RatchetController.sol/RatchetController.json", "utf8")).abi.filter(
  (x: any) => x.type === "function" && x.stateMutability === "view",
);
const keyStatus = [
  {
    type: "function",
    name: "pqcKeyStatus",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      { name: "registered", type: "bool" },
      { name: "algorithmId", type: "uint8" },
      { name: "pubkey", type: "bytes" },
    ],
  },
];
fs.mkdirSync("../web/data", { recursive: true });
fs.writeFileSync("../web/data/abi.json", JSON.stringify({ controller, keyStatus }) + "\n");
// The explorer indexes native transaction hashes. For each EVM tx, look up the
// native hash of the transaction that carried it (Tendermint tx_search).
async function nativeHash(evmHash: string): Promise<string | undefined> {
  const q = encodeURIComponent(`"ethereum_tx.ethereumTxHash='${evmHash}'"`);
  const r: any = await fetch(`https://rpc-testnet.qore.host/tx_search?query=${q}`).then((x) => x.json());
  return r.result?.txs?.[0]?.hash;
}
const demo = JSON.parse(fs.readFileSync("deployments/demo.json", "utf8"));
for (const s of demo.steps) {
  if (s.hash?.startsWith("0x") && !s.nativeHash) s.nativeHash = await nativeHash(s.hash);
  else if (s.hash && !s.hash.startsWith("0x")) s.nativeHash = s.hash;
}
fs.writeFileSync("deployments/demo.json", JSON.stringify(demo, null, 2) + "\n");
for (const f of ["testnet.json", "demo.json"]) fs.copyFileSync(`deployments/${f}`, `../web/data/${f}`);
console.log("web/data updated");
