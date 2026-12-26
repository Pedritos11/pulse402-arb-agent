/**
 * Solana pump.fun pre-buy risk gatekeeper agent powered by Pulse402.
 *
 * Calls:
 *   1. GET /health (free) — verifies index freshness.
 *   2. GET /v1/pump-regime ($0.01 USDC) — checks live HOT/NORMAL/COLD market regime.
 *   3. GET /v1/gatekeeper/{mint} ($0.02 USDC) — gets PASS/CAUTION/AVOID risk verdict.
 *   4. Optional: GET /v1/deployer/{wallet} ($0.005 USDC) or GET /v1/wallet/{address}/sniper-profile ($0.02 USDC).
 */

import { fetchHealth, callPaid, resolveConfig, ENDPOINTS } from "pulse402-mcp/client";
import { RunBudget, DEFAULT_MAX_USD_PER_RUN } from "./budget.js";

export async function runGatekeeperAgent(options = {}, env = process.env) {
  const mint = String(options.mint ?? "").trim();
  if (!mint) {
    throw new Error("Missing required --mint <SOLANA_MINT_ADDRESS> for gatekeeper mode.");
  }

  const dryRun = Boolean(options.dryRun);
  const wallet = options.wallet ? String(options.wallet).trim() : undefined;
  const checkDeployer = options.checkDeployer !== false;
  const checkSniper = Boolean(options.checkSniper && wallet);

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
    mode: "gatekeeper",
    dry_run: dryRun || !baseCfg.privateKey,
    base_url: baseCfg.baseUrl,
    mint,
    decision: "DRY_RUN",
    reasons: [],
    health: health.ok
      ? {
          status: health.data?.status,
          indexed_mints: health.data?.indexed_mints,
          indexed_deployers: health.data?.indexed_deployers,
          cache_age_seconds: health.data?.cache_age_seconds,
        }
      : { ok: false, error: health.error ?? `HTTP ${health.http_status}` },
    regime: null,
    gatekeeper: null,
    deployer: null,
    sniper: null,
    quotes: [],
    refusals: [],
    budget: null,
  };

  // Step 1: Market regime ($0.01)
  if (!result.dry_run && !budget.canAfford(ENDPOINTS.pump_regime.priceUsd)) {
    result.decision = "BUDGET_EXCEEDED";
    result.refusals.push({
      endpoint: "GET /v1/pump-regime",
      reason: `Estimated cost ($${ENDPOINTS.pump_regime.priceUsd}) exceeds remaining run budget ($${budget.remainingUsd()}).`,
    });
    result.budget = budget.summary();
    return result;
  }

  const regimeRes = await callPaid({ ...baseCfg, maxUsdPerCall: budget.nextCallCapUsd() }, "pump_regime");
  if (regimeRes.status === "payment_required" && regimeRes.dry_run) {
    budget.record({
      endpoint: regimeRes.endpoint,
      amountUsd: regimeRes.payment_required?.price_usd,
      dryRun: true,
      status: "402_quote",
    });
    result.quotes.push({ endpoint: regimeRes.endpoint, ...regimeRes.payment_required });
  } else if (regimeRes.status === "payment_refused_safety_cap") {
    result.decision = "REFUSED_SAFETY_CAP";
    result.refusals.push({ endpoint: regimeRes.endpoint, reason: regimeRes.message });
    result.budget = budget.summary();
    return result;
  } else if (regimeRes.ok) {
    budget.record({
      endpoint: regimeRes.endpoint,
      amountUsd: regimeRes.payment?.amount_usd ?? ENDPOINTS.pump_regime.priceUsd,
      paid: Boolean(regimeRes.paid),
      status: "200_ok",
      transaction: regimeRes.payment?.transaction,
    });
    result.regime = regimeRes.data;
  } else {
    result.error = regimeRes.error ?? regimeRes.message ?? `Regime failed (HTTP ${regimeRes.http_status})`;
    result.decision = "ERROR";
    result.budget = budget.summary();
    return result;
  }

  // Step 2: Token gatekeeper ($0.02)
  if (!result.dry_run && !budget.canAfford(ENDPOINTS.gatekeeper.priceUsd)) {
    result.decision = "BUDGET_EXCEEDED";
    result.refusals.push({
      endpoint: "GET /v1/gatekeeper/{mint}",
      reason: `Estimated cost ($${ENDPOINTS.gatekeeper.priceUsd}) exceeds remaining run budget ($${budget.remainingUsd()}).`,
    });
    result.budget = budget.summary();
    return result;
  }

  const gkRes = await callPaid({ ...baseCfg, maxUsdPerCall: budget.nextCallCapUsd() }, "gatekeeper", { mint });
  if (gkRes.status === "payment_required" && gkRes.dry_run) {
    budget.record({
      endpoint: gkRes.endpoint,
      amountUsd: gkRes.payment_required?.price_usd,
      dryRun: true,
      status: "402_quote",
    });
    result.quotes.push({ endpoint: gkRes.endpoint, ...gkRes.payment_required });
    result.budget = budget.summary();
    return result;
  } else if (gkRes.status === "payment_refused_safety_cap") {
    result.decision = "REFUSED_SAFETY_CAP";
    result.refusals.push({ endpoint: gkRes.endpoint, reason: gkRes.message });
    result.budget = budget.summary();
    return result;
  } else if (!gkRes.ok) {
    result.error = gkRes.error ?? gkRes.message ?? `Gatekeeper failed (HTTP ${gkRes.http_status})`;
    result.decision = "ERROR";
    result.budget = budget.summary();
    return result;
  }

  budget.record({
    endpoint: gkRes.endpoint,
    amountUsd: gkRes.payment?.amount_usd ?? ENDPOINTS.gatekeeper.priceUsd,
    paid: Boolean(gkRes.paid),
    status: "200_ok",
    transaction: gkRes.payment?.transaction,
  });
  result.gatekeeper = gkRes.data;

  // Step 3 (optional): Deployer reputation ($0.005)
  const deployerWallet = wallet || gkRes.data?.deployer?.wallet || gkRes.data?.deployer_wallet || gkRes.data?.creator;
  if (checkDeployer && deployerWallet && budget.canAfford(ENDPOINTS.deployer_reputation.priceUsd)) {
    const depRes = await callPaid(
      { ...baseCfg, maxUsdPerCall: budget.nextCallCapUsd() },
      "deployer_reputation",
      { wallet: deployerWallet },
    );
    if (depRes.ok) {
      budget.record({
        endpoint: depRes.endpoint,
        amountUsd: depRes.payment?.amount_usd ?? ENDPOINTS.deployer_reputation.priceUsd,
        paid: Boolean(depRes.paid),
        status: "200_ok",
        transaction: depRes.payment?.transaction,
      });
      result.deployer = depRes.data;
    } else if (depRes.status === "payment_refused_safety_cap") {
      result.refusals.push({ endpoint: depRes.endpoint, reason: depRes.message });
    }
  }

  // Step 4 (optional): Wallet sniper profile ($0.02)
  if (checkSniper && wallet && budget.canAfford(ENDPOINTS.wallet_sniper_profile.priceUsd)) {
    const snRes = await callPaid(
      { ...baseCfg, maxUsdPerCall: budget.nextCallCapUsd() },
      "wallet_sniper_profile",
      { address: wallet },
    );
    if (snRes.ok) {
      budget.record({
        endpoint: snRes.endpoint,
        amountUsd: snRes.payment?.amount_usd ?? ENDPOINTS.wallet_sniper_profile.priceUsd,
        paid: Boolean(snRes.paid),
        status: "200_ok",
        transaction: snRes.payment?.transaction,
      });
      result.sniper = snRes.data;
    } else if (snRes.status === "payment_refused_safety_cap") {
      result.refusals.push({ endpoint: snRes.endpoint, reason: snRes.message });
    }
  }

  // Synthesize pre-buy decision
  const verdict = String(result.gatekeeper?.verdict ?? "UNKNOWN").toUpperCase();
  const regimeStatus = String(result.regime?.regime_status ?? "UNKNOWN").toUpperCase();
  const deployerLabel = String(result.deployer?.risk_label ?? "").toUpperCase();

  if (verdict === "AVOID") {
    result.decision = "SKIP";
    result.reasons.push(`Gatekeeper verdict is AVOID (risk_score=${result.gatekeeper?.risk_score ?? "?"}).`);
  } else if (deployerLabel === "SERIAL_LOW_GRAD") {
    result.decision = "SKIP";
    result.reasons.push("Deployer flagged as SERIAL_LOW_GRAD.");
  } else if (verdict === "CAUTION" || regimeStatus === "COLD") {
    result.decision = "HOLD";
    if (verdict === "CAUTION") result.reasons.push(`Gatekeeper verdict is CAUTION (risk_score=${result.gatekeeper?.risk_score ?? "?"}).`);
    if (regimeStatus === "COLD") result.reasons.push("pump.fun market regime is COLD.");
  } else if (verdict === "PASS") {
    result.decision = "BUY_ALLOWED";
    result.reasons.push(`Gatekeeper PASS (risk_score=${result.gatekeeper?.risk_score ?? 0}) in ${regimeStatus} regime.`);
  } else {
    result.decision = "HOLD";
    result.reasons.push(`Unrecognized gatekeeper verdict: ${verdict}.`);
  }

  result.budget = budget.summary();
  return result;
}
