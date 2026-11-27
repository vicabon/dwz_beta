/**
 * Multi-Source Taiwan Stock / ETF Price Service (Browser Client).
 *
 * Layer 1 (Instant, Zero-CORS, GitHub Pages Static):
 *   - Loads data/tw_stock_prices.json (5-source Python-verified quotes for core & popular ETFs/stocks)
 *   - Loads data/tw_stock_catalog.json (all ~2,360 TWSE + TPEx listed/OTC tickers)
 *
 * Layer 2 (Live Browser Refresh & On-Demand Verification):
 *   - Direct CORS call to FinMind API (Access-Control-Allow-Origin: *)
 *   - Resilient CORS-relay live lookup to TWSE MIS, Yahoo Finance, and Cnyes for intraday / newly added tickers
 *   - Reconciles >=3 sources with exact spread %, trade date alignment, and market-hours awareness
 */
(function (root) {
  "use strict";

  const SPREAD_TOLERANCE_PCT = 0.5;
  const FETCH_TIMEOUT_MS = 7000;

  const state = {
    meta: null,
    quotes: {}, // ticker -> full verified quote object
    catalog: {}, // ticker -> [name, price, market, date]
    catalogList: [], // [{ticker, name, price, market, date}] for fast autocomplete
    history: null, // loaded tw_stock_history.json ({ dates, series, healedSplits })
    extraHistory: {}, // ticker -> { sortedDates, byDate } dynamically loaded from FinMind
    loaded: false,
    historyLoaded: false,
    liveRefreshing: false,
  };

  function getTaipeiMarketStatus() {
    // Compute Asia/Taipei time reliably regardless of user device timezone
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);

    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const isWeekday = !["Sat", "Sun"].includes(map.weekday);
    const hhmm = Number(map.hour) * 100 + Number(map.minute);
    const isIntraday = isWeekday && hhmm >= 900 && hhmm < 1330;

    return {
      status: isIntraday ? "intraday" : isWeekday && hhmm < 900 ? "pre_market" : "closed",
      label: isIntraday
        ? "盤中即時（報價波動中，以即時基準為主）"
        : isWeekday && hhmm < 900
        ? "盤前（以前一交易日三方校對收盤價為基準）"
        : "已收盤（三方以上收盤價校對驗證）",
      taipeiDate: `${map.year}-${map.month}-${map.day}`,
      taipeiTime: `${map.hour}:${map.minute}`,
    };
  }

  async function fetchWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || FETCH_TIMEOUT_MS);
    try {
      const resp = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp;
    } finally {
      clearTimeout(timer);
    }
  }

  async function init() {
    const [pricesRes, catalogRes] = await Promise.allSettled([
      fetchWithTimeout("./data/tw_stock_prices.json", 8000).then((r) => r.json()),
      fetchWithTimeout("./data/tw_stock_catalog.json", 8000).then((r) => r.json()),
    ]);

    if (pricesRes.status === "fulfilled" && pricesRes.value) {
      const data = pricesRes.value;
      state.meta = {
        generatedAt: data.generatedAt,
        generatedAtDisplay: data.generatedAtDisplay,
        marketStatus: data.marketStatus,
        marketStatusLabel: data.marketStatusLabel,
        sourceList: data.sourceList || [],
        summary: data.summary || {},
      };
      state.quotes = data.quotes || {};
    }

    if (catalogRes.status === "fulfilled" && catalogRes.value && catalogRes.value.items) {
      state.catalog = catalogRes.value.items;
      const list = [];
      for (const [ticker, arr] of Object.entries(state.catalog)) {
        if (!Array.isArray(arr)) continue;
        list.push({
          ticker: ticker,
          name: arr[0] || ticker,
          price: Number(arr[1]) || 0,
          market: arr[2] || "TSE",
          date: arr[3] || null,
        });
      }
      state.catalogList = list;
    }

    state.loaded = true;
    return state;
  }

  async function initHistory() {
    try {
      const resp = await fetchWithTimeout("./data/tw_stock_history.json", 12000);
      const data = await resp.json();
      if (data && Array.isArray(data.dates) && data.series) {
        state.history = data;
        state.historyLoaded = true;
      }
    } catch (_err) {
      state.historyLoaded = false;
    }
    return state.history;
  }

  /**
   * For user-entered tickers outside the 36 pre-built history series, fetch up to 10Y
   * daily closes directly from FinMind (CORS=*) and back-adjust any major split cliffs.
   */
  async function fetchFinMindHistory10Y(ticker) {
    const startDate = new Date(Date.now() - 3700 * 86400000).toISOString().slice(0, 10);
    const url =
      "https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=" +
      encodeURIComponent(ticker) +
      "&start_date=" +
      encodeURIComponent(startDate);
    try {
      const resp = await fetchWithTimeout(url, 9000);
      const json = await resp.json();
      const rows = json && Array.isArray(json.data) ? json.data : [];
      if (rows.length < 2) return null;

      const pts = [];
      for (const r of rows) {
        const c = Number(r.close);
        if (r.date && Number.isFinite(c) && c > 0) {
          pts.push([r.date, c]);
        }
      }
      if (pts.length < 2) return null;

      // Backward split-cliff adjustment (handles Taiwan splits > 40% overnight jump cleanly)
      for (let i = pts.length - 1; i >= 1; i--) {
        const prev = pts[i - 1][1];
        const cur = pts[i][1];
        const ratio = cur / prev;
        if (ratio < 0.55 || ratio > 1.8) {
          for (let j = 0; j < i; j++) {
            pts[j][1] = pts[j][1] * ratio;
          }
        }
      }

      const byDate = {};
      const sortedDates = [];
      for (const [d, p] of pts) {
        byDate[d] = p < 10 ? Math.round(p * 1000) / 1000 : Math.round(p * 100) / 100;
        sortedDates.push(d);
      }
      const entry = { sortedDates: sortedDates, byDate: byDate };
      state.extraHistory[ticker] = entry;
      return entry;
    } catch (_err) {
      return null;
    }
  }

  async function ensureTickersHistory(tickers) {
    const needed = Array.from(
      new Set(
        (tickers || [])
          .map((t) => (root.PortfolioEngine ? root.PortfolioEngine.normalizeTicker(t) : t))
          .filter((t) => {
            if (!t || t === "CASH") return false;
            const inMain = state.history && state.history.series && state.history.series[t];
            const inExtra = Boolean(state.extraHistory[t]);
            return !inMain && !inExtra;
          })
      )
    );
    if (!needed.length) return 0;
    const res = await Promise.allSettled(needed.map((t) => fetchFinMindHistory10Y(t)));
    return res.filter((r) => r.status === "fulfilled" && r.value).length;
  }

  function getQuote(rawTicker) {
    const t = root.PortfolioEngine
      ? root.PortfolioEngine.normalizeTicker(rawTicker)
      : String(rawTicker || "").trim().toUpperCase();
    if (!t || t === "CASH") return null;

    if (state.quotes[t]) {
      return state.quotes[t];
    }

    const cat = state.catalog[t];
    if (cat && Array.isArray(cat)) {
      const marketName = cat[2] === "OTC" ? "TPEx 櫃買中心官方收盤" : "TWSE 證交所官方收盤";
      return {
        ticker: t,
        name: cat[0] || t,
        market: cat[2] || "TSE",
        price: Number(cat[1]) || 0,
        prevClose: null,
        changePct: null,
        beta: root.PortfolioEngine ? root.PortfolioEngine.getDefaultBeta(t) : 1,
        tradeDate: cat[3] || null,
        selectedSource: marketName,
        verification: {
          status: "catalog",
          label: "官方盤後資料（點選可即時三方驗證）",
          alignedSourceCount: 1,
          totalSourceCount: 1,
          spreadPct: 0,
          tolerancePct: SPREAD_TOLERANCE_PCT,
        },
        sources: {
          official_openapi: {
            name: marketName,
            price: Number(cat[1]) || 0,
            date: cat[3] || null,
            time: "13:30:00",
            aligned: true,
          },
        },
      };
    }

    return null;
  }

  function searchTickers(query, limit) {
    const q = String(query || "").trim().toUpperCase();
    const max = limit || 8;
    const results = [];

    if (!q || "CASH".includes(q) || "現金".includes(q) || "TWD".includes(q)) {
      results.push({
        ticker: "CASH",
        name: "現金 (TWD)",
        price: 1,
        beta: 0,
        market: "CASH",
        verified: true,
      });
    }

    // Prioritize featured multi-source verified tickers first
    const seen = new Set(["CASH"]);
    for (const [ticker, quote] of Object.entries(state.quotes)) {
      if (results.length >= max) break;
      if (
        !q ||
        ticker.includes(q) ||
        String(quote.name || "").toUpperCase().includes(q)
      ) {
        seen.add(ticker);
        results.push({
          ticker: ticker,
          name: quote.name,
          price: quote.price,
          beta: quote.beta,
          market: quote.market,
          verified: quote.verification && quote.verification.alignedSourceCount >= 3,
        });
      }
    }

    if (q && results.length < max) {
      // Prefix ticker matches from full catalog
      for (const item of state.catalogList) {
        if (results.length >= max) break;
        if (seen.has(item.ticker)) continue;
        if (item.ticker.startsWith(q)) {
          seen.add(item.ticker);
          results.push({
            ticker: item.ticker,
            name: item.name,
            price: item.price,
            beta: root.PortfolioEngine ? root.PortfolioEngine.getDefaultBeta(item.ticker) : 1,
            market: item.market,
            verified: false,
          });
        }
      }
      // Substring name/ticker matches from full catalog
      for (const item of state.catalogList) {
        if (results.length >= max) break;
        if (seen.has(item.ticker)) continue;
        if (item.ticker.includes(q) || item.name.toUpperCase().includes(q)) {
          seen.add(item.ticker);
          results.push({
            ticker: item.ticker,
            name: item.name,
            price: item.price,
            beta: root.PortfolioEngine ? root.PortfolioEngine.getDefaultBeta(item.ticker) : 1,
            market: item.market,
            verified: false,
          });
        }
      }
    }

    return results.slice(0, max);
  }

  // ---- Live Browser Multi-Source Verification ----

  async function fetchFinMindDirect(ticker) {
    const startDate = new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10);
    const url =
      "https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=" +
      encodeURIComponent(ticker) +
      "&start_date=" +
      encodeURIComponent(startDate);
    const resp = await fetchWithTimeout(url, 6500);
    const json = await resp.json();
    const rows = json && Array.isArray(json.data) ? json.data : [];
    if (!rows.length) return null;
    const latest = rows[rows.length - 1];
    const price = Number(latest.close);
    if (!Number.isFinite(price) || price <= 0) return null;
    return {
      key: "finmind_live",
      name: "FinMind (即時API)",
      price: Math.round(price * 100) / 100,
      date: latest.date || null,
      time: "13:30:00",
      realtime: false,
    };
  }

  async function fetchViaCorsRelay(targetUrl) {
    // Public read-only JSON/text CORS relays (used strictly for public stock quotes)
    const relays = [
      "https://api.allorigins.win/raw?url=" + encodeURIComponent(targetUrl),
      "https://corsproxy.io/?" + encodeURIComponent(targetUrl),
    ];
    for (const relayUrl of relays) {
      try {
        const resp = await fetchWithTimeout(relayUrl, 6000);
        return await resp.text();
      } catch (_err) {
        // try next relay
      }
    }
    return null;
  }

  async function fetchTwseMisLive(ticker, market) {
    const prefix = market === "OTC" ? "otc" : "tse";
    const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${prefix}_${ticker}.tw&json=1&delay=0`;
    const raw = await fetchViaCorsRelay(url);
    if (!raw) return null;
    try {
      const json = JSON.parse(raw);
      const item = json && json.msgArray && json.msgArray[0];
      if (!item) return null;
      const p = Number(item.z) || Number(item.pz) || Number(item.y);
      if (!Number.isFinite(p) || p <= 0) return null;
      const d = String(item.d || "");
      const dateStr = d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null;
      return {
        key: "twse_mis_live",
        name: "TWSE MIS (台灣證交所即時)",
        price: Math.round(p * 100) / 100,
        prevClose: Number(item.y) || null,
        stockName: item.n || null,
        date: dateStr,
        time: item.t || null,
        realtime: true,
      };
    } catch (_e) {
      return null;
    }
  }

  async function fetchYahooLive(ticker, market) {
    const suffix = market === "OTC" ? ".TWO" : ".TW";
    const url = `https://query2.finance.yahoo.com/v8/finance/chart/${ticker}${suffix}?range=5d&interval=1d`;
    const raw = await fetchViaCorsRelay(url);
    if (!raw) return null;
    try {
      const json = JSON.parse(raw);
      const meta = json && json.chart && json.chart.result && json.chart.result[0] && json.chart.result[0].meta;
      if (!meta) return null;
      const p = Number(meta.regularMarketPrice);
      if (!Number.isFinite(p) || p <= 0) return null;
      const dtObj = meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000) : null;
      const dateStr = dtObj
        ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(dtObj)
        : null;
      return {
        key: "yahoo_live",
        name: "Yahoo Finance (即時)",
        price: Math.round(p * 100) / 100,
        date: dateStr,
        time: null,
        realtime: true,
      };
    } catch (_e) {
      return null;
    }
  }

  async function fetchCnyesLive(ticker) {
    const url = `https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWS:${ticker}:STOCK`;
    const raw = await fetchViaCorsRelay(url);
    if (!raw) return null;
    try {
      const json = JSON.parse(raw);
      const item = json && json.data && json.data[0];
      if (!item) return null;
      const p = Number(item["6"]);
      if (!Number.isFinite(p) || p <= 0) return null;
      const dtObj = item["200007"] ? new Date(Number(item["200007"]) * 1000) : null;
      const dateStr = dtObj
        ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(dtObj)
        : null;
      return {
        key: "cnyes_live",
        name: "鉅亨網 Cnyes (即時)",
        price: Math.round(p * 100) / 100,
        stockName: item["200009"] || null,
        date: dateStr,
        time: null,
        realtime: true,
      };
    } catch (_e) {
      return null;
    }
  }

  function median(nums) {
    const sorted = nums.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /**
   * Performs live multi-source browser verification for a single ticker,
   * merging fresh live quotes with any existing verified snapshot.
   */
  async function refreshTickerLive(rawTicker) {
    const ticker = root.PortfolioEngine
      ? root.PortfolioEngine.normalizeTicker(rawTicker)
      : String(rawTicker || "").trim().toUpperCase();
    if (!ticker || ticker === "CASH") return null;

    const existing = getQuote(ticker);
    const market = (existing && existing.market) || "TSE";
    const mktStatus = getTaipeiMarketStatus();

    const settled = await Promise.allSettled([
      fetchFinMindDirect(ticker),
      fetchTwseMisLive(ticker, market),
      fetchYahooLive(ticker, market),
      fetchCnyesLive(ticker),
    ]);

    const mergedSources = {};
    if (existing && existing.sources) {
      for (const [k, v] of Object.entries(existing.sources)) {
        mergedSources[k] = Object.assign({}, v);
      }
    }

    let liveHits = 0;
    let resolvedName = (existing && existing.name) || ticker;

    for (const res of settled) {
      if (res.status === "fulfilled" && res.value) {
        const s = res.value;
        liveHits++;
        if (s.stockName && resolvedName === ticker) resolvedName = s.stockName;
        // Map live keys cleanly without duplicating same provider
        const baseKey = s.key.replace(/_live$/, "");
        mergedSources[baseKey] = {
          name: s.name,
          price: s.price,
          date: s.date,
          time: s.time,
          aligned: true,
        };
      }
    }

    if (liveHits === 0 && existing) {
      return existing;
    }

    const entries = Object.entries(mergedSources).filter(
      ([, v]) => v && Number.isFinite(Number(v.price)) && Number(v.price) > 0
    );
    if (!entries.length) return existing;

    const dates = entries.map(([, v]) => v.date).filter(Boolean).sort();
    const latestDate = dates.length ? dates[dates.length - 1] : null;

    const aligned = [];
    for (const [k, v] of entries) {
      const isAligned = !latestDate || !v.date || v.date === latestDate;
      mergedSources[k].aligned = isAligned;
      if (isAligned) aligned.push([k, v]);
    }

    const active = aligned.length ? aligned : entries;
    const prices = active.map(([, v]) => Number(v.price));
    const isIntraday = mktStatus.status === "intraday";

    let selectedPrice;
    let selectedSource;
    if (isIntraday) {
      const priority = ["twse_mis", "cnyes", "yahoo", "google", "finmind"];
      const hit = priority.map((k) => active.find(([ak]) => ak === k)).find(Boolean) || active[0];
      selectedPrice = Number(hit[1].price);
      selectedSource = hit[1].name;
    } else {
      selectedPrice = Math.round(median(prices) * 100) / 100;
      selectedSource = active.length >= 3 ? "多方收盤校對中位數" : active[0][1].name;
    }

    const spreadPct =
      prices.length >= 2 && selectedPrice > 0
        ? Math.round(((Math.max(...prices) - Math.min(...prices)) / selectedPrice) * 10000) / 100
        : 0;

    let status, label;
    if (isIntraday) {
      status = "intraday";
      label = `盤中即時 · ${active.length}方報價參考`;
    } else if (active.length >= 3 && spreadPct <= SPREAD_TOLERANCE_PCT) {
      status = "verified";
      label = `✓ ${active.length}方收盤校對一致`;
    } else if (active.length >= 3) {
      status = "divergent";
      label = `⚠ ${active.length}方價差 ${spreadPct.toFixed(2)}%`;
    } else {
      status = "partial";
      label = `即時查詢 (${active.length}方)`;
    }

    const updated = {
      ticker: ticker,
      name: resolvedName,
      market: market,
      price: selectedPrice,
      prevClose: (existing && existing.prevClose) || null,
      changePct: (existing && existing.changePct) || null,
      beta: root.PortfolioEngine ? root.PortfolioEngine.getDefaultBeta(ticker) : 1,
      tradeDate: latestDate,
      selectedSource: selectedSource,
      liveUpdatedAt: new Date().toLocaleTimeString("zh-TW", { hour12: false }),
      verification: {
        status: status,
        label: label,
        alignedSourceCount: active.length,
        totalSourceCount: entries.length,
        spreadPct: spreadPct,
        tolerancePct: SPREAD_TOLERANCE_PCT,
      },
      sources: mergedSources,
    };

    state.quotes[ticker] = updated;
    return updated;
  }

  async function refreshPortfolioTickers(tickers) {
    const unique = Array.from(
      new Set(
        (tickers || [])
          .map((t) => (root.PortfolioEngine ? root.PortfolioEngine.normalizeTicker(t) : t))
          .filter((t) => t && t !== "CASH")
      )
    );
    state.liveRefreshing = true;
    try {
      const results = await Promise.allSettled(unique.map((t) => refreshTickerLive(t)));
      return {
        requested: unique.length,
        succeeded: results.filter((r) => r.status === "fulfilled" && r.value).length,
      };
    } finally {
      state.liveRefreshing = false;
    }
  }

  root.PriceService = {
    init: init,
    initHistory: initHistory,
    ensureTickersHistory: ensureTickersHistory,
    getQuote: getQuote,
    searchTickers: searchTickers,
    refreshTickerLive: refreshTickerLive,
    refreshPortfolioTickers: refreshPortfolioTickers,
    getTaipeiMarketStatus: getTaipeiMarketStatus,
    getState: () => state,
  };
})(window);
