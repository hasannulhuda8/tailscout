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
    try { localStorage.setItem(CACHE_PREFIX + mint, JSON.stringify(entry, (_key, value) => typeof value === "bigint" ? value.toString() : value)); } catch { /* Cache is optional. */ }
    return entry;
  }

  const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

  function extensionState(extensions, name) {
    if (!Array.isArray(extensions)) return null;
    const extension = extensions.find((item) => item?.extension === name);
    return extension != null && extension.state != null ? extension.state : null;
  }

  function parseMint(result) {
    const value = result?.value;
    if (value == null) throw new Error("Address not found on Solana.");
    const parsed = value.data?.parsed;
    if (parsed == null) {
      const isToken2022 = value.owner === TOKEN_2022_PROGRAM;
      const rawData = Array.isArray(value.data) || typeof value.data === "string";
      if (!rawData) throw new Error("Mint account data could not be parsed.");
      return {
        mintAuthority: null,
        freezeAuthority: null,
        supply: null,
        decimals: null,
        supplyBigInt: null,
        owner: value.owner || null,
        tokenProgram: isToken2022 ? "Token-2022" : value.owner === TOKEN_PROGRAM ? "SPL Token" : "Unknown token program",
        extensionsReadable: false,
        extensionsManual: isToken2022,
        dataFormat: "base64",
        permanentDelegate: null,
        transferFeeBasisPoints: null,
        transferHook: null,
        defaultAccountFrozen: null,
        mintCloseAuthority: null,
      };
    }
    if (parsed?.type !== "mint") throw new Error("This looks like a pool or account address. Enter a token mint address.");
    const info = parsed.info;
    if (info == null || info.supply == null || !/^\d+$/.test(String(info.supply))) {
      throw new Error("Mint account returned invalid supply data.");
    }
    const supply = BigInt(info.supply);
    const isToken2022 = value.owner === TOKEN_2022_PROGRAM;
    const extensions = isToken2022 && Array.isArray(info.extensions) ? info.extensions : [];
    const permanentDelegate = extensionState(extensions, "permanentDelegate");
    const transferFeeConfig = extensionState(extensions, "transferFeeConfig");
    const newerTransferFee = transferFeeConfig?.newerTransferFee;
    const transferFeeBasisPoints = newerTransferFee?.transferFeeBasisPoints;
    const transferHook = extensionState(extensions, "transferHook");
    const defaultAccountState = extensionState(extensions, "defaultAccountState");
    const mintCloseAuthority = extensionState(extensions, "mintCloseAuthority");

    return {
      mintAuthority: info.mintAuthority ?? null,
      freezeAuthority: info.freezeAuthority ?? null,
      supply: supply.toString(),
      decimals: Number.isInteger(info.decimals) ? info.decimals : null,
      supplyBigInt: supply,
      owner: value.owner || null,
      tokenProgram: isToken2022 ? "Token-2022" : value.owner === TOKEN_PROGRAM ? "SPL Token" : "Unknown token program",
        extensionsReadable: !isToken2022 || Array.isArray(parsed.info.extensions),
        extensionsManual: isToken2022 && !Array.isArray(parsed.info.extensions),
      permanentDelegate: permanentDelegate?.delegate != null,
      transferFeeBasisPoints: Number.isInteger(transferFeeBasisPoints) ? transferFeeBasisPoints : null,
      transferHook: transferHook?.programId != null,
      defaultAccountFrozen: defaultAccountState?.accountState === "frozen",
      mintCloseAuthority: mintCloseAuthority?.closeAuthority ?? null,
    };
  }

  async function readMint(mint) {
    const cached = readCache(mint);
    if (cached && !cached.stale) return { ...cached.data, supplyBigInt: cached.data.supply == null ? null : BigInt(cached.data.supply), source: cached.source, fetchedAt: cached.fetchedAt, stale: false };
    try {
      const response = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
      const data = parseMint(response.result);
      writeCache(mint, data, response.source);
      return { ...data, source: response.source, fetchedAt: Date.now(), stale: false };
    } catch (error) {
      if (cached) {
        return { ...cached.data, supplyBigInt: cached.data.supply == null ? null : BigInt(cached.data.supply), source: cached.source, fetchedAt: cached.fetchedAt, stale: true, cacheError: error.message };
      }
      throw error;
    }
  }

  globalThis.TailSecurity = { rpc, readMint, readCache, writeCache, cacheTtl: CACHE_TTL };
})();
