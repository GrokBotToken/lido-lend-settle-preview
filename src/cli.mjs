#!/usr/bin/env node
// settle-preview: read-only preview of a Lido Lend settlement.
//
//   settle-preview --market <id|weth-wsteth> --lender <addr> --borrower <addr> --borrow-shares <uint>
//                  [--rpc <url>] [--block <num>] [--core <addr>] [--json]
//   settle-preview --fixture <file.json> [--borrow-shares <uint>] [--json]
//
// Never signs or sends a transaction. Uses eth_call / eth_getBlockByNumber only.

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { formatUnits, formatWadPercent, toBigInt } from "./math.mjs";
import { DEFAULT_RPC, MAINNET, RpcClient, readMarketState } from "./rpc.mjs";
import { jsonSafe, normalizeFixture, runPreview } from "./preview.mjs";

export const USAGE = `Usage:
  settle-preview --market <id|weth-wsteth> --lender <addr> --borrower <addr> --borrow-shares <uint> [options]
  settle-preview --fixture <file.json> [--borrow-shares <uint>] [--json]

Options:
  --market <id>         Market id (bytes32) or alias: ${Object.keys(MAINNET.markets).join(", ")}
  --lender <addr>       Supply owner whose shares would be burned (settle onBehalf)
  --borrower <addr>     Borrower whose debt would be cancelled
  --borrow-shares <n>   Exact borrow-share cut B (decimal or 0x hex)
  --rpc <url>           JSON-RPC endpoint (default ${DEFAULT_RPC})
  --block <num>         Pin reads to this block (default: latest)
  --core <addr>         LidoLend core (default mainnet ${MAINNET.core})
  --fixture <file>      Offline mode: read the market snapshot from a JSON file, no RPC
  --json                Print JSON instead of text
  -h, --help            Show this help
`;

