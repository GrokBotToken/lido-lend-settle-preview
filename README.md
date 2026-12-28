# lido-lend-settle-preview

Read-only preview of a [Lido Lend](https://github.com/lidofinance/lend) `settle` call for one lender, one borrower, and one borrow-share amount, at a pinned Ethereum block.

`settle` lets a lender exit by burning its supply shares, cancelling a borrower's debt shares, and receiving collateral. This tool computes the amounts the core would compute, applies the core's revert checks, reads the controller's pause, bad-debt, and settlement-policy views, and shows the borrower's LTV before and after. It never signs, never needs a private key, and never sends a transaction.

**Preview only.** A passing result is not a guarantee that the transaction will succeed. Caller authorization, the receiver address, token transfer rules, the controller's borrow-share-rate guard, and state changes in the same block are not checked.

## Requirements

- Node.js 20 or newer
- No npm dependencies (plain `BigInt` math, a small Keccak-256 for selectors, and `fetch` for JSON-RPC)

## Quick start (offline, no RPC)

```sh
git clone [GitHub URL]
cd lido-lend-settle-preview
node --test
node bin/settle-preview.mjs --fixture fixtures/sample-partial.json
node bin/settle-preview.mjs --fixture fixtures/sample-partial.json --json
```

## Live read at a pinned block

```sh
node bin/settle-preview.mjs \
  --market weth-wsteth \
  --lender 0xd8765FA896be3D30A49B9a7d95453E34E2c7A056 \
  --borrower 0x83ddF9B39DA1607Db2C52FBA53d1852e38d18157 \
  --borrow-shares 18060764954130747159672726 \
  --block 26730910
```

`--market` takes a bytes32 market id or the alias `weth-wsteth`. `--lender` is the supply owner whose shares would be burned (`onBehalf`). `--rpc` defaults to `https://ethereum-rpc.publicnode.com`; `--block` defaults to the latest block. Add `--json` for machine-readable output.

The saved output of this exact command is in [`examples/mainnet-weth-wsteth-26730910.txt`](examples/mainnet-weth-wsteth-26730910.txt) (JSON alongside it).

## Library

```js
import { previewSettle, runPreview, normalizeFixture } from "./src/index.mjs";
```

- `src/math.mjs`: pure formulas, accrual, checks, LTV.
- `src/rpc.mjs`: read-only pinned-block reader (`eth_call`, `eth_getBlockByNumber`, `eth_chainId` only).
- `src/preview.mjs`: joins a snapshot (RPC or fixture) with the math.
- `src/cli.mjs`, `bin/settle-preview.mjs`: command line.

## What is computed

From `SPECIFICATION.md` (Settlement) and `src/LidoLend.sol`, using market totals **after** interest accrual to the pinned block:

```text
borrowAssetsCanceled = ceil (B * (totalBorrowAssets + 1) / (totalBorrowShares + 1e6))
borrowAssetsDown     = floor(B * (totalBorrowAssets + 1) / (totalBorrowShares + 1e6))
supplySharesBurned   = ceil (borrowAssetsCanceled * (totalSupplyShares + 1e6) / (totalSupplyAssets + 1))
seizedAssets         = floor(borrowAssetsDown * 1e36 / oraclePrice)
```

Interest accrual reproduces `_accrueInterest`: the IRM's `borrowRateView` on the stored market, `wTaylorCompounded`, and fee shares minted to `feeRecipient` (rounded down) and added to `totalSupplyShares`.

Core checks, in contract order: market created, settlement enabled, `borrowShares != 0`, cut within the borrower's borrow shares, burn within the lender's supply shares, `seizedAssets != 0`, seizure within the borrower's collateral.

Warnings:

- **Collateral exhausted, debt remaining**: the seizure takes all collateral but leaves borrow shares. The core allows this.
- **Debt not clearable by settle**: settling all remaining borrow shares would seize zero collateral, so no cut works; use `repay`.

LTV uses the borrower's debt rounded up and collateral value rounded down, before and after, with post-settlement totals. For a partial cut the spec's direction holds: LTV falls below 100%, stays at 100%, rises above 100%.

Controller checks (when a controller is bound), from `lend-markets/docs/specs/lender-settlement.md`:

- `isPaused()`: a paused controller rejects every hook.
- `hasBadDebt()`: if the queue root is insolvent, every settlement is blocked.
- Policy table using `settlementFor(borrower, 0)` (personal and queue-root allowances in borrow shares), `nextSettlementBorrower(0)` (live root), and the lender's settleable supply `max(lenderSupply - freeLiquidity, 0)`.

The policy verdict is a best-effort reading of those views. The borrow-share-rate guard is not simulated.

## Fixture format

A fixture is a JSON snapshot. See [`fixtures/sample-partial.json`](fixtures/sample-partial.json). Amounts are decimal or `0x` strings. Set `"alreadyAccrued": true` if `market` totals already include interest; otherwise give `block.timestamp`, `market.lastUpdate`, and `borrowRate` so the tool accrues. An optional `controller` object supplies `paused`, `hasBadDebt`, `queueRoot`, and `quote`.

## Mainnet deployment used

From `lidofinance/lend-markets` `deployed/mainnet` (commit `cfc464c641e7670794b3cac1aa486c2ec7df03a9`):

| Item | Address / id |
| --- | --- |
| LidoLend core | `0x026a770badc7126c7252Ef8d407E5b9C56147491` |
| WETH/wstETH market id | `0xe4af8961b4e5a779b85d8c461be1007e4b78a7933976e0a5f23121682020de29` |
| Market controller | `0xCF1B266d320CA9c0d4e13eF2C46465962F040e88` |
| Market vault (lender in the example) | `0xd8765FA896be3D30A49B9a7d95453E34E2c7A056` |
| wstETH rate oracle | `0x20a078F9940dC05C46De4153D1bCbd54D2b5b151` |

Cross-check: at block 26730910 the controller's `positionOf(borrower).debtAssets` returned `74061739935817130683` for the example borrower, equal to this tool's upward-rounded debt on its post-accrual totals. That confirms the local interest accrual and debt rounding against on-chain code.

## Tests

```sh
node --test
```

30 tests: rounding directions, zero-payout rejection at the slice boundary, collateral exhaustion with debt remaining, LTV below / equal / above 100%, debt and supply limits, disabled settlement, accrual and fee shares, controller pause, bad debt and policy, and CLI text / JSON / error modes.

## Sources

- lidofinance/lend `SPECIFICATION.md`, `API_REFERENCE.md`, `src/LidoLend.sol`, `src/libraries/SharesMathLib.sol`, `test/integration/SettleMathTest.sol` (commit `e378ad72cb345c96861ed251ad24983507c52c98`)
- lidofinance/lend-markets `docs/specs/lender-settlement.md`, `docs/specs/market-controller.md`, `deployed/mainnet` (commit `cfc464c641e7670794b3cac1aa486c2ec7df03a9`)

## License

MIT
