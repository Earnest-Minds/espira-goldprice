import { shopifyGraphql } from "./shopify-graphql.server";

// Every price update is saved in the store as one metaobject entry. The app's
// own database lives on Render's disk, which is wiped on each deploy, so the
// log is kept in Shopify instead. "$app:" makes the type app-owned: only this
// app can change entries, store staff can read them (MERCHANT_READ).
const LOG_TYPE = "$app:price_update_log";

// At most this many skipped / not-updated products are listed in one entry
const MAX_PROBLEMS = 200;
const MAX_ERROR_LENGTH = 300;
const LOGS_PER_PAGE = 20;

const FIELD_DEFINITIONS = [
  { key: "title", name: "Title", type: "single_line_text_field" },
  { key: "status", name: "Status", type: "single_line_text_field" }, // running | finished
  { key: "started_at", name: "Started", type: "date_time" },
  { key: "finished_at", name: "Finished", type: "date_time" },
  { key: "gold_rate", name: "Gold price 24K (₹ per gram)", type: "number_decimal" },
  { key: "making_charges", name: "Making charges (₹)", type: "number_decimal" },
  { key: "stone_prices", name: "Diamond and stone prices (₹)", type: "json" },
  { key: "live_rate", name: "Live gold rate at the time", type: "json" },
  { key: "total_products", name: "Products", type: "number_integer" },
  { key: "updated_count", name: "Updated", type: "number_integer" },
  { key: "skipped_count", name: "Skipped", type: "number_integer" },
  { key: "failed_count", name: "Not updated", type: "number_integer" },
  { key: "problems", name: "Skipped and not updated products", type: "json" },
];

// Shops whose log definition exists, with the shop's time zone
const readyShops = new Map();

const DEFINITION_QUERY = `#graphql
  query PriceLogDefinition($type: String!) {
    shop { ianaTimezone }
    metaobjectDefinitionByType(type: $type) { id }
  }
`;

const CREATE_DEFINITION = `#graphql
  mutation CreatePriceLogDefinition($definition: MetaobjectDefinitionCreateInput!) {
    metaobjectDefinitionCreate(definition: $definition) {
      metaobjectDefinition { id }
      userErrors { field message code }
    }
  }
`;

const CREATE_LOG = `#graphql
  mutation StartPriceLog($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id }
      userErrors { field message code }
    }
  }
`;

const UPDATE_LOG = `#graphql
  mutation FinishPriceLog($id: ID!, $metaobject: MetaobjectUpdateInput!) {
    metaobjectUpdate(id: $id, metaobject: $metaobject) {
      metaobject { id }
      userErrors { field message code }
    }
  }
`;

const LIST_LOGS = `#graphql
  query PriceLogs($type: String!, $first: Int, $last: Int, $after: String, $before: String) {
    metaobjects(
      type: $type
      first: $first
      last: $last
      after: $after
      before: $before
      sortKey: "id"
      reverse: true
    ) {
      nodes {
        id
        fields { key value }
      }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`;

function throwUserErrors(userErrors) {
  if (userErrors?.length) {
    throw new Error(userErrors.map((e) => e.message).join(", "));
  }
}

// Creates the log definition the first time; returns the shop's time zone
async function ensureLogDefinition(admin, shop) {
  if (readyShops.has(shop)) return readyShops.get(shop);

  const found = await shopifyGraphql(admin, DEFINITION_QUERY, {
    variables: { type: LOG_TYPE },
  });
  if (!found.data.metaobjectDefinitionByType) {
    const created = await shopifyGraphql(admin, CREATE_DEFINITION, {
      variables: {
        definition: {
          type: LOG_TYPE,
          name: "Price update log",
          description: "One entry per price update made with the Espira gold price app.",
          displayNameKey: "title",
          access: { admin: "MERCHANT_READ" },
          fieldDefinitions: FIELD_DEFINITIONS,
        },
      },
    });
    // TAKEN: another request created it a moment ago, which is fine
    const errors = (created.data.metaobjectDefinitionCreate.userErrors || []).filter(
      (e) => e.code !== "TAKEN"
    );
    throwUserErrors(errors);
  }

  const timeZone = found.data.shop?.ianaTimezone || "Asia/Kolkata";
  readyShops.set(shop, timeZone);
  return timeZone;
}

// "2026-12-24T09:42:10Z" (Shopify's date_time format, no milliseconds)
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

function formatDate(iso, timeZone) {
  if (!iso) return null;
  return new Date(iso).toLocaleString("en-IN", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  });
}

const toDecimal = (value) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? String(n) : null;
};
const toInteger = (value) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? String(n) : "0";
};

// Metaobject fields are { key, value } strings; fields without a value are left out
const toFields = (values) =>
  Object.entries(values)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => ({ key, value }));

