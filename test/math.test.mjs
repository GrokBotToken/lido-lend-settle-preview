import test from "node:test";
import assert from "node:assert/strict";
import {
  VIRTUAL_SHARES,
  WAD,
  ORACLE_PRICE_SCALE,
  accrueInterest,
  previewSettle,
  settleAmounts,
  toAssetsDown,
  toAssetsUp,
  toSharesUp,
  wTaylorCompounded,
  toBigInt,
} from "../src/math.mjs";
import { keccak256, selector } from "../src/keccak.mjs";

const E18 = 10n ** 18n;
const SCALE = ORACLE_PRICE_SCALE;

// Base state: 1:1 share prices apart from virtual offsets, price 1.0.
function base(overrides = {}) {
  const s = {
    marketCreated: true,
    settlementEnabled: true,
    market: {
      totalSupplyAssets: 1000n * E18,
      totalSupplyShares: 1000n * E18 * VIRTUAL_SHARES,
      totalBorrowAssets: 800n * E18,
      totalBorrowShares: 800n * E18 * VIRTUAL_SHARES,
      lastUpdate: 0n,
      fee: 0n,
    },
    oraclePrice: SCALE,
    lltv: 86n * 10n ** 16n,
    lender: "0x1111111111111111111111111111111111111111",
    borrower: "0x2222222222222222222222222222222222222222",
    lenderSupplyShares: 500n * E18 * VIRTUAL_SHARES,
    borrowerBorrowShares: 80n * E18 * VIRTUAL_SHARES,
    borrowerCollateral: 100n * E18,
    controller: { address: "0x" + "0".repeat(40) },
  };
  return { ...s, ...overrides, market: { ...s.market, ...(overrides.market ?? {}) } };
}
const reasons = (p) => p.reverts.map((r) => r.reason);
const codes = (p) => p.warnings.map((w) => w.code);

