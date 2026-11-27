// Ratchet status page: reads the controller over the public EVM RPC (CORS is
// open there), no wallet. Data files: data/testnet.json (addresses),
// data/demo.json (the scripted refusals), data/abi.json.
import { createPublicClient, http, formatUnits } from "https://cdn.jsdelivr.net/npm/viem@2.21.54/+esm";

const RPC = "https://evm-testnet.qore.host";
const EXPLORER = "https://explore.qore.network";
const KEY_STATUS = "0x0000000000000000000000000000000000000a02";
const BLOCK_SECONDS = 1.5;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const txUrl = (h) => `${EXPLORER}/tx/${h.replace(/^0x/, "").toUpperCase()}`;
const addrUrl = (a) => `${EXPLORER}/address/${a}`;

const LABELS = { ltv_bps: "Loan-to-value", borrow_cap: "Borrow cap", fee_floor_bps: "Fee floor", paused: "New borrows" };
function fmt(name, v) {
  v = BigInt(v);
  if (name === "ltv_bps" || name === "fee_floor_bps") return `${(Number(v) / 100).toFixed(2)}%`;
  if (name === "borrow_cap") return Number(formatUnits(v, 18)).toLocaleString("en-US");
  if (name === "paused") return v === 1n ? "paused" : "open";
  return v.toString();
}
const STATUS = ["none", "waiting", "ready", "lapsed", "superseded", "stale", "executed", "vetoed"];
const OPS = ["loosen", "set steward", "set guardian"];

async function load() {
  const [dep, demo, abi] = await Promise.all(
    ["data/testnet.json", "data/demo.json", "data/abi.json"].map((f) => fetch(f).then((r) => (r.ok ? r.json() : null))),
  );
  const client = createPublicClient({ transport: http(RPC) });
  const ctl = { address: dep.RatchetController, abi: abi.controller };
  const read = (functionName, args = []) => client.readContract({ ...ctl, functionName, args });

  $("addr-line").innerHTML =
    `controller <a href="${addrUrl(dep.RatchetController)}">${dep.RatchetController}</a><br>` +
    `pool <a href="${addrUrl(dep.MockPool)}">${dep.MockPool}</a>`;

  const [block, dials, steward, guardian, nonce, delay, epochBlocks, qlen, hlen] = await Promise.all([
    client.getBlockNumber(),
    read("dials"),
    read("steward"),
    read("guardian"),
    read("nonce"),
    read("delayBlocks"),
    read("epochBlocks"),
    read("queueLength"),
    read("historyLength"),
  ]);
  $("live-dot").classList.add("on");
  $("net-line").textContent = `qorechain-diana  block ${block.toLocaleString("en-US")}`;
  const names = dials.map((d) => d.name);

  renderDials(dials, block, epochBlocks);

  $("steward-addr").innerHTML = `<a href="${addrUrl(steward)}">${steward}</a>`;
  $("guardian-addr").innerHTML = `<a href="${addrUrl(guardian)}">${guardian}</a>`;
  $("delay").textContent = `${delay} blocks (~${Math.round(Number(delay) * BLOCK_SECONDS)} s)`;
  $("nonce").textContent = nonce.toString();
  try {
    const [registered, alg, pub] = await client.readContract({ address: KEY_STATUS, abi: abi.keyStatus, functionName: "pqcKeyStatus", args: [guardian] });
    $("guardian-key").innerHTML = registered
      ? `Registered key (live <code>pqcKeyStatus</code>): ${alg === 1 ? "ML-DSA-87" : `algorithm ${alg}`}, ${(pub.length - 2) / 2} bytes`
      : "No registered key: approvals would be refused";
  } catch {
    $("guardian-key").textContent = "Registered key: precompile not reachable right now";
  }

  // Waiting room
  const pend = await Promise.all(Array.from({ length: Number(qlen) }, (_, i) => read("pendingAt", [BigInt(i)])));
  let lastQueued = null;
  $("queue").innerHTML = pend.length
    ? pend
        .map(([p, s], i) => {
          const a = p.approval;
          lastQueued = a;
          const st = STATUS[s];
          const cls = st === "executed" ? "ok" : st === "waiting" || st === "ready" ? "wait" : st === "vetoed" ? "bad" : "dim";
          const what = a.op === 0 ? `${LABELS[names[a.param]]}: ${fmt(names[a.param], a.from)} to ${fmt(names[a.param], a.to)}` : `${OPS[a.op]}: ${a.account}`;
          const left = Number(p.eta) - Number(block);
          const when = st === "waiting" ? `ready in ${left} blocks (~${Math.round(left * BLOCK_SECONDS)} s)` : st === "ready" ? "ready now; anyone may execute (the epoch budget still applies)" : `eta block ${p.eta}`;
          return `<div class="row"><span class="tag ${cls}">#${i} ${st}</span><div><div class="what">${esc(what)}</div><div class="why">nonce ${a.nonce}, ${when}</div></div><span></span></div>`;
        })
        .reverse()
        .join("")
    : `<p class="empty">Nothing waiting.</p>`;

  // Refusals from the demo record
  const refused = (demo?.steps ?? []).filter((s) => s.reason || s.error);
  $("refused").innerHTML = refused.length
    ? refused
        .map((s) => {
          const why = s.reason ?? s.error.replace(/^failed to broadcast transaction: /, "").replace(/: EVM authorisation window exhausted.*$/, "");
          const link = s.nativeHash ? `<a class="link" href="${txUrl(s.nativeHash)}" title="EVM tx ${s.hash}">tx ${short(s.nativeHash)}</a>` : `<span class="link">${s.status === "eth_call" ? "eth_call" : "not mined"}</span>`;
          return `<div class="row"><span class="tag bad">refused</span><div><div class="what">${esc(s.title)}</div><div class="why">${esc(why)}</div></div>${link}</div>`;
        })
        .join("")
    : `<p class="empty">No demo record yet.</p>`;

  // History, newest first
  // historyRange returns at most 200 lines per call: page through.
  const hist = [];
  for (let start = 0n; start < hlen; start += 200n) hist.push(...(await read("historyRange", [start, 200n])));
  $("history").innerHTML = hist
    .map((e) => `<li><span class="blk">#${e.blockNumber}</span><span>${esc(sentence(e, names))}<br><span class="who">by ${short(e.actor)}</span></span></li>`)
    .reverse()
    .join("") || `<li class="empty">No history yet.</li>`;

  // The approval text behind the latest queued item, rebuilt by the contract itself
  if (lastQueued) $("approval").textContent = await read("approvalText", [lastQueued]);

  $("updated").textContent = `read at block ${block} on ${new Date().toUTCString()}`;
}

