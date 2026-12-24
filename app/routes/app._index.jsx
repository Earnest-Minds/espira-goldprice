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
  ResourceList,
  ResourceItem,
  TextField,
  Banner,
  Badge,
  ProgressBar,
  Spinner,
  Select,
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
  const priceMap = {
    "24k": 1,
    "22k": 0.925,
    "18k": 0.76,
    "14k": 0.6,
    "9k": 0.385,
  };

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

// 4) REACT COMPONENT: Show Banner on success/error instead of using alert()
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

  // Input fields
  const [priceInput, setPriceInput] = useState("10500");
  const [makingChargesInput, setMakingChargesInput] = useState("1500");
  const [diamondPrices, setDiamondPrices] = useState({
    "Round Solitaire 5ct+": 30000,
    "Round Solitaire 3ct+": 30000,
    "Round Solitaire 2ct+": 30000,
    "Round Solitaire 0.50ct+": 30000,
    "Fancy Solitaire 5ct+": 30000,
    "Fancy Solitaire 3ct+": 30000,
    "Fancy Solitaire 2ct+": 30000,
    "Fancy Solitaire 0.5ct+": 30000,
    "Small Diamonds": 20000,
    "Gemstones": 15000,
    // Names must match the choices of the product metafields custom.diamond_1/2/3 exactly
    "Emerald": 15000,
    "Ruby": 15000,
    "Sapphire": 15000,
  });

  // Debug logs
  const [debugLogs, setDebugLogs] = useState([]);

  // NEW: Banner message & status
  const [bannerMessage, setBannerMessage] = useState("");
  const [bannerStatus, setBannerStatus] = useState("info"); // "success", "critical", etc.

  // Price update progress: { total, done, updated, skipped, failed, running }
  const [progress, setProgress] = useState(null);
  // Result per product id: { status, error }, shown as a badge in the product list
  const [productStatus, setProductStatus] = useState({});
  // The update in progress: batches to send, settings, totals so far
  const runRef = useRef(null);
  const isUpdating = Boolean(progress?.running);
  // Whether this update was saved in the update log: { tone, text }
  const [logNote, setLogNote] = useState(null);
  const lastLogReply = useRef(undefined);
  const logBusy = logFetcher.state !== "idle";

  // Fetch live gold rates for a city (the server calls the gold price API)
  const fetchGoldPrice = (city = goldCity || DEFAULT_GOLD_CITY) => {
    goldFetcher.submit({ action: "goldPrice", city }, { method: "GET" });
  };

  const handleGoldCityChange = (city) => {
    setGoldCity(city);
    window.localStorage.setItem("goldCity", city);
  };

  // Copy the live 24K rate into the "Gold Price 24k" box used for the update
  const applyLiveGoldPrice = () => {
    if (goldRates?.gold?.["24k"]) setPriceInput(String(goldRates.gold["24k"]));
  };

  const formatRupees = (value) =>
    Number(value).toLocaleString("en-IN", { maximumFractionDigits: 2 });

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
      setBannerStatus("critical");
      setBannerMessage(
        `${updated} product(s) updated, ${failed} NOT updated${skippedText}. Not updated: ${names}${more}. ` +
          `Press Update Prices again to retry.`
      );
    } else {
      setBannerStatus("success");
      setBannerMessage(`Prices updated for ${updated} product(s)${skippedText}.`);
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
    setDiamondPrices((prevPrices) => ({
      ...prevPrices,
      [type]: parseFloat(value) || 0,
    }));
  };

  // Button to start update
  const handleButtonClick = () => {
    if (!priceInput || isNaN(priceInput) || parseFloat(priceInput) <= 0) {
      setBannerMessage("Please enter a valid gold price");
      setBannerStatus("critical");
      return;
    }
    if (products.length === 0) {
      setBannerMessage("No products loaded yet. Wait for the product list to appear, then try again.");
      setBannerStatus("critical");
      return;
    }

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
        diamondPrices: JSON.stringify(diamondPrices),
      },
      // Ignore any reply left over from an earlier run
      lastHandled: updateFetcher.data,
    };
    setBannerMessage("");
    setDebugLogs([]);
    setProductStatus({});
    setLogNote(null);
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
          stonePrices: diamondPrices,
          liveRate,
          totalProducts: products.length,
        }),
      },
      { method: "POST", action: "/app/logs" }
    );
  };

  return (
    <Page>
      <TitleBar title="Update Prices" />

      <Layout>
        {/* SECTION: Banner for success/error messages */}
        <Layout.Section>
          {bannerMessage && (
            <Card sectioned>
              <Banner
                title={bannerStatus === "success" ? "Success" : "Error"}
                tone={bannerStatus}
              >
                <p>{bannerMessage}</p>
              </Banner>
            </Card>
          )}
        </Layout.Section>

        {/* SECTION: Gold price & update controls */}
        <Layout.Section variant="oneHalf">
          <Card padding="1600">
            <BlockStack gap="400">
              <Text as="h2" variant="headingLg" alignment="center">
                Current Gold Price (24K)
              </Text>
              <InlineStack align="center">
                <Select
                  label="City"
                  labelInline
                  options={GOLD_CITY_OPTIONS}
                  value={goldCity || DEFAULT_GOLD_CITY}
                  onChange={handleGoldCityChange}
                  disabled={goldLoading}
                />
              </InlineStack>
              {goldLoading && !goldRates && (
                <InlineStack gap="200" align="center" blockAlign="center">
                  <Spinner size="small" accessibilityLabel="Loading gold price" />
                  <Text as="span">Loading gold price...</Text>
                </InlineStack>
              )}
              {goldError && !goldLoading && (
                <Text as="p" alignment="center" tone="critical">
                  Error: {goldError}
                </Text>
              )}
              {goldRates && !goldError && (
                <BlockStack gap="200">
                  <Text as="p" variant="heading2xl" alignment="center">
                    ₹{formatRupees(goldRates.gold["24k"])}
                  </Text>
                  <Text as="p" variant="bodySm" alignment="center">
                    per gram · 22K ₹{formatRupees(goldRates.gold["22k"])} · 18K ₹
                    {formatRupees(goldRates.gold["18k"])}
                  </Text>
                  {goldRates.updatedAt && (
                    <Text as="p" variant="bodySm" alignment="center" tone="subdued">
                      Updated {goldRates.updatedAt}
                    </Text>
                  )}
                </BlockStack>
              )}
              <InlineStack gap="300" align="center">
                <Button
                  onClick={() => fetchGoldPrice()}
                  loading={goldLoading}
                  disabled={goldLoading}
                >
                  Refresh Price
                </Button>
                <Button
                  onClick={applyLiveGoldPrice}
                  disabled={!goldRates || Boolean(goldError) || isUpdating}
                >
                  Use this price
                </Button>
              </InlineStack>
              <BlockStack gap="400" alignment="center">
                <InlineStack gap="300" align="center">
                  <TextField
                    label="Gold Price 24k (₹)"
                    value={priceInput}
                    onChange={handlePriceChange}
                    autoComplete="off"
                    type="number"
                  />
                  <TextField
                    label="Making Charges (₹)"
                    value={makingChargesInput}
                    onChange={handleMakingChargesChange}
                    autoComplete="off"
                    type="number"
                  />
                </InlineStack>
              </BlockStack>
              <BlockStack gap="400">
                <Text variant="headingMd">Diamond Prices (₹)</Text>
                {Object.entries(diamondPrices).map(([type, value]) => (
                  <TextField
                    key={type}
                    label={type}
                    value={value}
                    onChange={(val) => handleDiamondPriceChange(type, val)}
                    type="number"
                  />
                ))}
              </BlockStack>
              <InlineStack gap="300" align="center">
                <Button
                  onClick={handleButtonClick}
                  loading={isUpdating}
                  disabled={isUpdating || productsLoading || logBusy}
                  variant="primary"
                >
                  Update Prices
                </Button>
                {/* Leaving the page stops an update, so this waits until it is done */}
                <Button onClick={() => navigate("/app/logs")} disabled={isUpdating}>
                  View update log
                </Button>
              </InlineStack>

              {/* Price update progress */}
              {progress && (
                <BlockStack gap="200">
                  <InlineStack gap="200" blockAlign="center">
                    {progress.running && (
                      <Spinner size="small" accessibilityLabel="Updating prices" />
                    )}
                    <Text as="p" variant="bodyMd" fontWeight="semibold">
                      {progress.running
                        ? `Updating prices… ${progress.done} of ${progress.total} products checked`
                        : `Finished: ${progress.done} of ${progress.total} products checked`}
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
                    <Text as="p" tone="subdued">
                      Keep this page open until it finishes.
                    </Text>
                  )}
                  {logNote && (
                    <Text as="p" variant="bodySm" tone={logNote.tone}>
                      {logNote.text}
                    </Text>
                  )}
                </BlockStack>
              )}
            </BlockStack>
          </Card>
        </Layout.Section>

        {/* SECTION: Product List */}
        <Layout.Section>
          <Card>
            <BlockStack gap="4">
              <Text variant="headingLg">Available Products</Text>
              {productsLoading ? (
                <InlineStack gap="200" align="center" blockAlign="center">
                  <Spinner size="small" accessibilityLabel="Loading products" />
                  <Text as="span">Loading products...</Text>
                </InlineStack>
              ) : (
                <ResourceList
                  items={products}
                  renderItem={(product) => {
                    const result = productStatus[product.id];
                    const badge = result && STATUS_BADGE[result.status];
                    return (
                      <ResourceItem
                        id={product.id}
                        accessibilityLabel={`View details for ${product.title}`}
                      >
                        <BlockStack gap="200">
                          <InlineStack gap="200" blockAlign="center">
                            <Text as="h3" variant="headingSm" fontWeight="bold">
                              {product.title}
                            </Text>
                            {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
                          </InlineStack>
                          {result?.error && result.status !== "updated" && (
                            <Text
                              as="p"
                              variant="bodySm"
                              tone={result.status === "failed" ? "critical" : "subdued"}
                            >
                              {result.error}
                            </Text>
                          )}
                          {product.metafields.edges
                            .filter((mEdge) => mEdge.node.namespace === "custom")
                            .map((mEdge, index) => (
                              <Text key={index} variant="bodySm" color="subdued">
                                {mEdge.node.key}: {mEdge.node.value}
                              </Text>
                            ))}
                          {product.variants.edges.map((edge, idx) => (
                            <BlockStack key={idx} gap="1">
                              <Text variant="bodyMd" fontWeight="bold">
                                Variant: {edge.node.title || "No Title"}
                              </Text>
                              <Text variant="bodySm">
                                Price: ₹{edge.node.price || "N/A"}
                              </Text>
                              <Text variant="bodySm">
                                Compare At Price: ₹{edge.node.compareAtPrice || "N/A"}
                              </Text>
                              <Text variant="bodySm">
                                Weight:{" "}
                                {getMetafieldValue(edge.node.metafields.edges, "weight")
                                  ? `${getMetafieldValue(edge.node.metafields.edges, "weight")} g`
                                  : "N/A"}
                              </Text>
                              <Text variant="bodySm">
                                Wastage%:{" "}
                                {getMetafieldValue(edge.node.metafields.edges, "wastage_percentage") ||
                                  "N/A"}
                              </Text>
                            </BlockStack>
                          ))}
                        </BlockStack>
                      </ResourceItem>
                    );
                  }}
                />
              )}
            </BlockStack>
          </Card>
        </Layout.Section>
      </Layout>
    </Page>
  );
}
