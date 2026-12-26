/**
 * Polymarket vs. Kalshi executable spread scanner powered by Pulse402.
 *
 * Calls:
 *   1. GET /health (free) — verifies collector freshness and active cross-venue pairs.
 *   2. GET /v1/prediction-markets/spreads ($0.02 USDC) — fetches matched pairs and net spreads.
 *   3. Optional: GET /v1/prediction-markets/orderbook/{venue}/{marketId} ($0.01 USDC) —
 *      drills into order book depth for the top alerting opportunity if within budget.
 */

import { fetchHealth, callPaid, resolveConfig, ENDPOINTS } from "pulse402-mcp/client";
import { RunBudget, DEFAULT_MAX_USD_PER_RUN } from "./budget.js";

export async function runSpreadsAgent(options = {}, env = process.env) {
  const dryRun = Boolean(options.dryRun);
  const minSpreadBps = Number(options.minSpreadBps ?? 50);
  const minConfidence = Number(options.minConfidence ?? 0.7);
  const limit = Number(options.limit ?? 10);
  const category = options.category || undefined;
  const withOrderbook = Boolean(options.withOrderbook);
  const minDepthUsd = Number(options.minDepthUsd ?? 500);

  const maxUsdPerRun = Number(
    options.maxUsdPerRun ?? env.MAX_USD_PER_RUN ?? DEFAULT_MAX_USD_PER_RUN,
  );
  const baseCfg = resolveConfig(
    {
      baseUrl: options.baseUrl,
      privateKey: dryRun ? undefined : options.privateKey,
      maxUsdPerCall: options.maxUsdPerCall,
      timeoutMs: options.timeoutMs,
      fetch: options.fetch,
      userAgent: "pulse402-arb-agent/0.1.0",
    },
    dryRun ? { ...env, PULSE402_PRIVATE_KEY: "", X402_PRIVATE_KEY: "" } : env,
  );

  const budget = new RunBudget(maxUsdPerRun, baseCfg.maxUsdPerCall);
  const health = await fetchHealth(baseCfg);

  const result = {
    mode: "spreads",
    dry_run: dryRun || !baseCfg.privateKey,
    base_url: baseCfg.baseUrl,
    thresholds: { min_spread_bps: minSpreadBps, min_confidence: minConfidence, min_depth_usd: minDepthUsd },
    health: health.ok
      ? {
          status: health.data?.status,
          pred_markets_ready: health.data?.pred_markets_ready,
          pred_cross_venue_pairs: health.data?.pred_cross_venue_pairs,
          pred_poly_markets: health.data?.pred_poly_markets,
          pred_kalshi_markets: health.data?.pred_kalshi_markets,
          pred_collector_last_run: health.data?.pred_collector_last_run,
        }
      : { ok: false, error: health.error ?? `HTTP ${health.http_status}` },
    alerts: [],
    pairs_scanned: 0,
    orderbook_check: null,
    quotes: [],
    refusals: [],
    budget: null,
  };

  // Pre-flight run budget check for spreads endpoint
  if (!result.dry_run && !budget.canAfford(ENDPOINTS.prediction_spreads.priceUsd)) {
    result.refusals.push({
      endpoint: "GET /v1/prediction-markets/spreads",
      reason: `Estimated cost ($${ENDPOINTS.prediction_spreads.priceUsd}) exceeds remaining run budget ($${budget.remainingUsd()}).`,
    });
    result.budget = budget.summary();
    return result;
  }

  const spreadsCfg = { ...baseCfg, maxUsdPerCall: budget.nextCallCapUsd() };
  const spreadsRes = await callPaid(spreadsCfg, "prediction_spreads", {}, {
    min_spread_bps: 0,
    min_confidence: minConfidence,
    category,
    limit,
  });

  if (spreadsRes.status === "payment_required" && spreadsRes.dry_run) {
    budget.record({
      endpoint: spreadsRes.endpoint,
      amountUsd: spreadsRes.payment_required?.price_usd,
      dryRun: true,
      status: "402_quote",
    });
    result.quotes.push(spreadsRes.payment_required);
    result.budget = budget.summary();
    return result;
  }

  if (spreadsRes.status === "payment_refused_safety_cap") {
    result.refusals.push({
      endpoint: spreadsRes.endpoint,
      reason: spreadsRes.message,
      payment_required: spreadsRes.payment_required,
    });
    result.budget = budget.summary();
    return result;
  }

  if (!spreadsRes.ok) {
    result.error = spreadsRes.error ?? spreadsRes.message ?? `Spreads request failed (HTTP ${spreadsRes.http_status})`;
    result.budget = budget.summary();
    return result;
  }

  budget.record({
    endpoint: spreadsRes.endpoint,
    amountUsd: spreadsRes.payment?.amount_usd ?? ENDPOINTS.prediction_spreads.priceUsd,
    paid: Boolean(spreadsRes.paid),
    status: "200_ok",
    transaction: spreadsRes.payment?.transaction,
  });

  const pairs = Array.isArray(spreadsRes.data?.pairs) ? spreadsRes.data.pairs : [];
  result.pairs_scanned = pairs.length;

  for (const p of pairs) {
    const netBps = Number(p.net_executable_spread_bps);
    const liq = Number(p.min_top_liquidity_usd ?? 0);
    if (Number.isFinite(netBps) && netBps >= minSpreadBps) {
      result.alerts.push({
        pair_id: p.pair_id,
        title: p.poly_title ?? p.kalshi_title ?? p.pair_id,
        category: p.category ?? null,
        net_executable_spread_bps: netBps,
        gross_spread_bps: p.gross_spread_bps ?? null,
        best_direction: p.best_direction ?? null,
        min_top_liquidity_usd: liq,
        liquidity_ok: liq >= minDepthUsd,
        poly_market_id: p.poly_market_id,
        kalshi_ticker: p.kalshi_ticker,
        poly_yes_bid: p.poly_yes_bid,
        poly_yes_ask: p.poly_yes_ask,
        kalshi_yes_bid: p.kalshi_yes_bid,
        kalshi_yes_ask: p.kalshi_yes_ask,
        updated_at: p.updated_at ?? null,
      });
    }
  }

  // Optional order book depth confirmation on the top alert
  if (withOrderbook && result.alerts.length > 0) {
    const top = result.alerts[0];
    const venue = top.poly_market_id ? "polymarket" : "kalshi";
    const marketId = venue === "polymarket" ? top.poly_market_id : top.kalshi_ticker;

    if (!budget.canAfford(ENDPOINTS.prediction_orderbook.priceUsd)) {
      result.refusals.push({
        endpoint: "GET /v1/prediction-markets/orderbook/{venue}/{marketId}",
        reason: `Orderbook drill-down ($${ENDPOINTS.prediction_orderbook.priceUsd}) exceeds remaining run budget ($${budget.remainingUsd()}).`,
      });
    } else if (marketId) {
      const obCfg = { ...baseCfg, maxUsdPerCall: budget.nextCallCapUsd() };
      const obRes = await callPaid(obCfg, "prediction_orderbook", { venue, marketId }, { window: "6h", limit: 10 });

      if (obRes.status === "payment_refused_safety_cap") {
        result.refusals.push({
          endpoint: obRes.endpoint,
          reason: obRes.message,
          payment_required: obRes.payment_required,
        });
      } else if (obRes.ok) {
        budget.record({
          endpoint: obRes.endpoint,
          amountUsd: obRes.payment?.amount_usd ?? ENDPOINTS.prediction_orderbook.priceUsd,
          paid: Boolean(obRes.paid),
          status: "200_ok",
          transaction: obRes.payment?.transaction,
        });
        const lb = obRes.data?.latest_book ?? {};
        result.orderbook_check = {
          venue,
          market_id: marketId,
          title: obRes.data?.market?.title ?? top.title,
          best_bid: lb.best_bid ?? null,
          best_ask: lb.best_ask ?? null,
          spread_bps: lb.spread_bps ?? null,
          bid_depth_2pct_usd: lb.bid_depth_2pct_usd ?? null,
          ask_depth_2pct_usd: lb.ask_depth_2pct_usd ?? null,
          imbalance_2pct: lb.imbalance_2pct ?? null,
        };
      }
    }
  }

  result.budget = budget.summary();
  return result;
}