function sentence(e, names) {
  const n = names[e.param];
  const change = `${LABELS[n]} ${fmt(n, e.from)} to ${fmt(n, e.to)}`;
  const role = (v) => `0x${BigInt(v).toString(16).padStart(40, "0")}`;
  switch (e.kind) {
    case 0:
      return `Steward tightened ${change}`;
    case 1:
      return e.op === 0 ? `Guardian approval #${e.ref} queued: ${change}` : `Guardian approval #${e.ref} queued: ${OPS[e.op]} ${short(role(e.to))}`;
    case 2:
      return e.op === 0 ? `Executed #${e.ref}: ${change}` : `Executed #${e.ref}: ${OPS[e.op]} ${short(role(e.from))} to ${short(role(e.to))}`;
    case 3:
      return `Steward vetoed #${e.ref}`;
    default:
      return "unknown";
  }
}

/** A gauge: tightest at the left end, the hard bound at the right. */
function renderDials(dials, block, epochBlocks) {
  const cx = 120, cy = 112, r = 88, a0 = 200, a1 = 340; // degrees, sweep across the top
  const pt = (t, rr = r) => {
    const a = ((a0 + (a1 - a0) * t) * Math.PI) / 180;
    return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)];
  };
  const arc = (t0, t1, cls) => {
    if (t1 <= t0) return "";
    const [x0, y0] = pt(t0), [x1, y1] = pt(t1);
    const large = (a1 - a0) * (t1 - t0) > 180 ? 1 : 0;
    return `<path class="${cls}" d="M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}"/>`;
  };
  const left = Number(epochBlocks) - (Number(block) % Number(epochBlocks));
  $("dials").innerHTML = dials
    .map((d) => {
      const span = Number(d.loosest - d.tightest);
      const t = (v) => Math.min(1, Math.max(0, Number(BigInt(v) - d.tightest) / span));
      const room = d.maxStep - d.usedThisEpoch;
      const tv = t(d.value);
      const towardLoose = d.saferUp ? d.value - room : d.value + room;
      const tr = t(towardLoose);
      const tSpent = t(d.saferUp ? d.value + d.usedThisEpoch : d.value - d.usedThisEpoch);
      if (d.name === "paused") {
        const on = d.value === 1n;
        return `<div class="dial"><div class="name">${d.name}</div><div class="label">${LABELS[d.name]}</div>
          <div class="lamp ${on ? "on" : ""}"><div class="bulb"></div><div class="value">${on ? "PAUSED" : "OPEN"}</div></div>
          <div class="meta"><span>steward: pause at once</span><span>unpause: guardian</span></div>
          <div class="budget">Unpause budget this epoch: <b>${room}</b> of ${d.maxStep}</div></div>`;
      }
      const teeth = [];
      const stepT = Number(d.maxStep) / Math.abs(span);
      if (stepT > 0.02) for (let k = stepT; k < 1; k += stepT) {
        const [x0, y0] = pt(k, r - 7), [x1, y1] = pt(k, r + 7);
        teeth.push(`<line class="tooth" x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}"/>`);
      }
      const [nx, ny] = pt(tv, r - 18);
      const [sx, sy] = pt(0, r + 20), [ex, ey] = pt(1, r + 20);
      return `<div class="dial"><div class="name">${d.name}</div><div class="label">${LABELS[d.name]}</div>
        <svg viewBox="0 0 240 132" role="img" aria-label="${LABELS[d.name]} ${fmt(d.name, d.value)}">
          ${arc(0, 1, "track")}${arc(Math.min(tSpent, tv), Math.max(tSpent, tv), "spent")}${arc(tv, Math.max(tv, tr), "room")}${teeth.join("")}
          <line class="needle" x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}"/><circle class="hub" cx="${cx}" cy="${cy}" r="6"/>
          <text class="end-safe" x="${sx.toFixed(0)}" y="${(sy + 4).toFixed(0)}" text-anchor="middle">SAFE</text>
          <text class="end-bad" x="${ex.toFixed(0)}" y="${(ey + 4).toFixed(0)}" text-anchor="middle">BOUND</text>
        </svg>
        <div class="value">${fmt(d.name, d.value)}</div>
        <div class="meta"><span>tightest ${fmt(d.name, d.tightest)}</span><span>bound ${fmt(d.name, d.loosest)}</span></div>
        <div class="budget">Guardian may loosen <b>${fmt(d.name, room).replace("%", " pts")}</b> more this epoch (of ${fmt(d.name, d.maxStep).replace("%", " pts")}; resets in ~${Math.round((left * BLOCK_SECONDS) / 3600)} h)</div></div>`;
    })
    .join("");
}

load().catch((e) => {
  console.error(e);
  $("addr-line").textContent = `Could not read the chain right now: ${e.message ?? e}`;
});
