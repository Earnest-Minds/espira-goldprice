import { useEffect, useRef, useState } from "react";
import { useFetcher, useNavigate } from "@remix-run/react";
import {
  Page,
  Layout,
  Text,
  Card,
  Button,
  BlockStack,
  InlineStack,
  InlineGrid,
  Box,
  Divider,
  FormLayout,
  TextField,
  Banner,
  Badge,
  ProgressBar,
  Spinner,
  Select,
  IndexTable,
  DataTable,
  EmptySearchResult,
  SkeletonBodyText,
  SkeletonDisplayText,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import { getGoldRates } from "../gold-price.server";
import { shopifyGraphql } from "../shopify-graphql.server";

// Cities the gold price API (metalapi.justbuypc.in) has rates for
const GOLD_CITIES = [
  "bangalore",
  "chennai",
  "coimbatore",
  "delhi",
  "erode",
  "madurai",
  "mumbai",
  "tirupur",
];
const DEFAULT_GOLD_CITY = "mumbai";
const GOLD_CITY_OPTIONS = GOLD_CITIES.map((c) => ({
  label: c.charAt(0).toUpperCase() + c.slice(1),
  value: c,
}));

// The page sends price updates in many small batches (POST). By default Remix
// re-runs this route's loaders after every POST, which would re-download the
// whole product list after each batch and use up the API budget. The page
// reloads the list itself once all batches are done.
export const shouldRevalidate = ({ formMethod, defaultShouldRevalidate }) => {
  if (formMethod?.toUpperCase() === "POST") return false;
  return defaultShouldRevalidate;
};

// 1) LOADER: Fetch up to 2000 active products using pagination
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;

  // Live gold rates for one city (the API key stays on the server)
  if (params.get("action") === "goldPrice") {
    const city = GOLD_CITIES.includes(params.get("city")) ? params.get("city") : DEFAULT_GOLD_CITY;
    try {
      return { goldRates: await getGoldRates(city) };
    } catch (error) {
      return { goldError: error.message || "Could not load the gold price" };
    }
  }

  if (
    request.method === "GET" &&
    new URL(request.url).searchParams.get("action") === "getProducts"
  ) {
    let products = [];
    let cursor = null;
    const maxProducts = 2000;

    do {
      const responseJson = await shopifyGraphql(
        admin,
        `#graphql
          query ($cursor: String) {
            products(first: 250, after: $cursor, query: "status:ACTIVE") {
              edges {
                node {
                  id
                  title
                  status
                  handle
                  metafields(first: 15) {
                    edges {
                      node {
                        namespace
                        key
                        value
                      }
                    }
                  }
                  variants(first: 36) {
                    edges {
                      node {
                        id
                        title
                        price
                        compareAtPrice
                        metafields(first: 10) {
                          edges {
                            node {
                              namespace
                              key
                              value
                            }
                          }
                        }
                      }
                    }
                  }
                }
                cursor
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        `,
        {
          variables: { cursor },
        }
      );

      const { edges, pageInfo } = responseJson.data.products;
      products = products.concat(edges.map((edge) => edge.node));
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (cursor && products.length < maxProducts);

    return {
      products: products.slice(0, maxProducts),
    };
  }
  return null;
};

// 2) HELPER FUNCTIONS
const getMetafieldValue = (metafields, key) => {
  if (!metafields || !Array.isArray(metafields)) return null;
  const metafield = metafields.find(
    (m) => m.node.key === key && m.node.namespace === "custom"
  );
  return metafield ? metafield.node.value : null;
};

const getNumericMetafieldValue = (metafields, key) => {
  const val = getMetafieldValue(metafields, key);
  if (val === null || val === undefined) return 0;
  const trimmed = String(val).trim();
  try {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && parsed.value !== undefined) {
        return parseFloat(parsed.value) || 0;
      }
    }
  } catch (e) {
    // If parsing fails, fallback to parseFloat
  }

  // Allow values like "2.5%" by stripping '%' if present
  const numericOnly = trimmed.replace("%", "");
  const parsedFloat = parseFloat(numericOnly);
  return isNaN(parsedFloat) ? 0 : parsedFloat;
};

// Share of the 24K price per karat (also shown on the page)
const KARAT_PURITY = {
  "24k": 1,
  "22k": 0.925,
  "18k": 0.76,
  "14k": 0.6,
  "9k": 0.385,
};

// A product title or variant title that names a metal or karat (jewellery)
const METAL_PATTERN = /\b(gold|platinum|silver|(9|14|18|22|24)\s?(k|kt|karat)\b)/i;

// A product without a yellow/rose/white gold variant is priced as a loose
// diamond: price per carat (Diamond Prices list) × carats, no making charges.
// Returns why it can't be, or null when it can.
function looseDiamondProblem(product, selectedDiamonds, diamondPrices) {
  // Jewellery in another metal must not get a diamonds-only price
  const metalTitle = [product.title, ...product.variants.edges.map((e) => e.node.title)].find(
    (title) => METAL_PATTERN.test(title || "")
  );
  if (metalTitle) {
    return `No yellow/rose/white gold variant with a karat, and not priced as a loose diamond because "${metalTitle}" names a metal`;
  }
  if (selectedDiamonds.length === 0) {
    return "No gold variant, and no diamond type set (custom.diamond_1)";
  }
  for (const diamond of selectedDiamonds) {
    if (!(diamondPrices[diamond.type] > 0)) {
      return `"${diamond.type}" has no price in the Diamond Prices list`;
    }
    if (!(diamond.weight > 0)) {
      return `Carat weight (custom.diamond_weight_${diamond.slot}) is missing for "${diamond.type}"`;
    }
  }
  return null;
}

