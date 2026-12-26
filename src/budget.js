/**
 * Run-level USD spending guard for x402 agent executions.
 *
 * Enforces MAX_USD_PER_RUN across multiple paid calls in a single run.
 * Also computes the remaining per-call cap passed into pulse402-mcp/client
 * so the EIP-3009 signer refuses any server quote that would breach the run budget.
 */

export const DEFAULT_MAX_USD_PER_RUN = 0.10;

export class RunBudget {
  constructor(maxUsdPerRun = DEFAULT_MAX_USD_PER_RUN, perCallCapUsd = 0.05) {
    const maxRun = Number(maxUsdPerRun);
    const maxCall = Number(perCallCapUsd);
    if (!Number.isFinite(maxRun) || maxRun < 0) {
      throw new Error(`Invalid MAX_USD_PER_RUN: ${maxUsdPerRun} (expected a non-negative number)`);
    }
    if (!Number.isFinite(maxCall) || maxCall < 0) {
      throw new Error(`Invalid PULSE402_MAX_USD_PER_CALL: ${perCallCapUsd} (expected a non-negative number)`);
    }
    this.maxUsdPerRun = roundUsd(maxRun);
    this.perCallCapUsd = roundUsd(maxCall);
    this.spentUsd = 0;
    this.quotedUsd = 0;
    this.ledger = [];
  }

  remainingUsd() {
    return roundUsd(Math.max(0, this.maxUsdPerRun - this.spentUsd));
  }

  /** Effective per-call cap for the next x402 call, bounded by remaining run budget. */
  nextCallCapUsd() {
    return roundUsd(Math.min(this.perCallCapUsd, this.remainingUsd()));
  }

  /** Pre-flight check using an endpoint's list price before initiating a call. */
  canAfford(estimatedUsd) {
    return roundUsd(this.spentUsd + Number(estimatedUsd)) <= this.maxUsdPerRun + 1e-9;
  }

  /** Record a completed paid call or dry-run quote. */
  record(entry) {
    const usd = roundUsd(Number(entry.amountUsd ?? 0));
    if (entry.paid) {
      this.spentUsd = roundUsd(this.spentUsd + usd);
    } else if (entry.dryRun) {
      this.quotedUsd = roundUsd(this.quotedUsd + usd);
    }
    this.ledger.push({
      endpoint: entry.endpoint,
      amount_usd: usd,
      paid: Boolean(entry.paid),
      dry_run: Boolean(entry.dryRun),
      status: entry.status,
      transaction: entry.transaction ?? null,
    });
  }

  summary() {
    return {
      max_usd_per_run: this.maxUsdPerRun,
      spent_usd: this.spentUsd,
      quoted_usd: this.quotedUsd,
      remaining_usd: this.remainingUsd(),
      calls: this.ledger,
    };
  }
}

function roundUsd(n) {
  return Math.round(n * 1e6) / 1e6;
}
