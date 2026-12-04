"use strict";
/* TailScout — explainable, deterministic research agent for Solana long-tail tokens.
   Data: GeckoTerminal API (CoinGecko onchain) + CoinGecko public API. No API key required.
   Pipeline: Identify -> Fetch -> Measure -> Reason -> Answer. Every claim cites a fetched number. */

const GT = "https://api.geckoterminal.com/api/v2";
const CG = "https://api.coingecko.com/api/v3";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const CACHE_TTL = 60_000;
const cache = new Map(); // url -> {at, data}

const $ = (id) => document.getElementById(id);
const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const isNum = (v) => Number.isFinite(v);
const clamp = (v, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, v));
const fmtUSD = (v) => {
  const n = num(v);
  if (!isNum(n)) return "n/a";
  if (n !== 0 && Math.abs(n) < 0.01) {
    // Plain decimal with 3 significant digits — never "$4.33e-5".
    const dec = Math.min(15, Math.max(0, -Math.floor(Math.log10(Math.abs(n))) + 2));
    return "$" + n.toFixed(dec).replace(/0+$/, "").replace(/\.$/, ".0");
  }
  return "$" + n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 2 });
};
const fmtPct = (v) => {
  const n = num(v);
  return isNum(n) ? (n > 0 ? "+" : "") + n.toFixed(2) + "%" : "n/a";
};
const fmtInt = (v) => (isNum(num(v)) ? Math.round(num(v)).toLocaleString("en-US") : "n/a");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const solscanToken = (a) => `https://solscan.io/token/${a}`;
const solscanPool = (a) => `https://solscan.io/account/${a}`;
const ageDays = (iso) => {
  const t = Date.parse(iso);
  return isNum(t) ? (Date.now() - t) / 86_400_000 : NaN;
};
const ageLabel = (iso) => {
  const d = ageDays(iso);
  if (!isNum(d)) return "unknown age";
  if (d < 1 / 24) return Math.max(1, Math.round(d * 1440)) + "m old";
  if (d < 1) return Math.round(d * 24) + "h old";
  return Math.round(d) + "d old";
};
const relTokenAddress = (pool, fallbackIdx = "base_token") => {
  const id = pool?.relationships?.[fallbackIdx]?.data?.id || "";
  return id.startsWith("solana_") ? id.slice(7) : "";
};

async function fetchJSON(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.data;
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new Error("Network error reaching CoinGecko/GeckoTerminal — check your connection and try again.");
  }
  if (res.status === 429) throw new Error("Rate-limited by the free CoinGecko/GeckoTerminal API (HTTP 429). Wait ~30 seconds and try again — results are cached for 60s to help.");
  if (res.status === 404) throw new Error("Not found on Solana via GeckoTerminal (HTTP 404). Check the mint address, or try a token name/symbol instead.");
  if (!res.ok) throw new Error(`CoinGecko/GeckoTerminal returned HTTP ${res.status}. Please try again shortly.`);
  const data = await res.json();
  cache.set(url, { at: Date.now(), data });
  return data;
}

