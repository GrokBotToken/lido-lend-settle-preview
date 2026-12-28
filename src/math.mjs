// Pure BigInt implementation of the Lido Lend `settle` accounting.
//
// Sources (lidofinance/lend @ e378ad72cb345c96861ed251ad24983507c52c98):
//   SPECIFICATION.md#settlement, src/LidoLend.sol settle()/_accrueInterest(),
//   src/libraries/SharesMathLib.sol, src/libraries/MathLib.sol.
// Controller policy: lidofinance/lend-markets docs/specs/lender-settlement.md.
//
// No floating point is used anywhere; every amount is a BigInt in raw units.

export const VIRTUAL_SHARES = 10n ** 6n;
export const VIRTUAL_ASSETS = 1n;
export const WAD = 10n ** 18n;
export const ORACLE_PRICE_SCALE = 10n ** 36n;
export const BPS = 10_000n;
export const UINT256_MAX = (1n << 256n) - 1n;

export function toBigInt(value, name = "value") {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error(`${name}: number is not a safe integer; pass a string`);
    value = String(value);
  }
  if (typeof value !== "string" || !/^\s*(0x[0-9a-fA-F]+|[0-9]+)\s*$/.test(value)) {
    throw new Error(`${name}: expected an unsigned integer (decimal or 0x hex), got ${JSON.stringify(value)}`);
  }
  const v = BigInt(value.trim());
  if (v > UINT256_MAX) throw new Error(`${name}: exceeds uint256`);
  return v;
}

export const mulDivDown = (x, y, d) => (x * y) / d;
export const mulDivUp = (x, y, d) => (x * y + (d - 1n)) / d;
export const wMulDown = (x, y) => (x * y) / WAD;

/** SharesMathLib.toAssetsUp: ceil(shares * (totalAssets + 1) / (totalShares + 1e6)). */
export const toAssetsUp = (shares, totalAssets, totalShares) =>
  mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);

/** SharesMathLib.toAssetsDown: floor(shares * (totalAssets + 1) / (totalShares + 1e6)). */
export const toAssetsDown = (shares, totalAssets, totalShares) =>
  mulDivDown(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);

/** SharesMathLib.toSharesUp: ceil(assets * (totalShares + 1e6) / (totalAssets + 1)). */
export const toSharesUp = (assets, totalAssets, totalShares) =>
  mulDivUp(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS);

/** SharesMathLib.toSharesDown: floor(assets * (totalShares + 1e6) / (totalAssets + 1)). */
export const toSharesDown = (assets, totalAssets, totalShares) =>
  mulDivDown(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS);

/** MathLib.wTaylorCompounded: first three terms of e^(x*n) - 1, WAD scaled. */
export function wTaylorCompounded(x, n) {
  const first = x * n;
  const second = mulDivDown(first, first, 2n * WAD);
  const third = mulDivDown(second, first, 3n * WAD);
  return first + second + third;
}

/**
 * Reproduces LidoLend._accrueInterest for a pinned block.
 * `borrowRate` is the per-second WAD rate the IRM returns for the stored (pre-accrual) market.
 * Returns post-accrual totals. Fee shares are minted to feeRecipient and added to totalSupplyShares.
 */
export function accrueInterest({ market, blockTimestamp, irm, borrowRate }) {
  const m = { ...market };
  const elapsed = blockTimestamp - m.lastUpdate;
  const result = { market: m, elapsed, interest: 0n, feeShares: 0n, borrowRate: null, accrued: false };
  if (elapsed <= 0n) return result;
  if (!irm || /^0x0{40}$/i.test(irm)) return result;
  if (borrowRate === null || borrowRate === undefined) {
    throw new Error("borrowRate is required to accrue interest for a market with an IRM");
  }
  const rate = borrowRate;
  const interest = wMulDown(m.totalBorrowAssets, wTaylorCompounded(rate, elapsed));
  m.totalBorrowAssets += interest;
  m.totalSupplyAssets += interest;
  let feeShares = 0n;
  if (m.fee !== 0n) {
    const feeAmount = wMulDown(interest, m.fee);
    feeShares = toSharesDown(feeAmount, m.totalSupplyAssets - feeAmount, m.totalSupplyShares);
    m.totalSupplyShares += feeShares;
  }
  return { market: m, elapsed, interest, feeShares, borrowRate: rate, accrued: interest !== 0n || feeShares !== 0n };
}

