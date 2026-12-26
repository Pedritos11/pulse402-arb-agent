import { runSpreadsAgent } from "./spreads-agent.js";
import { runGatekeeperAgent } from "./gatekeeper-agent.js";

const HELP = `pulse402-agent — Open-source x402 AI/trading agent powered by Pulse402 (https://api.pulse402.com)

USAGE:
  pulse402-agent spreads [options]
  pulse402-agent gatekeeper --mint <SOLANA_MINT> [options]

COMMON OPTIONS:
  --dry-run                  Fetch live /health + live HTTP 402 payment quotes without spending
  --max-usd-per-run <usd>    Hard cumulative spending cap per run in USD (default: 0.10)
  --base-url <url>           Override API URL (default: https://api.pulse402.com)
  --json                     Print machine-readable JSON output
  -h, --help                 Show this help message

SPREADS OPTIONS:
  --min-spread-bps <n>       Alert threshold on net_executable_spread_bps (default: 50)
  --min-confidence <0..1>    Minimum cross-venue match confidence (default: 0.7)
  --category <name>          Optional category filter
  --limit <n>                Max matched pairs to inspect (default: 10)
  --with-orderbook           Confirm top alert with GET /v1/prediction-markets/orderbook (+$0.01)

GATEKEEPER OPTIONS:
  --mint <address>           Required Solana pump.fun token mint address
  --wallet <address>         Optional deployer/sniper wallet to profile
  --no-deployer              Skip optional deployer reputation check ($0.005)
  --check-sniper             Also check wallet sniper profile ($0.02, requires --wallet)

ENVIRONMENT:
  PULSE402_PRIVATE_KEY       Hex private key for a Base wallet holding USDC (no ETH needed).
                             If unset, the agent automatically runs in --dry-run mode.
  MAX_USD_PER_RUN            Hard cumulative spending cap per run (default: 0.10).
`;

export function parseArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    return { help: true };
  }
  const mode = args.shift();
  if (mode !== "spreads" && mode !== "gatekeeper") {
    throw new Error(`Unknown mode "${mode}". Expected "spreads" or "gatekeeper".`);
  }

  const opts = { mode };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--with-orderbook") opts.withOrderbook = true;
    else if (a === "--no-deployer") opts.checkDeployer = false;
    else if (a === "--check-sniper") opts.checkSniper = true;
    else if (a === "--max-usd-per-run") opts.maxUsdPerRun = Number(args[++i]);
    else if (a === "--base-url") opts.baseUrl = args[++i];
    else if (a === "--min-spread-bps") opts.minSpreadBps = Number(args[++i]);
    else if (a === "--min-confidence") opts.minConfidence = Number(args[++i]);
    else if (a === "--category") opts.category = args[++i];
    else if (a === "--limit") opts.limit = Number(args[++i]);
    else if (a === "--mint") opts.mint = args[++i];
    else if (a === "--wallet") opts.wallet = args[++i];
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

export function formatReport(res) {
  const lines = [];
  lines.push(`=== Pulse402 Agent (${res.mode}${res.dry_run ? " · DRY-RUN" : " · LIVE x402"}) ===`);
  lines.push(`API: ${res.base_url}`);

  if (res.mode === "spreads") {
    if (res.health?.status === "ok") {
      lines.push(
        `Health: OK · ${res.health.pred_cross_venue_pairs} cross-venue pairs (${res.health.pred_poly_markets} Polymarket / ${res.health.pred_kalshi_markets} Kalshi)`,
      );
    }
    if (res.dry_run && res.quotes?.length) {
      const q = res.quotes[0];
      lines.push(`Live 402 quote: $${q.price_usd} ${q.asset_name} on ${q.network} -> ${q.payTo}`);
      lines.push("Set PULSE402_PRIVATE_KEY to pay automatically via x402 USDC on Base.");
    } else if (res.alerts?.length) {
      lines.push(`Scanned ${res.pairs_scanned} pairs -> ${res.alerts.length} alert(s) >= ${res.thresholds.min_spread_bps} bps net:`);
      for (const a of res.alerts) {
        lines.push(`  • [${a.net_executable_spread_bps} bps net] ${a.title} (${a.best_direction ?? "n/a"}, liq $${a.min_top_liquidity_usd})`);
      }
      if (res.orderbook_check) {
        const ob = res.orderbook_check;
        lines.push(
          `  Orderbook (${ob.venue}:${ob.market_id}): bid ${ob.best_bid} / ask ${ob.best_ask}, 2% depth $${ob.bid_depth_2pct_usd} bid / $${ob.ask_depth_2pct_usd} ask`,
        );
      }
    } else if (!res.error) {
      lines.push(`Scanned ${res.pairs_scanned} pairs -> 0 alerts above ${res.thresholds.min_spread_bps} bps net.`);
    }
  } else if (res.mode === "gatekeeper") {
    if (res.health?.status === "ok") {
      lines.push(`Health: OK · ${res.health.indexed_mints} mints / ${res.health.indexed_deployers} deployers indexed`);
    }
    lines.push(`Mint: ${res.mint}`);
    lines.push(`Decision: ${res.decision}`);
    if (res.dry_run && res.quotes?.length) {
      for (const q of res.quotes) {
        lines.push(`Live 402 quote [${q.endpoint}]: $${q.price_usd} ${q.asset_name} on ${q.network}`);
      }
      lines.push("Set PULSE402_PRIVATE_KEY to pay automatically via x402 USDC on Base.");
    } else {
      for (const r of res.reasons ?? []) lines.push(`  • ${r}`);
    }
  }

  if (res.refusals?.length) {
    for (const ref of res.refusals) lines.push(`SAFETY CAP REFUSAL [${ref.endpoint}]: ${ref.reason}`);
  }
  if (res.error) lines.push(`ERROR: ${res.error}`);
  if (res.budget) {
    lines.push(
      `Budget: spent $${res.budget.spent_usd} / max $${res.budget.max_usd_per_run} (quoted $${res.budget.quoted_usd}, remaining $${res.budget.remaining_usd})`,
    );
  }
  return lines.join("\n");
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    console.error(HELP);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    console.log(HELP);
    return;
  }

  const res =
    opts.mode === "spreads"
      ? await runSpreadsAgent(opts, env)
      : await runGatekeeperAgent(opts, env);

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(formatReport(res));
  }
}