/* ---------- Measure: deterministic scores 0-100 ---------- */
function measure(tokenAttr, pool) {
  const a = pool?.attributes || {};
  const pc = a.price_change_percentage || {};
  const tx = (a.transactions || {}).h24 || {};
  const vol = (a.volume_usd || {});
  const reserve = num(a.reserve_in_usd);
  const h1 = num(pc.h1), h6 = num(pc.h6), h24 = num(pc.h24);
  const changes = ["m5", "m15", "m30", "h1", "h6", "h24"].map((k) => num(pc[k])).filter(isNum);
  const spread = changes.length ? Math.max(...changes) - Math.min(...changes) : NaN;

  // Momentum: weighted price change mapped through tanh so extremes saturate.
  const wParts = [[h1, 0.2], [h6, 0.3], [h24, 0.5]].filter(([v]) => isNum(v));
  const wSum = wParts.reduce((s, [, w]) => s + w, 0) || 1;
  const weighted = wParts.reduce((s, [v, w]) => s + v * w, 0) / wSum;
  const momentum = clamp(Math.round(50 + 50 * Math.tanh(weighted / 20)));

  // Activity: log-scale blend of 24h volume, transactions and unique traders.
  const volH24 = num(vol.h24), txTotal = (num(tx.buys) || 0) + (num(tx.sells) || 0), traders = num(tx.unique_traders);
  const actParts = [];
  if (isNum(volH24)) actParts.push(clamp((Math.log10(volH24 + 1) - 2) / 5 * 100));
  if (txTotal > 0) actParts.push(clamp((Math.log10(txTotal + 1) - 1) / 3.5 * 100));
  if (isNum(traders)) actParts.push(clamp((Math.log10(traders + 1) - 1) / 3 * 100));
  const activity = actParts.length ? Math.round(actParts.reduce((s, v) => s + v, 0) / actParts.length) : 0;

  // Liquidity: log scale, $1k -> 0, $1M -> 100.
  const liquidity = isNum(reserve) && reserve > 0 ? Math.round(clamp((Math.log10(reserve) - 3) / 3 * 100)) : 0;
  const liqTier = !isNum(reserve) ? "unknown" : reserve < 10_000 ? "fragile (<$10k)" : reserve < 50_000 ? "thin (<$50k)" : reserve < 250_000 ? "moderate (<$250k)" : "deep (≥$250k)";

  // Buy pressure h24.
  const buys = num(tx.buys) || 0, sells = num(tx.sells) || 0;
  const buyPressure = buys + sells > 0 ? buys / (buys + sells) : NaN;

  // Risk (higher = riskier): thin liquidity + young pool + volatility + one-sided flow + few traders.
  const age = ageDays(a.pool_created_at);
  let risk = 0;
  risk += (100 - liquidity) * 0.35;
  risk += !isNum(age) ? 15 : age < 1 ? 30 : age < 7 ? 22 : age < 30 ? 12 : 4;
  if (isNum(spread)) risk += clamp(spread / 3, 0, 20);
  if (isNum(buyPressure)) risk += Math.abs(buyPressure - 0.5) * 20; // 0..10
  if (isNum(traders)) risk += traders < 20 ? 10 : traders < 100 ? 5 : 0;
  risk = Math.round(clamp(risk));

  // Signal label from rules, in priority order.
  let signal;
  if (isNum(reserve) && reserve < 10_000) signal = "Avoid — paper-thin liquidity";
  else if (isNum(h24) && h24 <= -20) signal = "Cooling — sharp 24h drop";
  else if (momentum >= 65 && risk >= 55) signal = "Hot but fragile";
  else if (momentum >= 65) signal = "Hot — strong momentum, manageable risk";
  else if (momentum <= 35) signal = "Cooling";
  else signal = "Steady";

  return { momentum, activity, liquidity, risk, signal, weighted, spread, buyPressure, reserve, liqTier, age, h1, h6, h24, volH24, txTotal, traders, buys, sells };
}

/* ---------- Agent pipeline ---------- */
let currentQuestion = "Summarise this token";
let lastAnalysis = null;

function logStep(steps, stage, text) {
  steps.push({ stage, text });
  const li = document.createElement("li");
  li.innerHTML = `<span class="step-stage">${esc(stage)}:</span> ${esc(text)}`;
  $("stepsLog").appendChild(li);
}

async function identify(input, steps) {
  const raw = input.trim();
  if (!raw) throw new Error("Paste a Solana token address (or a token name) first.");
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) {
    logStep(steps, "Identify", `Input looks like a Solana mint address: ${raw}`);
    return raw;
  }
  logStep(steps, "Identify", `Input "${raw}" is not an address — searching GeckoTerminal pools by name/symbol…`);
  const s = await fetchJSON(`${GT}/search/pools?query=${encodeURIComponent(raw)}&network=solana`);
  const first = (s.data || [])[0];
  const addr = first && relTokenAddress(first);
  if (!addr) {
    // Fall back to CoinGecko name search for a clear error path.
    await fetchJSON(`${CG}/search?query=${encodeURIComponent(raw)}`).catch(() => null);
    throw new Error(`No Solana pool found for "${raw}". Try the exact mint address instead.`);
  }
  logStep(steps, "Identify", `Resolved "${raw}" → mint ${addr} via top pool "${first.attributes.name}".`);
  return addr;
}

