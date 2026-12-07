// Fetches empty legs worldwide (every JetBay region) and writes flights.json
// Runs every morning from GitHub Actions. Keeps the previous file if anything fails.
import { readFileSync, writeFileSync } from "node:fs";

const API = "https://web.jet-bay.com/jetbay-web/emptyLeg/queryPage";
// JetBay region id -> Vauclair region key (shown as filters on the Last Minute page)
const AREAS = [
  ["1", "na"], ["2", "ca"], ["3", "sa"], ["4", "eu"], ["11", "eu"], ["5", "me"],
  ["7", "as"], ["9", "as"], ["10", "as"], ["8", "as"], ["6", "af"], ["12", "oc"],
];
const MAX_PAGES = 300; // per region (JetBay returns about 12 flights per page)
const DAYS_AHEAD = 14;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

function isoDate(d) {
  const m = /(\w{3}) (\d+), (\d{4})/.exec(d || "");
  return m ? `${m[3]}-${String(MONTHS[m[1]]).padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
}

// Price shown by JetBay for the whole aircraft, in USD (usdPrice). Null when JetBay shows no price.
const priceOf = (x) => (Number(x.usdPrice) > 0 ? Number(x.usdPrice) : null);

// Vauclair pricing policy (Dec 2026)
// target  = JetBay price / 0.80          (20% margin on the selling price)
// floor   = max(JetBay / 0.90, JetBay + 300)  (never below 10% margin and $300)
// if a competitor (SkyAccess) shows the same flight: min(target, competitor - 100), never below floor
// rounded down to $50 (floor rounded up to $50)
const MARGIN = 0.8, FLOOR_RATE = 0.9, FLOOR_MIN = 300, UNDERCUT = 100, STEP = 50;
export function sellPrice(cost, competitor = null) {
  if (!cost) return null;
  const floor = Math.ceil(Math.max(cost / FLOOR_RATE, cost + FLOOR_MIN) / STEP) * STEP;
  let p = cost / MARGIN;
  if (competitor > 0) p = Math.min(p, competitor - UNDERCUT);
  return Math.max(Math.floor(p / STEP) * STEP, floor);
}

// JetBay now rejects an empty orderByMode (Dec 2026): leave it out, and if JetBay asks for it, send 0
let orderByMode = null;
async function page(area, n, retried = false) {
  const u = new URL(API);
  u.searchParams.set("areaId", area);
  u.searchParams.set("current", String(n));
  u.searchParams.set("pageSize", "100");
  u.searchParams.set("currencyType", "USD");
  for (const k of ["depCity", "arrCity", "depAirport", "arrAirport"]) u.searchParams.set(k, "");
  if (orderByMode !== null) u.searchParams.set("orderByMode", orderByMode);
  const r = await fetch(u, { headers: { LANG: "global", Accept: "application/json", "User-Agent": "Mozilla/5.0 (VauclairAviation daily update)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status} on page ${n}`);
  const j = await r.json();
  if (!retried && j?.data?.orderByMode && orderByMode === null) {
    orderByMode = "0";
    return page(area, n, true);
  }
  const L = j?.data?.emptyLegList;
  if (!L || !Array.isArray(L.data)) throw new Error(`Unexpected response on page ${n}: ${JSON.stringify(j).slice(0, 200)}`);
  return L;
}

async function main() {
  let rows = [];
  for (const [area, region] of AREAS) {
    const first = await page(area, 1);
    const pages = Math.min(first.pages || 1, MAX_PAGES);
    console.log(`area=${area} total=${first.total} pages=${first.pages}`);
    let part = first.data;
    for (let n = 2; n <= pages; n++) {
      await sleep(400);
      part = part.concat((await page(area, n)).data);
    }
    rows = rows.concat(part.map((x) => ({ ...x, region })));
    await sleep(400);
  }
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const limit = new Date(Date.parse(today + "T12:00:00Z") + DAYS_AHEAD * 864e5).toISOString().slice(0, 10);
  const seen = new Set();
  const flights = [];
  for (const x of rows) {
    const f = {
      from: [x.depCityName, x.depIcao, x.depCountryName || ""],
      to: [x.arrCityName, x.arrIcao, x.arrCountryName || ""],
      region: x.region,
      date: isoDate(x.depTime),
      model: x.aircraftModel,
      seats: Number(x.seats) || null,
      img: x.aircraftImg || null,
      price: sellPrice(priceOf(x)),
    };
    if (!f.date || f.date < today || f.date > limit) continue;
    const key = [f.from[1], f.to[1], f.date, f.model].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    flights.push(f);
  }
  flights.sort((a, b) => a.date.localeCompare(b.date));
  console.log(`scanned=${rows.length} kept=${flights.length}`);
  if (flights.length < 50) throw new Error("Too few flights found, keeping the previous file");
  console.log(`with price=${flights.filter((f) => f.price).length}`);
  writeFileSync("flights.json", JSON.stringify({ updated: today, source: "jetbay", flights }));
}

if (process.argv[1]?.endsWith("fetch.mjs")) main().catch((e) => {
  console.error(e.message);
  try { readFileSync("flights.json"); console.error("Previous flights.json kept."); } catch {}
  process.exit(1);
});
