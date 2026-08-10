import express from "express";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 8080);
const HEADLESS = process.env.HEADLESS !== "false";
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30 * 60 * 1000);

const STORES = {
  continente: {
    id: "continente",
    label: "Continente",
    searchUrl: (q) => `https://www.continente.pt/pesquisa/?q=${encodeURIComponent(q)}`,
  },
  pingodoce: {
    id: "pingodoce",
    label: "Pingo Doce (Mercadão)",
    searchUrl: (q) => `https://www.mercadao.pt/store/pingo-doce/search?query=${encodeURIComponent(q)}`,
  },
  auchan: {
    id: "auchan",
    label: "Auchan",
    searchUrl: (q) => `https://www.auchan.pt/pt/pesquisa?q=${encodeURIComponent(q)}`,
  },
};

const cache = new Map();

function normalizeText(value = "") {
  return String(value)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function scoreMatch(query, name) {
  const q = new Set(normalizeText(query).split(" ").filter(Boolean));
  const n = new Set(normalizeText(name).split(" ").filter(Boolean));
  if (!q.size) return 0;
  let hits = 0;
  for (const token of q) if (n.has(token)) hits++;
  return hits / q.size;
}

function parseMoney(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/\s/g, "")
    .replace(/€/g, "")
    .replace(/\.(?=\d{3}(?:\D|$))/g, "")
    .replace(",", ".");
  const match = clean.match(/\d+(?:\.\d{1,2})?/);
  return match ? Number(match[0]) : null;
}

