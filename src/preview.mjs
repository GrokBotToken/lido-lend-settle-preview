// Glue between a state snapshot (from RPC or a fixture file) and the pure math.

import { accrueInterest, previewSettle, toAssetsDown, toBigInt } from "./math.mjs";

const ZERO_ADDR = "0x" + "0".repeat(40);

function big(obj, key, name = key) {
  if (obj[key] === undefined || obj[key] === null) throw new Error(`missing ${name}`);
  return toBigInt(obj[key], name);
}

/** Normalize a fixture JSON object into the same shape readMarketState returns. */
export function normalizeFixture(f) {
  const m = f.market ?? {};
  const stored = {
    totalSupplyAssets: big(m, "totalSupplyAssets"),
    totalSupplyShares: big(m, "totalSupplyShares"),
    totalBorrowAssets: big(m, "totalBorrowAssets"),
    totalBorrowShares: big(m, "totalBorrowShares"),
    lastUpdate: m.lastUpdate === undefined ? 0n : toBigInt(m.lastUpdate, "lastUpdate"),
    fee: m.fee === undefined ? 0n : toBigInt(m.fee, "fee"),
  };
  const params = {
    loanToken: f.params?.loanToken ?? ZERO_ADDR,
    collateralToken: f.params?.collateralToken ?? ZERO_ADDR,
    oracle: f.params?.oracle ?? ZERO_ADDR,
    irm: f.params?.irm ?? ZERO_ADDR,
    lltv: f.params?.lltv === undefined ? null : toBigInt(f.params.lltv, "lltv"),
  };
  const c = f.controller ?? null;
  const controller = c
    ? {
        address: c.address ?? "0x" + "1".padStart(40, "0"),
        paused: c.paused ?? null,
        hasBadDebt: c.hasBadDebt ?? null,
        queueRoot: c.queueRoot ?? null,
        borrowerSettlementLtv: c.borrowerSettlementLtv === undefined ? null : toBigInt(c.borrowerSettlementLtv),
        quote: c.quote
          ? {
              personal: {
                supplyShares: toBigInt(c.quote.personal?.supplyShares ?? 0),
                borrowShares: toBigInt(c.quote.personal?.borrowShares ?? 0),
                remainingBorrowShares: toBigInt(c.quote.personal?.remainingBorrowShares ?? 0),
              },
              queueRoot: {
                supplyShares: toBigInt(c.quote.queueRoot?.supplyShares ?? 0),
                borrowShares: toBigInt(c.quote.queueRoot?.borrowShares ?? 0),
                remainingBorrowShares: toBigInt(c.quote.queueRoot?.remainingBorrowShares ?? 0),
              },
            }
          : null,
      }
    : { address: ZERO_ADDR };
  return {
    source: "fixture",
    fixtureName: f.name ?? null,
    chainId: f.chainId ?? null,
    core: f.core ?? null,
    marketId: f.marketId ?? null,
    block: {
      number: f.block?.number ?? f.blockNumber ?? null,
      timestamp: f.block?.timestamp !== undefined ? toBigInt(f.block.timestamp) : null,
      hash: f.block?.hash ?? null,
    },
    marketCreated: f.marketCreated ?? stored.lastUpdate !== 0n,
    settlementEnabled: f.settlementEnabled ?? true,
    storedMarket: stored,
    params,
    controller,
    oraclePrice: big(f, "oraclePrice"),
    borrowRate: f.borrowRate === undefined || f.borrowRate === null ? null : toBigInt(f.borrowRate, "borrowRate"),
    lender: {
      address: f.lender?.address ?? null,
      supplyShares: big(f.lender ?? {}, "supplyShares", "lender.supplyShares"),
    },
    borrower: {
      address: f.borrower?.address ?? null,
      borrowShares: big(f.borrower ?? {}, "borrowShares", "borrower.borrowShares"),
      collateral: big(f.borrower ?? {}, "collateral", "borrower.collateral"),
    },
    tokens: f.tokens ?? { loan: null, collateral: null },
    alreadyAccrued: f.alreadyAccrued ?? false,
  };
}

/** Accrue interest to the pinned block (unless the snapshot is already post-accrual) and run the preview. */
export function runPreview(snapshot, borrowShares) {
  const stored = snapshot.storedMarket;
  let accrual;
  if (snapshot.alreadyAccrued || snapshot.block.timestamp === null) {
    accrual = { market: { ...stored }, elapsed: 0n, interest: 0n, feeShares: 0n, borrowRate: null, accrued: false };
  } else {
    accrual = accrueInterest({
      market: stored,
      blockTimestamp: snapshot.block.timestamp,
      irm: snapshot.params.irm,
      borrowRate: snapshot.borrowRate,
    });
  }
  const market = accrual.market;
  const ctl = { ...snapshot.controller };
  if (ctl.address && ctl.address !== ZERO_ADDR) {
    ctl.lenderSupplyAssetsDown = toAssetsDown(snapshot.lender.supplyShares, market.totalSupplyAssets, market.totalSupplyShares);
  }
  const state = {
    marketCreated: snapshot.marketCreated,
    settlementEnabled: snapshot.settlementEnabled,
    market,
    oraclePrice: snapshot.oraclePrice,
    lltv: snapshot.params.lltv,
    lender: snapshot.lender.address,
    borrower: snapshot.borrower.address,
    lenderSupplyShares: snapshot.lender.supplyShares,
    borrowerBorrowShares: snapshot.borrower.borrowShares,
    borrowerCollateral: snapshot.borrower.collateral,
    controller: ctl,
  };
  const preview = previewSettle(state, borrowShares);
  if (snapshot.oraclePrice === null) {
    preview.warnings.push({ code: "oracle-read-failed", message: `Oracle price could not be read: ${snapshot.oracleError ?? "unknown"}` });
  }
  return { snapshot, accrual, state, preview };
}

/** JSON.stringify helper: bigints become decimal strings. */
export function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}