test("keccak256 and selectors match known Ethereum values", () => {
  assert.equal(keccak256(new TextEncoder().encode("")), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(selector("market(bytes32)"), "0x5c60e39a");
  assert.equal(selector("position(bytes32,address)"), "0x93c52062");
  assert.equal(selector("price()"), "0xa035b1fe");
  assert.equal(
    selector("borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))"),
    "0x8c00bf6b",
  );
});

test("toBigInt accepts decimal and hex, rejects junk and overflow", () => {
  assert.equal(toBigInt("42"), 42n);
  assert.equal(toBigInt("0x2a"), 42n);
  assert.equal(toBigInt(7), 7n);
  assert.throws(() => toBigInt("-1"));
  assert.throws(() => toBigInt("1.5"));
  assert.throws(() => toBigInt((1n << 256n).toString()));
});

test("spec formulas: debt rounds up, borrowAssetsDown rounds down, they differ by at most 1", () => {
  // Totals chosen so B * (tba + 1) is not divisible by (tbs + 1e6).
  const market = { totalSupplyAssets: 1000n, totalSupplyShares: 1000n * VIRTUAL_SHARES, totalBorrowAssets: 1000n, totalBorrowShares: 3n * VIRTUAL_SHARES };
  const B = 1_000_000n; // 1 share unit group
  const num = B * (market.totalBorrowAssets + 1n);
  const den = market.totalBorrowShares + VIRTUAL_SHARES;
  assert.notEqual(num % den, 0n, "precondition: inexact division");
  const a = settleAmounts({ borrowShares: B, market, oraclePrice: SCALE });
  assert.equal(a.borrowAssetsCanceled, num / den + 1n);
  assert.equal(a.borrowAssetsDown, num / den);
  assert.equal(a.borrowAssetsCanceled - a.borrowAssetsDown, 1n);
  assert.equal(a.borrowSharesCanceled, B);
});

test("exact division: up and down agree", () => {
  const market = { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n };
  const a = settleAmounts({ borrowShares: 5n * VIRTUAL_SHARES, market, oraclePrice: SCALE });
  assert.equal(a.borrowAssetsCanceled, 5n);
  assert.equal(a.borrowAssetsDown, 5n);
});

test("supplySharesBurned rounds up and uses the rounded-up debt", () => {
  const market = { totalSupplyAssets: 7n, totalSupplyShares: 3n, totalBorrowAssets: 10n, totalBorrowShares: 7n };
  const B = 5n;
  const a = settleAmounts({ borrowShares: B, market, oraclePrice: SCALE });
  const up = toAssetsUp(B, 10n, 7n);
  assert.equal(a.supplySharesBurned, toSharesUp(up, 7n, 3n));
  const exactNum = up * (3n + VIRTUAL_SHARES);
  const den = 7n + 1n;
  assert.equal(a.supplySharesBurned, exactNum % den === 0n ? exactNum / den : exactNum / den + 1n);
});

test("seizedAssets uses borrowAssetsDown and rounds down by the oracle price", () => {
  const market = { totalSupplyAssets: 1000n, totalSupplyShares: 1000n, totalBorrowAssets: 1000n, totalBorrowShares: 3n };
  const price = 3n * SCALE / 2n; // 1.5
  const a = settleAmounts({ borrowShares: 7n, market, oraclePrice: price });
  assert.equal(a.seizedAssets, (a.borrowAssetsDown * SCALE) / price);
  assert.ok(a.borrowAssetsDown <= a.borrowAssetsCanceled);
});

test("partial cut below 100% LTV: LTV falls", () => {
  const p = previewSettle(base(), 20n * E18 * VIRTUAL_SHARES);
  assert.equal(p.wouldRevert, false);
  assert.equal(p.amounts.borrowAssetsCanceled, 20n * E18);
  assert.equal(p.amounts.seizedAssets, 20n * E18);
  assert.equal(p.ltv.beforeBucket, "below-100pct");
  assert.equal(p.ltv.change, "falls");
  assert.ok(p.ltv.afterWad < p.ltv.beforeWad);
});

test("partial cut at 100% LTV: LTV unchanged", () => {
  const p = previewSettle(base({ borrowerCollateral: 80n * E18 }), 20n * E18 * VIRTUAL_SHARES);
  assert.equal(p.wouldRevert, false);
  assert.equal(p.ltv.beforeWad, WAD);
  assert.equal(p.ltv.beforeBucket, "equal-100pct");
  assert.equal(p.ltv.change, "unchanged");
  assert.equal(p.ltv.afterWad, WAD);
});

test("partial cut above 100% LTV: LTV rises (settle does not check health)", () => {
  const p = previewSettle(base({ borrowerCollateral: 50n * E18 }), 10n * E18 * VIRTUAL_SHARES);
  assert.equal(p.wouldRevert, false, "core allows settlement above 100% LTV");
  assert.equal(p.ltv.beforeBucket, "above-100pct");
  assert.equal(p.ltv.change, "rises");
  assert.ok(p.ltv.afterWad > p.ltv.beforeWad);
  assert.equal(p.ltv.healthyBefore, false);
});

test("zero collateral payout is rejected: slice seizure boundary at price 2.0", () => {
  // Mirrors lidofinance/lend testSettleSliceSeizureBoundary: price 2e36, cut of 1 loan unit seizes 0, cut of 2 seizes 1.
  const s = base({
    oraclePrice: 2n * SCALE,
    market: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n },
    borrowerBorrowShares: 70n * VIRTUAL_SHARES,
    borrowerCollateral: 100n,
    lenderSupplyShares: 100n * VIRTUAL_SHARES,
  });
  const small = previewSettle(s, 1n * VIRTUAL_SHARES);
  assert.equal(small.amounts.seizedAssets, 0n);
  assert.equal(small.wouldRevert, true);
  assert.ok(reasons(small).includes("settlement slice too small"));

  const ok = previewSettle(s, 2n * VIRTUAL_SHARES);
  assert.equal(ok.amounts.seizedAssets, 1n);
  assert.equal(ok.wouldRevert, false);
});

test("zero borrowShares input is rejected as slice too small", () => {
  const p = previewSettle(base(), 0n);
  assert.ok(reasons(p).includes("settlement slice too small"));
});

test("debt whose full close seizes zero is flagged as not clearable by settle", () => {
  const s = base({
    oraclePrice: 1000n * SCALE,
    market: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n },
    borrowerBorrowShares: 5n * VIRTUAL_SHARES,
    borrowerCollateral: 10n,
  });
  const p = previewSettle(s, 5n * VIRTUAL_SHARES);
  assert.equal(p.fullClose.zeroPayout, true);
  assert.ok(codes(p).includes("debt-not-clearable-by-settle"));
  assert.ok(reasons(p).includes("settlement slice too small"));
});

