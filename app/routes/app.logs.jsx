import { useState } from "react";
import { useLoaderData, useNavigate } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  InlineStack,
  InlineGrid,
  Text,
  Badge,
  Banner,
  Button,
  Collapsible,
  Divider,
  Pagination,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import {
  describeLogError,
  finishPriceLog,
  listPriceLogs,
  startPriceLog,
} from "../price-log.server";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  try {
    return await listPriceLogs(admin, session.shop, {
      after: params.get("after"),
      before: params.get("before"),
    });
  } catch (error) {
    const { message, needsPermission } = describeLogError(error);
    return { logs: [], pageInfo: null, error: message, needsPermission };
  }
};

// The Update Prices page saves each run here: "start" when it begins (the
// values entered), "finish" when all batches are done (the result).
export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  try {
    switch (formData.get("intent")) {
      case "start": {
        const entry = JSON.parse(formData.get("entry"));
        return { logId: await startPriceLog(admin, session.shop, entry) };
      }
      case "finish": {
        const result = JSON.parse(formData.get("result"));
        await finishPriceLog(admin, formData.get("logId"), result);
        return { logSaved: true };
      }
      default:
        return { logError: "Unknown log request" };
    }
  } catch (error) {
    return { logError: describeLogError(error).message };
  }
};

const formatRupees = (value) =>
  `₹${Number(value).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const capitalize = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : "");

function StatusBadge({ log }) {
  if (!log.finished) return <Badge tone="attention">Not finished</Badge>;
  if (log.failed > 0) return <Badge tone="critical">{`${log.failed} not updated`}</Badge>;
  return <Badge tone="success">All updated</Badge>;
}

function Value({ label, children }) {
  return (
    <Text as="p">
      {label}:{" "}
      <Text as="span" fontWeight="semibold">
        {children}
      </Text>
    </Text>
  );
}

function LogEntry({ log }) {
  const [showStones, setShowStones] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const idSuffix = log.id.replace(/\D/g, "");
  const stones = Object.entries(log.stonePrices || {});
  const live = log.liveRate;
  const hiddenProblems = (log.skipped || 0) + (log.failed || 0) - log.problems.length;

  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center" gap="200">
          <Text as="h2" variant="headingMd">
            {log.startedLabel || "Unknown time"}
          </Text>
          <StatusBadge log={log} />
        </InlineStack>

        <InlineGrid columns={{ xs: 1, sm: 2 }} gap="200">
          <Value label="Gold price 24K">
            {log.goldRate !== null ? `${formatRupees(log.goldRate)} per gram` : "—"}
          </Value>
          <Value label="Making charges">
            {log.makingCharges !== null ? formatRupees(log.makingCharges) : "—"}
          </Value>
        </InlineGrid>

        {live?.gold?.["24k"] && (
          <Text as="p" tone="subdued">
            Live rate at that time ({capitalize(live.city)}): 24K {formatRupees(live.gold["24k"])}
            {live.gold["22k"] ? ` · 22K ${formatRupees(live.gold["22k"])}` : ""}
            {live.gold["18k"] ? ` · 18K ${formatRupees(live.gold["18k"])}` : ""}
            {live.updatedAt ? ` (rate from ${live.updatedAt})` : ""}
          </Text>
        )}

        <Divider />

        {log.finished ? (
          <BlockStack gap="100">
            <Text as="p">
              {log.totalProducts} products checked: {log.updated} updated · {log.skipped} skipped ·{" "}
              {log.failed} not updated
            </Text>
            <Text as="p" tone="subdued">
              Finished {log.finishedLabel}
              {log.minutes !== null ? ` (took ${log.minutes < 1 ? "under a minute" : `${log.minutes} min`})` : ""}
            </Text>
          </BlockStack>
        ) : (
          <Text as="p" tone="caution">
            This update did not finish: the page was closed or the connection dropped before the
            end (or it is still running). Some of the {log.totalProducts} products may still have
            the old price. Run Update prices again to be sure.
          </Text>
        )}

        <InlineStack gap="400">
          <Button
            variant="plain"
            disclosure={showStones ? "up" : "down"}
            onClick={() => setShowStones((open) => !open)}
            ariaControls={`stones-${idSuffix}`}
          >
            Diamond and stone prices
          </Button>
          {log.problems.length > 0 && (
            <Button
              variant="plain"
              disclosure={showProblems ? "up" : "down"}
              onClick={() => setShowProblems((open) => !open)}
              ariaControls={`problems-${idSuffix}`}
            >
              {`Skipped and not updated products (${log.problems.length + Math.max(0, hiddenProblems)})`}
            </Button>
          )}
        </InlineStack>

        <Collapsible id={`stones-${idSuffix}`} open={showStones}>
          <InlineGrid columns={{ xs: 1, sm: 2, md: 3 }} gap="100">
            {stones.map(([name, price]) => (
              <Text as="p" key={name}>
                {name}: {formatRupees(price)}
              </Text>
            ))}
          </InlineGrid>
        </Collapsible>

        <Collapsible id={`problems-${idSuffix}`} open={showProblems}>
          <BlockStack gap="200">
            {log.problems.map((problem, index) => (
              <BlockStack gap="050" key={index}>
                <InlineStack gap="200" blockAlign="center">
                  <Text as="span" fontWeight="semibold">
                    {problem.title}
                  </Text>
                  {problem.status === "skipped" ? (
                    <Badge>Skipped</Badge>
                  ) : (
                    <Badge tone="critical">Not updated</Badge>
                  )}
                </InlineStack>
                {problem.error && (
                  <Text as="p" variant="bodySm" tone={problem.status === "skipped" ? "subdued" : "critical"}>
                    {problem.error}
                  </Text>
                )}
              </BlockStack>
            ))}
            {hiddenProblems > 0 && (
              <Text as="p" tone="subdued">
                …and {hiddenProblems} more
              </Text>
            )}
          </BlockStack>
        </Collapsible>
      </BlockStack>
    </Card>
  );
}

export default function PriceUpdateLog() {
  const { logs, pageInfo, error, needsPermission } = useLoaderData();
  const navigate = useNavigate();
  const showPagination = pageInfo && (pageInfo.hasNextPage || pageInfo.hasPreviousPage);

  return (
    <Page>
      <TitleBar title="Update log" />
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            <Text as="p" tone="subdued">
              Each time you press Update prices, the prices you entered and the result are saved
              here, newest first.
            </Text>

            {error && (
              <Banner
                tone={needsPermission ? "warning" : "critical"}
                title={needsPermission ? "Permission needed" : "Could not load the log"}
              >
                <p>{error}</p>
              </Banner>
            )}

            {!error && logs.length === 0 && (
              <Card>
                <Text as="p">
                  No price updates saved yet. The next time you press Update prices, it will
                  appear here.
                </Text>
              </Card>
            )}

            {logs.map((log) => (
              <LogEntry key={log.id} log={log} />
            ))}

            {showPagination && (
              <InlineStack align="center">
                <Pagination
                  hasPrevious={pageInfo.hasPreviousPage}
                  previousTooltip="Newer"
                  onPrevious={() => navigate(`?before=${encodeURIComponent(pageInfo.startCursor)}`)}
                  hasNext={pageInfo.hasNextPage}
                  nextTooltip="Older"
                  onNext={() => navigate(`?after=${encodeURIComponent(pageInfo.endCursor)}`)}
                  label="Newer · Older"
                />
              </InlineStack>
            )}
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}