let analyseBusy = false;
async function analyse(input) {
  if (analyseBusy) return; // prevent interleaved steps/renders from concurrent runs (radar clicks etc.)
  analyseBusy = true;
  const steps = [];
  $("stepsLog").innerHTML = "";
  $("answerCard").classList.remove("hidden");
  $("stepsPanel").open = true;
  $("answerSections").innerHTML = "<p class='muted'>Agent working…</p>";
  $("tokenHead").innerHTML = ""; $("signalBadge").textContent = ""; $("scoreBars").innerHTML = "";
  $("analyseBtn").disabled = true;
  try {
    const address = await identify(input, steps);

    logStep(steps, "Fetch", `GET /networks/solana/tokens/${address} (GeckoTerminal)`);
    const tok = await fetchJSON(`${GT}/networks/solana/tokens/${address}`);
    const t = tok?.data?.attributes;
    if (!t) throw new Error("Token not found on Solana via GeckoTerminal. Check the mint address.");
    logStep(steps, "Fetch", `Token: ${t.name} (${t.symbol}) — price ${fmtUSD(t.price_usd)}, 24h volume ${fmtUSD(t.volume_usd?.h24)}.`);

    logStep(steps, "Fetch", `GET /networks/solana/tokens/${address}/pools — picking the deepest pool where this token is the base token.`);
    const poolsRes = await fetchJSON(`${GT}/networks/solana/tokens/${address}/pools`);
    const pools = poolsRes.data || [];
    const basePools = pools.filter((p) => relTokenAddress(p) === address);
    const candidates = basePools.length ? basePools : pools;
    const pool = candidates.slice().sort((x, y) => (num(y.attributes.reserve_in_usd) || 0) - (num(x.attributes.reserve_in_usd) || 0))[0];
    if (!pool) throw new Error("No liquidity pools found for this token on Solana — it may be untraded.");
    const pa = pool.attributes;
    logStep(steps, "Fetch", `Top pool: ${pa.name} on ${pool.relationships?.dex?.data?.id || "unknown DEX"} — reserve ${fmtUSD(pa.reserve_in_usd)}, created ${pa.pool_created_at || "unknown"}.`);

    let cgInfo = null;
    if (t.coingecko_coin_id) {
      try {
        logStep(steps, "Fetch", `GET /coins/${t.coingecko_coin_id} (CoinGecko) for categories/description — optional enrichment.`);
        cgInfo = await fetchJSON(`${CG}/coins/${encodeURIComponent(t.coingecko_coin_id)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`);
        logStep(steps, "Fetch", `CoinGecko profile loaded: categories ${(cgInfo.categories || []).filter(Boolean).slice(0, 3).join(", ") || "none listed"}.`);
      } catch (e) {
        logStep(steps, "Fetch", "CoinGecko profile enrichment unavailable (rate limit or no profile) — continuing with onchain data only.");
      }
    }

    const m = measure(t, pool);
    logStep(steps, "Measure", `Momentum ${m.momentum}/100 (weighted h1/h6/h24 change ${fmtPct(m.weighted)}); Activity ${m.activity}/100 (${fmtInt(m.txTotal)} txns, ${fmtInt(m.traders)} unique traders, ${fmtUSD(m.volH24)} vol h24 in top pool).`);
    logStep(steps, "Measure", `Liquidity ${m.liquidity}/100 — ${m.liqTier}, reserve ${fmtUSD(m.reserve)}. Buy pressure h24: ${isNum(m.buyPressure) ? Math.round(m.buyPressure * 100) + "% buys" : "n/a"} (${fmtInt(m.buys)} buys / ${fmtInt(m.sells)} sells). Pool age: ${isNum(m.age) ? m.age.toFixed(1) + " days" : "unknown"}. Volatility spread (m5–h24): ${isNum(m.spread) ? m.spread.toFixed(1) + " pts" : "n/a"}.`);
    logStep(steps, "Reason", `Applying rules → Risk ${m.risk}/100 and signal "${m.signal}". Question focus: "${currentQuestion}".`);
    logStep(steps, "Answer", "Composing the sourced answer below — every bullet carries the number it rests on.");

    lastAnalysis = { address, t, pool, m, cgInfo };
    renderAnswer(lastAnalysis);
  } catch (e) {
    $("answerSections").innerHTML = `<div class="error">${esc(e.message)}</div>`;
    logStep(steps, "Error", e.message);
  } finally {
    $("analyseBtn").disabled = false;
    analyseBusy = false;
  }
}

