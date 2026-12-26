# pulse402-arb-agent

Open-source, runnable example AI & trading agent powered by **[Pulse402](https://api.pulse402.com)** — pay-per-call **Polymarket vs. Kalshi executable spreads & order books** and **Solana pump.fun pre-buy risk signals**, settled automatically in **USDC on Base (`eip155:8453`)** via the **x402 protocol** (no API keys, no subscriptions).

Works out of the box in **60 seconds**:
- **Zero-key `--dry-run` mode** fetches live `/health` and live HTTP 402 payment quotes from `https://api.pulse402.com`.
- **Live x402 mode** signs EIP-3009 USDC authorizations automatically using [`pulse402-mcp/client`](https://www.npmjs.com/package/pulse402-mcp) when `PULSE402_PRIVATE_KEY` is set.
- **Hard `MAX_USD_PER_RUN` safety cap** (default `$0.10`) + per-call cap enforced *before* any cryptographic signature is created.

---

## What It Does

### 1. Polymarket vs. Kalshi Spread Scanner (`spreads`)
- Calls `GET /v1/prediction-markets/spreads` (**$0.02 USDC**) to scan matched cross-venue markets.
- Alerts on opportunities where `net_executable_spread_bps` (after taker fees on both legs) exceeds `--min-spread-bps`.
- Optional `--with-orderbook` flag calls `GET /v1/prediction-markets/orderbook/{venue}/{marketId}` (**$0.01 USDC**) to confirm 2% bid/ask USD depth on the top alert.

### 2. Solana pump.fun Pre-Buy Gatekeeper (`gatekeeper`)
- Calls `GET /v1/pump-regime` (**$0.01 USDC**) to check live `HOT / NORMAL / COLD` market regime.
- Calls `GET /v1/gatekeeper/{mint}` (**$0.02 USDC**) to fetch the pre-buy `PASS / CAUTION / AVOID` verdict and risk score.
- Automatically checks `GET /v1/deployer/{wallet}` (**$0.005 USDC**) and optionally `GET /v1/wallet/{address}/sniper-profile` (**$0.02 USDC**) before returning `BUY_ALLOWED`, `HOLD`, or `SKIP`.

---

## Quick Start (60 Seconds)

```bash
git clone https://github.com/Pedritos11/pulse402-arb-agent.git
cd pulse402-arb-agent
npm install

# 1. Dry-run (no wallet or private key needed — hits live API for health + 402 quote)
npm run demo:spreads
npm run demo:gatekeeper
```

### Example Output (`--dry-run`)

```text
=== Pulse402 Agent (spreads · DRY-RUN) ===
API: https://api.pulse402.com
Health: OK · 27 cross-venue pairs (292 Polymarket / 485 Kalshi)
Live 402 quote: $0.02 USD Coin on eip155:8453 -> 0x34631423F87A3BF135B131Aba13b41d137289e95
Set PULSE402_PRIVATE_KEY to pay automatically via x402 USDC on Base.
Budget: spent $0 / max $0.1 (quoted $0.02, remaining $0.1)
```

### Live x402 Mode (Pay-Per-Call USDC on Base)

Create a dedicated Base wallet with a small USDC balance (e.g. $1–$5 USDC; **no ETH needed** for gas — the x402 facilitator sponsors gas):

```bash
cp .env.example .env
# Set PULSE402_PRIVATE_KEY=0x... and MAX_USD_PER_RUN=0.10

# Scan Polymarket vs. Kalshi spreads >= 50 bps net + confirm top orderbook
PULSE402_PRIVATE_KEY=0x... node ./bin/pulse402-agent.js spreads --min-spread-bps 50 --with-orderbook

# Run pre-buy Solana pump.fun gatekeeper check on a token mint
PULSE402_PRIVATE_KEY=0x... node ./bin/pulse402-agent.js gatekeeper --mint <SOLANA_MINT>

# Machine-readable JSON for pipelines / cron / bots
PULSE402_PRIVATE_KEY=0x... node ./bin/pulse402-agent.js spreads --json
```

---

## Use Pulse402 Directly in Claude Desktop, Cursor, or AgentKit

### Option A: Remote Streamable HTTP MCP (Zero Install)

Pulse402 is published in the Official MCP Registry (`io.github.Pedritos11/pulse402`) and exposes a live Streamable HTTP MCP endpoint at `https://api.pulse402.com/mcp`:

```json
{
  "mcpServers": {
    "pulse402": {
      "url": "https://api.pulse402.com/mcp"
    }
  }
}
```

### Option B: Local MCP via `npx` (`pulse402-mcp`)

```json
{
  "mcpServers": {
    "pulse402": {
      "command": "npx",
      "args": ["-y", "pulse402-mcp"],
      "env": {
        "PULSE402_PRIVATE_KEY": "0x...",
        "PULSE402_MAX_USD_PER_CALL": "0.05"
      }
    }
  }
}
```

### Option C: Coinbase AgentKit (`pulse402-agentkit`)

```bash
npm install pulse402-agentkit
```

See [`Pedritos11/pulse402-agentkit`](https://github.com/Pedritos11/pulse402-agentkit) for full AgentKit `ActionProvider` examples.

---

## Testing

```bash
npm test
```

The test suite verifies:
1. Live `GET https://api.pulse402.com/health` and live HTTP 402 quotes (no key required).
2. Full mock `402 -> EIP-3009 sign -> 200` paid flows for both `spreads` (+ orderbook) and `gatekeeper` (+ deployer).
3. Hard safety-cap refusal before signing (both single-call over-cap and multi-call cumulative `MAX_USD_PER_RUN`).

---

## Links

- **Live API & Discovery:** [`https://api.pulse402.com/.well-known/x402`](https://api.pulse402.com/.well-known/x402) · [`/openapi.json`](https://api.pulse402.com/openapi.json) · [`/health`](https://api.pulse402.com/health)
- **Remote MCP:** `https://api.pulse402.com/mcp` (Official MCP Registry: `io.github.Pedritos11/pulse402`)
- **npm Packages:** [`pulse402-mcp`](https://www.npmjs.com/package/pulse402-mcp) · [`pulse402-agentkit`](https://www.npmjs.com/package/pulse402-agentkit)
- **GitHub:** [`Pedritos11/pulse402-mcp`](https://github.com/Pedritos11/pulse402-mcp) · [`Pedritos11/pulse402-agentkit`](https://github.com/Pedritos11/pulse402-agentkit)

## License

MIT — Copyright (c) 2026 Pedritos11
