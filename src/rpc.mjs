// Read-only JSON-RPC reader. Uses only eth_call, eth_getBlockByNumber and eth_chainId.
// It never signs, never sends eth_sendTransaction / eth_sendRawTransaction.

import { selector } from "./keccak.mjs";

export const DEFAULT_RPC = "https://ethereum-rpc.publicnode.com";

/** Deployments published in lidofinance/lend-markets deployed/mainnet (commit cfc464c6). */
export const MAINNET = {
  chainId: 1,
  core: "0x026a770badc7126c7252Ef8d407E5b9C56147491",
  markets: {
    "weth-wsteth": {
      id: "0xe4af8961b4e5a779b85d8c461be1007e4b78a7933976e0a5f23121682020de29",
      controller: "0xCF1B266d320CA9c0d4e13eF2C46465962F040e88",
      vault: "0xd8765FA896be3D30A49B9a7d95453E34E2c7A056",
      oracle: "0x20a078F9940dC05C46De4153D1bCbd54D2b5b151",
      loanToken: "WETH",
      collateralToken: "wstETH",
    },
  },
};

export const SIG = {
  market: "market(bytes32)",
  position: "position(bytes32,address)",
  idToMarketParams: "idToMarketParams(bytes32)",
  marketController: "marketController(bytes32)",
  isSettlementEnabled: "isSettlementEnabled(bytes32)",
  price: "price()",
  borrowRateView:
    "borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))",
  isPaused: "isPaused()",
  hasBadDebt: "hasBadDebt()",
  nextSettlementBorrower: "nextSettlementBorrower(uint256)",
  settlementFor: "settlementFor(address,uint256)",
  settlementLtv: "settlementLtv(address)",
  decimals: "decimals()",
  symbol: "symbol()",
};

const word = (hex) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const addrWord = (a) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`invalid address: ${a}`);
  return word(a);
};
const uintWord = (v) => {
  const b = BigInt(v);
  if (b < 0n || b >= 1n << 256n) throw new Error(`uint out of range: ${v}`);
  return word(b.toString(16));
};
const bytes32Word = (h) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error(`invalid bytes32: ${h}`);
  return h.slice(2).toLowerCase();
};

export function encodeCall(sig, args = []) {
  return selector(sig) + args.join("");
}
export const enc = { word, addrWord, uintWord, bytes32Word };

export function decodeWords(hex) {
  const h = hex.replace(/^0x/, "");
  if (h.length % 64 !== 0) throw new Error(`unexpected return length ${h.length / 2} bytes`);
  const out = [];
  for (let i = 0; i < h.length; i += 64) out.push(h.slice(i, i + 64));
  return out;
}
export const wUint = (w) => BigInt("0x" + w);
export const wAddr = (w) => "0x" + w.slice(24);
export const wBool = (w) => BigInt("0x" + w) !== 0n;

function decodeString(hex) {
  const h = hex.replace(/^0x/, "");
  if (h.length === 64) {
    // bytes32-style symbol
    return Buffer.from(h, "hex").toString("utf8").replace(/\0+$/, "");
  }
  const len = Number(BigInt("0x" + h.slice(64, 128)));
  return Buffer.from(h.slice(128, 128 + len * 2), "hex").toString("utf8");
}

export class RpcClient {
  constructor(url = DEFAULT_RPC, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
    this.url = url;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.id = 0;
  }