function dedupeProducts(products) {
  const seen = new Set();
  const out = [];
  for (const p of products) {
    if (!p?.name || !Number.isFinite(p?.price)) continue;
    const key = `${normalizeText(p.name)}|${p.price}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function walkJsonLd(node, storeId, out) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) walkJsonLd(child, storeId, out);
    return;
  }
  if (typeof node !== "object") return;

  const type = node["@type"];
  const isProduct = type === "Product" || (Array.isArray(type) && type.includes("Product"));
  if (isProduct) {
    const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
    const price = parseMoney(offers?.price ?? offers?.lowPrice ?? node.price);
    if (node.name && price !== null) {
      out.push({
        store: storeId,
        name: String(node.name).trim(),
        price,
        currency: "EUR",
        url: offers?.url || node.url || null,
        source: "json-ld",
      });
    }
  }

  for (const value of Object.values(node)) walkJsonLd(value, storeId, out);
}

async function extractJsonLdProducts(page, storeId) {
  const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
  const out = [];
  for (const raw of blocks) {
    try {
      walkJsonLd(JSON.parse(raw), storeId, out);
    } catch {
      // Alguns sites têm JSON-LD inválido/fragmentado. Ignoramos e usamos fallback DOM.
    }
  }
  return out;
}

async function extractDomProducts(page, storeId) {
  const rows = await page.evaluate(() => {
    const euro = /(?:€\s*\d+[.,]\d{1,2}|\d+[.,]\d{1,2}\s*€)/;
    const candidates = Array.from(
      document.querySelectorAll(
        'article, li, [class*="product" i], [data-product], [data-testid*="product" i]'
      )
    ).slice(0, 500);

    const result = [];
    for (const el of candidates) {
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 1200) continue;
      const money = text.match(euro);
      if (!money) continue;

      const heading = (
        el.querySelector('h1,h2,h3,h4,[class*="name" i],[class*="title" i],[data-testid*="name" i]')?.textContent || ""
      ).replace(/\s+/g, " ").trim();
      if (heading.length < 2) continue;

      const href = el.querySelector('a[href]')?.href || null;
      result.push({ name: heading, priceText: money[0], url: href });
    }
    return result;
  });

  return rows
    .map((row) => ({
      store: storeId,
      name: row.name,
      price: parseMoney(row.priceText),
      currency: "EUR",
      url: row.url,
      source: "dom",
    }))
    .filter((p) => Number.isFinite(p.price));
}

async function searchStore(storeId, query, limit = 5) {
  const store = STORES[storeId];
  if (!store) throw new Error(`Loja desconhecida: ${storeId}`);

  const cacheKey = `${storeId}|${normalizeText(query)}|${limit}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const browser = await chromium.launch({ headless: HEADLESS });
  try {
    const context = await browser.newContext({
      locale: "pt-PT",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();

    await page.goto(store.searchUrl(query), {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });

    // Dá tempo para catálogos renderizados em JavaScript aparecerem.
    await page.waitForTimeout(2500);

    let products = await extractJsonLdProducts(page, storeId);
    if (!products.length) products = await extractDomProducts(page, storeId);

    products = dedupeProducts(products)
      .map((p) => ({ ...p, relevance: scoreMatch(query, p.name) }))
      .filter((p) => p.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || a.price - b.price)
      .slice(0, limit);

    const value = {
      store: storeId,
      label: store.label,
      query,
      products,
      found: products.length,
      searchedUrl: page.url(),
      checkedAt: new Date().toISOString(),
    };

    cache.set(cacheKey, { at: Date.now(), value });
    return value;
  } finally {
    await browser.close();
  }
}

async function searchAll(query, limit = 5) {
  const ids = Object.keys(STORES);
  const settled = await Promise.allSettled(ids.map((id) => searchStore(id, query, limit)));
  return settled.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    const id = ids[index];
    return {
      store: id,
      label: STORES[id].label,
      query,
      products: [],
      found: 0,
      error: String(result.reason?.message || result.reason),
      checkedAt: new Date().toISOString(),
    };
  });
}

async function compareBasket(items) {
  const rows = [];

  for (const item of items) {
    const query = [item.brand, item.query].filter(Boolean).join(" ");
    const results = await searchAll(query, 5);
    const picks = results.map((r) => ({
      store: r.store,
      label: r.label,
      product: r.products?.[0] || null,
      error: r.error || null,
    }));
    rows.push({ item, picks });
  }

  const totals = Object.fromEntries(
    Object.values(STORES).map((s) => [s.id, { store: s.id, label: s.label, total: 0, missing: 0, items: [] }])
  );

  for (const row of rows) {
    for (const pick of row.picks) {
      const qty = row.item.quantity || 1;
      if (!pick.product) {
        totals[pick.store].missing += 1;
        continue;
      }
      totals[pick.store].total += pick.product.price * qty;
      totals[pick.store].items.push({ query: row.item.query, quantity: qty, product: pick.product });
    }
  }

  const singleStoreRanking = Object.values(totals)
    .map((v) => ({ ...v, total: Number(v.total.toFixed(2)) }))
    .sort((a, b) => a.missing - b.missing || a.total - b.total);

  const split = rows.map((row) => {
    const available = row.picks
      .filter((p) => p.product)
      .sort((a, b) => a.product.price - b.product.price);
    return { item: row.item, best: available[0] || null };
  });

  const splitTotal = Number(
    split
      .reduce((sum, row) => sum + (row.best?.product?.price || 0) * (row.item.quantity || 1), 0)
      .toFixed(2)
  );

  return {
    rows,
    singleStoreRanking,
    bestSingleStore: singleStoreRanking[0] || null,
    split,
    splitTotal,
    caveat:
      "Preço e disponibilidade podem variar por morada, loja, sessão e promoções. Resultados devem ser confirmados antes da compra.",
  };
}

function buildMcpServer() {
  const server = new McpServer(
    { name: "market-price-mcp", version: "2.0.0" },
    {
      instructions:
        "Use search_all para comparar um produto e compare_basket para listas. Não trate produtos diferentes como equivalentes quando marca, tamanho ou variante forem importantes para o utilizador. Informe itens ausentes e diferenças de embalagem.",
    }
  );

  server.registerTool(
    "search_all",
    {
      title: "Pesquisar nos supermercados",
      description:
        "Pesquisa um produto no Continente, Pingo Doce/Mercadão e Auchan e retorna opções com preço e relevância.",
      inputSchema: {
        query: z.string().min(2),
        limit: z.number().int().min(1).max(10).optional(),
      },
    },
    async ({ query, limit }) => ({
      content: [{ type: "text", text: JSON.stringify(await searchAll(query, limit || 5), null, 2) }],
    })
  );

  server.registerTool(
    "compare_basket",
    {
      title: "Comparar lista de compras",
      description:
        "Compara uma lista de compras entre Continente, Pingo Doce/Mercadão e Auchan, calculando a cesta por loja e a combinação item a item mais barata.",
      inputSchema: {
        items: z
          .array(
            z.object({
              query: z.string().min(2),
              quantity: z.number().positive().optional(),
              brand: z.string().optional(),
            })
          )
          .min(1)
          .max(40),
      },
    },
    async ({ items }) => ({
      content: [{ type: "text", text: JSON.stringify(await compareBasket(items), null, 2) }],
    })
  );

  return server;
}

const transports = {};

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    name: "Market Price MCP",
    version: "2.0.0",
    stores: Object.values(STORES).map((s) => s.label),
    mcp: "/mcp",
  });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, version: "2.0.0", stores: Object.keys(STORES) });
});

app.all("/mcp", async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    let transport = sessionId ? transports[sessionId] : undefined;

    if (!transport) {
      if (req.method !== "POST" || !isInitializeRequest(req.body)) {
        return res.status(400).json({ error: "Missing or invalid MCP session" });
      }

      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports[id] = transport;
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) delete transports[transport.sessionId];
      };

      const server = buildMcpServer();
      await server.connect(transport);
    }

    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
  }
});

app.listen(PORT, () => {
  console.log(`Market Price MCP v2 running on port ${PORT}`);
});
