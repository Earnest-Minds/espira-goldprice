// Live gold rates per city from metalapi.justbuypc.in.
//
// The API key is read from the METAL_API_KEY environment variable (on Render:
// the service's Environment tab). It stays on the server and is never sent to
// the browser or stored in the code.

const API_URL = "https://metalapi.justbuypc.in/api/rates.php";

// The API allows 1 request per second, so answers are reused for a minute.
const CACHE_MS = 60 * 1000;
const MAX_ATTEMPTS = 3;
const cache = new Map(); // city -> { at, rates }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} city One of the API's cities, e.g. "mumbai"
 * @returns {Promise<{city: string, gold: {"24k": number, "22k": number, "18k": number}, updatedAt: string|null}>}
 */
export async function getGoldRates(city) {
  const apiKey = process.env.METAL_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Gold price API key is missing: add METAL_API_KEY in Render → Environment."
    );
  }

  const cached = cache.get(city);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rates;

  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${API_URL}?city=${encodeURIComponent(city)}`, {
      headers: { "X-API-Key": apiKey },
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json().catch(() => null);

    // "Too many requests": wait as long as the API asks, then try again
    if (response.status === 429 && attempt < MAX_ATTEMPTS) {
      await sleep((Number(body?.retry_after) || 1) * 1000 + 250);
      continue;
    }
    if (!response.ok || !body?.gold) {
      throw new Error(body?.error || `Gold price service answered ${response.status}`);
    }

    const rates = {
      city: body.city || city,
      gold: {
        "24k": Number(body.gold["24k"]),
        "22k": Number(body.gold["22k"]),
        "18k": Number(body.gold["18k"]),
      },
      updatedAt: body.updated_at || null,
    };
    cache.set(city, { at: Date.now(), rates });
    return rates;
  }
}
