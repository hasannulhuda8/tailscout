"use strict";
/* TailScout — explainable, deterministic research agent for Solana long-tail tokens.
   Data: GeckoTerminal API (CoinGecko onchain) + CoinGecko public API. No API key required.
   Pipeline: Identify -> Fetch -> Measure -> Reason -> Answer. Every claim cites a fetched number. */

const GT = "https://api.geckoterminal.com/api/v2";
const CG = "https://api.coingecko.com/api/v3";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const CACHE_TTL = 60_000;
const cache = new Map(); // url -> {at, data}
const initialMint = new URLSearchParams(window.location.search).get("mint");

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
  return globalThis.TailScore.scorePool(pool, Date.now());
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
    const securityTask = globalThis.TailSecurity.inspect(address, [pa.address].filter(Boolean)).catch((error) => ({ status: "failed", partial: true, flags: [], error: error.message }));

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
    const pendingAnalysis = { address, t, pool, m: { ...m, signal: "Checking security…" }, cgInfo, security: { status: "checking", partial: true, flags: [] } };
    lastAnalysis = pendingAnalysis;
    renderAnswer(pendingAnalysis);
    const [geckoSettled, securitySettled] = await Promise.allSettled([Promise.resolve(cgInfo), securityTask]);
    if (geckoSettled.status === "fulfilled") cgInfo = geckoSettled.value;
    const security = securitySettled.status === "fulfilled" ? securitySettled.value : { status: "failed", partial: true, flags: [], error: securitySettled.reason?.message };
    const securedRisk = globalThis.TailScore.applySecurity(m.risk, security);
    const securedScore = { ...m, risk: securedRisk.risk };
    securedScore.signal = globalThis.TailScore.securitySignal(securedScore, security);
    logStep(steps, "Reason", `Applying market and on-chain rules → Risk ${securedScore.risk}/100 and signal "${securedScore.signal}". Question focus: "${currentQuestion}".`);
    logStep(steps, "Answer", "Composing the sourced answer below — every bullet carries the number it rests on.");

    lastAnalysis = { address, t, pool, m: securedScore, cgInfo, security, securityReasons: securedRisk.reasons };
    renderAnswer(lastAnalysis);
  } catch (e) {
    $("answerSections").innerHTML = `<div class="error">${esc(e.message)}</div>`;
    logStep(steps, "Error", e.message);
  } finally {
    $("analyseBtn").disabled = false;
    analyseBusy = false;
  }
}

