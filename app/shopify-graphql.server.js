// Admin GraphQL calls that respect Shopify's rate limits.
// Shopify gives each app a budget of API "points" per store that refills a few
// points every second. When the budget runs out, Shopify answers "Throttled".
// shopifyGraphql() pauses when the budget runs low and retries throttled calls,
// so a full-catalog price update finishes instead of stopping halfway.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Points to keep free: enough for one chunk of parallel product updates.
const MIN_POINTS_AVAILABLE = 200;
const MAX_ATTEMPTS = 8;

function getThrottleInfo(source) {
  const cost = source?.extensions?.cost;
  if (!cost?.throttleStatus) return null;
  return { ...cost.throttleStatus, requested: cost.requestedQueryCost || 0 };
}

// Matches Shopify's "Throttled" GraphQL error and the library's HTTP 429
// error ("Shopify is throttling requests").
function isThrottledError(error) {
  const graphQLErrors = error?.body?.errors?.graphQLErrors || [];
  return (
    graphQLErrors.some((e) => e?.extensions?.code === "THROTTLED") ||
    /throttl/i.test(error?.message || "")
  );
}

// How long to wait until `points` are available again.
function msUntilAvailable(throttle, points) {
  const target = Math.min(points, throttle.maximumAvailable || points);
  const missing = target - throttle.currentlyAvailable;
  if (missing <= 0 || !throttle.restoreRate) return 0;
  return Math.ceil((missing / throttle.restoreRate) * 1000);
}

// Runs a GraphQL query/mutation and returns the parsed JSON body.
export async function shopifyGraphql(admin, query, options) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await admin.graphql(query, options);
      const json = await response.json();

      // Slow down before the budget runs out, not after.
      const throttle = getThrottleInfo(json);
      if (throttle) {
        const reserve = Math.max(MIN_POINTS_AVAILABLE, throttle.requested);
        await sleep(msUntilAvailable(throttle, reserve));
      }
      return json;
    } catch (error) {
      if (!isThrottledError(error) || attempt >= MAX_ATTEMPTS) throw error;

      // Wait until this call can afford its cost; if Shopify didn't say,
      // back off 1s, 2s, 4s, ... (max 30s).
      const throttle = getThrottleInfo(error.body);
      const waitMs = throttle
        ? msUntilAvailable(throttle, throttle.requested || MIN_POINTS_AVAILABLE) + 500
        : 1000 * 2 ** (attempt - 1);
      await sleep(Math.min(Math.max(waitMs, 1000), 30000));
    }
  }
}
