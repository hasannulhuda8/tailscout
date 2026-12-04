# TailScout Agent

**An explainable AI research agent for Solana long-tail tokens.**
Paste a Solana token mint address (or pick one from the live radar), ask a question, and TailScout fetches live CoinGecko data, reasons in transparent steps, and answers — what the token is, what changed, why it matters, what the risks are, and what to do next — with **every claim tied to a number and the endpoint it came from**.

Built for the **Superteam Earn "Long Tail" hackathon — AI Agents track** (CoinGecko API × Superteam, on Solana), built new during **1–15 December 2026**.

## What it does

- **Ask the agent** — Solana mint address (or a token name/symbol, resolved via GeckoTerminal pool search) + preset questions ("Is this safe?", "Why is it moving?", "Summarise this token").
- **Transparent agent pipeline** — Identify → Fetch → Measure → Reason → Answer, with a visible step log showing each API call and finding.
- **Deterministic scores (0–100)** — Momentum (weighted h1/h6/h24 price change), Activity (volume / transactions / unique traders, log scale), Liquidity (reserve USD, log scale with plain-language tiers), and Risk (liquidity, pool age, volatility spread, flow imbalance, trader count). A rule engine derives the signal label — e.g. *"Hot but fragile"*, *"Steady"*, *"Cooling"*, *"Avoid — paper-thin liquidity"*. No black-box model, no invented numbers.
- **Sourced answer sections** — Snapshot / What changed / Why it matters / Risks / Next steps.
- **Long-Tail Radar** — live trending Solana pools; click any row to analyse that token.
- **New Pools watch** — newest Solana pools with age and liquidity warnings.
- **Watchlist** — localStorage only; re-check re-fetches live prices and flags moves > 10%.
- **Daily Brief** — one click generates a copyable plain-text brief from the live radar + new-pool data.

## How to run

No build step, no dependencies. Any static server works:

```bash
cd tailscout
python3 -m http.server 8000
# open http://localhost:8000
```

Or deploy the folder as-is to GitHub Pages / any static host. (Opening `index.html` directly also works in most browsers; a static server is recommended so `fetch` behaves consistently.)

No API key is required — the core uses the free, key-less GeckoTerminal and CoinGecko public APIs. An optional CoinGecko Analyst key is documented in `.env.example` for a future server proxy; the static app never needs or contains a key. **Never commit an API key.**

## Architecture

```
index.html   — all screens (Ask, Answer, Radar, New Pools, Watchlist, Daily Brief)
styles.css   — dark, responsive UI, system font stack, zero external assets
app.js       — vanilla JS: fetch layer (60s in-memory cache, graceful 429/404 handling),
               the deterministic Measure/Reason engine, rendering, watchlist, brief
```

The "agent" is a deterministic in-browser pipeline, deliberately transparent for judging:
it shows its steps, its inputs, its formulas and its rule-derived conclusion, so a reviewer can reproduce every number from the cited endpoints.

## API endpoints used (all live, verified 2026-12-02, no key)

GeckoTerminal API (CoinGecko's onchain API), base `https://api.geckoterminal.com/api/v2`:

| Endpoint | Used for |
|---|---|
| `GET /networks/solana/tokens/{address}` | Token price, FDV, market cap, 24h volume, image, `coingecko_coin_id` |
| `GET /networks/solana/tokens/{address}/pools` | Top pool: reserve, volume, price-change %, transactions (buys/sells/unique traders), `pool_created_at` |
| `GET /networks/solana/trending_pools?page=1` | Long-Tail Radar |
| `GET /networks/solana/new_pools?page=1` | New Pools watch |
| `GET /search/pools?query={q}&network=solana` | Name/symbol → mint resolution fallback |

CoinGecko public API, base `https://api.coingecko.com/api/v3`:

| Endpoint | Used for |
|---|---|
| `GET /coins/{id}` (when `coingecko_coin_id` exists) | Categories + description enrichment (optional, failure tolerated) |
| `GET /search?query=` | Name-resolution fallback path |

## How CoinGecko + Solana power it

Every number in the app is Solana onchain market data served by CoinGecko: GeckoTerminal indexes Solana DEX pools (Raydium, Pump.fun, PumpSwap, Orca, …) and exposes token prices, pool reserves, transaction flow and pool creation times; the CoinGecko public API adds token identity (categories, description). TailScout's reasoning layer runs entirely on that data — Solana provides the long tail of tokens and pools, CoinGecko provides the data that makes it legible. Token and pool addresses link out to Solscan for independent verification. **"Data by CoinGecko API"** attribution appears in the header, on every data screen, and in the footer, as required.

## Demo script (≤ 3 minutes)

1. **(0:00)** Open the app — point at the header: TailScout, an explainable agent for the Solana long tail, "Data by CoinGecko API".
2. **(0:20)** Scroll the **Long-Tail Radar** — live trending Solana pools from GeckoTerminal. Click a volatile row.
3. **(0:40)** The agent panel opens: expand **agent steps** — Identify → Fetch (token + pools endpoints) → Measure → Reason → Answer, each step with its numbers.
4. **(1:10)** Walk the scores (Momentum / Activity / Liquidity / Risk) and the signal label; read Snapshot → What changed → Risks, showing every claim carries a figure.
5. **(1:50)** Ask the preset **"Is this safe?"** on a thin, young pool — show the risk warnings (reserve, pool age, trader count) firing from the rules.
6. **(2:20)** Add the token to the **Watchlist**, hit re-check; glance at **New Pools** warnings; generate the **Daily Brief** and copy it.
7. **(2:50)** Close: deterministic, sourced, live CoinGecko data on Solana — no black box, no invented numbers.

## Notes & limits

- Free public APIs are rate-limited; the app caches responses for 60 s and shows a clear message on HTTP 429.
- Scores are heuristics for research triage, **not financial advice**. Long-tail tokens can lose all value.

## License

MIT — see `LICENSE`.