/**
 * Helper to process an array in chunks, running each chunk in parallel,
 * but waiting for one chunk to finish before starting the next.
 * @param {Array} array The items to process
 * @param {number} chunkSize How many items to process in parallel
 * @param {Function} callback An async function that takes an item and returns a promise
 * @param {Function} onError Called with (item, error) when one item fails; its return
 *   value is used as that item's result and the rest keep going
 */
async function processInChunks(array, chunkSize, callback, onError) {
  let results = [];

  for (let i = 0; i < array.length; i += chunkSize) {
    const chunk = array.slice(i, i + chunkSize);

    // Process this chunk in parallel
    const chunkResults = await Promise.all(
      chunk.map((item) =>
        callback(item).catch((error) => onError(item, error))
      )
    );

    // Collect results
    results = results.concat(chunkResults.filter(Boolean));
  }

  return results;
}

// 3) ACTION: Update product prices & metafields in chunks to avoid throttling
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();

  // Parse the gold price and making charges
  let price = parseFloat(formData.get("price"));
  const makingCharges = parseFloat(formData.get("makingCharges")) || 0;
  if (isNaN(price) || price <= 0) {
    return {
      success: false,
      message: "Invalid gold price provided.",
      debugLogs: ["Invalid gold price."],
    };
  }

  const productData = JSON.parse(formData.get("productData"));
  const diamondPrices = JSON.parse(formData.get("diamondPrices"));

  // We'll collect debug logs and return them for display
  const debugLogs = [];

  // Multipliers for gold karat
  const priceMap = KARAT_PURITY;

  // Only allow these three colors
  const allowedColors = ["yellow gold", "rose gold", "white gold"];

  try {
    // Process products in chunks of 5 (you can adjust chunkSize to reduce/increase concurrency)
    const chunkSize = 5;

    // One entry per product: { id, title, status: "updated" | "skipped" | "failed", error? }
    const statuses = await processInChunks(productData, chunkSize, async (product) => {
      const metafields = product.metafields.edges;

      // Retrieve diamond types and weights from product metafields
      let diamondType_1 = getMetafieldValue(metafields, "diamond_1");
      let diamondType_2 = getMetafieldValue(metafields, "diamond_2");
      let diamondType_3 = getMetafieldValue(metafields, "diamond_3");
      if (typeof diamondType_1 === "string") diamondType_1 = diamondType_1.trim();
      if (typeof diamondType_2 === "string") diamondType_2 = diamondType_2.trim();
      if (typeof diamondType_3 === "string") diamondType_3 = diamondType_3.trim();

      const diamondWeight_1 = getNumericMetafieldValue(metafields, "diamond_weight_1");
      const diamondWeight_2 = getNumericMetafieldValue(metafields, "diamond_weight_2");
      const diamondWeight_3 = getNumericMetafieldValue(metafields, "diamond_weight_3");

      const selectedDiamonds = [
        { slot: 1, type: diamondType_1, weight: diamondWeight_1 },
        { slot: 2, type: diamondType_2, weight: diamondWeight_2 },
        { slot: 3, type: diamondType_3, weight: diamondWeight_3 },
      ].filter((item) => item.type);

      // Compute total diamond price
      let totalDiamondPrice = 0;
      if (selectedDiamonds.length > 0) {
        totalDiamondPrice = selectedDiamonds.reduce((sum, diamond) => {
          const typeNormalized = (diamond.type || "").trim();
          const perUnit = diamondPrices[typeNormalized] || 0;
          return sum + perUnit * diamond.weight;
        }, 0);
      }
      debugLogs.push(`Product: ${product.title} — totalDiamondPrice: ${totalDiamondPrice}`);

      // Process variants
      const variants = product.variants.edges
        .filter((edge) => {
          const titleLower = (edge.node.title || "").toLowerCase();
          return allowedColors.some((color) => titleLower.includes(color));
        })
        .filter((edge) =>
          Object.keys(priceMap).some((k) => (edge.node.title || "").toLowerCase().includes(k))
        )
        .map((edge) => {
          let variantLog = `Variant: "${edge.node.title}"`;

          // Identify the karat from the variant title
          const karatKey = Object.keys(priceMap).find((k) =>
            (edge.node.title || "").toLowerCase().includes(k)
          );

          // Retrieve the variant's "gold weight" from its metafields
          const variantMetafields = edge.node.metafields.edges;
          const weight = getNumericMetafieldValue(variantMetafields, "weight");
          if (!weight) {
            variantLog += " | Warning: weight is missing or zero";
          } else {
            variantLog += ` | Weight: ${weight}`;
          }

          // New: check for wastage_percentage metafield (variant-level)
          const wastagePercent = getNumericMetafieldValue(variantMetafields, "wastage_percentage");

          // Calculate gold price for this variant (per weight + karat multiplier)
          const karatMultiplier = priceMap[karatKey] || 0;
          const goldPriceForWeight = price * karatMultiplier * weight;

          // If wastagePercent is present and > 0, ignore makingCharges and apply wastage percentage
          let goldAndMakingCost = 0;
          if (wastagePercent && !isNaN(wastagePercent) && parseFloat(wastagePercent) > 0) {
            const wastageMultiplier = 1 + parseFloat(wastagePercent) / 100;
            goldAndMakingCost = goldPriceForWeight * wastageMultiplier;
            variantLog += ` | Using wastage%: ${wastagePercent}% -> GoldWithWastage: ${goldAndMakingCost.toFixed(2)}`;
          } else {
            // fallback to original making charge logic (making charges are per-gram)
            const makingChargesForWeight = weight > 0 ? makingCharges * weight : 0;
            goldAndMakingCost = goldPriceForWeight + makingChargesForWeight;
            variantLog += ` | Gold: ${goldPriceForWeight.toFixed(2)} | MakingCharges: ${makingChargesForWeight.toFixed(2)} -> Gold+Making: ${goldAndMakingCost.toFixed(2)}`;
          }

          // No discounts — compareAtPrice is full price before any promotional reductions
          let compareAtPrice = goldAndMakingCost + totalDiamondPrice;

          // Use full diamond cost (no discount)
          const discountedDiamondCost = totalDiamondPrice;

          const updatedPrice = goldAndMakingCost + discountedDiamondCost;
          variantLog += ` | Diamond: ${discountedDiamondCost.toFixed(2)} | Final: ${updatedPrice.toFixed(2)} | CompareAtPrice: ${compareAtPrice.toFixed(2)}`;
          debugLogs.push(variantLog);

          return {
            id: edge.node.id,
            price: String(updatedPrice.toFixed(2)),
            compareAtPrice: String(compareAtPrice.toFixed(2)),
          };
        });

      // Loose diamond: every variant gets the diamond price alone
      if (variants.length === 0) {
        const problem = looseDiamondProblem(product, selectedDiamonds, diamondPrices);
        if (problem) {
          debugLogs.push(`Skipped "${product.title}": ${problem}`);
          return { id: product.id, title: product.title, status: "skipped", error: problem };
        }
        const diamondOnlyPrice = totalDiamondPrice.toFixed(2);
        debugLogs.push(`Loose diamond "${product.title}": ${diamondOnlyPrice}`);
        product.variants.edges.forEach((edge) => {
          variants.push({ id: edge.node.id, price: diamondOnlyPrice, compareAtPrice: diamondOnlyPrice });
        });
      }

      // Update product variants
      const result = await shopifyGraphql(
        admin,
        `#graphql
          mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
            productVariantsBulkUpdate(productId: $productId, variants: $variants) {
              product {
                id
              }
              productVariants {
                id
                price
                compareAtPrice
              }
              userErrors {
                field
                message
              }
            }
          }
        `,
        {
          variables: {
            productId: product.id,
            variants: variants,
          },
        }
      );

      // Update the product metafield "custom.diamond_price"
      const metafieldResult = await shopifyGraphql(
        admin,
        `#graphql
          mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) {
              metafields {
                id
                key
                value
              }
              userErrors {
                field
                message
              }
            }
          }
        `,
        {
          variables: {
            metafields: [
              {
                ownerId: product.id,
                namespace: "custom",
                key: "diamond_price",
                value: totalDiamondPrice.toFixed(2),
                type: "number_decimal",
              },
            ],
          },
        }
      );
      if (
        metafieldResult.data.metafieldsSet.userErrors &&
        metafieldResult.data.metafieldsSet.userErrors.length > 0
      ) {
        debugLogs.push(
          `Error updating metafield diamond_price for product "${product.title}": ${metafieldResult.data.metafieldsSet.userErrors
            .map((e) => e.message)
            .join(", ")}`
        );
      }

      // Shopify can refuse a price (userErrors): then this product was not updated
      const userErrors = result?.data?.productVariantsBulkUpdate?.userErrors || [];
      if (userErrors.length > 0) {
        return {
          id: product.id,
          title: product.title,
          status: "failed",
          error: userErrors.map((e) => e.message).join(", "),
        };
      }
      return { id: product.id, title: product.title, status: "updated" };
    }, (product, error) => {
      // Even after retries this product failed: note it and carry on with the rest
      debugLogs.push(`Failed to update "${product.title}": ${error.message}`);
      return { id: product.id, title: product.title, status: "failed", error: error.message };
    });

    const failedCount = statuses.filter((s) => s.status === "failed").length;
    const updatedCount = statuses.filter((s) => s.status === "updated").length;

    return {
      success: failedCount === 0,
      message: `Updated ${updatedCount} product(s), ${failedCount} failed`,
      statuses,
      debugLogs,
    };
  } catch (error) {
    const errorMsg = `Update error: ${error.message}`;
    debugLogs.push(errorMsg);
    return { success: false, message: error.message, debugLogs };
  }
};

