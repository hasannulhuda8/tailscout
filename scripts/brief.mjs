import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

await import("../scoring.js");
const { scorePool, signalLabel } = globalThis.TailScore;
const BASE = "https://api.geckoterminal.com/api/v2/networks/solana";
const H = { Accept: "application/json;version=20230302" };
const OUT = new URL("../briefs/", import.meta.url);
const HOLDERS_OUT = new URL("holders/", OUT);
const RPC_ENDPOINTS = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

async function get(path) {
  for (let i = 0; i < 3; i++) {
    try {
      const response = await fetch(BASE + path, { headers: H, signal: AbortSignal.timeout(15000) });
      if (response.ok) return { json: await response.json(), url: BASE + path };
    } catch (error) {
      if (i === 2) throw error;
    }
    if (i < 2) await new Promise((resolve) => setTimeout(resolve, 5000 * (i + 1)));
  }
  throw new Error("Failed: " + path);
}

function scoredPools(pools) {
  return pools.map((pool) => {
    const score = scorePool(pool, Date.now());
    const baseTokenId = pool.relationships?.base_token?.data?.id || "";
    const poolId = pool.id || "";
    return {
      ...score,
      label: signalLabel(score),
      poolName: pool.attributes?.name || "Unnamed pool",
      poolAddress: pool.attributes?.address || (poolId.startsWith("solana_") ? poolId.slice(7) : poolId),
      mintAddress: baseTokenId.startsWith("solana_") ? baseTokenId.slice(7) : baseTokenId,
    };
  });
}

async function atomicJSON(name, data) {
  const target = new URL(name, OUT);
  const temporary = new URL(`${name}.tmp`, OUT);
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(temporary, target);
}