test("seizing exactly all collateral while debt remains gives a warning, not a revert", () => {
  // Mirrors testSettleSeizeExactlyAllCollateral: collateral 100, borrowed 70, price 0.5; cut = collateral value = 50.
  const s = base({
    oraclePrice: SCALE / 2n,
    market: {
      totalSupplyAssets: 100n * E18,
      totalSupplyShares: 100n * E18 * VIRTUAL_SHARES,
      totalBorrowAssets: 70n * E18,
      totalBorrowShares: 70n * E18 * VIRTUAL_SHARES,
    },
    borrowerBorrowShares: 70n * E18 * VIRTUAL_SHARES,
    borrowerCollateral: 100n * E18,
    lenderSupplyShares: 100n * E18 * VIRTUAL_SHARES,
  });
  const cut = 50n * E18;
  const p = previewSettle(s, cut * VIRTUAL_SHARES);
  assert.equal(p.amounts.seizedAssets, 100n * E18);
  assert.equal(p.wouldRevert, false);
  assert.equal(p.borrowerAfter.collateral, 0n);
  assert.equal(p.borrowerAfter.borrowShares, 20n * E18 * VIRTUAL_SHARES);
  assert.ok(codes(p).includes("collateral-exhausted-debt-remaining"));

  const over = previewSettle(s, (cut + E18) * VIRTUAL_SHARES);
  assert.ok(reasons(over).includes("settlement exceeds collateral"));
});

test("cut above the borrower's borrow shares: settlement exceeds debt", () => {
  const p = previewSettle(base(), 81n * E18 * VIRTUAL_SHARES);
  assert.ok(reasons(p).includes("settlement exceeds debt"));
});

test("burn above the lender's supply shares: settlement exceeds supply", () => {
  const p = previewSettle(base({ lenderSupplyShares: 1n }), 20n * E18 * VIRTUAL_SHARES);
  assert.ok(reasons(p).includes("settlement exceeds supply"));
});

test("settlement disabled and market not created are reported", () => {
  assert.ok(reasons(previewSettle(base({ settlementEnabled: false }), 1n * VIRTUAL_SHARES)).includes("settlement disabled"));
  assert.ok(reasons(previewSettle(base({ marketCreated: false }), 1n * VIRTUAL_SHARES)).includes("market not created"));
});

test("full close of the borrower's debt", () => {
  const p = previewSettle(base(), 80n * E18 * VIRTUAL_SHARES);
  assert.equal(p.wouldRevert, false);
  assert.equal(p.borrowerAfter.borrowShares, 0n);
  assert.equal(p.ltv.afterBucket, "no-debt");
});

test("interest accrual matches Solidity wTaylorCompounded and fee-share minting", () => {
  const rate = 1_000_000_000n; // 1e9 per second, WAD
  const elapsed = 86400n;
  const x = rate * elapsed;
  const expected = x + (x * x) / (2n * WAD) + (((x * x) / (2n * WAD)) * x) / (3n * WAD);
  assert.equal(wTaylorCompounded(rate, elapsed), expected);

  const market = {
    totalSupplyAssets: 1000n * E18,
    totalSupplyShares: 1000n * E18 * VIRTUAL_SHARES,
    totalBorrowAssets: 500n * E18,
    totalBorrowShares: 500n * E18 * VIRTUAL_SHARES,
    lastUpdate: 100n,
    fee: 10n ** 17n,
  };
  const r = accrueInterest({ market, blockTimestamp: 100n + elapsed, irm: "0xabc", borrowRate: rate });
  const interest = (market.totalBorrowAssets * expected) / WAD;
  assert.equal(r.interest, interest);
  assert.equal(r.market.totalBorrowAssets, market.totalBorrowAssets + interest);
  assert.equal(r.market.totalSupplyAssets, market.totalSupplyAssets + interest);
  const feeAmount = (interest * market.fee) / WAD;
  const feeShares = (feeAmount * (market.totalSupplyShares + VIRTUAL_SHARES)) / (r.market.totalSupplyAssets - feeAmount + 1n);
  assert.equal(r.feeShares, feeShares);
  assert.equal(r.market.totalSupplyShares, market.totalSupplyShares + feeShares);

  const none = accrueInterest({ market, blockTimestamp: 100n, irm: "0xabc", borrowRate: rate });
  assert.equal(none.interest, 0n);
  const noIrm = accrueInterest({ market, blockTimestamp: 999999n, irm: "0x" + "0".repeat(40), borrowRate: null });
  assert.equal(noIrm.interest, 0n);
});