function renderAnswer({ address, t, pool, m, cgInfo, security = { status: "checking", partial: true, flags: [] }, securityReasons = [] }) {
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

  renderSecurity(security, securityReasons, address);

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

function renderSecurity(security, reasons, address) {
  const box = $("securityCard");
  const mint = security?.mint;
  const holders = security?.holders;
  if (security?.status === "checking") {
    box.innerHTML = `<h3>On-Chain Security</h3><p class="security-status">Checking security…</p><p class="muted small">Signal labels stay provisional until this check finishes.</p>`;
    return;
  }
  const gtInfo = security?.gtHoldersInfo;
  const gtHolderRow = gtInfo
    ? `<li><strong>Holder information:</strong> Holders: ${fmtInt(gtInfo.count)} · Top 10 hold ${Number(gtInfo.top10Pct).toFixed(2)}% (<a href="https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(address)}/info" target="_blank" rel="noopener">GeckoTerminal</a>, may include pool accounts; not used in Risk score)${gtInfo.lastUpdated ? ` · updated ${esc(gtInfo.lastUpdated)}` : ""}</li>`
    : "";
  if (!mint) {
    box.innerHTML = `<h3>On-Chain Security</h3><p class="security-status">Security check incomplete</p><p>${esc(security?.error || "On-chain check failed (public RPC may be busy). Try again.")}</p>${gtHolderRow ? `<ul>${gtHolderRow}</ul>` : ""}<a href="https://solscan.io/token/${encodeURIComponent(address)}" target="_blank" rel="noopener">Verify this mint on Solscan</a> <button id="retrySecurityBtn">Retry</button>`;
    $("retrySecurityBtn").addEventListener("click", () => analyse(address));
    return;
  }
  const sourceLink = `<a href="https://solana.com/docs/rpc" target="_blank" rel="noopener">Solana RPC</a>`;
  const docsLink = `<a href="https://spl.solana.com/token-2022/extensions" target="_blank" rel="noopener">Token-2022 extensions</a>`;
  const rows = [];
  const row = (title, text, active, icon) => rows.push(`<li><strong>${icon || (active ? "⚠" : "✓")} ${title}:</strong> ${text}</li>`);
  if (mint.extensionsManual) {
    row("Permanent delegate", "Extensions cannot be read from base64 account data. Check manually.", true);
    row("Transfer fee", "Extensions cannot be read from base64 account data. Check manually.", true);
    row("Transfer hook", "Extensions cannot be read from base64 account data. Check manually.", true);
    row("Default account state", "Extensions cannot be read from base64 account data. Check manually.", true);
    row("Mint close authority", "Extensions cannot be read from base64 account data. Check manually.", true);
  }
  else {
    row("Mint authority", mint.mintAuthority ? "The token creator can still mint new tokens at any time, which can dilute your holdings." : "The token supply is locked and cannot be increased.", Boolean(mint.mintAuthority));
    row("Freeze authority", mint.freezeAuthority ? "A party can freeze tokens in your wallet so they cannot be sold." : "No freeze authority was found.", Boolean(mint.freezeAuthority));
    if (mint.tokenProgram === "Token-2022") {
      row("Permanent delegate", mint.permanentDelegate ? "A party can move or remove tokens from any wallet." : "No permanent delegate was found.", Boolean(mint.permanentDelegate));
      if (mint.transferFeeBasisPoints != null) row("Transfer fee", mint.transferFeeBasisPoints ? `Each transfer is charged a ${((mint.transferFeeBasisPoints / 100)).toFixed(2)}% fee${mint.transferFeeEstimated ? " (estimated; epoch unavailable)" : ""}.` : "No transfer fee is configured.", mint.transferFeeBasisPoints > 0);
      else row("Transfer fee", "Could not read this extension. Check manually.", true);
      if (mint.transferHook != null) row("Transfer hook", mint.transferHook ? "Another program controls transfers and may block them." : "No transfer hook was found.", mint.transferHook);
      else row("Transfer hook", "Could not read this extension. Check manually.", true);
      if (mint.defaultAccountFrozen != null) row("Default account state", mint.defaultAccountFrozen ? "New accounts start frozen." : "New accounts do not start frozen.", mint.defaultAccountFrozen);
      row("Mint close authority", mint.mintCloseAuthority ? "A mint close authority is configured." : "No mint close authority was found.", Boolean(mint.mintCloseAuthority));
    }
  }
  if (holders?.available) {
    row("Top-10 concentration (all accounts)", holders.emptySupply ? "Supply is empty; concentration cannot be calculated." : `${holders.allAccountsPct.toFixed(2)}% of supply.`, false);
    row("Top-10 concentration (outside pools/programs)", holders.emptySupply ? "Supply is empty; concentration cannot be calculated." : `${holders.nonPoolPct.toFixed(2)}% of supply. Some tokens are held by a small number of wallets; selling could sharply lower the price.`, holders.nonPoolPct > 30);
  } else row("Holder data", "Holder data is unavailable right now. Authority results are still valid.", false, "⚠");
  if (gtHolderRow) rows.push(gtHolderRow);
  if (security.holderError) rows.push(`<li class="muted">Holder check: ${esc(security.holderError)}</li>`);
  const status = security.partial ? `<p class="security-status">Security check incomplete${mint.stale ? ` — fallback data from ${new Date(mint.fetchedAt).toLocaleString("en-US", { timeZone: "Asia/Jakarta" })} WIB` : ""}</p>` : `<p class="security-status">Security check complete</p>`;
  const why = reasons.length ? `<div class="security-why"><strong>Why this score?</strong><ul>${reasons.map((reason) => `<li>${esc(reason.key)}: +${reason.effectivePts ?? reason.pts} Risk points</li>`).join("")}</ul></div>` : "";
  const sourceText = `Source: ${sourceLink} · ${docsLink} · <a href="https://solscan.io/token/${encodeURIComponent(address)}" target="_blank" rel="noopener">Solscan</a>${mint.source ? ` · <a href="${esc(mint.source)}" target="_blank" rel="noopener">RPC endpoint</a>` : ""}`;
  box.innerHTML = `<h3>On-Chain Security</h3>${status}<ul>${rows.join("")}</ul>${why}<p class="muted small">Pool accounts hold tokens for trading, not for one person. We separate them to avoid misleading concentration numbers. Pool labels are estimates based on on-chain data and GeckoTerminal.</p><p class="muted small">This check is helpful, but it does not guarantee a token is safe.</p><p class="small">${sourceText}</p>`;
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

function briefDateLabel(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "Unknown time" : `${date.toLocaleString("en-GB", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" })} WIB`;
}

async function loadBriefArchive() {
  const archive = $("briefArchive");
  try {
    const response = await fetch("briefs/index.json?t=" + Date.now(), { headers: { accept: "application/json" } });
    if (!response.ok) return;
    const index = await response.json();
    const dates = Array.isArray(index.dates) ? index.dates : Array.isArray(index) ? index : [];
    if (!dates.length) return;
    archive.innerHTML = `<strong>Brief archive:</strong> ${dates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).map((date) => `<a href="?brief=${encodeURIComponent(date)}">${esc(date)}</a>`).join("")}`;
  } catch { /* Published briefs are optional. */ }
}

async function loadLatestBrief() {
  const badge = $("autoBriefBadge");
  try {
    const response = await fetch("briefs/latest.json?t=" + Date.now(), { headers: { accept: "application/json" } });
    if (response.status === 404) return;
    if (!response.ok) return;
    const brief = await response.json();
    const ageMs = Date.now() - Date.parse(brief.generatedAt);
    if (!Number.isFinite(ageMs)) return;
    const stale = ageMs > 36 * 60 * 60 * 1000;
    badge.innerHTML = `${brief.trigger === "schedule" ? "Created automatically by the scheduled agent" : brief.trigger === "workflow_dispatch" ? "Created by a manually triggered run" : "Created automatically by the scheduled agent"} · ${esc(briefDateLabel(brief.generatedAt))}${stale ? " · <span class='stale-tag'>Brief stale</span>" : ""} · ${brief.runUrl ? `<a href="${esc(brief.runUrl)}" target="_blank" rel="noopener">View run log</a>` : "Run log unavailable"} · <a href="?brief=${encodeURIComponent(brief.generatedAt.slice(0, 10))}">Brief archive</a>`;
    badge.classList.remove("hidden");
  } catch { /* Missing or offline published briefs should not affect the app. */ }
}

function briefScoreRows(title, pools) {
  if (!Array.isArray(pools) || !pools.length) return "";
  return `<h3>${esc(title)}</h3><div class="table-wrap"><table><thead><tr><th>#</th><th>Pool</th><th>Signal</th><th>Momentum</th><th>Activity</th><th>Liquidity</th><th>Risk</th><th>Reserve</th></tr></thead><tbody>${pools.map((pool, i) => {
    const mint = pool.mintAddress || "";
    const poolCell = mint ? `<a href="?mint=${encodeURIComponent(mint)}">${esc(pool.poolName || pool.label || "Unnamed pool")}</a>` : esc(pool.poolName || pool.label || "Unnamed pool");
    return `<tr><td>${i + 1}</td><td>${poolCell}</td><td class="brief-signal">${esc(pool.label || pool.signal || "Unlabelled")}</td><td>${esc(pool.momentum ?? "n/a")}/100</td><td>${esc(pool.activity ?? "n/a")}/100</td><td>${esc(pool.liquidity ?? "n/a")}/100</td><td>${esc(pool.risk ?? "n/a")}/100</td><td>${fmtUSD(pool.reserve)}</td></tr>`;
  }).join("")}</tbody></table></div>`;
}

async function loadDatedBrief(date) {
  const view = $("briefView");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    view.innerHTML = "<p class='error'>Invalid brief date. Choose a date from the archive.</p>";
    view.classList.remove("hidden");
    return;
  }
  try {
    const response = await fetch(`briefs/${encodeURIComponent(date)}.json?t=${Date.now()}`, { headers: { accept: "application/json" } });
    if (response.status === 404) throw new Error("No brief is available for this date.");
    if (!response.ok) throw new Error(`Brief could not be loaded (HTTP ${response.status}).`);
    const brief = await response.json();
    view.innerHTML = `<h3>Daily Brief — ${esc(date)}</h3><p class="muted small">Generated ${esc(briefDateLabel(brief.generatedAt))} · ${brief.runUrl ? `<a href="${esc(brief.runUrl)}" target="_blank" rel="noopener">View run log</a>` : "Automated run"}</p>${brief.labelNote ? `<p class="muted small">${esc(brief.labelNote)}</p>` : ""}${briefScoreRows("Trending pools", brief.trending)}${briefScoreRows("New pools", brief.newPools)}<p class="muted small">Sources: ${(brief.sources || []).map((source) => `<a href="${esc(source)}" target="_blank" rel="noopener">GeckoTerminal</a>`).join(" · ")}</p>`;
  } catch (error) {
    view.innerHTML = `<p class="error">${esc(error.message)}</p>`;
  }
  view.classList.remove("hidden");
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
loadLatestBrief();
loadBriefArchive();
const briefParam = new URLSearchParams(window.location.search).get("brief");
if (new URLSearchParams(window.location.search).get("view") === "new") {
  document.getElementById("newPoolsCard")?.scrollIntoView({ behavior: "smooth" });
}
if (briefParam) loadDatedBrief(briefParam);
if (initialMint) {
  $("addressInput").value = initialMint;
  analyse(initialMint);
}