export function parseArgs(argv) {
  const opts = { json: false };
  const takesValue = new Set(["market", "lender", "borrower", "borrow-shares", "rpc", "block", "core", "fixture"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "--json") { opts.json = true; continue; }
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf("=");
    const key = (eq === -1 ? a.slice(2) : a.slice(2, eq));
    if (!takesValue.has(key)) throw new Error(`unknown option: --${key}`);
    const val = eq === -1 ? argv[++i] : a.slice(eq + 1);
    if (val === undefined) throw new Error(`--${key} needs a value`);
    opts[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
  }
  return opts;
}

function resolveMarket(m) {
  if (!m) throw new Error("--market is required");
  const alias = MAINNET.markets[m.toLowerCase()];
  if (alias) return alias.id;
  if (!/^0x[0-9a-fA-F]{64}$/.test(m)) throw new Error(`--market must be a bytes32 id or a known alias, got ${m}`);
  return m.toLowerCase();
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    stderr.write(`Error: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) { stdout.write(USAGE); return 0; }

  try {
    let snapshot;
    let borrowShares = opts.borrowShares;
    if (opts.fixture) {
      const f = JSON.parse(await readFile(opts.fixture, "utf8"));
      snapshot = normalizeFixture(f);
      if (borrowShares === undefined && f.borrowShares !== undefined) borrowShares = f.borrowShares;
      if (opts.lender) snapshot.lender.address = opts.lender;
      if (opts.borrower) snapshot.borrower.address = opts.borrower;
    } else {
      const marketId = resolveMarket(opts.market);
      if (!opts.lender || !opts.borrower) throw new Error("--lender and --borrower are required");
      if (opts.block !== undefined && !/^[0-9]+$/.test(opts.block)) throw new Error("--block must be a decimal block number");
      const rpc = new RpcClient(opts.rpc ?? DEFAULT_RPC);
      snapshot = await readMarketState(rpc, {
        core: opts.core ?? MAINNET.core,
        marketId,
        lender: opts.lender,
        borrower: opts.borrower,
        block: opts.block,
      });
    }
    if (borrowShares === undefined) throw new Error("--borrow-shares is required");
    const B = toBigInt(borrowShares, "borrow-shares");
    const result = runPreview(snapshot, B);
    stdout.write(opts.json ? JSON.stringify(toJson(result), null, 2) + "\n" : renderText(result));
    return 0;
  } catch (e) {
    stderr.write(`Error: ${e.message}\n`);
    return 1;
  }
}

export function toJson(result) {
  const { snapshot: s, accrual, preview: p } = result;
  return jsonSafe({
    tool: "lido-lend-settle-preview",
    source: s.source,
    fixtureName: s.fixtureName ?? undefined,
    chainId: s.chainId,
    core: s.core,
    marketId: s.marketId,
    block: s.block,
    rpcUrl: s.rpcUrl,
    marketCreated: s.marketCreated,
    settlementEnabled: s.settlementEnabled,
    params: s.params,
    tokens: s.tokens,
    oraclePrice: s.oraclePrice,
    storedMarket: s.storedMarket,
    accrual: {
      elapsedSeconds: accrual.elapsed,
      borrowRatePerSecondWad: accrual.borrowRate,
      interest: accrual.interest,
      feeSharesMinted: accrual.feeShares,
    },
    postAccrualMarket: accrual.market,
    lender: s.lender,
    borrower: s.borrower,
    preview: p,
    disclaimer: "Preview only. Not a guarantee the transaction will succeed: authorization, receiver, token transfer rules, and same-block state changes are not checked.",
  });
}

export function renderText(result) {
  const { snapshot: s, accrual, preview: p } = result;
  const ld = s.tokens?.loan?.decimals ?? 18;
  const cd = s.tokens?.collateral?.decimals ?? 18;
  const ls = s.tokens?.loan?.symbol ?? "loan";
  const cs = s.tokens?.collateral?.symbol ?? "collateral";
  const a = p.amounts;
  const L = [];
  const row = (k, v) => L.push(`  ${k.padEnd(26)} ${v}`);
  L.push("Lido Lend settle preview (read-only)");
  row("source", s.source === "fixture" ? `fixture${s.fixtureName ? " " + s.fixtureName : ""}` : `${s.rpcUrl} (chain ${s.chainId})`);
  row("block", `${s.block.number ?? "n/a"}${s.block.timestamp !== null ? "  timestamp " + s.block.timestamp : ""}`);
  row("market", s.marketId ?? "n/a");
  row("lender", `${s.lender.address ?? "n/a"}  supplyShares ${s.lender.supplyShares}`);
  row("borrower", `${s.borrower.address ?? "n/a"}  borrowShares ${s.borrower.borrowShares}  collateral ${s.borrower.collateral}`);
  row("borrowShares (B)", p.inputs.borrowShares.toString());
  row("settlement enabled", String(s.settlementEnabled));
  const c = p.controller;
  row("controller", c.bound ? `${c.address}  paused ${c.paused ?? "unknown"}  rootBadDebt ${c.hasBadDebt ?? "unknown"}` : "none");
  row("oracle price", s.oraclePrice === null ? "unavailable" : s.oraclePrice.toString());
  row("interest accrued", `${accrual.interest} over ${accrual.elapsed}s, fee shares ${accrual.feeShares}`);
  L.push("");
  L.push("Amounts");
  row("borrowSharesCanceled", a.borrowSharesCanceled.toString());
  row("borrowAssetsCanceled", `${a.borrowAssetsCanceled}  (${formatUnits(a.borrowAssetsCanceled, ld)} ${ls}, rounded up)`);
  row("borrowAssetsDown", `${a.borrowAssetsDown}  (${formatUnits(a.borrowAssetsDown, ld)} ${ls}, rounded down)`);
  row("supplySharesBurned", a.supplySharesBurned.toString());
  row("seizedAssets", a.seizedAssets === null ? "n/a" : `${a.seizedAssets}  (${formatUnits(a.seizedAssets, cd)} ${cs}, rounded down)`);
  if (p.borrowerAfter.borrowShares !== null) {
    row("borrower after", `borrowShares ${p.borrowerAfter.borrowShares}  collateral ${p.borrowerAfter.collateral}`);
  }
  if (p.ltv) {
    L.push("");
    L.push("Borrower LTV");
    row("before", `${formatWadPercent(p.ltv.beforeWad)}  (${p.ltv.beforeBucket})`);
    row("after", `${formatWadPercent(p.ltv.afterWad)}  (${p.ltv.afterBucket})`);
    row("change", `${p.ltv.change}${p.ltv.partialCut ? "" : "  (not a partial cut)"}`);
    if (p.ltv.healthyBefore !== undefined) row("healthy vs LLTV", `before ${p.ltv.healthyBefore}, after ${p.ltv.healthyAfter}`);
  }
  if (c.bound && c.policyVerdict) {
    L.push("");
    L.push("Controller policy");
    row("queue root", `${c.queueRoot ?? "unknown"}  borrower is root: ${c.borrowerIsQueueRoot ?? "unknown"}`);
    row("personal allowance", `${c.personalAllowanceBorrowShares} borrow shares (target LTV ${c.personalTargetLtv ?? "n/a"})`);
    row("root allowance", `${c.rootAllowanceBorrowShares} borrow shares`);
    if (c.lenderSettleableSupplyAssets !== undefined) row("lender settleable", `${c.lenderSettleableSupplyAssets} (free liquidity ${c.marketFreeLiquidity})`);
    row("verdict", c.policyVerdict);
  }
  L.push("");
  L.push(p.wouldRevert ? "Result: WOULD REVERT" : "Result: core and checked controller rules pass");
  for (const r of p.reverts) L.push(`  - [${r.source}] ${r.reason}${r.detail ? ": " + r.detail : ""}`);
  if (p.warnings.length) {
    L.push("Warnings");
    for (const w of p.warnings) L.push(`  - ${w.message}`);
  }
  if (p.notes.length) {
    L.push("Notes");
    for (const n of p.notes) L.push(`  - ${n}`);
  }
  L.push("");
  L.push("Preview only: not a guarantee the transaction will succeed.");
  return L.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