let rpcRequestId = 0;
async function rpc(method, params) {
  let lastError;
  for (const endpoint of RPC_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcRequestId, method, params }),
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} from ${endpoint}`);
      const payload = await response.json();
      if (payload.error) throw new Error(`${payload.error.message || "RPC error"} from ${endpoint}`);
      if (!Object.hasOwn(payload, "result")) throw new Error(`Invalid RPC response from ${endpoint}`);
      return { result: payload.result, endpoint };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(lastError?.message || "All Solana RPC endpoints failed");
}

const pctOfSupply = (part, supply) => supply === 0n ? null : Number(part * 10000n / supply) / 100;

async function fetchHolderData(mint, confirmedPools) {
  const mintResponse = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const mintAccount = mintResponse.result?.value;
  if (!mintAccount) throw new Error("Mint account not found on Solana");
  const parsedMint = mintAccount.data?.parsed;
  if (parsedMint && parsedMint.type !== "mint") throw new Error("Address is not a token mint");
  let supplyText = parsedMint?.info?.supply;
  if (supplyText == null && Array.isArray(mintAccount.data) && mintAccount.data[0]) {
    const raw = Buffer.from(mintAccount.data[0], "base64");
    if (raw.length >= 44 && [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(mintAccount.owner)) {
      supplyText = raw.readBigUInt64LE(36).toString();
    }
  }
  if (typeof supplyText !== "string" || !/^\d+$/.test(supplyText)) throw new Error("Mint supply could not be read");
  const supply = BigInt(supplyText);
  if (supply === 0n) return { available: true, emptySupply: true, allAccountsPct: null, nonPoolPct: null, holders: [], rpcEndpoint: mintResponse.endpoint };

  const largestResponse = await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const accounts = (largestResponse.result?.value || []).slice(0, 20);
  if (!accounts.length) return { available: true, allAccountsPct: 0, nonPoolPct: 0, holders: [], rpcEndpoint: largestResponse.endpoint };
  const tokenAccountsResponse = await rpc("getMultipleAccounts", [accounts.map((account) => account.address), { encoding: "jsonParsed", commitment: "confirmed" }]);
  const tokenValues = tokenAccountsResponse.result?.value || [];
  const ownerAmounts = new Map();
  for (let i = 0; i < accounts.length; i++) {
    const owner = tokenValues[i]?.data?.parsed?.info?.owner;
    const amount = accounts[i]?.amount;
    if (typeof owner !== "string" || typeof amount !== "string" || !/^\d+$/.test(amount)) throw new Error("One or more largest token accounts could not be read");
    const entry = ownerAmounts.get(owner) || { owner, amount: 0n };
    entry.amount += BigInt(amount);
    ownerAmounts.set(owner, entry);
  }
  const owners = [...ownerAmounts.keys()];
  const ownerResponse = owners.length
    ? await rpc("getMultipleAccounts", [owners, { encoding: "base64", commitment: "confirmed" }])
    : { result: { value: [] }, endpoint: null };
  const poolSet = new Set(confirmedPools);
  const holders = [...ownerAmounts.values()].map((holder, i) => {
    const accountOwner = ownerResponse.result?.value?.[i]?.owner ?? null;
    const confirmedPool = poolSet.has(holder.owner);
    const classification = confirmedPool ? "Pool (confirmed)" : accountOwner === SYSTEM_PROGRAM ? "Wallet" : accountOwner == null ? "Wallet (unverified)" : "Program/Pool (likely)";
    return { owner: holder.owner, amount: holder.amount.toString(), classification, excludedFromNonPool: confirmedPool || (accountOwner != null && accountOwner !== SYSTEM_PROGRAM) };
  }).sort((a, b) => {
    const left = BigInt(a.amount), right = BigInt(b.amount);
    return left === right ? 0 : left > right ? -1 : 1;
  });
  const topAll = holders.slice(0, 10);
  const topNonPool = holders.filter((holder) => !holder.excludedFromNonPool).slice(0, 10);
  const total = (items) => items.reduce((sum, holder) => sum + BigInt(holder.amount), 0n);
  return {
    available: true,
    allAccountsPct: pctOfSupply(total(topAll), supply),
    nonPoolPct: pctOfSupply(total(topNonPool), supply),
    holders: topAll.map(({ owner, amount, classification }) => ({ owner, amount, classification })),
    rpcEndpoint: [...new Set([mintResponse.endpoint, largestResponse.endpoint, tokenAccountsResponse.endpoint, ownerResponse.endpoint].filter(Boolean))].join(", "),
  };
}

async function writeScheduledHolders(brief) {
  await mkdir(HOLDERS_OUT, { recursive: true });
  const examples = JSON.parse(await readFile(new URL("../examples.json", import.meta.url), "utf8")).examples || [];
  const mints = [...new Set([
    ...examples.map((item) => item.mint),
    ...brief.trending.map((item) => item.mintAddress),
    ...brief.newPools.map((item) => item.mintAddress),
  ].filter((mint) => typeof mint === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)))].slice(0, 25);
  const confirmedPools = [...new Set([...brief.trending, ...brief.newPools].map((item) => item.poolAddress).filter(Boolean))];
  for (let i = 0; i < mints.length; i++) {
    const mint = mints[i];
    const record = { mint, fetchedAt: new Date().toISOString(), source: "scheduled-agent", rpcEndpoint: null, available: false, allAccountsPct: null, nonPoolPct: null, holders: [] };
    try {
      const data = await fetchHolderData(mint, confirmedPools);
      Object.assign(record, data);
    } catch (error) {
      record.error = error?.message || String(error);
    }
    await atomicJSON(`holders/${mint}.json`, record);
    console.log(`Holder data ${mint}: ${record.available ? "available" : `unavailable (${record.error})`}`);
    if (i < mints.length - 1) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

await mkdir(OUT, { recursive: true });
const [trending, fresh] = await Promise.all([get("/trending_pools?page=1"), get("/new_pools?page=1")]);
if (!trending.json.data?.length || !fresh.json.data?.length) throw new Error("Empty data, brief cancelled");

const env = process.env;
const generatedAt = new Date();
const date = generatedAt.toISOString().slice(0, 10);
const brief = {
  schemaVersion: 1,
  generatedAt: generatedAt.toISOString(),
  generator: "github-actions",
  runUrl: `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY || ""}/actions/runs/${env.GITHUB_RUN_ID || ""}`,
  sources: [trending.url, fresh.url],
  trending: scoredPools(trending.json.data),
  newPools: scoredPools(fresh.json.data),
};

const datedName = `${date}.json`;
const latestName = "latest.json";
const indexName = "index.json";
await atomicJSON(datedName, brief);

let existingDates = [];
try {
  const oldIndex = JSON.parse(await readFile(new URL(indexName, OUT), "utf8"));
  existingDates = Array.isArray(oldIndex.dates) ? oldIndex.dates.filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item)) : [];
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const index = { schemaVersion: 1, updatedAt: generatedAt.toISOString(), dates: [...new Set([date, ...existingDates])].sort().reverse() };

await atomicJSON(latestName, brief);
await atomicJSON(indexName, index);
await writeScheduledHolders(brief);
