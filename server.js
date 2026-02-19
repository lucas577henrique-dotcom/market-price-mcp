import express from "express";
import { z } from "zod";
import { chromium } from "playwright";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";

const PORT = process.env.PORT || 3000;

const CompareInput = z.object({
  items: z.array(z.string()).min(1).max(60),
  max_results_per_store: z.number().int().min(1).max(3).default(1),
  prefer_white_label: z.boolean().default(true)
});

async function comparePrices({ items }) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: "pt-PT" });
  const page = await context.newPage();

  const results = [];
  const totals = { continente: 0, auchan: 0, pingodoce: 0 };

  for (const item of items) {

    async function search(store, urlBase) {
      try {
        const url = urlBase + encodeURIComponent(item);
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1500);

        const name = await page.locator("h3, h2").first().innerText().catch(() => null);
        const priceText = await page.locator("[class*=price], .price").first().innerText().catch(() => null);

        if (!name || !priceText) return null;

        const price = Number(priceText.replace(",", ".").replace(/[^\d.]/g, ""));
        if (!price) return null;

        return {
          name,
          price,
          url,
          isWhiteLabel:
            name.toLowerCase().includes(store)
        };

      } catch {
        return null;
      }
    }

    const continente =
      await search("continente", "https://www.continente.pt/pesquisa/?q=");

    const auchan =
      await search("auchan", "https://www.auchan.pt/pt/pesquisa?q=");

    const pingodoce =
      await search("pingo doce", "https://www.pingodoce.pt/?s=");

    if (continente?.price) totals.continente += continente.price;
    if (auchan?.price) totals.auchan += auchan.price;
    if (pingodoce?.price) totals.pingodoce += pingodoce.price;

    results.push({
      query: item,
      stores: { continente, auchan, pingodoce }
    });

  }

  await browser.close();

  return {
    currency: "EUR",
    items: results,
    totals,
    fetchedAt: new Date().toISOString()
  };
}

const app = express();

app.get("/health", (req, res) =>
  res.json({ ok: true })
);

app.get("/mcp", async (req, res) => {

  const transport = new SSEServerTransport("/mcp", res);

  const server = new McpServer({
    name: "market-price-mcp",
    version: "1.0.0"
  });

  server.tool(
    "compare_prices",
    "Compare prices",
    CompareInput,
    async (input) => {

      const result =
        await comparePrices(input);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result)
          }
        ]
      };

    }
  );

  await server.connect(transport);

});

app.listen(PORT, () =>
  console.log("Server running")
);
