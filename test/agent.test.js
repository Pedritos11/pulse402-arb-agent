import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { runSpreadsAgent } from "../src/spreads-agent.js";
import { runGatekeeperAgent } from "../src/gatekeeper-agent.js";
import { RunBudget } from "../src/budget.js";
import { parseArgs, formatReport } from "../src/cli.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x34631423F87A3BF135B131Aba13b41d137289e95";
// Throwaway test key (never holds real funds)
const THROWAWAY_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

function build402Header(atomicAmount) {
  const challenge = {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: BASE_USDC,
        amount: String(atomicAmount),
        payTo: PAY_TO,
        maxTimeoutSeconds: 60,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
  return Buffer.from(JSON.stringify(challenge), "utf8").toString("base64");
}

function buildSettlementHeader() {
  return Buffer.from(
    JSON.stringify({
      success: true,
      payer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      transaction: "0xmocktxhash000000000000000000000000000000000000000000000000000001",
      network: "eip155:8453",
    }),
    "utf8",
  ).toString("base64");
}

function startMockPulse402(priceOverrides = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          status: "ok",
          service: "Pulse402",
          pred_markets_ready: true,
          pred_cross_venue_pairs: 27,
          pred_poly_markets: 292,
          pred_kalshi_markets: 485,
          indexed_mints: 72038,
          indexed_deployers: 14294,
          cache_age_seconds: 12,
        }));
        return;
      }

      const paidHeader = req.headers["payment-signature"] || req.headers["x-payment"];
      const atomicByPath = {
        "/v1/prediction-markets/spreads": priceOverrides.spreads ?? "20000",
        "/v1/pump-regime": priceOverrides.regime ?? "10000",
      };
      let atomic = atomicByPath[url.pathname];
      if (!atomic && url.pathname.startsWith("/v1/prediction-markets/orderbook/")) {
        atomic = priceOverrides.orderbook ?? "10000";
      } else if (!atomic && url.pathname.startsWith("/v1/gatekeeper/")) {
        atomic = priceOverrides.gatekeeper ?? "20000";
      } else if (!atomic && url.pathname.startsWith("/v1/deployer/")) {
        atomic = priceOverrides.deployer ?? "5000";
      }

      if (!paidHeader) {
        res.writeHead(402, {
          "content-type": "application/json",
          "payment-required": build402Header(atomic ?? "20000"),
        });
        res.end(JSON.stringify({ error: "Payment Required" }));
        return;
      }

      const headers = {
        "content-type": "application/json",
        "payment-response": buildSettlementHeader(),
      };

      if (url.pathname === "/v1/prediction-markets/spreads") {
        res.writeHead(200, headers);
        res.end(JSON.stringify({
          pairs: [
            {
              pair_id: "pair-fed-cut",
              poly_market_id: "poly-123",
              kalshi_ticker: "KXFED-26",
              poly_title: "Will the Fed cut rates in Q1?",
              category: "macro",
              match_confidence: 0.96,
              poly_yes_bid: 0.62,
              poly_yes_ask: 0.63,
              kalshi_yes_bid: 0.66,
              kalshi_yes_ask: 0.67,
              gross_spread_bps: 300,
              net_executable_spread_bps: 185,
              best_direction: "BUY_POLY_YES_SELL_KALSHI_YES",
              min_top_liquidity_usd: 4200,
              updated_at: "2026-12-26T20:45:00Z",
            },
            {
              pair_id: "pair-tight",
              poly_market_id: "poly-456",
              kalshi_ticker: "KXTIGHT-26",
              poly_title: "Tight spread market",
              net_executable_spread_bps: 12,
              min_top_liquidity_usd: 1500,
            },
          ],
          count: 2,
          total_matching: 2,
        }));
        return;
      }

      if (url.pathname.startsWith("/v1/prediction-markets/orderbook/")) {
        res.writeHead(200, headers);
        res.end(JSON.stringify({
          market: { venue: "polymarket", market_id: "poly-123", title: "Will the Fed cut rates in Q1?" },
          latest_book: {
            best_bid: 0.62,
            best_ask: 0.63,
            mid: 0.625,
            spread_bps: 160,
            bid_depth_2pct_usd: 8500,
            ask_depth_2pct_usd: 7200,
            imbalance_2pct: 0.08,
          },
        }));
        return;
      }

      if (url.pathname === "/v1/pump-regime") {
        res.writeHead(200, headers);
        res.end(JSON.stringify({ regime_status: "HOT", explanation: "Elevated graduation velocity" }));
        return;
      }

      if (url.pathname.startsWith("/v1/gatekeeper/")) {
        const mint = url.pathname.split("/").pop();
        const isRug = mint === "RUG_MINT";
        res.writeHead(200, headers);
        res.end(JSON.stringify({
          mint,
          verdict: isRug ? "AVOID" : "PASS",
          risk_score: isRug ? 92 : 12,
          reasons: isRug ? ["High sniper bundle concentration"] : ["Clean distribution"],
          deployer: { wallet: "DeployerWallet11111111111111111111111111111" },
        }));
        return;
      }

      if (url.pathname.startsWith("/v1/deployer/")) {
        res.writeHead(200, headers);
        res.end(JSON.stringify({
          wallet: "DeployerWallet11111111111111111111111111111",
          risk_label: "PROVEN_CREATOR",
          total_launches: 14,
          graduation_rate: 0.35,
        }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not Found" }));
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("live dry-run: spreads agent fetches live /health and live 402 quote from api.pulse402.com", async () => {
  const res = await runSpreadsAgent({ dryRun: true }, {});
  assert.equal(res.dry_run, true);
  assert.equal(res.health.status, "ok");
  assert.equal(res.quotes.length, 1);
  assert.equal(res.quotes[0].network, "eip155:8453");
  assert.equal(res.quotes[0].price_usd, 0.02);
  assert.equal(res.budget.spent_usd, 0);
  assert.equal(res.budget.quoted_usd, 0.02);
});

test("live dry-run: gatekeeper agent fetches live 402 quotes from api.pulse402.com", async () => {
  const res = await runGatekeeperAgent(
    { dryRun: true, mint: "So11111111111111111111111111111111111111112" },
    {},
  );
  assert.equal(res.dry_run, true);
  assert.equal(res.health.status, "ok");
  assert.equal(res.quotes.length, 2);
  assert.equal(res.budget.spent_usd, 0);
  assert.equal(res.budget.quoted_usd, 0.03);
});

test("mock paid 402 -> 200: spreads agent signs x402, filters alerts, and drills into orderbook", async () => {
  const { server, baseUrl } = await startMockPulse402();
  try {
    const res = await runSpreadsAgent(
      {
        baseUrl,
        privateKey: THROWAWAY_PK,
        minSpreadBps: 50,
        withOrderbook: true,
        maxUsdPerRun: 0.10,
      },
      {},
    );
    assert.equal(res.dry_run, false);
    assert.equal(res.pairs_scanned, 2);
    assert.equal(res.alerts.length, 1);
    assert.equal(res.alerts[0].pair_id, "pair-fed-cut");
    assert.equal(res.alerts[0].net_executable_spread_bps, 185);
    assert.ok(res.orderbook_check);
    assert.equal(res.orderbook_check.bid_depth_2pct_usd, 8500);
    assert.equal(res.budget.spent_usd, 0.03);
    assert.equal(res.budget.remaining_usd, 0.07);
    assert.match(formatReport(res), /185 bps net/);
  } finally {
    server.close();
  }
});

test("mock paid 402 -> 200: gatekeeper agent returns BUY_ALLOWED on PASS and SKIP on AVOID", async () => {
  const { server, baseUrl } = await startMockPulse402();
  try {
    const passRes = await runGatekeeperAgent(
      { baseUrl, privateKey: THROWAWAY_PK, mint: "GOOD_MINT", maxUsdPerRun: 0.10 },
      {},
    );
    assert.equal(passRes.decision, "BUY_ALLOWED");
    assert.equal(passRes.deployer.risk_label, "PROVEN_CREATOR");
    assert.equal(passRes.budget.spent_usd, 0.035);

    const avoidRes = await runGatekeeperAgent(
      { baseUrl, privateKey: THROWAWAY_PK, mint: "RUG_MINT", maxUsdPerRun: 0.10 },
      {},
    );
    assert.equal(avoidRes.decision, "SKIP");
  } finally {
    server.close();
  }
});

test("safety cap: refuses to sign a $1.00 mock server quote before signing", async () => {
  const { server, baseUrl } = await startMockPulse402({ spreads: "1000000" });
  try {
    const res = await runSpreadsAgent(
      { baseUrl, privateKey: THROWAWAY_PK, maxUsdPerRun: 0.10 },
      {},
    );
    assert.equal(res.refusals.length, 1);
    assert.equal(res.budget.spent_usd, 0);
  } finally {
    server.close();
  }
});

test("safety cap: cumulative MAX_USD_PER_RUN blocks second paid call when run budget is tight", async () => {
  const { server, baseUrl } = await startMockPulse402();
  try {
    // Allow spreads ($0.02), block orderbook ($0.01) since cap is $0.025
    const res = await runSpreadsAgent(
      { baseUrl, privateKey: THROWAWAY_PK, withOrderbook: true, maxUsdPerRun: 0.025 },
      {},
    );
    assert.equal(res.alerts.length, 1);
    assert.equal(res.orderbook_check, null);
    assert.equal(res.refusals.length, 1);
    assert.equal(res.budget.spent_usd, 0.02);
  } finally {
    server.close();
  }
});

test("RunBudget and CLI parser validate invalid options", () => {
  assert.throws(() => new RunBudget(-1), /Invalid MAX_USD_PER_RUN/);
  assert.throws(() => parseArgs(["invalid-mode"]), /Unknown mode/);
  assert.deepEqual(parseArgs(["--help"]), { help: true });
  const parsed = parseArgs(["spreads", "--min-spread-bps", "75", "--with-orderbook", "--json"]);
  assert.equal(parsed.mode, "spreads");
  assert.equal(parsed.minSpreadBps, 75);
  assert.equal(parsed.withOrderbook, true);
  assert.equal(parsed.json, true);
});
