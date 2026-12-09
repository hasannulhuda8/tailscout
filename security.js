"use strict";

(() => {
  const RPC_ENDPOINTS = [
    "https://api.mainnet-beta.solana.com",
    "https://solana-rpc.publicnode.com",
  ];
  const CACHE_PREFIX = "ts:sec:v1:";
  const CACHE_TTL = 10 * 60 * 1000;
  let requestId = 0;

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function rpc(method, params) {
    let lastError;
    for (const url of RPC_ENDPOINTS) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          const response = await fetch(url, {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
          });
          if (response.status === 429 || response.status >= 500) {
            lastError = new Error(`Solana RPC returned HTTP ${response.status}`);
            if (attempt === 0) {
              await pause(1500);
              continue;
            }
            break;
          }
          if (!response.ok) {
            lastError = new Error(`Solana RPC returned HTTP ${response.status}`);
            break;
          }
          const payload = await response.json();
          if (payload?.error) {
            const error = new Error(payload.error.message || "Solana RPC error");
            error.code = payload.error.code;
            error.fatal = true;
            throw error;
          }
          if (!Object.prototype.hasOwnProperty.call(payload || {}, "result")) {
            throw new Error("Solana RPC returned an invalid response");
          }
          return { result: payload.result, source: url };
        } catch (error) {
          if (error?.fatal) throw error;
          lastError = error;
          break;
        } finally {
          clearTimeout(timeout);
        }
      }
    }
    throw new Error(`All Solana RPC endpoints failed${lastError?.message ? `: ${lastError.message}` : ""}`);
  }

  function readCache(mint) {
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + mint);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (!entry || !entry.data || !entry.source || !Number.isFinite(entry.fetchedAt)) return null;
      return { ...entry, stale: Date.now() - entry.fetchedAt >= CACHE_TTL };
    } catch {
      return null;
    }
  }

  function writeCache(mint, data, source) {
    const entry = { data, source, fetchedAt: Date.now() };
    try { localStorage.setItem(CACHE_PREFIX + mint, JSON.stringify(entry)); } catch { /* Cache is optional. */ }
    return entry;
  }

  globalThis.TailSecurity = { rpc, readCache, writeCache, cacheTtl: CACHE_TTL };
})();