// 3b) PROGRESS HELPERS (used by the page)
// How many products the page sends to the server per request. Small batches
// give a live progress bar and keep each request short.
const UPDATE_BATCH_SIZE = 10;

// Turns one batch response into per-product statuses. If the server answered
// without statuses (e.g. invalid price, unexpected error), every product in the
// batch counts as not updated.
function statusesFromBatch(data, batch) {
  if (Array.isArray(data?.statuses)) return data.statuses;
  const reason = data?.message || "No answer from the server";
  return batch.map((p) => ({ id: p.id, title: p.title, status: "failed", error: reason }));
}

const STATUS_BADGE = {
  updated: { tone: "success", label: "Price updated" },
  skipped: { tone: undefined, label: "Skipped" },
  failed: { tone: "critical", label: "Not updated" },
};

// 3c) DISPLAY HELPERS (used by the page)
const PRODUCTS_PER_PAGE = 25;

const formatRupees = (value) =>
  Number(value).toLocaleString("en-IN", { maximumFractionDigits: 2 });

// "22K 92.5% · 18K 76% · 14K 60% · 9K 38.5%"
const PURITY_TEXT = Object.entries(KARAT_PURITY)
  .filter(([karat]) => karat !== "24k")
  .map(([karat, share]) => `${karat.toUpperCase()} ${Number((share * 100).toFixed(1))}%`)
  .join(" · ");

