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
            const code = Number(payload.error.code);
            const retryable = code === 429 || code === -32005 || (code >= 500 && code <= 599);
            if (retryable) {
              lastError = error;
              if (attempt === 0) {
                await pause(1500);
                continue;
              }
              break;
            }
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
    const existing = readCache(mint);
    const incomingIsComplete = data?.status === "complete" && data?.holders?.available;
    if (existing?.data?.mint && !incomingIsComplete) return existing;
    const entry = { data, source, fetchedAt: Date.now() };
    try { localStorage.setItem(CACHE_PREFIX + mint, JSON.stringify(entry, (_key, value) => typeof value === "bigint" ? value.toString() : value)); } catch { /* Cache is optional. */ }
    return entry;
  }

  async function readScheduledHolders(mint) {
    try {
      const url = new URL(`briefs/holders/${encodeURIComponent(mint)}.json?t=${Date.now()}`, document.baseURI);
      const response = await fetch(url, { headers: { accept: "application/json" } });
      if (!response.ok) return null;
      const data = await response.json();
      const validPct = (value) => value === null || Number.isFinite(value);
      if (data?.mint !== mint || data.available !== true || !validPct(data.nonPoolPct) || !validPct(data.allAccountsPct)) return null;
      return {
        available: true,
        emptySupply: data.emptySupply === true,
        allAccountsPct: data.allAccountsPct,
        nonPoolPct: data.nonPoolPct,
        holders: Array.isArray(data.holders) ? data.holders : [],
        nonPoolHolders: Array.isArray(data.holders) ? data.holders.filter((holder) => !/Pool|Program/.test(holder.classification || "")) : [],
        sources: data.rpcEndpoint ? [data.rpcEndpoint] : [],
        source: "scheduled-agent",
        fetchedAt: data.fetchedAt,
      };
    } catch {
      return null;
    }
  }

  async function readGeckoHolderInfo(mint) {
    try {
      const response = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/info`, { headers: { accept: "application/json" } });
      if (!response.ok) return null;
      const payload = await response.json();
      const holders = payload?.data?.attributes?.holders;
      const count = Number(holders?.count);
      const top10 = Number(holders?.distribution_percentage?.top_10);
      if (!Number.isFinite(count) || !Number.isFinite(top10)) return null;
      return { count, top10Pct: top10, lastUpdated: holders.last_updated || null };
    } catch {
      return null;
    }
  }

  const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const SYSTEM_PROGRAM = "11111111111111111111111111111111";

  function extensionState(extensions, name) {
    if (!Array.isArray(extensions)) return null;
    const extension = extensions.find((item) => item?.extension === name);
    return extension != null && extension.state != null ? extension.state : null;
  }

  async function parseMint(result) {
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
        transferFeeEstimated: false,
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
    let transferFeeBasisPoints = transferFeeConfig ? null : 0;
    let transferFeeEstimated = false;
    if (transferFeeConfig) {
      const older = transferFeeConfig.olderTransferFee;
      const newer = transferFeeConfig.newerTransferFee;
      const olderBps = Number.isInteger(older?.transferFeeBasisPoints) ? older.transferFeeBasisPoints : null;
      const newerBps = Number.isInteger(newer?.transferFeeBasisPoints) ? newer.transferFeeBasisPoints : null;
      try {
        const epochResponse = await rpc("getEpochInfo", [{ commitment: "confirmed" }]);
        const epoch = Number(epochResponse.result?.epoch);
        const newerEpoch = Number(newer?.epoch);
        if (!Number.isFinite(epoch) || !Number.isFinite(newerEpoch)) throw new Error("Invalid epoch data");
        transferFeeBasisPoints = epoch < newerEpoch ? olderBps : newerBps;
      } catch {
        const availableFees = [olderBps, newerBps].filter(Number.isInteger);
        transferFeeBasisPoints = availableFees.length ? Math.max(...availableFees) : null;
        transferFeeEstimated = true;
      }
    }
    const transferHook = extensionState(extensions, "transferHook");
    const defaultAccountState = extensionState(extensions, "defaultAccountState");
    const mintCloseAuthority = extensionState(extensions, "mintCloseAuthority");
    const extensionsReadable = !isToken2022 || info.extensions == null || Array.isArray(info.extensions);

    return {
      mintAuthority: info.mintAuthority ?? null,
      freezeAuthority: info.freezeAuthority ?? null,
      supply: supply.toString(),
      decimals: Number.isInteger(info.decimals) ? info.decimals : null,
      supplyBigInt: supply,
      owner: value.owner || null,
      tokenProgram: isToken2022 ? "Token-2022" : value.owner === TOKEN_PROGRAM ? "SPL Token" : "Unknown token program",
      extensionsReadable,
      extensionsManual: isToken2022 && !extensionsReadable,
      permanentDelegate: extensionsReadable ? permanentDelegate?.delegate != null : null,
      transferFeeBasisPoints: extensionsReadable && Number.isInteger(transferFeeBasisPoints) ? transferFeeBasisPoints : null,
      transferFeeEstimated,
      transferHook: extensionsReadable ? transferHook?.programId != null : null,
      defaultAccountFrozen: extensionsReadable ? defaultAccountState?.accountState === "frozen" : null,
      mintCloseAuthority: extensionsReadable ? mintCloseAuthority?.closeAuthority ?? null : null,
    };
  }

  async function readMint(mint) {
    const cached = readCache(mint);
    const cachedMint = cached?.data?.mint || cached?.data;
    if (cached && !cached.stale) return { ...cachedMint, supplyBigInt: cachedMint.supply == null ? null : BigInt(cachedMint.supply), source: cached.source, fetchedAt: cached.fetchedAt, stale: false };
    try {
      const response = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
      const data = await parseMint(response.result);
      writeCache(mint, data, response.source);
      return { ...data, source: response.source, fetchedAt: Date.now(), stale: false };
    } catch (error) {
      if (cached) {
        return { ...cachedMint, supplyBigInt: cachedMint.supply == null ? null : BigInt(cachedMint.supply), source: cached.source, fetchedAt: cached.fetchedAt, stale: true, cacheError: error.message };
      }
      throw error;
    }
  }

  const pctOfSupply = (part, supply) => supply === 0n ? null : Number((part * 10000n) / supply) / 100;

  async function readHolders(mint, supplyValue, confirmedPools = []) {
    const supply = typeof supplyValue === "bigint" ? supplyValue : BigInt(supplyValue);
    if (supply === 0n) return { available: true, emptySupply: true, allAccountsPct: null, nonPoolPct: null, holders: [], sources: [] };
    const largestResponse = await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
    const accounts = (largestResponse.result?.value || []).slice(0, 20);
    if (!accounts.length) return { available: true, emptySupply: false, allAccountsPct: 0, nonPoolPct: 0, holders: [], sources: [largestResponse.source] };

    const tokenAccountsResponse = await rpc("getMultipleAccounts", [accounts.map((account) => account.address), { encoding: "jsonParsed", commitment: "confirmed" }]);
    const tokenValues = tokenAccountsResponse.result?.value || [];
    const ownerMap = new Map();
    let unreadableAccounts = 0;
    for (let i = 0; i < accounts.length; i++) {
      const tokenInfo = tokenValues[i]?.data?.parsed?.info;
      const owner = tokenInfo?.owner;
      const amount = accounts[i]?.amount;
      if (typeof owner !== "string" || typeof amount !== "string" || !/^\d+$/.test(amount)) {
        unreadableAccounts++;
        continue;
      }
      const entry = ownerMap.get(owner) || { owner, amount: 0n, tokenAccounts: 0 };
      entry.amount += BigInt(amount);
      entry.tokenAccounts++;
      ownerMap.set(owner, entry);
    }
    if (unreadableAccounts) {
      return {
        available: false,
        partial: true,
        unreadableAccounts,
        emptySupply: false,
        allAccountsPct: null,
        nonPoolPct: null,
        holders: [],
        nonPoolHolders: [],
        sources: [...new Set([largestResponse.source, tokenAccountsResponse.source].filter(Boolean))],
      };
    }
    const owners = [...ownerMap.keys()];
    const ownerAccountsResponse = owners.length
      ? await rpc("getMultipleAccounts", [owners, { encoding: "base64", commitment: "confirmed" }])
      : { result: { value: [] }, source: null };
    const ownerValues = ownerAccountsResponse.result?.value || [];
    const poolSet = new Set(confirmedPools.filter((address) => typeof address === "string"));
    const holders = [...ownerMap.values()].map((holder, i) => {
      const accountOwner = ownerValues[i]?.owner ?? null;
      const confirmedPool = poolSet.has(holder.owner);
      const classification = confirmedPool ? "Pool (confirmed)" : accountOwner === SYSTEM_PROGRAM ? "Wallet" : accountOwner == null ? "Wallet (unverified)" : "Program/Pool (likely)";
      return { ...holder, amount: holder.amount.toString(), classification, excludedFromNonPool: confirmedPool || (accountOwner != null && accountOwner !== SYSTEM_PROGRAM) };
    }).sort((a, b) => {
      const left = BigInt(a.amount), right = BigInt(b.amount);
      return left === right ? 0 : left > right ? -1 : 1;
    });
    const topAll = holders.slice(0, 10);
    const topNonPool = holders.filter((holder) => !holder.excludedFromNonPool).slice(0, 10);
    const total = (list) => list.reduce((sum, holder) => sum + BigInt(holder.amount), 0n);
    return {
      available: true,
      emptySupply: false,
      allAccountsPct: pctOfSupply(total(topAll), supply),
      nonPoolPct: pctOfSupply(total(topNonPool), supply),
      holders: topAll,
      nonPoolHolders: topNonPool,
      sources: [...new Set([largestResponse.source, tokenAccountsResponse.source, ownerAccountsResponse.source].filter(Boolean))],
    };
  }

  async function inspect(mint, confirmedPools = []) {
    const cached = readCache(mint);
    if (cached && !cached.stale && cached.data?.mint && cached.data?.holders?.available) {
      const data = cached.data;
      return { ...data, mint: { ...data.mint, supplyBigInt: data.mint.supply == null ? null : BigInt(data.mint.supply), fetchedAt: cached.fetchedAt, stale: false }, fetchedAt: cached.fetchedAt, stale: false };
    }
    const mintPromise = readMint(mint);
    let mintInfo;
    try {
      mintInfo = await mintPromise;
    } catch (error) {
      const gtHoldersInfo = await readGeckoHolderInfo(mint);
      return { status: "failed", error: error.message, mint: null, holders: null, gtHoldersInfo, partial: true, flags: [] };
    }
    if (mintInfo.stale && cached?.data?.mint) {
      const data = cached.data;
      return { ...data, mint: { ...data.mint, supplyBigInt: data.mint.supply == null ? null : BigInt(data.mint.supply), fetchedAt: cached.fetchedAt, stale: true, cacheError: mintInfo.cacheError }, fetchedAt: cached.fetchedAt, stale: true, partial: true };
    }
    if (mintInfo.supplyBigInt == null) {
      return { status: "partial", mint: mintInfo, holders: null, partial: true, flags: [], message: "Extensions cannot be read from base64 account data. Check manually." };
    }
    const holdersPromise = readHolders(mint, mintInfo.supplyBigInt, confirmedPools);
    const settled = await Promise.allSettled([Promise.resolve(mintInfo), holdersPromise]);
    const holderResult = settled[1].status === "fulfilled" ? settled[1].value : null;
    if (!holderResult?.available && cached?.data?.holders?.available) {
      const data = cached.data;
      return {
        ...data,
        mint: { ...data.mint, supplyBigInt: data.mint.supply == null ? null : BigInt(data.mint.supply), fetchedAt: cached.fetchedAt, stale: true },
        fetchedAt: cached.fetchedAt,
        stale: true,
        partial: true,
        holderError: settled[1].status === "rejected" ? settled[1].reason?.message : null,
      };
    }
    let finalHolderResult = holderResult;
    if (!finalHolderResult?.available) finalHolderResult = await readScheduledHolders(mint);
    const gtHoldersInfo = finalHolderResult?.available ? null : await readGeckoHolderInfo(mint);
    const flags = [];
    if (mintInfo.mintAuthority) flags.push("mintAuthorityActive");
    if (mintInfo.freezeAuthority) flags.push("freezeAuthorityActive");
    if (mintInfo.permanentDelegate) flags.push("permanentDelegate");
    if (mintInfo.transferHook) flags.push("transferHook");
    if (mintInfo.transferFeeBasisPoints > 0) flags.push("transferFeeNonZero");
    if (mintInfo.defaultAccountFrozen) flags.push("defaultAccountFrozen");
    if (mintInfo.mintCloseAuthority) flags.push("mintCloseAuthority");
    if (finalHolderResult?.nonPoolPct > 50) flags.push("top10NonPoolOver50");
    else if (finalHolderResult?.nonPoolPct > 30) flags.push("top10NonPoolOver30");
    const extensionIncomplete = mintInfo.extensionsManual;
    const inspection = {
      status: finalHolderResult?.available && !extensionIncomplete ? "complete" : "partial",
      mint: mintInfo,
      holders: finalHolderResult,
      gtHoldersInfo,
      holderError: settled[1].status === "rejected" ? settled[1].reason?.message : null,
      partial: !finalHolderResult?.available || extensionIncomplete || mintInfo.stale,
      flags,
    };
    if (holderResult?.available && !mintInfo.stale) writeCache(mint, inspection, mintInfo.source);
    return inspection;
  }

  globalThis.TailSecurity = { rpc, readMint, readHolders, inspect, readCache, writeCache, readScheduledHolders, readGeckoHolderInfo, cacheTtl: CACHE_TTL };
})();