function renderAnswer({ address, t, pool, m, cgInfo }) {
  const pa = pool.attributes;
  const dex = pool.relationships?.dex?.data?.id || "unknown DEX";
  const cats = (cgInfo?.categories || []).filter(Boolean).slice(0, 4);
  const descFull = (cgInfo?.description?.en || "").replace(/<[^>]+>/g, "").trim();
  const desc = descFull.slice(0, 280);

  $("tokenHead").innerHTML = `
    <div class="token-title">
      ${t.image_url ? `<img src="${esc(t.image_url)}" alt="" onerror="this.remove()">` : ""}
      <div>
        <h3>${esc(t.name)} <span class="muted">(${esc(t.symbol)})</span></h3>
        <div class="small muted">Mint <a href="${solscanToken(address)}" target="_blank" rel="noopener">${esc(address)}</a>
        · Top pool <a href="${solscanPool(pa.address)}" target="_blank" rel="noopener">${esc(pa.name)}</a> on ${esc(dex)}</div>
      </div>
    </div>`;
  const badge = $("signalBadge");
  badge.textContent = m.signal;
  badge.className = "signal" + (m.signal.startsWith("Avoid") || m.signal.startsWith("Cooling — sharp") ? " bad" : m.signal.startsWith("Hot —") || m.signal === "Steady" ? " good" : "");

  const bar = (label, v, cls = "") => `<div class="score"><label><span>${label}</span><span>${v}/100</span></label><div class="bar ${cls}"><div style="width:${v}%"></div></div></div>`;
  $("scoreBars").innerHTML = bar("Momentum", m.momentum) + bar("Activity", m.activity) + bar("Liquidity", m.liquidity) + bar("Risk (higher = riskier)", m.risk, "risk");

  const li = (arr) => `<ul>${arr.filter(Boolean).map((x) => `<li>${x}</li>`).join("")}</ul>`;
  const sections = [
    ["Snapshot", li([
      `Price <strong>${fmtUSD(t.price_usd)}</strong>; FDV ${fmtUSD(t.fdv_usd)}; market cap ${fmtUSD(t.market_cap_usd)} (GeckoTerminal token endpoint).`,
      `Top pool ${esc(pa.name)} on ${esc(dex)} holds <strong>${fmtUSD(m.reserve)}</strong> in reserve — liquidity tier: ${esc(m.liqTier)}.`,
      cats.length ? `CoinGecko categories: ${esc(cats.join(", "))}.` : null,
      desc ? `CoinGecko description (truncated): “${esc(desc)}${descFull.length > 280 ? "…" : ""}”` : null,
    ])],
    ["What changed", li([
      `Price change in top pool: 1h ${fmtPct(m.h1)}, 6h ${fmtPct(m.h6)}, 24h ${fmtPct(m.h24)} — weighted momentum input ${fmtPct(m.weighted)} → Momentum score ${m.momentum}/100.`,
      `Top-pool 24h volume ${fmtUSD(m.volH24)} across ${fmtInt(m.txTotal)} transactions by ${fmtInt(m.traders)} unique traders → Activity score ${m.activity}/100.`,
      `Order flow h24: ${fmtInt(m.buys)} buys vs ${fmtInt(m.sells)} sells = ${isNum(m.buyPressure) ? Math.round(m.buyPressure * 100) + "% buy pressure" : "n/a"}.`,
    ])],
    ["Why it matters", li([
      m.momentum >= 65 ? `Momentum is elevated (${m.momentum}/100): moves in long-tail tokens this fast usually attract copy-trading and snipers — attention, not fundamentals, is the driver until volume proves otherwise.` :
      m.momentum <= 35 ? `Momentum is weak (${m.momentum}/100): the token is drifting or selling off on the data above, so there is no live catalyst visible in CoinGecko data right now.` :
      `Momentum is mid-range (${m.momentum}/100): no extreme move in either direction in the fetched windows — this is a watch, not a chase.`,
      `Liquidity is ${esc(m.liqTier)} at ${fmtUSD(m.reserve)}: that reserve is what actually absorbs buys/sells — it caps how much size can enter or exit without moving the price.`,
      currentQuestion === "Why is it moving?" ? `Direct answer to “Why is it moving?”: the fetched drivers are the ${fmtPct(m.h24)} 24h move, ${fmtUSD(m.volH24)} of top-pool volume and ${isNum(m.buyPressure) ? Math.round(m.buyPressure * 100) + "%" : "n/a"} buy pressure — TailScout reports only these onchain drivers, not off-chain news or social causes it cannot see.` : null,
    ])],
    ["Risks", li([
      `Risk score <strong>${m.risk}/100</strong> (higher = riskier), built from liquidity (35%), pool age, volatility spread ${isNum(m.spread) ? m.spread.toFixed(1) + " pts" : "n/a"}, flow imbalance and trader count.`,
      isNum(m.reserve) && m.reserve < 50_000 ? `⚠️ Reserve is only ${fmtUSD(m.reserve)} — thin liquidity means large slippage and easy price manipulation.` : null,
      isNum(m.age) && m.age < 7 ? `⚠️ Top pool is only ${m.age.toFixed(1)} days old (created ${esc(pa.pool_created_at)}) — pools under 7 days carry elevated rug/exit risk.` : `Top pool age: ${isNum(m.age) ? m.age.toFixed(1) + " days" : "unknown"} (created ${esc(pa.pool_created_at || "unknown")}).`,
      isNum(m.traders) && m.traders < 20 ? `⚠️ Only ${fmtInt(m.traders)} unique traders in 24h — a handful of wallets can dominate this market.` : null,
      currentQuestion === "Is this safe?" ? `Direct answer to “Is this safe?”: no long-tail token is “safe”. On the numbers above TailScout rates risk at ${m.risk}/100 with liquidity tier “${esc(m.liqTier)}” — treat anything beyond a small, loss-tolerant position as speculation.` : null,
    ])],
    ["Next steps", li([
      `Verify the mint and pool yourself on Solscan: <a href="${solscanToken(address)}" target="_blank" rel="noopener">token</a> · <a href="${solscanPool(pa.address)}" target="_blank" rel="noopener">pool</a>.`,
      `Add it to the watchlist below and re-check — TailScout flags any move &gt;10% from the price you saw here (${fmtUSD(t.price_usd)}).`,
      isNum(m.reserve) && m.reserve < 50_000 ? `If you still engage, size for the ${fmtUSD(m.reserve)} reserve: small test amounts first, expect slippage, and pre-plan an exit.` : `Re-run this analysis after the next hour candle — the h1/h6 inputs above are the fastest-moving signals.`,
      `Cross-check the token's CoinGecko page${t.coingecko_coin_id ? ` (id: ${esc(t.coingecko_coin_id)})` : ""} and the project's own channels before trusting any claim not in this data.`,
    ])],
  ];
  $("answerSections").innerHTML = sections.map(([h, b]) => `<div class="answer-section"><h4>${h}</h4>${b}</div>`).join("");
}