// Table cells don't wrap by default; long names and reasons should
const WRAP_TEXT = { whiteSpace: "normal", minWidth: "14rem", maxWidth: "28rem" };

// "Small Diamonds 0.5 ct · Ruby 0.2 ct" from the product's diamond metafields
function stoneSummary(product) {
  const metafields = product.metafields.edges;
  return [1, 2, 3]
    .map((n) => {
      const type = String(getMetafieldValue(metafields, `diamond_${n}`) || "").trim();
      if (!type) return null;
      const carats = getNumericMetafieldValue(metafields, `diamond_weight_${n}`);
      return carats ? `${type} ${carats} ct` : type;
    })
    .filter(Boolean)
    .join(" · ");
}

// "₹28,200" or "₹22,000 – ₹45,000"
function priceRange(product) {
  const prices = product.variants.edges
    .map((edge) => parseFloat(edge.node.price))
    .filter((price) => Number.isFinite(price));
  if (prices.length === 0) return "—";
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return min === max
    ? `₹${formatRupees(min)}`
    : `₹${formatRupees(min)} – ₹${formatRupees(max)}`;
}

function VariantDetails({ product }) {
  const rows = product.variants.edges.map(({ node }) => {
    const weight = getNumericMetafieldValue(node.metafields.edges, "weight");
    const wastage = getNumericMetafieldValue(node.metafields.edges, "wastage_percentage");
    return [
      node.title || "No title",
      node.price ? `₹${formatRupees(node.price)}` : "—",
      node.compareAtPrice ? `₹${formatRupees(node.compareAtPrice)}` : "—",
      weight ? `${weight} g` : "—",
      wastage ? `${wastage}%` : "—",
    ];
  });
  return (
    <DataTable
      columnContentTypes={["text", "numeric", "numeric", "numeric", "numeric"]}
      headings={["Variant", "Price", "Compare-at price", "Gold weight", "Wastage"]}
      rows={rows}
      increasedTableDensity
    />
  );
}

function RateTile({ label, value }) {
  return (
    <Box background="bg-surface-secondary" padding="300" borderRadius="200">
      <BlockStack gap="050">
        <Text as="p" variant="bodySm" tone="subdued">
          {label}
        </Text>
        <Text as="p" variant="headingMd">
          ₹{formatRupees(value)}
        </Text>
      </BlockStack>
    </Box>
  );
}