test("live mainnet cross-check vector: controller positionOf debtAssets at block 26730910", () => {
  // Post-accrual totals computed by this tool at mainnet block 26730910 (see examples/).
  // The controller's positionOf(borrower).debtAssets, read at the same block, returned the values below.
  const tba = 1186291445020362348718n;
  const tbs = 1184783608601787579613327843n;
  assert.equal(toAssetsUp(73967603718981881046027977n, tba, tbs), 74061739935817130683n);
  assert.equal(toAssetsUp(28996815781926568000680501n, tba, tbs), 29033719107176223664n);
  assert.equal(toAssetsDown(5n, 0n, 0n), 0n);
});

function controllerState(extra = {}) {
  return base({
    controller: {
      address: "0xcf1b266d320ca9c0d4e13ef2c46465962f040e88",
      paused: false,
      hasBadDebt: false,
      queueRoot: "0x2222222222222222222222222222222222222222",
      lenderSupplyAssetsDown: 500n * E18,
      quote: {
        personal: { supplyShares: 0n, borrowShares: 0n, remainingBorrowShares: 0n },
        queueRoot: { supplyShares: 0n, borrowShares: 30n * E18 * VIRTUAL_SHARES, remainingBorrowShares: 0n },
      },
      ...extra,
    },
  });
}

test("controller: paused controller rejects settlement", () => {
  const p = previewSettle(controllerState({ paused: true }), 10n * E18 * VIRTUAL_SHARES);
  assert.ok(p.reverts.some((r) => r.source === "controller" && r.reason === "paused"));
});

test("controller: root bad debt blocks every settlement", () => {
  const p = previewSettle(controllerState({ hasBadDebt: true }), 10n * E18 * VIRTUAL_SHARES);
  assert.ok(p.reverts.some((r) => r.reason === "queue root has bad debt"));
});

test("controller: root allowance caps the cut; within allowance passes", () => {
  const within = previewSettle(controllerState(), 30n * E18 * VIRTUAL_SHARES);
  assert.equal(within.controller.policyVerdict, "allowed-root");
  const above = previewSettle(controllerState(), 31n * E18 * VIRTUAL_SHARES);
  assert.equal(above.controller.policyVerdict, "rejected-above-root-allowance");
  assert.equal(above.wouldRevert, true);
});

test("controller: non-root borrower without personal allowance is rejected", () => {
  const p = previewSettle(controllerState({ queueRoot: "0x3333333333333333333333333333333333333333" }), 10n * E18 * VIRTUAL_SHARES);
  assert.equal(p.controller.policyVerdict, "rejected-not-root");
});

test("controller: personal allowance allows a non-root borrower", () => {
  const s = controllerState({ queueRoot: "0x3333333333333333333333333333333333333333" });
  s.controller.quote.personal.borrowShares = 15n * E18 * VIRTUAL_SHARES;
  const p = previewSettle(s, 10n * E18 * VIRTUAL_SHARES);
  assert.equal(p.controller.policyVerdict, "allowed-personal");
  assert.equal(p.wouldRevert, false);
});

test("controller: root cut above lender settleable supply is rejected", () => {
  // free liquidity = 1000 - 800 = 200; lender supply 250 -> settleable 50. Cut of 60 loan units exceeds it.
  const s = controllerState({ lenderSupplyAssetsDown: 250n * E18 });
  s.controller.quote.queueRoot.borrowShares = 80n * E18 * VIRTUAL_SHARES;
  const p = previewSettle(s, 60n * E18 * VIRTUAL_SHARES);
  assert.equal(p.controller.lenderSettleableSupplyAssets, 50n * E18);
  assert.equal(p.controller.policyVerdict, "rejected-above-settleable-supply");
});
