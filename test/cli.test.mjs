import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseArgs } from "../src/cli.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "bin", "settle-preview.mjs");
const fixture = path.join(root, "fixtures", "sample-partial.json");
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });

test("CLI --fixture prints human-readable output", () => {
  const r = run("--fixture", fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Lido Lend settle preview/);
  assert.match(r.stdout, /borrowAssetsCanceled\s+20000000000000000000/);
  assert.match(r.stdout, /seizedAssets\s+20000000000000000000/);
  assert.match(r.stdout, /change\s+falls/);
  assert.match(r.stdout, /Result: core and checked controller rules pass/);
  assert.match(r.stdout, /Preview only/);
});

test("CLI --fixture --json prints parseable JSON with decimal-string amounts", () => {
  const r = run("--fixture", fixture, "--json");
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.source, "fixture");
  assert.equal(j.preview.amounts.borrowAssetsCanceled, "20000000000000000000");
  assert.equal(j.preview.amounts.supplySharesBurned, "20000000000000000000000000");
  assert.equal(j.preview.amounts.seizedAssets, "20000000000000000000");
  assert.equal(j.preview.wouldRevert, false);
  assert.equal(j.preview.ltv.change, "falls");
});

test("CLI --borrow-shares overrides the fixture amount", () => {
  const j = JSON.parse(run("--fixture", fixture, "--borrow-shares", "0", "--json").stdout);
  assert.equal(j.preview.wouldRevert, true);
  assert.ok(j.preview.reverts.some((x) => x.reason === "settlement slice too small"));
});

test("CLI errors: missing args, bad numbers, unknown option, help", () => {
  const missing = run("--lender", "0x1");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--market is required/);
  const bad = run("--fixture", fixture, "--borrow-shares", "abc");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /borrow-shares/);
  const unknown = run("--frobnicate");
  assert.equal(unknown.status, 2);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--fixture/);
});

test("parseArgs supports --key=value", () => {
  const o = parseArgs(["--market=weth-wsteth", "--json", "--block", "123"]);
  assert.equal(o.market, "weth-wsteth");
  assert.equal(o.json, true);
  assert.equal(o.block, "123");
});
