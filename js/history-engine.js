/**
 * Portfolio Historical Backtest Engine (總資產歷史回溯計算引擎)
 *
 * Supports timeframes: 5D, 1M, 3M, 6M, YTD, 1Y, 3Y, 5Y, 10Y.
 * Computes daily historical valuation of the user's current holdings (split-adjusted
 * equity prices * shares + constant cash), interval gain/loss (TWD), return (%),
 * annualized CAGR (for >= 1Y), and max drawdown (%).
 *
 * Works in both browser (window.HistoryEngine) and Bun/Node for automated testing.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.HistoryEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const RANGES = Object.freeze([
    "5D",
    "1M",
    "3M",
    "6M",
    "YTD",
    "1Y",
    "3Y",
    "5Y",
    "10Y",
  ]);

  const RANGE_LABELS = Object.freeze({
    "5D": "近 5 交易日",
    "1M": "近 1 個月",
    "3M": "近 3 個月",
    "6M": "近 6 個月",
    YTD: "今年以來 (YTD)",
    "1Y": "近 1 年",
    "3Y": "近 3 年",
    "5Y": "近 5 年",
    "10Y": "近 10 年",
  });

  function parseIsoDate(iso) {
    const parts = String(iso || "").split("-").map(Number);
    if (parts.length !== 3) return new Date(NaN);
    return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  }

  function formatIsoDate(dateObj) {
    const y = dateObj.getUTCFullYear();
    const m = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function subtractMonths(isoDate, months) {
    const d = parseIsoDate(isoDate);
    const targetDay = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - months);
    const lastDay = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)
    ).getUTCDate();
    d.setUTCDate(Math.min(targetDay, lastDay));
    return formatIsoDate(d);
  }

  function subtractYears(isoDate, years) {
    return subtractMonths(isoDate, years * 12);
  }

  function getTargetStartDate(lastIsoDate, rangeKey) {
    switch (rangeKey) {
      case "1M":
        return subtractMonths(lastIsoDate, 1);
      case "3M":
        return subtractMonths(lastIsoDate, 3);
      case "6M":
        return subtractMonths(lastIsoDate, 6);
      case "YTD": {
        const yr = parseIsoDate(lastIsoDate).getUTCFullYear();
        // Standard YTD baseline: previous year's final trading close (<= YYYY-12-31)
        return `${yr - 1}-12-31`;
      }
      case "1Y":
        return subtractYears(lastIsoDate, 1);
      case "3Y":
        return subtractYears(lastIsoDate, 3);
      case "5Y":
        return subtractYears(lastIsoDate, 5);
      case "10Y":
        return subtractYears(lastIsoDate, 10);
      default:
        return null;
    }
  }

  /**
   * Look up price for a ticker at master date index `idx` from aligned history store,
   * or from a date-keyed dynamic map (`extraSeries[ticker] = { "2026-11-27": 92.4 }`).
   */
  function getTickerPriceAt(ticker, idx, isoDate, historyData, extraSeries) {
    const s = historyData && historyData.series && historyData.series[ticker];
    if (s && idx >= s.startIdx) {
      const localIdx = idx - s.startIdx;
      if (localIdx >= 0 && localIdx < s.prices.length) {
        const val = s.prices[localIdx];
        if (typeof val === "number" && Number.isFinite(val) && val > 0) {
          return val;
        }
      }
    }
    if (extraSeries && extraSeries[ticker]) {
      const ext = extraSeries[ticker];
      if (ext.byDate && ext.byDate[isoDate] > 0) {
        return ext.byDate[isoDate];
      }
      // Forward-fill from nearest prior date in extra series
      if (ext.sortedDates && ext.sortedDates.length && isoDate >= ext.sortedDates[0]) {
        let lo = 0;
        let hi = ext.sortedDates.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (ext.sortedDates[mid] <= isoDate) lo = mid + 1;
          else hi = mid - 1;
        }
        if (hi >= 0) {
          const v = ext.byDate[ext.sortedDates[hi]];
          if (v > 0) return v;
        }
      }
    }
    return null;
  }

  function getTickerFirstDate(ticker, historyData, extraSeries) {
    const s = historyData && historyData.series && historyData.series[ticker];
    if (s && s.firstDate) return s.firstDate;
    const ext = extraSeries && extraSeries[ticker];
    if (ext && ext.sortedDates && ext.sortedDates.length) return ext.sortedDates[0];
    return null;
  }

  /**
   * Compute portfolio backtest series & interval KPIs.
   *
   * @param {Array} calculatedRows - PortfolioEngine.calculatePortfolio(...).rows
   * @param {Object} historyData   - Loaded data/tw_stock_history.json
   * @param {string} rangeKey      - One of 5D, 1M, 3M, 6M, YTD, 1Y, 3Y, 5Y, 10Y
   * @param {Object} [extraSeries] - Optional dynamically fetched FinMind history map
   */
  function computePortfolioHistory(calculatedRows, historyData, rangeKey, extraSeries) {
    const range = RANGES.includes(rangeKey) ? rangeKey : "1Y";
    const dates = (historyData && Array.isArray(historyData.dates) && historyData.dates) || [];
    const rows = Array.isArray(calculatedRows) ? calculatedRows : [];

    if (!dates.length || !rows.length) {
      return {
        ok: false,
        rangeKey: range,
        rangeLabel: RANGE_LABELS[range],
        points: [],
        missingTickers: [],
        reason: rows.length === 0 ? "empty_portfolio" : "no_history_data",
      };
    }

    const activeRows = rows.filter((r) => r.shares > 0);
    if (!activeRows.length) {
      return {
        ok: false,
        rangeKey: range,
        rangeLabel: RANGE_LABELS[range],
        points: [],
        missingTickers: [],
        reason: "zero_shares",
      };
    }

    const cashRows = activeRows.filter((r) => r.isCash);
    const equityRows = activeRows.filter((r) => !r.isCash);
    const totalCashTwd = cashRows.reduce((acc, r) => acc + r.valueTwd, 0);

    // Identify coverage & earliest common date across all held equity tickers
    const missingTickers = [];
    let earliestCommonDate = dates[0];
    let limitingTicker = null;

    for (const eq of equityRows) {
      const fd = getTickerFirstDate(eq.ticker, historyData, extraSeries);
      if (!fd) {
        missingTickers.push(eq.ticker);
      } else if (fd > earliestCommonDate) {
        earliestCommonDate = fd;
        limitingTicker = eq.ticker;
      }
    }

    // Determine start index in master dates array
    const lastIdx = dates.length - 1;
    const lastDate = dates[lastIdx];

    let earliestCommonIdx = 0;
    for (let i = 0; i < dates.length; i++) {
      if (dates[i] >= earliestCommonDate) {
        earliestCommonIdx = i;
        break;
      }
    }

    let rangeStartIdx;
    let truncatedByListing = false;

    if (range === "5D") {
      // 5 trading days of change => 6 consecutive trading points
      rangeStartIdx = Math.max(0, lastIdx - 5);
    } else {
      const targetIso = getTargetStartDate(lastDate, range);
      // Find last trading date <= targetIso (or first available if targetIso precedes dates[0])
      let foundIdx = 0;
      for (let i = dates.length - 1; i >= 0; i--) {
        if (dates[i] <= targetIso) {
          foundIdx = i;
          break;
        }
      }
      rangeStartIdx = foundIdx;
    }

    if (rangeStartIdx < earliestCommonIdx) {
      rangeStartIdx = earliestCommonIdx;
      truncatedByListing = Boolean(limitingTicker);
    }

    // Build daily valuation series
    const points = [];
    for (let idx = rangeStartIdx; idx <= lastIdx; idx++) {
      const isoDate = dates[idx];
      let totalVal = totalCashTwd;
      const breakdown = [];

      if (totalCashTwd > 0) {
        breakdown.push({
          ticker: "CASH",
          name: "現金",
          price: 1,
          value: Math.round(totalCashTwd),
        });
      }

      let validDay = true;
      for (const eq of equityRows) {
        let p = getTickerPriceAt(eq.ticker, idx, isoDate, historyData, extraSeries);
        if (p == null) {
          // If ticker has no history at all (e.g. brand-new listing), hold at current price so user still gets a curve while noting missingTickers
          if (missingTickers.includes(eq.ticker) && eq.price > 0) {
            p = eq.price;
          } else {
            validDay = false;
            break;
          }
        }
        // If user manually overrode current price on the very last day, respect it at idx === lastIdx
        if (idx === lastIdx && eq.hasCustomPrice && eq.price > 0) {
          p = eq.price;
        }
        const v = eq.shares * p;
        totalVal += v;
        breakdown.push({
          ticker: eq.ticker,
          name: eq.name,
          price: p,
          value: Math.round(v),
        });
      }

      if (!validDay) continue;
      points.push({
        date: isoDate,
        totalValue: Math.round(totalVal),
        exactValue: totalVal,
        breakdown: breakdown,
      });
    }

    if (points.length < 2) {
      return {
        ok: false,
        rangeKey: range,
        rangeLabel: RANGE_LABELS[range],
        points: points,
        missingTickers: missingTickers,
        reason: "insufficient_points",
      };
    }

    // Enrich each point with change vs start & change vs previous trading day + max drawdown
    const startVal = points[0].exactValue;
    const endVal = points[points.length - 1].exactValue;
    let peakVal = startVal;
    let maxDrawdownPct = 0;
    let highVal = startVal;
    let lowVal = startVal;

    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      const cur = pt.exactValue;
      if (cur > peakVal) peakVal = cur;
      if (cur > highVal) highVal = cur;
      if (cur < lowVal) lowVal = cur;
      const dd = peakVal > 0 ? ((cur - peakVal) / peakVal) * 100 : 0;
      if (dd < maxDrawdownPct) maxDrawdownPct = dd;

      pt.changeFromStart = Math.round(cur - startVal);
      pt.returnFromStartPct =
        startVal > 0 ? Math.round(((cur - startVal) / startVal) * 10000) / 100 : 0;

      if (i === 0) {
        pt.dayChange = 0;
        pt.dayReturnPct = 0;
      } else {
        const prev = points[i - 1].exactValue;
        pt.dayChange = Math.round(cur - prev);
        pt.dayReturnPct =
          prev > 0 ? Math.round(((cur - prev) / prev) * 10000) / 100 : 0;
      }
    }

    const changeTwd = Math.round(endVal - startVal);
    const returnPct =
      startVal > 0 ? Math.round(((endVal - startVal) / startVal) * 10000) / 100 : 0;

    // Annualized CAGR for spans >= 360 calendar days
    const startDt = parseIsoDate(points[0].date);
    const endDt = parseIsoDate(points[points.length - 1].date);
    const spanDays = Math.max(1, (endDt - startDt) / 86400000);
    let cagrPct = null;
    if (spanDays >= 360 && startVal > 0 && endVal > 0) {
      const years = spanDays / 365.25;
      cagrPct = Math.round((Math.pow(endVal / startVal, 1 / years) - 1) * 10000) / 100;
    }

    return {
      ok: true,
      rangeKey: range,
      rangeLabel: RANGE_LABELS[range],
      startDate: points[0].date,
      endDate: points[points.length - 1].date,
      startValue: Math.round(startVal),
      endValue: Math.round(endVal),
      changeTwd: changeTwd,
      returnPct: returnPct,
      cagrPct: cagrPct,
      maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
      highValue: Math.round(highVal),
      lowValue: Math.round(lowVal),
      pointCount: points.length,
      truncatedByListing: truncatedByListing,
      limitingTicker: limitingTicker,
      earliestCommonDate: earliestCommonDate,
      missingTickers: missingTickers,
      points: points,
    };
  }

  return {
    RANGES: RANGES,
    RANGE_LABELS: RANGE_LABELS,
    computePortfolioHistory: computePortfolioHistory,
  };
});