// Saves the values entered when a price update starts; returns the entry id
export async function startPriceLog(admin, shop, entry) {
  const timeZone = await ensureLogDefinition(admin, shop);
  const startedAt = nowIso();
  const goldRate = toDecimal(entry.goldRate);

  const stonePrices = {};
  Object.entries(entry.stonePrices || {}).forEach(([name, price]) => {
    const value = parseFloat(price);
    stonePrices[String(name)] = Number.isFinite(value) ? value : 0;
  });

  const live = entry.liveRate;
  const liveRate =
    live && live.gold
      ? {
          city: String(live.city || ""),
          gold: {
            "24k": Number(live.gold["24k"]) || null,
            "22k": Number(live.gold["22k"]) || null,
            "18k": Number(live.gold["18k"]) || null,
          },
          updatedAt: live.updatedAt ? String(live.updatedAt) : null,
        }
      : null;

  const result = await shopifyGraphql(admin, CREATE_LOG, {
    variables: {
      metaobject: {
        type: LOG_TYPE,
        fields: toFields({
          title: `${formatDate(startedAt, timeZone)} · 24K ₹${goldRate ?? "?"}`,
          status: "running",
          started_at: startedAt,
          gold_rate: goldRate,
          making_charges: toDecimal(entry.makingCharges),
          stone_prices: JSON.stringify(stonePrices),
          live_rate: liveRate ? JSON.stringify(liveRate) : null,
          total_products: toInteger(entry.totalProducts),
        }),
      },
    },
  });
  throwUserErrors(result.data.metaobjectCreate.userErrors);
  return result.data.metaobjectCreate.metaobject.id;
}

// Saves the result when all batches are done
export async function finishPriceLog(admin, id, result) {
  if (!/^gid:\/\/shopify\/Metaobject\/\d+$/.test(String(id))) {
    throw new Error("Unknown log entry");
  }
  const problems = (Array.isArray(result.problems) ? result.problems : [])
    .slice(0, MAX_PROBLEMS)
    .map((p) => ({
      title: String(p?.title || ""),
      status: p?.status === "skipped" ? "skipped" : "failed",
      error: String(p?.error || "").slice(0, MAX_ERROR_LENGTH),
    }));

  const updated = await shopifyGraphql(admin, UPDATE_LOG, {
    variables: {
      id,
      metaobject: {
        fields: toFields({
          status: "finished",
          finished_at: nowIso(),
          updated_count: toInteger(result.updated),
          skipped_count: toInteger(result.skipped),
          failed_count: toInteger(result.failed),
          problems: JSON.stringify(problems),
        }),
      },
    },
  });
  throwUserErrors(updated.data.metaobjectUpdate.userErrors);
}

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

const toNumber = (value) => (value === null || value === undefined || value === "" ? null : Number(value));

function parseLog(node, timeZone) {
  const f = Object.fromEntries(node.fields.map((field) => [field.key, field.value]));
  const started = f.started_at ? new Date(f.started_at) : null;
  const finished = f.finished_at ? new Date(f.finished_at) : null;
  return {
    id: node.id,
    finished: f.status === "finished",
    startedLabel: formatDate(f.started_at, timeZone),
    finishedLabel: formatDate(f.finished_at, timeZone),
    minutes: started && finished ? Math.max(0, Math.round((finished - started) / 60000)) : null,
    goldRate: toNumber(f.gold_rate),
    makingCharges: toNumber(f.making_charges),
    stonePrices: parseJson(f.stone_prices, {}),
    liveRate: parseJson(f.live_rate, null),
    totalProducts: toNumber(f.total_products),
    updated: toNumber(f.updated_count),
    skipped: toNumber(f.skipped_count),
    failed: toNumber(f.failed_count),
    problems: parseJson(f.problems, []),
  };
}

// Newest first, LOGS_PER_PAGE per page
export async function listPriceLogs(admin, shop, { after, before } = {}) {
  const timeZone = await ensureLogDefinition(admin, shop);
  const page = before
    ? { last: LOGS_PER_PAGE, before }
    : { first: LOGS_PER_PAGE, after: after || null };

  const result = await shopifyGraphql(admin, LIST_LOGS, {
    variables: { type: LOG_TYPE, ...page },
  });
  const { nodes, pageInfo } = result.data.metaobjects;
  return { logs: nodes.map((node) => parseLog(node, timeZone)), pageInfo };
}

// Turns an API error into a message for the page. Missing permissions come
// back as "Access denied ... Required access: `write_metaobjects` ..."
export function describeLogError(error) {
  const message = error?.message || String(error);
  if (/access denied|required access|access scope/i.test(message)) {
    return {
      needsPermission: true,
      message:
        "The app doesn't have permission to save the update log yet. Open the app in Shopify " +
        "and accept the new permissions it asks for.",
    };
  }
  return { needsPermission: false, message };
}
