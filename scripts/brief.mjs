import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

await import("../scoring.js");
const { scorePool, signalLabel } = globalThis.TailScore;
const BASE = "https://api.geckoterminal.com/api/v2/networks/solana";
const H = { Accept: "application/json;version=20230302" };
const OUT = new URL("../briefs/", import.meta.url);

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
      // Brief runs no on-chain check, so Hot is withheld here too (cap at Steady).
      label: signalLabel(score) === "Hot — strong momentum, manageable risk" ? "Steady" : signalLabel(score),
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
  trigger: env.GITHUB_EVENT_NAME || "local",
  runUrl: `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY || ""}/actions/runs/${env.GITHUB_RUN_ID || ""}`,
  sources: [trending.url, fresh.url],
  labelNote: "Labels are market-based; on-chain security not checked in brief. Open token in app for full check.",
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