/* ---------- Radar & New Pools ---------- */
let radarData = [], newPoolsData = [];

function poolRow(p) {
  const a = p.attributes, base = relTokenAddress(p);
  const tr = document.createElement("tr");
  tr.innerHTML = `<td><strong>${esc(a.name)}</strong><br><span class="muted small">${esc(p.relationships?.dex?.data?.id || "")}</span></td>
    <td>${fmtUSD(a.base_token_price_usd)}</td>
    <td class="${num(a.price_change_percentage?.h24) >= 0 ? "pos" : "neg"}">${fmtPct(a.price_change_percentage?.h24)}</td>
    <td>${fmtUSD(a.volume_usd?.h24)}</td><td>${fmtUSD(a.reserve_in_usd)}</td><td>${ageLabel(a.pool_created_at)}</td>`;
  tr.title = "Click to analyse " + (base || a.name);
  tr.addEventListener("click", () => { if (base) { $("addressInput").value = base; analyse(base); window.scrollTo({ top: 0, behavior: "smooth" }); } });
  return tr;
}

async function loadRadar() {
  $("radarStatus").textContent = "Loading live trending pools…";
  try {
    const r = await fetchJSON(`${GT}/networks/solana/trending_pools?page=1`);
    radarData = r.data || [];
    const body = $("radarBody"); body.innerHTML = "";
    radarData.slice(0, 15).forEach((p) => body.appendChild(poolRow(p)));
    $("radarTable").classList.remove("hidden");
    $("radarStatus").textContent = `${radarData.length} trending Solana pools loaded (showing 15). Data by CoinGecko API.`;
    fillExampleChips();
  } catch (e) { $("radarStatus").innerHTML = `<span class="neg">${esc(e.message)}</span>`; }
}