// 4) REACT COMPONENT
export default function Index() {
  const fetcher = useFetcher(); // loads the product list
  const updateFetcher = useFetcher(); // sends price updates, one batch at a time
  const logFetcher = useFetcher(); // saves each update in the update log (/app/logs)
  const navigate = useNavigate();

  // Gold price & loading/error states
  const goldFetcher = useFetcher(); // live gold rates, fetched on the server
  // City for the gold rate; null until the saved choice is read in the browser
  const [goldCity, setGoldCity] = useState(null);
  const goldRates = goldFetcher.data?.goldRates || null;
  const goldError = goldFetcher.data?.goldError || null;
  const goldLoading = goldFetcher.state !== "idle";

  // Product data & loading states
  const [products, setProducts] = useState([]);
  const productsLoading = fetcher.state !== "idle";

  // Input fields (kept as typed; turned into numbers when the update starts)
  const [priceInput, setPriceInput] = useState("10500");
  const [makingChargesInput, setMakingChargesInput] = useState("1500");
  const [diamondPrices, setDiamondPrices] = useState({
    "Round Solitaire 5ct+": "30000",
    "Round Solitaire 3ct+": "30000",
    "Round Solitaire 2ct+": "30000",
    "Round Solitaire 0.50ct+": "30000",
    "Fancy Solitaire 5ct+": "30000",
    "Fancy Solitaire 3ct+": "30000",
    "Fancy Solitaire 2ct+": "30000",
    "Fancy Solitaire 0.5ct+": "30000",
    "Small Diamonds": "20000",
    "Gemstones": "15000",
    // Names must match the choices of the product metafields custom.diamond_1/2/3 exactly
    "Emerald": "15000",
    "Ruby": "15000",
    "Sapphire": "15000",
  });

  // Debug logs
  const [debugLogs, setDebugLogs] = useState([]);

  // Message at the top of the page: { tone, title, text }
  const [banner, setBanner] = useState(null);

  // Price update progress: { total, done, updated, skipped, failed, running }
  const [progress, setProgress] = useState(null);
  // Result per product id: { status, error }, shown in the product table
  const [productStatus, setProductStatus] = useState({});
  // The update in progress: batches to send, settings, totals so far
  const runRef = useRef(null);
  const isUpdating = Boolean(progress?.running);
  // Whether this update was saved in the update log: { tone, text }
  const [logNote, setLogNote] = useState(null);
  const lastLogReply = useRef(undefined);
  const logBusy = logFetcher.state !== "idle";

  // Product table: search, result filter, page, products opened to show variants
  const [search, setSearch] = useState("");
  const [resultFilter, setResultFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [openProducts, setOpenProducts] = useState({});

  // Fetch live gold rates for a city (the server calls the gold price API)
  const fetchGoldPrice = (city = goldCity || DEFAULT_GOLD_CITY) => {
    goldFetcher.submit({ action: "goldPrice", city }, { method: "GET" });
  };

  const handleGoldCityChange = (city) => {
    setGoldCity(city);
    window.localStorage.setItem("goldCity", city);
  };

  // Copy the live 24K rate into the "Gold price 24K" box used for the update
  const applyLiveGoldPrice = () => {
    if (goldRates?.gold?.["24k"]) setPriceInput(String(goldRates.gold["24k"]));
  };
  const usingLiveRate =
    Boolean(goldRates?.gold?.["24k"]) && parseFloat(priceInput) === Number(goldRates.gold["24k"]);

  // Fetch products
  const fetchProducts = () => {
    try {
      fetcher.submit({ action: "getProducts" }, { method: "GET" });
    } catch (err) {
      console.error("Error fetching products:", err);
    }
  };

  // On mount: load products and the gold city chosen last time
  useEffect(() => {
    const saved = window.localStorage.getItem("goldCity");
    setGoldCity(GOLD_CITIES.includes(saved) ? saved : DEFAULT_GOLD_CITY);
    fetchProducts();
  }, []);

  // Gold rate for the chosen city, refreshed every 5 minutes
  useEffect(() => {
    if (!goldCity) return undefined;
    fetchGoldPrice(goldCity);
    const interval = setInterval(() => fetchGoldPrice(goldCity), 300000);
    return () => clearInterval(interval);
  }, [goldCity]);

  // Product list loaded
  useEffect(() => {
    if (fetcher.data?.products) {
      setProducts(fetcher.data.products);
    }
  }, [fetcher.data]);

  // Send the next batch of products to the server
  const submitNextBatch = () => {
    const run = runRef.current;
    const batch = run.batches[run.next];
    run.next += 1;
    updateFetcher.submit(
      { ...run.settings, productData: JSON.stringify(batch) },
      { method: "POST" }
    );
  };

  // Each time a batch comes back: record the results, then send the next one
  useEffect(() => {
    const run = runRef.current;
    if (!run || updateFetcher.state !== "idle") return;
    if (!updateFetcher.data || updateFetcher.data === run.lastHandled) return;
    run.lastHandled = updateFetcher.data;

    const batch = run.batches[run.next - 1];
    const statuses = statusesFromBatch(updateFetcher.data, batch);
    if (updateFetcher.data.debugLogs) {
      setDebugLogs((prev) => prev.concat(updateFetcher.data.debugLogs));
    }
    setProductStatus((prev) => {
      const next = { ...prev };
      statuses.forEach((s) => {
        next[s.id] = { status: s.status, error: s.error };
      });
      return next;
    });
    statuses.forEach((s) => {
      run.counts[s.status] = (run.counts[s.status] || 0) + 1;
      if (s.status === "failed") run.failedTitles.push(s.title);
      if (s.status !== "updated") {
        run.problems.push({ title: s.title, status: s.status, error: s.error || "" });
      }
    });
    run.done += batch.length;

    const finished = run.next >= run.batches.length;
    setProgress({ total: run.total, done: run.done, ...run.counts, running: !finished });
    if (!finished) {
      submitNextBatch();
      return;
    }

    // All batches done: show the summary and reload products to show new prices
    runRef.current = null;
    const { updated, skipped, failed } = run.counts;
    const skippedText = skipped ? `, ${skipped} skipped (the reason is shown on each product)` : "";
    if (failed > 0) {
      const names = run.failedTitles.slice(0, 10).join(", ");
      const more = run.failedTitles.length > 10 ? ` and ${run.failedTitles.length - 10} more` : "";
      setBanner({
        tone: "critical",
        title: `${failed} product(s) not updated`,
        text:
          `${updated} product(s) updated${skippedText}. Not updated: ${names}${more}. ` +
          `Press Update prices again to retry.`,
      });
    } else {
      setBanner({
        tone: "success",
        title: "Prices updated",
        text: `${updated} product(s) updated${skippedText}.`,
      });
    }
    if (run.logId) {
      logFetcher.submit(
        {
          intent: "finish",
          logId: run.logId,
          result: JSON.stringify({ updated, skipped, failed, problems: run.problems }),
        },
        { method: "POST", action: "/app/logs" }
      );
    }
    fetchProducts();
  }, [updateFetcher.state, updateFetcher.data]);

  // Replies from the update log: when the start of a run is saved, send the
  // first batch; tell the user if the log could not be saved
  useEffect(() => {
    if (logFetcher.state !== "idle" || !logFetcher.data) return;
    if (logFetcher.data === lastLogReply.current) return;
    lastLogReply.current = logFetcher.data;

    const reply = logFetcher.data;
    if (reply.logError) {
      setLogNote({ tone: "caution", text: `Not saved in the update log: ${reply.logError}` });
    } else if (reply.logSaved) {
      setLogNote({ tone: "success", text: "Saved in the update log." });
    }

    const run = runRef.current;
    if (run?.waitingForLog) {
      // Prices are updated even if the log could not be saved
      run.waitingForLog = false;
      run.logId = reply.logId || null;
      submitNextBatch();
    }
  }, [logFetcher.state, logFetcher.data]);

  // Handlers for input changes
  const handlePriceChange = (value) => setPriceInput(value);
  const handleMakingChargesChange = (value) => setMakingChargesInput(value);
  const handleDiamondPriceChange = (type, value) => {
    setDiamondPrices((prevPrices) => ({ ...prevPrices, [type]: value }));
  };

  // Button to start update
  const handleButtonClick = () => {
    if (!priceInput || isNaN(priceInput) || parseFloat(priceInput) <= 0) {
      setBanner({
        tone: "critical",
        title: "Check the gold price",
        text: "Enter a 24K gold price above zero.",
      });
      return;
    }
    if (products.length === 0) {
      setBanner({
        tone: "warning",
        title: "Products are still loading",
        text: "Wait for the product list to appear, then try again.",
      });
      return;
    }

    const stonePrices = Object.fromEntries(
      Object.entries(diamondPrices).map(([name, value]) => [name, parseFloat(value) || 0])
    );
    const batches = [];
    for (let i = 0; i < products.length; i += UPDATE_BATCH_SIZE) {
      batches.push(products.slice(i, i + UPDATE_BATCH_SIZE));
    }
    runRef.current = {
      batches,
      next: 0,
      done: 0,
      total: products.length,
      counts: { updated: 0, skipped: 0, failed: 0 },
      failedTitles: [],
      // Skipped and not-updated products, for the update log
      problems: [],
      logId: null,
      waitingForLog: true,
      settings: {
        price: priceInput,
        makingCharges: makingChargesInput,
        diamondPrices: JSON.stringify(stonePrices),
      },
      // Ignore any reply left over from an earlier run
      lastHandled: updateFetcher.data,
    };
    setBanner(null);
    setDebugLogs([]);
    setProductStatus({});
    setLogNote(null);
    setResultFilter("all");
    setProgress({ total: products.length, done: 0, updated: 0, skipped: 0, failed: 0, running: true });

    // Save the values entered in the update log first; the first batch is sent
    // when the log answers (see the effect above)
    const liveRate =
      goldRates && !goldError
        ? { city: goldRates.city, gold: goldRates.gold, updatedAt: goldRates.updatedAt }
        : null;
    logFetcher.submit(
      {
        intent: "start",
        entry: JSON.stringify({
          goldRate: priceInput,
          makingCharges: makingChargesInput,
          stonePrices,
          liveRate,
          totalProducts: products.length,
        }),
      },
      { method: "POST", action: "/app/logs" }
    );
  };

  // Product table: what is shown on this page of the table
  const resultOf = (product) => productStatus[product.id]?.status || "unchecked";
  const resultCounts = products.reduce((counts, product) => {
    const result = resultOf(product);
    counts[result] = (counts[result] || 0) + 1;
    return counts;
  }, {});
  const resultFilterOptions = [
    { label: `All products (${products.length})`, value: "all" },
    ...(Object.keys(productStatus).length > 0
      ? [
          { label: `Price updated (${resultCounts.updated || 0})`, value: "updated" },
          { label: `Skipped (${resultCounts.skipped || 0})`, value: "skipped" },
          { label: `Not updated (${resultCounts.failed || 0})`, value: "failed" },
          { label: `Not checked yet (${resultCounts.unchecked || 0})`, value: "unchecked" },
        ]
      : []),
  ];
  const activeFilter = resultFilterOptions.some((o) => o.value === resultFilter)
    ? resultFilter
    : "all";
  const searchText = search.trim().toLowerCase();
  const visibleProducts = products.filter(
    (product) =>
      (!searchText || product.title.toLowerCase().includes(searchText)) &&
      (activeFilter === "all" || resultOf(product) === activeFilter)
  );
  const pageCount = Math.max(1, Math.ceil(visibleProducts.length / PRODUCTS_PER_PAGE));
  const currentPage = Math.min(page, pageCount - 1);
  const firstIndex = currentPage * PRODUCTS_PER_PAGE;
  const pageProducts = visibleProducts.slice(firstIndex, firstIndex + PRODUCTS_PER_PAGE);

  const handleSearchChange = (value) => {
    setSearch(value);
    setPage(0);
  };
  const handleResultFilterChange = (value) => {
    setResultFilter(value);
    setPage(0);
  };
  const toggleProduct = (id) => setOpenProducts((open) => ({ ...open, [id]: !open[id] }));

  return (
    <Page>
      <TitleBar title="Update prices" />
      <BlockStack gap="500">
        {banner && (
          <Banner tone={banner.tone} title={banner.title} onDismiss={() => setBanner(null)}>
            <p>{banner.text}</p>
          </Banner>
        )}

        <Layout>
          {/* Prices to apply + update button */}
          <Layout.Section>
            <Card>
              <BlockStack gap="500">
                <BlockStack gap="100">
                  <Text as="h2" variant="headingMd">
                    Prices to apply
                  </Text>
                  <Text as="p" tone="subdued">
                    These prices are used for every product when you press Update prices.
                  </Text>
                </BlockStack>

                <FormLayout>
                  <FormLayout.Group>
                    <TextField
                      label="Gold price 24K"
                      type="number"
                      prefix="₹"
                      suffix="per gram"
                      value={priceInput}
                      onChange={handlePriceChange}
                      autoComplete="off"
                      disabled={isUpdating}
                      helpText={
                        usingLiveRate
                          ? "Same as the live rate"
                          : goldRates
                            ? `Live rate: ₹${formatRupees(goldRates.gold["24k"])}`
                            : undefined
                      }
                    />
                    <TextField
                      label="Making charges"
                      type="number"
                      prefix="₹"
                      suffix="per gram"
                      value={makingChargesInput}
                      onChange={handleMakingChargesChange}
                      autoComplete="off"
                      disabled={isUpdating}
                      helpText="Not added when a variant has a wastage %"
                    />
                  </FormLayout.Group>
                </FormLayout>

                <Divider />

                <BlockStack gap="300">
                  <BlockStack gap="100">
                    <Text as="h3" variant="headingSm">
                      Diamond and stone prices
                    </Text>
                    <Text as="p" variant="bodySm" tone="subdued">
                      Price per carat. Each name matches a Diamond 1–3 choice on the products.
                    </Text>
                  </BlockStack>
                  <InlineGrid columns={{ xs: 1, sm: 2, md: 3 }} gap="300">
                    {Object.entries(diamondPrices).map(([type, value]) => (
                      <TextField
                        key={type}
                        label={type}
                        type="number"
                        prefix="₹"
                        suffix="per ct"
                        value={String(value)}
                        onChange={(val) => handleDiamondPriceChange(type, val)}
                        autoComplete="off"
                        disabled={isUpdating}
                      />
                    ))}
                  </InlineGrid>
                </BlockStack>

                <Divider />

                <InlineStack gap="300" blockAlign="center">
                  <Button
                    variant="primary"
                    size="large"
                    onClick={handleButtonClick}
                    loading={isUpdating}
                    disabled={isUpdating || productsLoading || logBusy}
                  >
                    Update prices
                  </Button>
                  {/* Leaving the page stops an update, so this waits until it is done */}
                  <Button size="large" onClick={() => navigate("/app/logs")} disabled={isUpdating}>
                    View update log
                  </Button>
                  {!isUpdating && (
                    <Text as="span" tone="subdued">
                      {productsLoading && products.length === 0
                        ? "Loading products…"
                        : `${products.length} products will be checked`}
                    </Text>
                  )}
                </InlineStack>

                {/* Price update progress */}
                {progress && (
                  <Box background="bg-surface-secondary" padding="400" borderRadius="200">
                    <BlockStack gap="300">
                      <InlineStack align="space-between" blockAlign="center" gap="200">
                        <InlineStack gap="200" blockAlign="center">
                          {progress.running && (
                            <Spinner size="small" accessibilityLabel="Updating prices" />
                          )}
                          <Text as="p" fontWeight="semibold">
                            {progress.running ? "Updating prices…" : "Update finished"}
                          </Text>
                        </InlineStack>
                        <Text as="p" tone="subdued">
                          {`${progress.done} of ${progress.total} products checked`}
                        </Text>
                      </InlineStack>
                      <ProgressBar
                        progress={progress.total ? Math.round((progress.done / progress.total) * 100) : 0}
                        tone={progress.failed > 0 ? "critical" : progress.running ? "highlight" : "success"}
                        size="small"
                      />
                      <InlineStack gap="200">
                        <Badge tone="success">{`${progress.updated} updated`}</Badge>
                        {progress.skipped > 0 && <Badge>{`${progress.skipped} skipped`}</Badge>}
                        {progress.failed > 0 && (
                          <Badge tone="critical">{`${progress.failed} not updated`}</Badge>
                        )}
                      </InlineStack>
                      {progress.running && (
                        <Text as="p" variant="bodySm" tone="subdued">
                          Keep this page open until it finishes.
                        </Text>
                      )}
                      {logNote && (
                        <Text as="p" variant="bodySm" tone={logNote.tone}>
                          {logNote.text}
                        </Text>
                      )}
                    </BlockStack>
                  </Box>
                )}
              </BlockStack>
            </Card>
          </Layout.Section>

          {/* Live gold rate + how prices are worked out */}
          <Layout.Section variant="oneThird">
            <BlockStack gap="400">
              <Card>
                <BlockStack gap="400">
                  <InlineStack align="space-between" blockAlign="center" gap="200">
                    <Text as="h2" variant="headingMd">
                      Live gold rate
                    </Text>
                    <Select
                      label="City"
                      labelHidden
                      options={GOLD_CITY_OPTIONS}
                      value={goldCity || DEFAULT_GOLD_CITY}
                      onChange={handleGoldCityChange}
                      disabled={goldLoading}
                    />
                  </InlineStack>

                  {goldLoading && !goldRates && (
                    <BlockStack gap="300">
                      <SkeletonDisplayText size="large" />
                      <SkeletonBodyText lines={2} />
                    </BlockStack>
                  )}
                  {goldError && !goldLoading && (
                    <Banner tone="critical">
                      <p>{goldError}</p>
                    </Banner>
                  )}
                  {goldRates && !goldError && (
                    <BlockStack gap="300">
                      <BlockStack gap="050">
                        <Text as="p" variant="bodySm" tone="subdued">
                          24K, per gram
                        </Text>
                        <InlineStack gap="200" blockAlign="center">
                          <Text as="p" variant="heading2xl">
                            ₹{formatRupees(goldRates.gold["24k"])}
                          </Text>
                          {usingLiveRate && <Badge tone="success">In use</Badge>}
                        </InlineStack>
                      </BlockStack>
                      <InlineGrid columns={2} gap="200">
                        <RateTile label="22K" value={goldRates.gold["22k"]} />
                        <RateTile label="18K" value={goldRates.gold["18k"]} />
                      </InlineGrid>
                      {goldRates.updatedAt && (
                        <Text as="p" variant="bodySm" tone="subdued">
                          Rate from {goldRates.updatedAt}
                        </Text>
                      )}
                    </BlockStack>
                  )}

                  <InlineStack gap="200">
                    <Button onClick={() => fetchGoldPrice()} loading={goldLoading} disabled={goldLoading}>
                      Refresh
                    </Button>
                    <Button
                      onClick={applyLiveGoldPrice}
                      disabled={!goldRates || Boolean(goldError) || isUpdating || usingLiveRate}
                    >
                      Use this rate
                    </Button>
                  </InlineStack>
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    How prices are worked out
                  </Text>
                  <BlockStack gap="100">
                    <Text as="h3" variant="headingSm">
                      Gold jewellery
                    </Text>
                    <Text as="p" variant="bodySm" tone="subdued">
                      24K price × karat purity × gold weight, plus making charges × gold weight (or
                      the wastage % instead), plus each stone&apos;s price per carat × carats.
                    </Text>
                  </BlockStack>
                  <BlockStack gap="100">
                    <Text as="h3" variant="headingSm">
                      Loose diamonds
                    </Text>
                    <Text as="p" variant="bodySm" tone="subdued">
                      Price per carat × carats. No gold or making charges.
                    </Text>
                  </BlockStack>
                  <Text as="p" variant="bodySm" tone="subdued">
                    Karat purity: {PURITY_TEXT}. Only yellow, rose and white gold variants are
                    priced.
                  </Text>
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>

          {/* Product table */}
          <Layout.Section>
            <Card padding="0">
              <Box padding="400">
                <BlockStack gap="300">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="h2" variant="headingMd">
                      Products
                    </Text>
                    <Button
                      variant="plain"
                      onClick={fetchProducts}
                      disabled={productsLoading || isUpdating}
                    >
                      Reload list
                    </Button>
                  </InlineStack>
                  <InlineGrid columns={{ xs: 1, md: ["twoThirds", "oneThird"] }} gap="300">
                    <TextField
                      label="Search products"
                      labelHidden
                      placeholder="Search by product name"
                      value={search}
                      onChange={handleSearchChange}
                      clearButton
                      onClearButtonClick={() => handleSearchChange("")}
                      autoComplete="off"
                    />
                    <Select
                      label="Show"
                      labelInline
                      options={resultFilterOptions}
                      value={activeFilter}
                      onChange={handleResultFilterChange}
                    />
                  </InlineGrid>
                </BlockStack>
              </Box>

              {productsLoading && products.length === 0 ? (
                <Box padding="600">
                  <InlineStack gap="200" align="center" blockAlign="center">
                    <Spinner size="small" accessibilityLabel="Loading products" />
                    <Text as="span" tone="subdued">
                      Loading products…
                    </Text>
                  </InlineStack>
                </Box>
              ) : (
                <IndexTable
                  resourceName={{ singular: "product", plural: "products" }}
                  itemCount={pageProducts.length}
                  selectable={false}
                  loading={productsLoading}
                  headings={[
                    { title: "Product" },
                    { title: "Variants", alignment: "end" },
                    { title: "Price", alignment: "end" },
                    { title: "Result" },
                    { title: "Details", hidden: true },
                  ]}
                  emptyState={
                    <EmptySearchResult
                      title="No products found"
                      description={searchText ? "Try a different name." : "No products match this filter."}
                      withIllustration
                    />
                  }
                  pagination={{
                    hasPrevious: currentPage > 0,
                    onPrevious: () => setPage(currentPage - 1),
                    hasNext: currentPage < pageCount - 1,
                    onNext: () => setPage(currentPage + 1),
                    label: visibleProducts.length
                      ? `${firstIndex + 1}–${firstIndex + pageProducts.length} of ${visibleProducts.length}`
                      : "",
                  }}
                >
                  {pageProducts.flatMap((product, index) => {
                    const result = productStatus[product.id];
                    const badge = result && STATUS_BADGE[result.status];
                    const stones = stoneSummary(product);
                    const open = Boolean(openProducts[product.id]);
                    const rows = [
                      <IndexTable.Row
                        id={product.id}
                        key={product.id}
                        position={index}
                        onClick={() => toggleProduct(product.id)}
                      >
                        <IndexTable.Cell>
                          <div style={WRAP_TEXT}>
                            <BlockStack gap="050">
                              <Text as="span" fontWeight="semibold">
                                {product.title}
                              </Text>
                              {stones && (
                                <Text as="span" variant="bodySm" tone="subdued">
                                  {stones}
                                </Text>
                              )}
                            </BlockStack>
                          </div>
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          <Text as="span" alignment="end" numeric>
                            {product.variants.edges.length}
                          </Text>
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          <Text as="span" alignment="end" numeric>
                            {priceRange(product)}
                          </Text>
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {badge ? (
                            <div style={WRAP_TEXT}>
                              <BlockStack gap="100" inlineAlign="start">
                                <Badge tone={badge.tone}>{badge.label}</Badge>
                                {result.error && result.status !== "updated" && (
                                  <Text
                                    as="span"
                                    variant="bodySm"
                                    tone={result.status === "failed" ? "critical" : "subdued"}
                                  >
                                    {result.error}
                                  </Text>
                                )}
                              </BlockStack>
                            </div>
                          ) : (
                            <Text as="span" tone="subdued">
                              —
                            </Text>
                          )}
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {/* The whole row is clickable; this only shows it */}
                          <span style={{ color: "var(--p-color-text-link)" }}>
                            {open ? "Hide variants ▴" : "Show variants ▾"}
                          </span>
                        </IndexTable.Cell>
                      </IndexTable.Row>,
                    ];
                    if (open) {
                      rows.push(
                        <IndexTable.Row
                          id={`${product.id}-variants`}
                          key={`${product.id}-variants`}
                          position={index}
                        >
                          <IndexTable.Cell colSpan={5}>
                            <Box paddingBlock="200">
                              <VariantDetails product={product} />
                            </Box>
                          </IndexTable.Cell>
                        </IndexTable.Row>
                      );
                    }
                    return rows;
                  })}
                </IndexTable>
              )}
            </Card>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}