  async call(method, params) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        signal: ctl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${this.url} for ${method}`);
    const json = await res.json();
    if (json.error) {
      const err = new Error(`RPC error for ${method}: ${json.error.message ?? JSON.stringify(json.error)}`);
      err.rpcError = json.error;
      throw err;
    }
    return json.result;
  }

  async blockNumber() {
    return Number(BigInt(await this.call("eth_blockNumber", [])));
  }

  async chainId() {
    return Number(BigInt(await this.call("eth_chainId", [])));
  }

  async getBlock(n) {
    const tag = typeof n === "string" && n.startsWith("0x") ? n : "0x" + BigInt(n).toString(16);
    const b = await this.call("eth_getBlockByNumber", [tag, false]);
    if (!b) throw new Error(`block ${n} not found`);
    return { number: Number(BigInt(b.number)), timestamp: BigInt(b.timestamp), hash: b.hash };
  }

  /** eth_call at a pinned block number. */
  async ethCall(to, data, blockNumber) {
    const tag = "0x" + BigInt(blockNumber).toString(16);
    return this.call("eth_call", [{ to, data }, tag]);
  }
}

async function tryCall(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Reads everything the preview needs at one pinned block.
 * Interest is not yet accrued in the stored totals; the caller accrues it with the returned rate.
 */
export async function readMarketState(rpc, { core = MAINNET.core, marketId, lender, borrower, block }) {
  const pinned = block === undefined || block === null || block === "latest" ? await rpc.blockNumber() : Number(block);
  const blk = await rpc.getBlock(pinned);
  const chainId = await rpc.chainId();
  const idw = bytes32Word(marketId);
  const at = (to, data) => rpc.ethCall(to, data, pinned);

  const [marketHex, paramsHex, ctrlHex, enabledHex] = await Promise.all([
    at(core, encodeCall(SIG.market, [idw])),
    at(core, encodeCall(SIG.idToMarketParams, [idw])),
    at(core, encodeCall(SIG.marketController, [idw])),
    at(core, encodeCall(SIG.isSettlementEnabled, [idw])),
  ]);
  const mw = decodeWords(marketHex);
  const stored = {
    totalSupplyAssets: wUint(mw[0]),
    totalSupplyShares: wUint(mw[1]),
    totalBorrowAssets: wUint(mw[2]),
    totalBorrowShares: wUint(mw[3]),
    lastUpdate: wUint(mw[4]),
    fee: wUint(mw[5]),
  };
  const pw = decodeWords(paramsHex);
  const params = {
    loanToken: wAddr(pw[0]),
    collateralToken: wAddr(pw[1]),
    oracle: wAddr(pw[2]),
    irm: wAddr(pw[3]),
    lltv: wUint(pw[4]),
  };
  const controller = wAddr(decodeWords(ctrlHex)[0]);
  const settlementEnabled = wBool(decodeWords(enabledHex)[0]);
  const marketCreated = stored.lastUpdate !== 0n;

  const [lenderHex, borrowerHex] = await Promise.all([
    at(core, encodeCall(SIG.position, [idw, addrWord(lender)])),
    at(core, encodeCall(SIG.position, [idw, addrWord(borrower)])),
  ]);
  const lw = decodeWords(lenderHex);
  const bw = decodeWords(borrowerHex);

  const zero = "0x" + "0".repeat(40);
  let oraclePrice = null;
  let oracleError = null;
  if (params.oracle !== zero) {
    const r = await tryCall(async () => wUint(decodeWords(await at(params.oracle, encodeCall(SIG.price)))[0]));
    if (r.ok) oraclePrice = r.value;
    else oracleError = r.error;
  }

  let borrowRate = null;
  let borrowRateError = null;
  if (params.irm !== zero && marketCreated && blk.timestamp > stored.lastUpdate) {
    const args = [
      addrWord(params.loanToken),
      addrWord(params.collateralToken),
      addrWord(params.oracle),
      addrWord(params.irm),
      uintWord(params.lltv),
      uintWord(stored.totalSupplyAssets),
      uintWord(stored.totalSupplyShares),
      uintWord(stored.totalBorrowAssets),
      uintWord(stored.totalBorrowShares),
      uintWord(stored.lastUpdate),
      uintWord(stored.fee),
    ];
    const r = await tryCall(async () => wUint(decodeWords(await at(params.irm, encodeCall(SIG.borrowRateView, args)))[0]));
    if (r.ok) borrowRate = r.value;
    else borrowRateError = r.error;
  }

  const tokenMeta = async (addr) => {
    const [d, s] = await Promise.all([
      tryCall(async () => Number(wUint(decodeWords(await at(addr, encodeCall(SIG.decimals)))[0]))),
      tryCall(async () => decodeString(await at(addr, encodeCall(SIG.symbol)))),
    ]);
    return { address: addr, decimals: d.ok ? d.value : null, symbol: s.ok ? s.value : null };
  };
  const [loanMeta, collMeta] = marketCreated
    ? await Promise.all([tokenMeta(params.loanToken), tokenMeta(params.collateralToken)])
    : [null, null];

  const ctl = { address: controller };
  if (controller !== zero) {
    const paused = await tryCall(async () => wBool(decodeWords(await at(controller, encodeCall(SIG.isPaused)))[0]));
    ctl.paused = paused.ok ? paused.value : null;
    if (!paused.ok) ctl.pausedError = paused.error;
    const bad = await tryCall(async () => wBool(decodeWords(await at(controller, encodeCall(SIG.hasBadDebt)))[0]));
    ctl.hasBadDebt = bad.ok ? bad.value : null;
    const root = await tryCall(async () => {
      const w = decodeWords(await at(controller, encodeCall(SIG.nextSettlementBorrower, [uintWord(0)])));
      return wAddr(w[0]);
    });
    ctl.queueRoot = root.ok ? root.value : null;
    const quote = await tryCall(async () => {
      const w = decodeWords(
        await at(controller, encodeCall(SIG.settlementFor, [addrWord(borrower), uintWord(0)])),
      );
      return {
        personal: { supplyShares: wUint(w[0]), borrowShares: wUint(w[1]), remainingBorrowShares: wUint(w[2]) },
        queueRoot: { supplyShares: wUint(w[3]), borrowShares: wUint(w[4]), remainingBorrowShares: wUint(w[5]) },
      };
    });
    ctl.quote = quote.ok ? quote.value : null;
    if (!quote.ok) ctl.quoteError = quote.error;
    const ltv = await tryCall(async () => {
      const w = decodeWords(await at(controller, encodeCall(SIG.settlementLtv, [addrWord(borrower)])));
      return wUint(w[0]);
    });
    ctl.borrowerSettlementLtv = ltv.ok ? ltv.value : null;
  }

  return {
    source: "rpc",
    rpcUrl: rpc.url,
    chainId,
    core,
    marketId,
    block: blk,
    marketCreated,
    settlementEnabled,
    storedMarket: stored,
    params,
    controller: ctl,
    oraclePrice,
    oracleError,
    borrowRate,
    borrowRateError,
    lender: { address: lender, supplyShares: wUint(lw[0]), borrowShares: wUint(lw[1]), collateral: wUint(lw[2]) },
    borrower: { address: borrower, supplyShares: wUint(bw[0]), borrowShares: wUint(bw[1]), collateral: wUint(bw[2]) },
    tokens: { loan: loanMeta, collateral: collMeta },
  };
}