async function loadNewPools() {
  $("newStatus").textContent = "Loading newest pools…";
  try {
    const r = await fetchJSON(`${GT}/networks/solana/new_pools?page=1`);
    newPoolsData = r.data || [];
    const list = $("newPoolsList"); list.innerHTML = "";
    newPoolsData.slice(0, 12).forEach((p) => {
      const a = p.attributes, base = relTokenAddress(p), reserve = num(a.reserve_in_usd);
      const div = document.createElement("div");
      div.className = "pool-item";
      div.innerHTML = `<h4>${esc(a.name)}</h4>
        <div class="small muted">${esc(p.relationships?.dex?.data?.id || "")} · ${ageLabel(a.pool_created_at)}</div>
        <div class="small">Price ${fmtUSD(a.base_token_price_usd)} · Liq ${fmtUSD(a.reserve_in_usd)} · 24h vol ${fmtUSD(a.volume_usd?.h24)}</div>
        ${!isNum(reserve) || reserve < 10_000 ? `<div class="warn-tag">⚠ Paper-thin / unknown liquidity — extreme risk</div>` : ageDays(a.pool_created_at) < 1 ? `<div class="warn-tag">⚠ Pool under 24h old — extreme risk</div>` : ""}`;
      div.addEventListener("click", () => { if (base) { $("addressInput").value = base; analyse(base); window.scrollTo({ top: 0, behavior: "smooth" }); } });
      list.appendChild(div);
    });
    $("newStatus").textContent = `${newPoolsData.length} newest Solana pools loaded (showing 12). Data by CoinGecko API.`;
  } catch (e) { $("newStatus").innerHTML = `<span class="neg">${esc(e.message)}</span>`; }
}

function fillExampleChips() {
  const wrap = $("exampleChips"); wrap.innerHTML = "";
  const mk = (label, addr) => {
    const b = document.createElement("button");
    b.className = "chip"; b.textContent = label;
    b.addEventListener("click", () => { $("addressInput").value = addr; analyse(addr); });
    wrap.appendChild(b);
  };
  mk("SOL (Wrapped SOL)", SOL_MINT);
  const first = radarData[0] && relTokenAddress(radarData[0]);
  if (first) mk(`Trending now: ${radarData[0].attributes.name}`, first);
}

/* ---------- Watchlist (localStorage) ---------- */
const WKEY = "tailscout_watchlist";
const getWatch = () => { try { return JSON.parse(localStorage.getItem(WKEY)) || []; } catch { return []; } };
const setWatch = (w) => { try { localStorage.setItem(WKEY, JSON.stringify(w)); } catch { /* storage unavailable (private mode / file://) — watchlist simply won't persist */ } };

function renderWatch() {
  const w = getWatch(), box = $("watchList");
  if (!w.length) { box.innerHTML = "<p class='muted small'>No tokens yet — analyse one and add it.</p>"; return; }
  box.innerHTML = "";
  w.forEach((item, i) => {
    const div = document.createElement("div");
    div.className = "watch-item";
    div.innerHTML = `<span><strong>${esc(item.symbol || "")}</strong> ${esc(item.name || "")}<br>
      <span class="muted small">Added at ${fmtUSD(item.price)} · <a href="${solscanToken(item.address)}" target="_blank" rel="noopener">Solscan</a></span>
      <span class="flag" data-flag></span><span class="small muted" data-now></span></span>`;
    const rm = document.createElement("button"); rm.textContent = "Remove";
    rm.addEventListener("click", () => { const x = getWatch(); x.splice(i, 1); setWatch(x); renderWatch(); });
    const an = document.createElement("button"); an.textContent = "Analyse";
    an.addEventListener("click", () => { $("addressInput").value = item.address; analyse(item.address); window.scrollTo({ top: 0, behavior: "smooth" }); });
    const right = document.createElement("span"); right.append(an, " ", rm);
    div.appendChild(right); box.appendChild(div);
  });
}

async function recheckWatch() {
  const w = getWatch(); if (!w.length) return;
  $("recheckBtn").disabled = true;
  const items = $("watchList").querySelectorAll(".watch-item");
  for (let i = 0; i < w.length; i++) {
    const flagEl = items[i]?.querySelector("[data-flag]"), nowEl = items[i]?.querySelector("[data-now]");
    try {
      const r = await fetchJSON(`${GT}/networks/solana/tokens/${w[i].address}`);
      const now = num(r?.data?.attributes?.price_usd), then = num(w[i].price);
      if (isNum(now) && isNum(then) && then > 0) {
        const chg = (now - then) / then * 100;
        if (nowEl) nowEl.textContent = ` · Now ${fmtUSD(now)} (${fmtPct(chg)})`;
        if (flagEl) flagEl.textContent = Math.abs(chg) > 10 ? ` ⚠ Moved ${fmtPct(chg)} since added` : "";
      }
    } catch (e) { if (flagEl) flagEl.textContent = " ⚠ Re-check failed (rate limit?)"; }
  }
  $("recheckBtn").disabled = false;
}

