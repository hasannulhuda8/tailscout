"use strict";

const scoreClamp = (v, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, v));
const scoreNum = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const scoreIsNum = (v) => Number.isFinite(v);

function signalLabel(score) {
  if (scoreIsNum(score.reserve) && score.reserve < 10_000) return "Avoid — paper-thin liquidity";
  if (scoreIsNum(score.h24) && score.h24 <= -20) return "Cooling — sharp 24h drop";
  if (score.momentum >= 65 && score.risk >= 55) return "Hot but fragile";
  if (score.momentum >= 65) return "Hot — strong momentum, manageable risk";
  if (score.momentum <= 35) return "Cooling";
  return "Steady";
}

const SEC_RULES = {
  mintAuthorityActive: 25,
  freezeAuthorityActive: 20,
  permanentDelegate: 30,
  transferHook: 10,
  transferFeeNonZero: 10,
  defaultAccountFrozen: 15,
  mintCloseAuthority: 10,
  top10NonPoolOver50: 20,
  top10NonPoolOver30: 10,
};

function applySecurity(baseRisk, security) {
  if (!security || security.status === "failed") return { risk: baseRisk, incomplete: true, reasons: [] };
  const reasons = (security.flags || []).filter((flag) => Object.hasOwn(SEC_RULES, flag)).map((key) => ({ key, pts: SEC_RULES[key], effectivePts: SEC_RULES[key] }));
  const penalty = reasons.reduce((sum, reason) => sum + reason.pts, 0);
  const risk = Math.min(100, baseRisk + penalty);
  let unapplied = Math.max(0, penalty - (risk - baseRisk));
  for (let i = reasons.length - 1; i >= 0 && unapplied > 0; i--) {
    const reduction = Math.min(reasons[i].effectivePts, unapplied);
    reasons[i].effectivePts -= reduction;
    unapplied -= reduction;
  }
  return { risk, incomplete: Boolean(security.partial), reasons };
}

function securitySignal(score, security) {
  const signal = signalLabel(score);
  const flags = security?.flags || [];
  const mint = security?.mint;
  if (security?.status === "failed" || !mint) return "Caution (security check incomplete)";

  const authorityActive = Boolean(
    mint.mintAuthority || mint.freezeAuthority || mint.permanentDelegate || mint.defaultAccountFrozen ||
    security.mintAuthorityActive || security.freezeAuthorityActive || security.permanentDelegate || security.defaultAccountFrozen ||
    flags.some((flag) => ["mintAuthorityActive", "freezeAuthorityActive", "permanentDelegate", "defaultAccountFrozen"].includes(flag))
  );
  if (authorityActive) return "Caution";

  if (security.holders?.available === false || security.holders == null) {
    const cautiousLabel = signal === "Avoid — paper-thin liquidity" ? signal : ({
      "Hot — strong momentum, manageable risk": "Steady",
      "Steady": "Hot but fragile",
      "Hot but fragile": "Cooling",
      "Cooling": "Avoid — paper-thin liquidity",
      "Cooling — sharp 24h drop": "Avoid — paper-thin liquidity",
    })[signal] || signal;
    return `${cautiousLabel} (on-chain holder check unavailable)`;
  }

  return signal;
}

// `now` is explicit so the same pool and timestamp always produce the same score.
function scorePool(pool, now) {
  const a = pool?.attributes || {};
  const pc = a.price_change_percentage || {};
  const tx = (a.transactions || {}).h24 || {};
  const vol = a.volume_usd || {};
  const reserve = scoreNum(a.reserve_in_usd);
  const h1 = scoreNum(pc.h1), h6 = scoreNum(pc.h6), h24 = scoreNum(pc.h24);
  const changes = ["m5", "m15", "m30", "h1", "h6", "h24"].map((k) => scoreNum(pc[k])).filter(scoreIsNum);
  const spread = changes.length ? Math.max(...changes) - Math.min(...changes) : NaN;

  const wParts = [[h1, 0.2], [h6, 0.3], [h24, 0.5]].filter(([v]) => scoreIsNum(v));
  const wSum = wParts.reduce((s, [, w]) => s + w, 0) || 1;
  const weighted = wParts.reduce((s, [v, w]) => s + v * w, 0) / wSum;
  const momentum = scoreClamp(Math.round(50 + 50 * Math.tanh(weighted / 20)));

  const volH24 = scoreNum(vol.h24), txTotal = (scoreNum(tx.buys) || 0) + (scoreNum(tx.sells) || 0), traders = scoreNum(tx.unique_traders);
  const actParts = [];
  if (scoreIsNum(volH24)) actParts.push(scoreClamp((Math.log10(volH24 + 1) - 2) / 5 * 100));
  if (txTotal > 0) actParts.push(scoreClamp((Math.log10(txTotal + 1) - 1) / 3.5 * 100));
  if (scoreIsNum(traders)) actParts.push(scoreClamp((Math.log10(traders + 1) - 1) / 3 * 100));
  const activity = actParts.length ? Math.round(actParts.reduce((s, v) => s + v, 0) / actParts.length) : 0;

  const liquidity = scoreIsNum(reserve) && reserve > 0 ? Math.round(scoreClamp((Math.log10(reserve) - 3) / 3 * 100)) : 0;
  const liqTier = !scoreIsNum(reserve) ? "unknown" : reserve < 10_000 ? "fragile (<$10k)" : reserve < 50_000 ? "thin (<$50k)" : reserve < 250_000 ? "moderate (<$250k)" : "deep (≥$250k)";

  const buys = scoreNum(tx.buys) || 0, sells = scoreNum(tx.sells) || 0;
  const buyPressure = buys + sells > 0 ? buys / (buys + sells) : NaN;
  const createdAt = Date.parse(a.pool_created_at);
  const age = Number.isFinite(createdAt) && Number.isFinite(now) ? (now - createdAt) / 86_400_000 : NaN;
  let risk = 0;
  risk += (100 - liquidity) * 0.35;
  risk += !scoreIsNum(age) ? 15 : age < 1 ? 30 : age < 7 ? 22 : age < 30 ? 12 : 4;
  if (scoreIsNum(spread)) risk += scoreClamp(spread / 3, 0, 20);
  if (scoreIsNum(buyPressure)) risk += Math.abs(buyPressure - 0.5) * 20;
  if (scoreIsNum(traders)) risk += traders < 20 ? 10 : traders < 100 ? 5 : 0;
  risk = Math.round(scoreClamp(risk));

  const score = { momentum, activity, liquidity, risk, weighted, spread, buyPressure, reserve, liqTier, age, h1, h6, h24, volH24, txTotal, traders, buys, sells };
  return { ...score, signal: signalLabel(score) };
}

globalThis.TailScore = { scorePool, signalLabel, SEC_RULES, applySecurity, securitySignal };