/** The four settle outputs for borrow-share cut B, from post-accrual totals and the oracle price. */
export function settleAmounts({ borrowShares, market, oraclePrice }) {
  const B = borrowShares;
  const borrowAssetsCanceled = toAssetsUp(B, market.totalBorrowAssets, market.totalBorrowShares);
  const borrowAssetsDown = toAssetsDown(B, market.totalBorrowAssets, market.totalBorrowShares);
  const supplySharesBurned = toSharesUp(borrowAssetsCanceled, market.totalSupplyAssets, market.totalSupplyShares);
  const seizedAssets =
    oraclePrice === 0n ? null : mulDivDown(borrowAssetsDown, ORACLE_PRICE_SCALE, oraclePrice);
  return { borrowSharesCanceled: B, borrowAssetsCanceled, borrowAssetsDown, supplySharesBurned, seizedAssets };
}

function ltvWad(debtUp, collateralValueDown) {
  if (collateralValueDown === 0n) return debtUp === 0n ? 0n : null; // null = undefined (debt with no collateral value)
  return mulDivDown(debtUp, WAD, collateralValueDown);
}

function compareLtv(dBefore, cBefore, dAfter, cAfter) {
  // Cross-multiply to compare exact ratios without rounding. Returns -1 (falls), 0, 1 (rises), or null.
  if (cBefore === 0n || cAfter === 0n) return null;
  const lhs = dAfter * cBefore;
  const rhs = dBefore * cAfter;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

function ltvBucket(debtUp, collateralValueDown) {
  if (collateralValueDown === 0n) return debtUp === 0n ? "no-debt-no-collateral" : "above-100pct";
  if (debtUp < collateralValueDown) return "below-100pct";
  if (debtUp === collateralValueDown) return "equal-100pct";
  return "above-100pct";
}

/**
 * Full preview of `settle(marketParams, borrowShares, lender, borrower, receiver)`.
 *
 * state = {
 *   marketCreated, settlementEnabled,
 *   market: post-accrual { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares },
 *   oraclePrice, lltv,
 *   lenderSupplyShares, borrowerBorrowShares, borrowerCollateral,
 *   controller: optional { paused, hasBadDebt, queueRoot, settlementConfig, borrowerSettlementLtv, quote, lenderSupplyAssetsDown }
 * }
 */
export function previewSettle(state, borrowSharesInput) {
  const B = toBigInt(borrowSharesInput, "borrowShares");
  const m = state.market;
  const price = state.oraclePrice;
  const reverts = [];
  const warnings = [];
  const notes = [];

  const amounts = settleAmounts({ borrowShares: B, market: m, oraclePrice: price });
  const { borrowAssetsCanceled, borrowAssetsDown, supplySharesBurned, seizedAssets } = amounts;

  // --- Core checks, in the order LidoLend.settle() applies them. ---
  if (state.marketCreated === false) reverts.push({ source: "core", reason: "market not created" });
  if (state.settlementEnabled === false) reverts.push({ source: "core", reason: "settlement disabled" });
  if (B === 0n) reverts.push({ source: "core", reason: "settlement slice too small", detail: "borrowShares is zero" });
  // receiver != 0 and sender authorization depend on the transaction, not on state; not previewed.
  if (B > state.borrowerBorrowShares) {
    reverts.push({
      source: "core",
      reason: "settlement exceeds debt",
      detail: `borrowShares ${B} > borrower borrow shares ${state.borrowerBorrowShares}`,
    });
  }
  if (supplySharesBurned > state.lenderSupplyShares) {
    reverts.push({
      source: "core",
      reason: "settlement exceeds supply",
      detail: `supplySharesBurned ${supplySharesBurned} > lender supply shares ${state.lenderSupplyShares}`,
    });
  }
  if (price === 0n) {
    reverts.push({ source: "core", reason: "oracle price is zero", detail: "division by zero while pricing the seizure" });
  } else if (seizedAssets === 0n) {
    reverts.push({
      source: "core",
      reason: "settlement slice too small",
      detail: "seizedAssets rounds to zero collateral units",
    });
  } else if (seizedAssets > state.borrowerCollateral) {
    reverts.push({
      source: "core",
      reason: "settlement exceeds collateral",
      detail: `seizedAssets ${seizedAssets} > borrower collateral ${state.borrowerCollateral}`,
    });
  }

  // --- Post-settlement position (only meaningful if the core checks pass). ---
  const borrowerSharesAfter = B <= state.borrowerBorrowShares ? state.borrowerBorrowShares - B : null;
  const collateralAfter =
    seizedAssets !== null && seizedAssets <= state.borrowerCollateral ? state.borrowerCollateral - seizedAssets : null;

  // Can the borrower's whole remaining debt be closed through settle at all?
  const fullDebt = state.borrowerBorrowShares;
  const fullDebtDown = toAssetsDown(fullDebt, m.totalBorrowAssets, m.totalBorrowShares);
  const fullDebtSeizure = price === 0n ? null : mulDivDown(fullDebtDown, ORACLE_PRICE_SCALE, price);
  const fullCloseZeroPayout = fullDebt > 0n && fullDebtSeizure === 0n;

  if (collateralAfter === 0n && borrowerSharesAfter !== null && borrowerSharesAfter > 0n) {
    const residualDebtUp = toAssetsUp(borrowerSharesAfter, m.totalBorrowAssets - (borrowAssetsCanceled < m.totalBorrowAssets ? borrowAssetsCanceled : m.totalBorrowAssets), m.totalBorrowShares - B);
    warnings.push({
      code: "collateral-exhausted-debt-remaining",
      message:
        `Settlement takes all of the borrower's collateral and leaves ${borrowerSharesAfter} borrow shares ` +
        `(about ${residualDebtUp} loan-asset units) as debt. The core allows this; the debt stays open. ` +
        "See SPECIFICATION.md 'Zero collateral with debt remaining'.",
      remainingBorrowShares: borrowerSharesAfter,
      remainingDebtAssetsUp: residualDebtUp,
    });
  }
  if (fullCloseZeroPayout) {
    warnings.push({
      code: "debt-not-clearable-by-settle",
      message:
        "Settling all of the borrower's remaining borrow shares would seize zero collateral, so the core rejects it, " +
        "and every smaller cut seizes zero too. This debt can only be cleared with repay.",
    });
  }
  if (borrowerSharesAfter === 0n && B > 0n) notes.push("Full close: the borrower's debt shares go to zero.");

  // Rounding notes.
  const rounding = {
    borrowAssetsCanceledMinusDown: borrowAssetsCanceled - borrowAssetsDown,
    supplySharesExactNumerator: borrowAssetsCanceled * (m.totalSupplyShares + VIRTUAL_SHARES),
    supplySharesDenominator: m.totalSupplyAssets + VIRTUAL_ASSETS,
  };
  rounding.supplySharesRoundedUp =
    rounding.supplySharesExactNumerator % rounding.supplySharesDenominator !== 0n;
  delete rounding.supplySharesExactNumerator;
  notes.push(
    `borrowAssetsCanceled rounds up, borrowAssetsDown rounds down; they differ by ${rounding.borrowAssetsCanceledMinusDown} loan-asset unit(s).`,
  );
  notes.push(
    rounding.supplySharesRoundedUp
      ? "supplySharesBurned rounds up (less than one raw supply share extra)."
      : "supplySharesBurned is exact (no rounding).",
  );
  if (borrowAssetsCanceled > m.totalBorrowAssets) {
    notes.push(
      "One-unit overshoot: borrowAssetsCanceled exceeds totalBorrowAssets; totalBorrowAssets would be floored at zero while totalSupplyAssets drops by the full amount.",
    );
  }

  // --- LTV before / after, using post-accrual totals. ---
  const debtBeforeUp = toAssetsUp(state.borrowerBorrowShares, m.totalBorrowAssets, m.totalBorrowShares);
  const collValueBefore = price === 0n ? 0n : mulDivDown(state.borrowerCollateral, price, ORACLE_PRICE_SCALE);
  let ltv = null;
  if (borrowerSharesAfter !== null && collateralAfter !== null) {
    const tbaAfter = m.totalBorrowAssets > borrowAssetsCanceled ? m.totalBorrowAssets - borrowAssetsCanceled : 0n;
    const tbsAfter = m.totalBorrowShares - B >= 0n ? m.totalBorrowShares - B : m.totalBorrowShares;
    const debtAfterUp = borrowerSharesAfter === 0n ? 0n : toAssetsUp(borrowerSharesAfter, tbaAfter, tbsAfter);
    const collValueAfter = mulDivDown(collateralAfter, price, ORACLE_PRICE_SCALE);
    const cmp = compareLtv(debtBeforeUp, collValueBefore, debtAfterUp, collValueAfter);
    const partial = borrowerSharesAfter > 0n && collateralAfter > 0n;
    ltv = {
      debtBeforeAssetsUp: debtBeforeUp,
      collateralValueBefore: collValueBefore,
      beforeWad: ltvWad(debtBeforeUp, collValueBefore),
      beforeBucket: ltvBucket(debtBeforeUp, collValueBefore),
      debtAfterAssetsUp: debtAfterUp,
      collateralValueAfter: collValueAfter,
      afterWad: borrowerSharesAfter === 0n && collateralAfter === 0n ? 0n : ltvWad(debtAfterUp, collValueAfter),
      afterBucket:
        borrowerSharesAfter === 0n
          ? collateralAfter === 0n
            ? "closed"
            : "no-debt"
          : ltvBucket(debtAfterUp, collValueAfter),
      change: cmp === null ? "undefined" : cmp < 0 ? "falls" : cmp > 0 ? "rises" : "unchanged",
      partialCut: partial,
    };
    if (state.lltv !== undefined && state.lltv !== null) {
      const maxBorrowBefore = wMulDown(collValueBefore, state.lltv);
      ltv.healthyBefore = debtBeforeUp <= maxBorrowBefore;
      ltv.healthyAfter = debtAfterUp <= wMulDown(collValueAfter, state.lltv);
    }
  }

  // --- Controller checks (best effort, from controller views). ---
  const controller = controllerChecks(state, { B, borrowAssetsCanceled });
  for (const r of controller.reverts) reverts.push(r);
  for (const w of controller.warnings) warnings.push(w);

  return {
    inputs: { borrowShares: B },
    amounts: {
      seizedAssets,
      borrowAssetsCanceled,
      borrowSharesCanceled: B,
      supplySharesBurned,
      borrowAssetsDown,
    },
    rounding,
    borrowerAfter: { borrowShares: borrowerSharesAfter, collateral: collateralAfter },
    fullClose: { borrowerBorrowShares: fullDebt, seizedIfFullClose: fullDebtSeizure, zeroPayout: fullCloseZeroPayout },
    ltv,
    controller: controller.report,
    wouldRevert: reverts.length > 0,
    reverts,
    warnings,
    notes,
  };
}

function controllerChecks(state, { B, borrowAssetsCanceled }) {
  const c = state.controller;
  const reverts = [];
  const warnings = [];
  if (!c || !c.address || /^0x0{40}$/i.test(c.address)) {
    return { reverts, warnings, report: { bound: false } };
  }
  const report = { bound: true, address: c.address, paused: c.paused ?? null, hasBadDebt: c.hasBadDebt ?? null };
  if (c.paused === true) {
    reverts.push({ source: "controller", reason: "paused", detail: "a paused controller rejects every market hook, including Settle" });
  }
  if (c.hasBadDebt === true) {
    reverts.push({ source: "controller", reason: "queue root has bad debt", detail: "every settlement path is blocked while the live root is insolvent" });
  }

  const root = c.queueRoot ? c.queueRoot.toLowerCase() : null;
  const borrower = state.borrower ? state.borrower.toLowerCase() : null;
  const isRoot = root !== null && borrower !== null ? root === borrower : null;
  report.queueRoot = c.queueRoot ?? null;
  report.borrowerIsQueueRoot = isRoot;

  const q = c.quote;
  if (q) {
    const P = q.personal.borrowShares;
    const R = isRoot === false ? 0n : q.queueRoot.borrowShares;
    report.personalAllowanceBorrowShares = P;
    report.rootAllowanceBorrowShares = q.queueRoot.borrowShares;
    report.personalTargetLtv = c.borrowerSettlementLtv ?? null;

    // Settleable supply T of the lender (root policy only).
    let T = null;
    if (c.lenderSupplyAssetsDown !== undefined && c.lenderSupplyAssetsDown !== null) {
      const m = state.market;
      const free = m.totalSupplyAssets > m.totalBorrowAssets ? m.totalSupplyAssets - m.totalBorrowAssets : 0n;
      T = c.lenderSupplyAssetsDown > free ? c.lenderSupplyAssetsDown - free : 0n;
      report.marketFreeLiquidity = free;
      report.lenderSettleableSupplyAssets = T;
    }

    let verdict = "unknown";
    if (B > 0n) {
      if (B <= P) verdict = "allowed-personal";
      else if (isRoot === false) verdict = "rejected-not-root";
      else if (isRoot === true && B > (P > R ? P : R)) verdict = "rejected-above-root-allowance";
      else if (isRoot === true && T !== null && borrowAssetsCanceled > T) verdict = "rejected-above-settleable-supply";
      else if (isRoot === true) verdict = T === null ? "allowed-root-if-within-settleable-supply" : "allowed-root";
    }
    report.policyVerdict = verdict;
    if (verdict.startsWith("rejected")) {
      reverts.push({
        source: "controller",
        reason: "settlement policy",
        detail: `${verdict}: cut ${B} borrow shares, personal allowance ${P}, root allowance ${q.queueRoot.borrowShares}${T !== null ? `, lender settleable supply ${T}` : ""}`,
      });
    }
    warnings.push({
      code: "controller-policy-approximate",
      message:
        "Controller policy is evaluated from settlementFor/nextSettlementBorrower views at the pinned block. The borrow-share-rate guard and same-block state changes are not simulated.",
    });
  } else {
    warnings.push({
      code: "controller-policy-not-checked",
      message: "Controller settlement policy (personal target, queue root allowance, settleable supply) was not read.",
    });
  }
  return { reverts, warnings, report };
}

/** Format a raw integer with token decimals, for human output only. */
export function formatUnits(value, decimals) {
  if (value === null || value === undefined) return "n/a";
  const neg = value < 0n;
  const v = neg ? -value : value;
  const d = BigInt(decimals);
  const base = 10n ** d;
  const whole = v / base;
  const frac = (v % base).toString().padStart(Number(d), "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

export function formatWadPercent(wad) {
  if (wad === null || wad === undefined) return "undefined";
  const pct = (wad * 10000n) / WAD; // hundredths of a percent
  return `${pct / 100n}.${(pct % 100n).toString().padStart(2, "0")}%`;
}