/* ---------- Daily Brief ---------- */
function generateBrief() {
  if (!radarData.length && !newPoolsData.length) { alert("Radar data has not loaded yet — wait for the tables, then try again."); return; }
  const lines = [];
  lines.push("TAIL SCOUT — DAILY BRIEF (Solana long tail)");
  lines.push(new Date().toUTCString());
  lines.push("Data by CoinGecko API (GeckoTerminal). Not financial advice.");
  lines.push("");
  lines.push("TOP TRENDING POOLS (by GeckoTerminal trending rank):");
  radarData.slice(0, 5).forEach((p, i) => {
    const a = p.attributes;
    lines.push(`${i + 1}. ${a.name} — price ${fmtUSD(a.base_token_price_usd)}, 24h ${fmtPct(a.price_change_percentage?.h24)}, vol ${fmtUSD(a.volume_usd?.h24)}, liquidity ${fmtUSD(a.reserve_in_usd)}, pool age ${ageLabel(a.pool_created_at)}`);
  });
  const movers = radarData.slice().filter((p) => isNum(num(p.attributes.price_change_percentage?.h24))).sort((x, y) => Math.abs(num(y.attributes.price_change_percentage.h24)) - Math.abs(num(x.attributes.price_change_percentage.h24))).slice(0, 3);
  lines.push("", "BIGGEST 24H MOVERS IN THE RADAR:");
  movers.forEach((p) => lines.push(`• ${p.attributes.name}: ${fmtPct(p.attributes.price_change_percentage?.h24)} (liquidity ${fmtUSD(p.attributes.reserve_in_usd)})`));
  lines.push("", `NEW POOLS: ${newPoolsData.length} newest Solana pools tracked; youngest: ${newPoolsData[0] ? newPoolsData[0].attributes.name + " (" + ageLabel(newPoolsData[0].attributes.pool_created_at) + ")" : "n/a"}. New pools = highest rug risk; verify on Solscan before touching.`);
  lines.push("", "Generated by TailScout Agent — deterministic rules over live CoinGecko data.");
  const out = $("briefOut");
  out.value = lines.join("\n");
  out.classList.remove("hidden"); $("copyBriefBtn").classList.remove("hidden");
}

/* ---------- Wiring ---------- */
document.querySelectorAll(".preset").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".preset").forEach((x) => x.classList.remove("active"));
  b.classList.add("active"); currentQuestion = b.dataset.q; $("currentQuestion").textContent = currentQuestion;
}));
$("analyseBtn").addEventListener("click", () => {
  const v = $("addressInput").value;
  if (!v.trim()) { $("askError").textContent = "Paste a Solana token address (or a token name) first."; $("askError").classList.remove("hidden"); return; }
  $("askError").classList.add("hidden"); analyse(v);
});
$("addressInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("analyseBtn").click(); });
$("addWatchBtn").addEventListener("click", () => {
  if (!lastAnalysis) return;
  const w = getWatch();
  if (w.some((x) => x.address === lastAnalysis.address)) { alert("Already in your watchlist."); return; }
  w.push({ address: lastAnalysis.address, name: lastAnalysis.t.name, symbol: lastAnalysis.t.symbol, price: num(lastAnalysis.t.price_usd), addedAt: Date.now() });
  setWatch(w); renderWatch(); alert("Added to watchlist.");
});
$("refreshRadarBtn").addEventListener("click", () => { cache.delete(`${GT}/networks/solana/trending_pools?page=1`); loadRadar(); });
$("refreshNewBtn").addEventListener("click", () => { cache.delete(`${GT}/networks/solana/new_pools?page=1`); loadNewPools(); });
$("recheckBtn").addEventListener("click", recheckWatch);
$("briefBtn").addEventListener("click", generateBrief);
$("copyBriefBtn").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("briefOut").value); $("copyBriefBtn").textContent = "Copied ✓"; setTimeout(() => $("copyBriefBtn").textContent = "Copy brief", 1500); }
  catch { $("briefOut").select(); document.execCommand("copy"); }
});

renderWatch();
loadRadar();
loadNewPools();
