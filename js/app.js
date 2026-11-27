/**
 * Main Application Controller
 * Connects:
 *   1. Taiwan Stock (ETF) & Cash Portfolio Manager + Multi-Source Price Verification
 *   2. Exact AlphaLab Die With Zero Calculator Clone (with Net Worth Auto-Sync + Override)
 *   3. Mobile-Friendly Import/Export (JSON, CSV, Clipboard, Web Share API, localStorage)
 */
(function () {
  "use strict";

  const STORAGE_KEY_PORTFOLIO = "dwz_beta_portfolio_v1";
  const STORAGE_KEY_FIRE = "dwz_beta_fire_v1";
  const STORAGE_KEY_THEME = "dwz_beta_theme_v1";

  const FE = window.FireEngine;
  const PE = window.PortfolioEngine;
  const HE = window.HistoryEngine;
  const PS = window.PriceService;

  // ---- Application State ----
  let holdings = [];
  let calculatedPortfolio = null;
  let clecPresetKey = "CLEC_433";
  let historyRangeKey = "1Y";
  let currentHistoryResult = null;
  let historyChart = null;
  let historyActiveIndex = null;
  let historyPinnedIndex = null;
  let fireChart = null;
  let chartMarkerRef = { retirementAge: null, depletionAge: null };

  let fireState = {
    isRetired: FE.DEFAULTS.isRetired,
    currentAge: FE.DEFAULTS.currentAge,
    retirementAge: FE.DEFAULTS.retirementAge,
    lifeExpectancy: FE.DEFAULTS.lifeExpectancy,
    lifeExpectancyManual: false,
    currentSavings: FE.DEFAULTS.currentSavings,
    syncNetWorthFromPortfolio: true,
    monthlySavings: FE.DEFAULTS.monthlySavings,
    monthlyExpenses: FE.DEFAULTS.monthlyExpenses,
    nominalReturnPct: Number((FE.DEFAULTS.nominalReturnRate * 100).toFixed(1)),
    inflationPct: Number((FE.DEFAULTS.inflationRate * 100).toFixed(1)),
    displayMode: "real",
  };

  // ---- Utility Helpers ----
  const $ = (id) => document.getElementById(id);

  function fmtInt(n) {
    if (!Number.isFinite(Number(n))) return "0";
    return new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 0 }).format(
      Math.round(Number(n))
    );
  }

  function fmtPrice(n) {
    if (!Number.isFinite(Number(n)) || Number(n) <= 0) return "—";
    return new Intl.NumberFormat("zh-TW", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(n));
  }

  function fmtNumberClean(n) {
    if (!Number.isFinite(Number(n))) return "0";
    return new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 4 }).format(
      Number(n)
    );
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3000);
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = String(text);
    return el;
  }

  // ---- Persistence (localStorage) ----
  function saveStateToLocal() {
    try {
      localStorage.setItem(STORAGE_KEY_PORTFOLIO, JSON.stringify(holdings));
      localStorage.setItem(STORAGE_KEY_FIRE, JSON.stringify(fireState));
    } catch (_e) {
      // Ignore private browsing quota errors gracefully
    }
  }

  function loadStateFromLocal() {
    try {
      const savedP = localStorage.getItem(STORAGE_KEY_PORTFOLIO);
      if (savedP) {
        const parsed = JSON.parse(savedP);
        if (Array.isArray(parsed)) {
          // Auto-migrate untouched legacy default sample (0050/00631L/CASH) to current defaults
          const isUntouchedLegacyDefault =
            parsed.length === 3 &&
            parsed[0] && parsed[0].id === "sample_0" && parsed[0].ticker === "0050" && Number(parsed[0].shares) === 5000 &&
            parsed[1] && parsed[1].id === "sample_1" && parsed[1].ticker === "00631L" && Number(parsed[1].shares) === 10000 &&
            parsed[2] && parsed[2].id === "sample_2" && parsed[2].ticker === "CASH" && Number(parsed[2].shares) === 300000;

          if (isUntouchedLegacyDefault) {
            holdings = PE.DEFAULT_SAMPLE_ASSETS.map((item, idx) => ({
              id: "sample_v2_" + idx,
              ticker: item.ticker,
              shares: item.shares,
              customPrice: null,
              customBeta: null,
            }));
          } else {
            holdings = parsed.map((item, idx) => ({
              id: item.id || "h_" + Date.now() + "_" + idx,
              ticker: PE.normalizeTicker(item.ticker),
              shares: Number(item.shares) >= 0 ? Number(item.shares) : 0,
              customPrice: item.customPrice != null ? Number(item.customPrice) : null,
              customBeta: item.customBeta != null ? Number(item.customBeta) : null,
            })).filter((h) => h.ticker);
          }
        }
      } else {
        holdings = PE.DEFAULT_SAMPLE_ASSETS.map((item, idx) => ({
          id: "sample_v2_" + idx,
          ticker: item.ticker,
          shares: item.shares,
          customPrice: null,
          customBeta: null,
        }));
      }

      const savedF = localStorage.getItem(STORAGE_KEY_FIRE);
      if (savedF) {
        const parsedF = JSON.parse(savedF);
        if (parsedF && typeof parsedF === "object") {
          fireState = Object.assign({}, fireState, parsedF);
        }
      }
    } catch (_e) {
      holdings = PE.DEFAULT_SAMPLE_ASSETS.map((item, idx) => ({
        id: "sample_" + idx,
        ticker: item.ticker,
        shares: item.shares,
        customPrice: null,
        customBeta: null,
      }));
    }
  }

  // ---- Theme Handling ----
  function initTheme() {
    let theme = "light";
    try {
      const saved = localStorage.getItem(STORAGE_KEY_THEME);
      if (saved === "dark" || saved === "light") {
        theme = saved;
      } else if (
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
      ) {
        theme = "dark";
      }
    } catch (_e) {}
    applyTheme(theme);
  }

  function applyTheme(theme) {
    const isDark = theme === "dark";
    document.documentElement.classList.toggle("dark", isDark);
    const btn = $("btn-theme-toggle");
    if (btn) {
      btn.textContent = isDark ? "☀" : "☾";
      btn.setAttribute("aria-label", isDark ? "切換為淺色模式" : "切換為深色模式");
    }
    try {
      localStorage.setItem(STORAGE_KEY_THEME, theme);
    } catch (_e) {}
    if (fireChart) {
      renderFireAll();
    }
    if (historyChart) {
      renderHistorySection();
    }
  }

  // ---- Responsive Portfolio View Mode ----
  function initPortfolioViewMode() {
    const isMobile = window.innerWidth < 768;
    setPortfolioViewMode(isMobile ? "cards" : "table");
  }

  function setPortfolioViewMode(mode) {
    document.body.setAttribute("data-portfolio-view", mode);
    const btnCards = $("btn-view-cards");
    const btnTable = $("btn-view-table");
    if (btnCards) btnCards.classList.toggle("active", mode === "cards");
    if (btnTable) btnTable.classList.toggle("active", mode === "table");
  }

  // ---- Market Status Banner ----
  function renderMarketStatusBar() {
    const psState = PS.getState();
    const liveMkt = PS.getTaipeiMarketStatus();
    const badge = $("market-status-badge");
    const metaEl = $("market-status-meta");
    if (!badge || !metaEl) return;

    const isIntraday = liveMkt.status === "intraday";
    badge.className = "status-badge " + (isIntraday ? "intraday" : "verified");
    badge.textContent = isIntraday
      ? "● 盤中即時（報價波動中）"
      : "✓ 已收盤 · 三方以上收盤價校對";

    const genAt =
      (psState.meta && psState.meta.generatedAtDisplay) ||
      `${liveMkt.taipeiDate} ${liveMkt.taipeiTime} (UTC+8)`;
    const catalogCount =
      (psState.meta && psState.meta.summary && psState.meta.summary.catalogCount) ||
      psState.catalogList.length;
    const multiCount =
      (psState.meta &&
        psState.meta.summary &&
        psState.meta.summary.multiSourceVerifiedCount) ||
      Object.keys(psState.quotes).length;

    metaEl.textContent = `基準時間：${genAt} ｜ 核心 ${multiCount} 檔多方驗證・完整台股資料庫 ${fmtInt(catalogCount)} 檔`;
  }

  // ---- Part 1: Portfolio Render & Recalculation ----
  function recalcAndRenderAll() {
    calculatedPortfolio = PE.calculatePortfolio(holdings, (ticker) =>
      PS.getQuote(ticker)
    );

    renderPortfolioKPIs();
    renderClecPanel();
    renderPortfolioTable();
    renderPortfolioCards();
    renderHistorySection();

    // Auto-sync Part 1 Total Assets -> Part 2 "你的淨資產" when sync is enabled
    if (fireState.syncNetWorthFromPortfolio) {
      fireState.currentSavings = calculatedPortfolio.summary.totalValueTwd;
      syncCurrencyInputDisplay("fire-net-worth", fireState.currentSavings);
    }
    renderNetWorthSyncPill();
    renderFireAll();
    saveStateToLocal();
  }

  function renderPortfolioKPIs() {
    const s = calculatedPortfolio.summary;
    const profile = PE.describeBetaProfile(s.totalBeta);
    const clec = PE.evaluateClecStrategy(s, clecPresetKey);

    $("kpi-total-value").textContent = "$" + fmtInt(s.totalValueTwd);
    $("kpi-total-sub").textContent = fireState.syncNetWorthFromPortfolio
      ? "🔗 已同步至下方 Die with Zero 淨資產"
      : "共 " + s.assetCount + " 筆資產（TWD）";

    $("kpi-total-beta").textContent = s.totalBeta.toFixed(2);
    $("kpi-beta-sub").textContent = profile.label;

    $("kpi-exposure").textContent = "$" + fmtInt(s.effectiveExposureTwd);
    const levRatio =
      s.totalValueTwd > 0
        ? ((s.effectiveExposureTwd / s.totalValueTwd) * 100).toFixed(1)
        : "0.0";
    $("kpi-exposure-sub").textContent = `有效曝險倍率 ${levRatio}%`;

    $("kpi-split-val").textContent = `${s.beta1RatioPct.toFixed(1)}% / ${s.beta2RatioPct.toFixed(1)}% / ${s.cashRatioPct.toFixed(1)}%`;
    $("alloc-bar-b1").style.width = s.beta1RatioPct + "%";
    $("alloc-bar-b2").style.width = s.beta2RatioPct + "%";
    $("alloc-bar-cash").style.width = s.cashRatioPct + "%";
    $("alloc-bar-other").style.width = s.otherBetaRatioPct + "%";

    const miniBadge = $("kpi-clec-mini-badge");
    if (miniBadge) {
      miniBadge.textContent =
        clec.status === "pass"
          ? "✓ 符合 CLEC"
          : clec.status === "close"
          ? "△ 接近 CLEC"
          : clec.status === "warn"
          ? "⚠ 偏離 CLEC"
          : "CLEC 檢核";
    }
  }

  function formatSignedCurrency(n) {
    const v = Math.round(Number(n) || 0);
    return (v >= 0 ? "+$" : "-$") + fmtInt(Math.abs(v));
  }

  function renderClecPanel() {
    const s = calculatedPortfolio.summary;
    const clec = PE.evaluateClecStrategy(s, clecPresetKey);
    const badge = $("clec-verdict-badge");
    const grid = $("clec-rules-grid");
    const deltaEl = $("clec-delta-summary");
    const descEl = $("clec-preset-desc");

    if (badge) {
      badge.className =
        "status-badge " +
        (clec.status === "pass"
          ? "verified"
          : clec.status === "close"
          ? "intraday"
          : "warning");
      badge.textContent = clec.verdictLabel;
    }

    if (descEl) {
      descEl.textContent = clec.preset.desc;
    }

    if (grid) {
      grid.textContent = "";
      for (const r of clec.rules) {
        const pill = createEl("div", "clec-rule-pill " + (r.passed ? "pass" : "fail"));
        const head = createEl("div", "clec-rule-head");
        head.appendChild(createEl("span", "", (r.passed ? "✓ " : "⚠ ") + r.label));
        head.appendChild(createEl("span", "tabular-nums", r.actual));
        pill.appendChild(head);
        pill.appendChild(createEl("span", "clec-rule-sub", r.hint));
        grid.appendChild(pill);
      }
    }

    if (deltaEl) {
      deltaEl.textContent = "";
      if (s.totalValueTwd > 0) {
        const p = clec.preset;
        const items = [
          `對照 ${p.name} 再平衡參考：`,
          `β=1 (目標${p.beta1Pct}%) ${formatSignedCurrency(clec.deltas.beta1Twd)}`,
          `β=2 (目標${p.beta2Pct}%) ${formatSignedCurrency(clec.deltas.beta2Twd)}`,
          `現金 (目標${p.cashPct}%) ${formatSignedCurrency(clec.deltas.cashTwd)}`,
        ];
        items.forEach((txt, idx) => {
          const sp = createEl("span", idx > 0 ? "tabular-nums" : "");
          if (idx === 0) {
            const st = createEl("strong", "", txt);
            sp.appendChild(st);
          } else {
            sp.textContent = txt;
          }
          deltaEl.appendChild(sp);
        });
      } else {
        deltaEl.textContent = "新增資產後即可即時對照 James 老師 CLEC 策略比例與再平衡建議。";
      }
    }
  }

  // ---- Historical Backtest Chart (5D / 1M / 3M / 6M / YTD / 1Y / 3Y / 5Y / 10Y) ----
  const historyCrosshairPlugin = {
    id: "history-crosshair",
    afterDraw(chart) {
      const idx = historyPinnedIndex != null ? historyPinnedIndex : historyActiveIndex;
      if (idx == null || !chart.chartArea) return;
      const meta = chart.getDatasetMeta(0);
      if (!meta || !meta.data || !meta.data[idx]) return;
      const pt = meta.data[idx];
      const { ctx, chartArea } = chart;
      const isDark = document.documentElement.classList.contains("dark");

      ctx.save();
      ctx.strokeStyle = isDark ? "rgba(255, 215, 0, 0.7)" : "rgba(180, 130, 0, 0.75)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(pt.x, chartArea.top);
      ctx.lineTo(pt.x, chartArea.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      // Highlight dot on the curve
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = "#ffd700";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = isDark ? "#0a0a0a" : "#ffffff";
      ctx.stroke();
      ctx.restore();
    },
  };

  function renderHistoryInspectorPoint(idx) {
    const res = currentHistoryResult;
    const inspBox = $("history-inspector");
    const unpinBtn = $("btn-unpin-history");
    const modeHint = $("insp-mode-hint");
    if (!res || !res.ok || !res.points.length) {
      $("insp-date").textContent = "—";
      $("insp-value").textContent = "$0";
      $("insp-delta").textContent = "";
      $("insp-day-delta").textContent = "";
      $("insp-breakdown").textContent = "";
      if (inspBox) inspBox.classList.remove("pinned");
      if (unpinBtn) unpinBtn.classList.add("hidden");
      return;
    }

    const safeIdx =
      idx != null && idx >= 0 && idx < res.points.length ? idx : res.points.length - 1;
    const pt = res.points[safeIdx];
    const isPinned = historyPinnedIndex != null;

    $("insp-date").textContent = pt.date;
    $("insp-value").textContent = "$" + fmtInt(pt.totalValue);

    const deltaEl = $("insp-delta");
    const sign = pt.changeFromStart >= 0 ? "+" : "";
    const arrow = pt.changeFromStart >= 0 ? "▲" : "▼";
    deltaEl.textContent = `${arrow} 較期初 ${formatSignedCurrency(pt.changeFromStart)} (${sign}${pt.returnFromStartPct.toFixed(2)}%)`;
    deltaEl.className =
      "inspector-delta tabular-nums " + (pt.changeFromStart >= 0 ? "val-up" : "val-down");

    const dayEl = $("insp-day-delta");
    if (safeIdx > 0) {
      const dSign = pt.dayChange >= 0 ? "+" : "";
      dayEl.textContent = `單日 ${formatSignedCurrency(pt.dayChange)} (${dSign}${pt.dayReturnPct.toFixed(2)}%)`;
    } else {
      dayEl.textContent = "區間起始基準日";
    }

    if (inspBox) inspBox.classList.toggle("pinned", isPinned);
    if (unpinBtn) unpinBtn.classList.toggle("hidden", !isPinned);
    if (modeHint) {
      modeHint.textContent = isPinned
        ? "📌 已鎖定當日數值（點擊其他日期可切換）"
        : "👆 電腦滑鼠移動或手機點選／滑動曲線看當日數值";
    }

    const bdText = pt.breakdown
      .map((b) =>
        b.ticker === "CASH"
          ? `現金 $${fmtInt(b.value)}`
          : `${b.ticker} 收盤 $${fmtPrice(b.price)} ($${fmtInt(b.value)})`
      )
      .join(" ｜ ");
    $("insp-breakdown").textContent = bdText;
  }

  function formatHistoryAxisLabel(isoDate, rangeKey) {
    if (!isoDate) return "";
    if (rangeKey === "5D" || rangeKey === "1M" || rangeKey === "3M" || rangeKey === "6M") {
      return isoDate.slice(5); // MM-DD
    }
    return isoDate.slice(0, 7); // YYYY-MM
  }

  function renderHistorySection() {
    if (!HE) return;
    const psState = PS.getState();
    const res = HE.computePortfolioHistory(
      calculatedPortfolio ? calculatedPortfolio.rows : [],
      psState.history,
      historyRangeKey,
      psState.extraHistory
    );
    currentHistoryResult = res;
    historyActiveIndex = null;
    historyPinnedIndex = null;

    if (!res.ok) {
      $("hist-change-twd").textContent = "—";
      $("hist-change-twd").className = "hstat-val tabular-nums";
      $("hist-return-pct").textContent = "—";
      $("hist-return-pct").className = "hstat-val tabular-nums";
      $("hist-period-span").textContent = psState.historyLoaded
        ? "尚無可回溯之持股資料"
        : "載入 10 年歷史報價中…";
      $("hist-cagr-sub").textContent = "累積報酬率";
      $("hist-start-end").textContent = "—";
      $("hist-high-low").textContent = "—";
      $("hist-mdd").textContent = "—";
      renderHistoryInspectorPoint(null);
      if (historyChart) {
        historyChart.data.labels = [];
        historyChart.data.datasets[0].data = [];
        historyChart.update("none");
      }
      return;
    }

    // Update 4 interval KPI boxes
    const isPositive = res.changeTwd >= 0;
    const arrow = isPositive ? "▲ " : "▼ ";
    const chgEl = $("hist-change-twd");
    chgEl.textContent = arrow + formatSignedCurrency(res.changeTwd);
    chgEl.className = "hstat-val tabular-nums " + (isPositive ? "val-up" : "val-down");

    const retEl = $("hist-return-pct");
    retEl.textContent = (res.returnPct >= 0 ? "+" : "") + res.returnPct.toFixed(2) + "%";
    retEl.className = "hstat-val tabular-nums " + (isPositive ? "val-up" : "val-down");

    $("hist-period-span").textContent = `${res.startDate} ~ ${res.endDate}（${res.pointCount} 交易日）`;
    $("hist-cagr-sub").textContent =
      res.cagrPct != null
        ? `年化報酬率 (CAGR) ${res.cagrPct >= 0 ? "+" : ""}${res.cagrPct.toFixed(2)}%`
        : `${res.rangeLabel}累積報酬率`;

    $("hist-start-end").textContent = `$${fmtInt(res.startValue)} → $${fmtInt(res.endValue)}`;
    $("hist-high-low").textContent = `低 $${fmtInt(res.lowValue)} / 高 $${fmtInt(res.highValue)}`;

    const mddEl = $("hist-mdd");
    mddEl.textContent = res.maxDrawdownPct.toFixed(2) + "%";
    mddEl.className = "hstat-val tabular-nums " + (res.maxDrawdownPct < -15 ? "val-down" : "");

    // Footnote (listing truncation or missing history notice)
    const notes = [
      "※ 回溯曲線以目前持有股數乘以每日還原拆股收盤價並加上現金計算（靜態持股假設，不含盤中配息再投入與中途加減碼）。",
    ];
    if (res.truncatedByListing && res.limitingTicker) {
      notes.push(
        `因 ${res.limitingTicker} 上市起始日為 ${res.earliestCommonDate}，${res.rangeKey} 區間自共同起始日 ${res.startDate} 起算。`
      );
    }
    if (res.missingTickers && res.missingTickers.length) {
      notes.push(`正在補抓歷史報價：${res.missingTickers.join(", ")}（暫以現價估算）。`);
    }
    $("history-footnote").textContent = notes.join(" ");

    // Default inspector shows end-of-period date
    renderHistoryInspectorPoint(res.points.length - 1);

    // Render / Update Chart.js
    const canvas = $("history-chart-canvas");
    if (!canvas || typeof window.Chart === "undefined") return;

    const isDark = document.documentElement.classList.contains("dark");
    const tickColor = isDark ? "#a1a1aa" : "#64748b";
    const gridColor = isDark ? "rgba(255,255,255,0.07)" : "#eef0f5";
    const borderColor = isPositive ? "#10b981" : "#ef4444";
    const gradTop = isPositive ? "rgba(16, 185, 129, 0.28)" : "rgba(239, 68, 68, 0.26)";
    const gradBot = isPositive ? "rgba(16, 185, 129, 0.0)" : "rgba(239, 68, 68, 0.0)";

    const labels = res.points.map((p) => p.date);
    const values = res.points.map((p) => p.totalValue);

    const handlePointerIndex = (idx, pin) => {
      if (idx == null || !currentHistoryResult || !currentHistoryResult.points[idx]) return;
      if (pin) {
        historyPinnedIndex = idx;
      }
      historyActiveIndex = idx;
      renderHistoryInspectorPoint(idx);
      if (historyChart) historyChart.draw();
    };

    if (!historyChart) {
      historyChart = new window.Chart(canvas.getContext("2d"), {
        type: "line",
        data: {
          labels: labels,
          datasets: [
            {
              label: "總資產市值",
              data: values,
              borderColor: borderColor,
              borderWidth: 2.2,
              fill: true,
              backgroundColor: (context) => {
                const { ctx, chartArea } = context.chart;
                if (!chartArea) return gradTop;
                const g = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
                g.addColorStop(0, gradTop);
                g.addColorStop(1, gradBot);
                return g;
              },
              tension: 0.16,
              pointRadius: 0,
              pointHoverRadius: 5,
              pointHoverBackgroundColor: "#ffd700",
              pointHoverBorderColor: "#0a0a0a",
              pointHoverBorderWidth: 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: { duration: 300 },
          events: ["mousemove", "mouseout", "click", "touchstart", "touchmove"],
          interaction: { mode: "index", intersect: false, axis: "x" },
          onHover: (_event, elements) => {
            if (elements && elements.length > 0) {
              const idx = elements[0].index;
              if (historyPinnedIndex == null) {
                handlePointerIndex(idx, false);
              }
            } else if (historyPinnedIndex == null && currentHistoryResult && currentHistoryResult.ok) {
              historyActiveIndex = null;
              renderHistoryInspectorPoint(currentHistoryResult.points.length - 1);
              if (historyChart) historyChart.draw();
            }
          },
          onClick: (_event, elements) => {
            if (elements && elements.length > 0) {
              handlePointerIndex(elements[0].index, true);
            }
          },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: "rgba(15, 23, 42, 0.94)",
              titleFont: { size: 12, weight: "600" },
              bodyFont: { size: 13 },
              padding: 10,
              cornerRadius: 8,
              displayColors: false,
              callbacks: {
                title: (items) => (items[0] ? items[0].label : ""),
                label: (ctx) => {
                  const pt =
                    currentHistoryResult && currentHistoryResult.points[ctx.dataIndex];
                  if (!pt) return "";
                  const sgn = pt.changeFromStart >= 0 ? "+" : "";
                  return [
                    `總資產：$${fmtInt(pt.totalValue)}`,
                    `較期初：${formatSignedCurrency(pt.changeFromStart)} (${sgn}${pt.returnFromStartPct.toFixed(2)}%)`,
                  ];
                },
              },
            },
          },
          scales: {
            x: {
              grid: { display: false },
              ticks: {
                color: tickColor,
                font: { size: 11 },
                maxRotation: 0,
                maxTicksLimit: 6,
                callback: function (value) {
                  const lbl = this.getLabelForValue(value);
                  return formatHistoryAxisLabel(lbl, historyRangeKey);
                },
              },
              border: { color: isDark ? "rgba(255,255,255,0.12)" : "#e5e8f0" },
            },
            y: {
              grid: { color: gridColor },
              border: { display: false },
              ticks: {
                color: tickColor,
                font: { size: 11 },
                callback: (v) => FE.formatCompactTick(v),
              },
            },
          },
        },
        plugins: [historyCrosshairPlugin],
      });

      // Touch scrubbing support for smooth iPhone / Android finger inspection
      const scrubTouch = (evt) => {
        if (!historyChart || !currentHistoryResult || !currentHistoryResult.ok) return;
        const touch = evt.touches && evt.touches[0];
        if (!touch) return;
        const rect = canvas.getBoundingClientRect();
        const x = touch.clientX - rect.left;
        const xScale = historyChart.scales && historyChart.scales.x;
        if (!xScale) return;
        const rawIdx = Math.round(xScale.getValueForPixel(x));
        const clamped = Math.max(0, Math.min(currentHistoryResult.points.length - 1, rawIdx));
        handlePointerIndex(clamped, true);
      };
      canvas.addEventListener("touchstart", scrubTouch, { passive: true });
      canvas.addEventListener("touchmove", scrubTouch, { passive: true });
    } else {
      historyChart.data.labels = labels;
      historyChart.data.datasets[0].data = values;
      historyChart.data.datasets[0].borderColor = borderColor;
      historyChart.data.datasets[0].backgroundColor = (context) => {
        const { ctx, chartArea } = context.chart;
        if (!chartArea) return gradTop;
        const g = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
        g.addColorStop(0, gradTop);
        g.addColorStop(1, gradBot);
        return g;
      };
      historyChart.options.scales.x.ticks.color = tickColor;
      historyChart.options.scales.x.border.color = isDark ? "rgba(255,255,255,0.12)" : "#e5e8f0";
      historyChart.options.scales.y.grid.color = gridColor;
      historyChart.options.scales.y.ticks.color = tickColor;
      historyChart.update("none");
    }

    // Async load FinMind 10Y history for any user-added ticker missing from featured 36
    if (res.missingTickers && res.missingTickers.length > 0 && psState.historyLoaded) {
      PS.ensureTickersHistory(res.missingTickers).then((fetched) => {
        if (fetched > 0) renderHistorySection();
      });
    }
  }

  function buildVerifyPill(row) {
    if (row.isCash) {
      return createEl("span", "status-meta", "固定面額 1");
    }
    const q = row.quote;
    const btn = createEl("button", "verify-pill");
    btn.type = "button";
    if (row.hasCustomPrice) {
      btn.classList.add("partial");
      btn.textContent = "✎ 手動價 · 檢視";
    } else if (q && q.verification) {
      const st = q.verification.status;
      if (st === "intraday") {
        btn.classList.add("intraday");
        btn.textContent = `即時 ${q.verification.alignedSourceCount}方`;
      } else if (st === "verified") {
        btn.textContent = `✓ ${q.verification.alignedSourceCount}方校對`;
      } else if (st === "divergent") {
        btn.classList.add("divergent");
        btn.textContent = `⚠ 價差 ${q.verification.spreadPct.toFixed(2)}%`;
      } else {
        btn.classList.add("catalog");
        btn.textContent = "官方盤後 · 校對";
      }
    } else {
      btn.classList.add("partial");
      btn.textContent = "點擊設定/查詢";
    }
    btn.addEventListener("click", () => openTickerVerificationModal(row));
    return btn;
  }

  function buildBetaBadge(row) {
    const btn = createEl("button", "beta-badge tabular-nums", row.beta.toFixed(row.beta % 1 === 0 ? 0 : 2));
    btn.type = "button";
    btn.title = `${row.betaRuleTag}（點擊可自訂或重設 Beta）`;
    if (row.beta >= 1.8) btn.classList.add("beta-2");
    else if (row.beta === 0) btn.classList.add("beta-0");
    else if (row.beta >= 0.8) btn.classList.add("beta-1");
    btn.addEventListener("click", () => openBetaEditModal(row));
    return btn;
  }

  function renderPortfolioTable() {
    const tbody = $("portfolio-tbody");
    const tfoot = $("portfolio-tfoot");
    const emptyBox = $("portfolio-empty");
    if (!tbody || !tfoot) return;

    tbody.textContent = "";
    tfoot.textContent = "";

    const rows = calculatedPortfolio.rows;
    if (emptyBox) emptyBox.classList.toggle("hidden", rows.length > 0);
    if (rows.length === 0) return;

    for (const row of rows) {
      const tr = document.createElement("tr");

      // 1. Ticker
      const tdTicker = document.createElement("td");
      const pill = createEl(
        "span",
        "ticker-pill" + (row.isCash ? " is-cash" : ""),
        row.isCash ? "現金" : row.ticker
      );
      tdTicker.appendChild(pill);
      tr.appendChild(tdTicker);

      // 2. 名稱
      const tdName = createEl("td", "", row.name);
      tr.appendChild(tdName);

      // 3. 股數 (inline editable)
      const tdShares = createEl("td", "num");
      const sharesInput = document.createElement("input");
      sharesInput.type = "number";
      sharesInput.inputMode = "decimal";
      sharesInput.min = "0";
      sharesInput.step = row.isCash ? "1000" : "any";
      sharesInput.className = "inline-num-input tabular-nums";
      sharesInput.value = String(row.shares);
      sharesInput.setAttribute("aria-label", `${row.ticker} 股數`);
      sharesInput.addEventListener("change", () => {
        const val = Number(sharesInput.value);
        updateHoldingShares(row.id, Number.isFinite(val) && val >= 0 ? val : 0);
      });
      tdShares.appendChild(sharesInput);
      tr.appendChild(tdShares);

      // 4. 現價 + verification badge
      const tdPrice = createEl("td", "num");
      const priceWrap = createEl("div", "price-cell-wrap");
      priceWrap.appendChild(
        createEl("span", "tabular-nums", row.isCash ? "1.00" : fmtPrice(row.price))
      );
      priceWrap.appendChild(buildVerifyPill(row));
      tdPrice.appendChild(priceWrap);
      tr.appendChild(tdPrice);

      // 5. 台幣總額
      const tdTotal = createEl("td", "num tabular-nums", "$" + fmtInt(row.valueTwd));
      tdTotal.style.fontWeight = "700";
      tr.appendChild(tdTotal);

      // 6. 占比
      const tdWeight = createEl("td", "num tabular-nums", row.weightPct.toFixed(2) + "%");
      tr.appendChild(tdWeight);

      // 7. Beta
      const tdBeta = createEl("td", "num");
      tdBeta.appendChild(buildBetaBadge(row));
      tr.appendChild(tdBeta);

      // Action: Delete
      const tdDel = createEl("td", "num");
      const delBtn = createEl("button", "btn btn-sm btn-danger-ghost", "✕");
      delBtn.type = "button";
      delBtn.setAttribute("aria-label", `刪除 ${row.ticker}`);
      delBtn.addEventListener("click", () => removeHolding(row.id));
      tdDel.appendChild(delBtn);
      tr.appendChild(tdDel);

      tbody.appendChild(tr);
    }

    // Footer Total Row
    const s = calculatedPortfolio.summary;
    const ftr = document.createElement("tr");
    ftr.appendChild(createEl("td", "", "總計"));
    ftr.appendChild(createEl("td", "", `${s.assetCount} 項資產`));
    ftr.appendChild(createEl("td", "num", "—"));
    ftr.appendChild(createEl("td", "num", "—"));
    ftr.appendChild(createEl("td", "num tabular-nums", "$" + fmtInt(s.totalValueTwd)));
    ftr.appendChild(createEl("td", "num tabular-nums", s.totalValueTwd > 0 ? "100.00%" : "0.00%"));
    ftr.appendChild(createEl("td", "num tabular-nums", s.totalBeta.toFixed(2)));
    ftr.appendChild(createEl("td", "", ""));
    tfoot.appendChild(ftr);
  }

  function renderPortfolioCards() {
    const container = $("portfolio-cards");
    if (!container) return;
    container.textContent = "";

    for (const row of calculatedPortfolio.rows) {
      const card = createEl("div", "mobile-asset-card");

      // Top row: Ticker + Name + Delete
      const top = createEl("div", "mac-top");
      const titleBox = createEl("div", "mac-title");
      titleBox.appendChild(
        createEl(
          "span",
          "ticker-pill" + (row.isCash ? " is-cash" : ""),
          row.isCash ? "現金" : row.ticker
        )
      );
      titleBox.appendChild(createEl("span", "mac-name", row.name));
      top.appendChild(titleBox);

      const delBtn = createEl("button", "btn btn-sm btn-danger-ghost", "刪除");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => removeHolding(row.id));
      top.appendChild(delBtn);
      card.appendChild(top);

      // Shares editor row
      const shareField = createEl("div", "field-group");
      const lbl = createEl(
        "label",
        "mac-metric-label",
        row.isCash ? "現金金額 (TWD)" : "股數"
      );
      const inp = document.createElement("input");
      inp.type = "number";
      inp.inputMode = "decimal";
      inp.min = "0";
      inp.step = row.isCash ? "1000" : "any";
      inp.className = "text-input tabular-nums";
      inp.value = String(row.shares);
      inp.addEventListener("change", () => {
        const val = Number(inp.value);
        updateHoldingShares(row.id, Number.isFinite(val) && val >= 0 ? val : 0);
      });
      shareField.appendChild(lbl);
      shareField.appendChild(inp);
      card.appendChild(shareField);

      // 4 metrics grid
      const grid = createEl("div", "mac-grid");

      const mPrice = createEl("div", "mac-metric");
      mPrice.appendChild(createEl("span", "mac-metric-label", "現價 (TWD)"));
      mPrice.appendChild(
        createEl("span", "mac-metric-val tabular-nums", row.isCash ? "$1.00" : "$" + fmtPrice(row.price))
      );
      mPrice.appendChild(buildVerifyPill(row));
      grid.appendChild(mPrice);

      const mVal = createEl("div", "mac-metric");
      mVal.appendChild(createEl("span", "mac-metric-label", "台幣總額"));
      mVal.appendChild(createEl("span", "mac-metric-val tabular-nums", "$" + fmtInt(row.valueTwd)));
      grid.appendChild(mVal);

      const mWeight = createEl("div", "mac-metric");
      mWeight.appendChild(createEl("span", "mac-metric-label", "占比"));
      mWeight.appendChild(createEl("span", "mac-metric-val tabular-nums", row.weightPct.toFixed(2) + "%"));
      grid.appendChild(mWeight);

      const mBeta = createEl("div", "mac-metric");
      mBeta.appendChild(createEl("span", "mac-metric-label", "Beta（點擊調整）"));
      const bWrap = document.createElement("div");
      bWrap.appendChild(buildBetaBadge(row));
      mBeta.appendChild(bWrap);
      grid.appendChild(mBeta);

      card.appendChild(grid);
      container.appendChild(card);
    }
  }

  function addHolding(rawTicker, rawShares) {
    const ticker = PE.normalizeTicker(rawTicker);
    if (!ticker) {
      showToast("請輸入有效的台股代號（如 0050、00631L）或 現金");
      return;
    }
    const shares = Number(rawShares);
    if (!Number.isFinite(shares) || shares <= 0) {
      showToast(ticker === "CASH" ? "請輸入大於 0 的現金金額" : "請輸入大於 0 的股數");
      return;
    }

    const existing = holdings.find((h) => h.ticker === ticker);
    if (existing) {
      existing.shares = Math.round((existing.shares + shares) * 10000) / 10000;
      showToast(`已累加 ${ticker === "CASH" ? "現金" : ticker}，目前總數量：${fmtNumberClean(existing.shares)}`);
    } else {
      holdings.push({
        id: "h_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        ticker: ticker,
        shares: shares,
        customPrice: null,
        customBeta: null,
      });
      showToast(`已新增 ${ticker === "CASH" ? "現金" : ticker}`);
    }

    recalcAndRenderAll();

    // If newly added stock is not yet multi-source verified, fetch live quotes asynchronously
    if (ticker !== "CASH") {
      const q = PS.getQuote(ticker);
      if (!q || !q.verification || q.verification.alignedSourceCount < 3) {
        PS.refreshTickerLive(ticker).then((updated) => {
          if (updated) {
            recalcAndRenderAll();
            showToast(`${ticker} 已更新最新報價：$${fmtPrice(updated.price)}`);
          }
        });
      }
    }
  }

  function updateHoldingShares(id, newShares) {
    const target = holdings.find((h) => h.id === id);
    if (!target) return;
    target.shares = newShares;
    recalcAndRenderAll();
  }

  function removeHolding(id) {
    holdings = holdings.filter((h) => h.id !== id);
    recalcAndRenderAll();
    showToast("已移除該筆資產");
  }

  // ---- Autocomplete for Ticker Input ----
  function bindAddAssetForm() {
    const tickerInput = $("input-ticker");
    const sharesInput = $("input-shares");
    const sharesLabel = $("label-shares");
    const acList = $("ticker-autocomplete");
    const form = $("add-asset-form");

    function updateSharesLabel() {
      const isCash = PE.isCashTicker(tickerInput.value);
      if (sharesLabel) {
        sharesLabel.textContent = isCash ? "現金金額（新台幣 TWD）" : "股數（例：1000 = 1張）";
      }
      if (sharesInput) {
        sharesInput.placeholder = isCash ? "例如 500000" : "例如 1000";
      }
    }

    function renderAutocomplete(query) {
      const items = PS.searchTickers(query, 8);
      acList.textContent = "";
      if (!items.length) {
        acList.classList.remove("open");
        return;
      }
      for (const item of items) {
        const btn = createEl("button", "autocomplete-item");
        btn.type = "button";
        const left = createEl("span", "ac-left");
        left.appendChild(
          createEl("span", "ac-code", item.ticker === "CASH" ? "現金" : item.ticker)
        );
        left.appendChild(createEl("span", "ac-name", item.name));

        const right = createEl(
          "span",
          "ac-right tabular-nums",
          item.ticker === "CASH"
            ? "β=0"
            : `$${fmtPrice(item.price)} · β=${item.beta}`
        );

        btn.appendChild(left);
        btn.appendChild(right);
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          tickerInput.value = item.ticker;
          acList.classList.remove("open");
          updateSharesLabel();
          sharesInput.focus();
        });
        acList.appendChild(btn);
      }
      acList.classList.add("open");
    }

    tickerInput.addEventListener("input", () => {
      updateSharesLabel();
      renderAutocomplete(tickerInput.value);
    });
    tickerInput.addEventListener("focus", () => {
      renderAutocomplete(tickerInput.value);
    });
    tickerInput.addEventListener("blur", () => {
      setTimeout(() => acList.classList.remove("open"), 160);
    });

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      addHolding(tickerInput.value, sharesInput.value);
      tickerInput.value = "";
      sharesInput.value = "";
      updateSharesLabel();
      acList.classList.remove("open");
    });

    // Quick-add chips
    document.querySelectorAll("[data-quick-ticker]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = btn.getAttribute("data-quick-ticker");
        tickerInput.value = t;
        updateSharesLabel();
        sharesInput.focus();
      });
    });
  }

  // ---- Modals: Multi-Source Price Verification, Beta Override, Mobile Copy/Paste ----
  function openModal(title, bodyNodes) {
    const backdrop = $("app-modal");
    $("modal-title").textContent = title;
    const body = $("modal-body");
    body.textContent = "";
    if (Array.isArray(bodyNodes)) {
      bodyNodes.forEach((n) => body.appendChild(n));
    } else if (bodyNodes) {
      body.appendChild(bodyNodes);
    }
    backdrop.classList.add("open");
    document.body.style.overflow = "hidden";
  }

  function closeModal() {
    const backdrop = $("app-modal");
    backdrop.classList.remove("open");
    document.body.style.overflow = "";
  }

  function openTickerVerificationModal(row) {
    const wrap = createEl("div", "stack-md");
    const q = row.quote;

    const summaryP = createEl("p", "");
    summaryP.style.margin = "0";
    if (q && q.verification) {
      summaryP.textContent = `${row.ticker} ${row.name} ｜ 採用基準價：$${fmtPrice(q.price)}（${q.selectedSource}）｜ 狀態：${q.verification.label} ｜ 交易日：${q.tradeDate || "最新"} ｜ 多方最大價差：${q.verification.spreadPct.toFixed(3)}%`;
    } else {
      summaryP.textContent = `${row.ticker} 目前尚未在快取中找到多方報價，請點擊下方立即線上校對或手動輸入價格。`;
    }
    wrap.appendChild(summaryP);

    if (q && q.sources && Object.keys(q.sources).length > 0) {
      const tbl = createEl("table", "source-table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      ["權威報價來源", "報價 (TWD)", "日期", "校對採計"].forEach((h, i) => {
        htr.appendChild(createEl("th", i === 1 ? "num" : "", h));
      });
      thead.appendChild(htr);
      tbl.appendChild(thead);

      const tb = document.createElement("tbody");
      for (const src of Object.values(q.sources)) {
        const tr = document.createElement("tr");
        tr.appendChild(createEl("td", "", src.name));
        tr.appendChild(createEl("td", "num tabular-nums", "$" + fmtPrice(src.price)));
        tr.appendChild(
          createEl("td", "tabular-nums", (src.date || "—") + (src.time ? " " + src.time : ""))
        );
        tr.appendChild(
          createEl("td", "", src.aligned ? "✓ 納入基準" : "舊交易日(已排除)")
        );
        tb.appendChild(tr);
      }
      tbl.appendChild(tb);
      wrap.appendChild(tbl);
    }

    // Live refresh + manual override controls
    const ctrlRow = createEl("div", "toolbar-group");
    const btnLive = createEl("button", "btn btn-gold btn-sm", "🔄 立即即時多方校對");
    btnLive.type = "button";
    btnLive.addEventListener("click", async () => {
      btnLive.disabled = true;
      btnLive.textContent = "校對中…";
      const updated = await PS.refreshTickerLive(row.ticker);
      recalcAndRenderAll();
      if (updated) {
        const freshRow = calculatedPortfolio.rows.find((r) => r.id === row.id);
        showToast(`${row.ticker} 已完成即時校對：$${fmtPrice(updated.price)}`);
        if (freshRow) openTickerVerificationModal(freshRow);
      } else {
        btnLive.disabled = false;
        btnLive.textContent = "🔄 立即即時多方校對";
        showToast("線上即時來源暫時無法連線，已保留最新已驗證收盤價");
      }
    });
    ctrlRow.appendChild(btnLive);

    // Custom price override form
    const overrideWrap = createEl("div", "field-group");
    overrideWrap.style.marginTop = "8px";
    overrideWrap.appendChild(
      createEl("label", "field-label", "手動覆寫測試價格（選填，留空則恢復自動多方校對報價）")
    );
    const ovRow = createEl("div", "toolbar-group");
    const ovInput = document.createElement("input");
    ovInput.type = "number";
    ovInput.inputMode = "decimal";
    ovInput.step = "0.01";
    ovInput.min = "0";
    ovInput.className = "text-input tabular-nums";
    ovInput.style.maxWidth = "180px";
    ovInput.value = row.hasCustomPrice ? String(row.price) : "";
    ovInput.placeholder = q ? fmtPrice(q.price) : "輸入價格";

    const btnSaveOv = createEl("button", "btn btn-sm", "套用手動價");
    btnSaveOv.type = "button";
    btnSaveOv.addEventListener("click", () => {
      const target = holdings.find((h) => h.id === row.id);
      if (!target) return;
      const val = ovInput.value.trim();
      target.customPrice = val === "" ? null : Math.max(0, Number(val) || 0);
      recalcAndRenderAll();
      closeModal();
      showToast(val === "" ? "已恢復自動驗證報價" : `已套用 ${row.ticker} 手動測試價`);
    });

    const btnResetOv = createEl("button", "btn btn-sm", "恢復自動報價");
    btnResetOv.type = "button";
    btnResetOv.addEventListener("click", () => {
      const target = holdings.find((h) => h.id === row.id);
      if (!target) return;
      target.customPrice = null;
      recalcAndRenderAll();
      closeModal();
      showToast(`已恢復 ${row.ticker} 自動校對報價`);
    });

    ovRow.appendChild(ovInput);
    ovRow.appendChild(btnSaveOv);
    ovRow.appendChild(btnResetOv);
    overrideWrap.appendChild(ovRow);

    wrap.appendChild(ctrlRow);
    wrap.appendChild(overrideWrap);

    openModal(`${row.ticker} ${row.name} — 多方報價校對明細`, wrap);
  }

  function openAllSourcesAuditModal() {
    const wrap = createEl("div", "stack-md");
    const psState = PS.getState();

    const intro = createEl(
      "p",
      "",
      "本工具透過 5 大以上權威報價來源（台灣證券交易所 TWSE MIS、Yahoo Finance、Google Finance、鉅亨網 Cnyes、FinMind、TWSE/TPEx 官方盤後 OpenAPI）自動對齊最新交易日進行三方以上收盤價交叉驗證；台股盤中（09:00–13:30）則自動切換以即時成交基準為主並標示波動狀態。"
    );
    intro.style.margin = "0";
    wrap.appendChild(intro);

    const coreList = ["0050", "006208", "00662", "00631L", "00685L"];
    const userTickers = holdings.map((h) => h.ticker).filter((t) => t !== "CASH");
    const displayTickers = Array.from(new Set(coreList.concat(userTickers)));

    const tableWrap = createEl("div", "table-wrap");
    const tbl = createEl("table", "source-table");
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    ["Ticker", "名稱", "基準價", "TWSE MIS", "Yahoo", "Google", "Cnyes", "FinMind", "驗證結果"].forEach(
      (h, i) => {
        htr.appendChild(createEl("th", i >= 2 && i <= 7 ? "num" : "", h));
      }
    );
    thead.appendChild(htr);
    tbl.appendChild(thead);

    const tb = document.createElement("tbody");
    for (const t of displayTickers) {
      const q = PS.getQuote(t);
      if (!q) continue;
      const srcs = q.sources || {};
      const tr = document.createElement("tr");
      tr.appendChild(createEl("td", "", t));
      tr.appendChild(createEl("td", "", q.name));
      tr.appendChild(createEl("td", "num tabular-nums", "$" + fmtPrice(q.price)));
      ["twse_mis", "yahoo", "google", "cnyes", "finmind"].forEach((k) => {
        const s = srcs[k];
        tr.appendChild(createEl("td", "num tabular-nums", s ? fmtPrice(s.price) : "—"));
      });
      tr.appendChild(
        createEl("td", "", q.verification ? q.verification.label : "官方資料")
      );
      tb.appendChild(tr);
    }
    tbl.appendChild(tb);
    tableWrap.appendChild(tbl);
    wrap.appendChild(tableWrap);

    if (psState.meta && psState.meta.generatedAtDisplay) {
      wrap.appendChild(
        createEl("p", "status-meta", "最近快照校對時間：" + psState.meta.generatedAtDisplay)
      );
    }

    openModal("多方報價校對驗證總表（≥3方交叉驗證）", wrap);
  }

  function openBetaEditModal(row) {
    const wrap = createEl("div", "stack-md");
    const p = createEl(
      "p",
      "",
      `${row.ticker}（${row.name}）的預設規則為「${row.betaRuleTag}」，預設 Beta = ${row.defaultBeta}。您可維持預設值或針對自訂個股調整 Beta：`
    );
    p.style.margin = "0";
    wrap.appendChild(p);

    const inp = document.createElement("input");
    inp.type = "number";
    inp.inputMode = "decimal";
    inp.step = "0.1";
    inp.min = "-5";
    inp.max = "10";
    inp.className = "text-input tabular-nums";
    inp.value = String(row.beta);
    wrap.appendChild(inp);

    const btnRow = createEl("div", "toolbar-group");
    const btnSave = createEl("button", "btn btn-gold btn-sm", "儲存 Beta");
    btnSave.type = "button";
    btnSave.addEventListener("click", () => {
      const target = holdings.find((h) => h.id === row.id);
      if (!target) return;
      const v = Number(inp.value);
      if (!Number.isFinite(v) || v < -5 || v > 10) {
        showToast("Beta 需介於 -5 與 10 之間");
        return;
      }
      target.customBeta = Math.abs(v - row.defaultBeta) < 0.001 ? null : v;
      recalcAndRenderAll();
      closeModal();
      showToast(`已更新 ${row.ticker} Beta = ${v}`);
    });

    const btnReset = createEl("button", "btn btn-sm", `恢復預設 (${row.defaultBeta})`);
    btnReset.type = "button";
    btnReset.addEventListener("click", () => {
      const target = holdings.find((h) => h.id === row.id);
      if (!target) return;
      target.customBeta = null;
      recalcAndRenderAll();
      closeModal();
      showToast(`已恢復 ${row.ticker} 預設 Beta = ${row.defaultBeta}`);
    });

    btnRow.appendChild(btnSave);
    btnRow.appendChild(btnReset);
    wrap.appendChild(btnRow);

    openModal(`調整 ${row.ticker} Beta 係數`, wrap);
  }

  // ---- Import / Export (Desktop + Android + iPhone) ----
  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }

  function getDateStamp() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}${m}${day}`;
  }

  function applyImportedResult(res) {
    if (!res.ok) {
      showToast("匯入失敗：" + res.error);
      return false;
    }
    holdings = res.assets.map((a, idx) => ({
      id: "imp_" + Date.now() + "_" + idx,
      ticker: a.ticker,
      shares: a.shares,
      customPrice: a.customPrice != null ? a.customPrice : null,
      customBeta: a.customBeta != null ? a.customBeta : null,
    }));
    if (res.fireSettings) {
      fireState = Object.assign({}, fireState, res.fireSettings);
      hydrateFireControlsFromState();
    }
    recalcAndRenderAll();
    showToast(`成功匯入 ${holdings.length} 筆資產（${res.format.toUpperCase()}）`);

    // Refresh any non-featured imported tickers
    const needRefresh = holdings
      .map((h) => h.ticker)
      .filter((t) => {
        if (t === "CASH") return false;
        const q = PS.getQuote(t);
        return !q || !q.verification || q.verification.alignedSourceCount < 3;
      });
    if (needRefresh.length > 0) {
      PS.refreshPortfolioTickers(needRefresh).then(() => recalcAndRenderAll());
    }
    return true;
  }

  function openMobileBackupModal() {
    const jsonText = PE.exportToJSON(calculatedPortfolio, fireState);
    const wrap = createEl("div", "stack-md");

    wrap.appendChild(
      createEl(
        "p",
        "status-meta",
        "專為 iPhone / Android 手機設計：您可一鍵分享至 AirDrop、Apple 備忘錄、LINE Keep 或 Google Drive，也可直接貼上先前的 JSON / CSV 紀錄還原。"
      )
    );

    const textarea = createEl("textarea", "modal-textarea");
    textarea.value = jsonText;
    textarea.setAttribute("aria-label", "JSON 或 CSV 資產紀錄文字");
    wrap.appendChild(textarea);

    const btnRow = createEl("div", "toolbar-group");

    const btnCopy = createEl("button", "btn btn-gold btn-sm", "📋 複製全部 JSON");
    btnCopy.type = "button";
    btnCopy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(textarea.value);
        showToast("已複製資產 JSON 至剪貼簿");
      } catch (_e) {
        textarea.select();
        document.execCommand("copy");
        showToast("已選取並複製 JSON");
      }
    });
    btnRow.appendChild(btnCopy);

    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      const btnShare = createEl("button", "btn btn-sm", "📤 手機系統分享");
      btnShare.type = "button";
      btnShare.addEventListener("click", async () => {
        const filename = `tw-portfolio-${getDateStamp()}.json`;
        try {
          const file = new File([jsonText], filename, { type: "application/json" });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({
              title: "台股資產與 Beta 紀錄備份",
              files: [file],
            });
          } else {
            await navigator.share({
              title: "台股資產與 Beta 紀錄備份",
              text: jsonText,
            });
          }
          showToast("已呼叫手機分享面板");
        } catch (err) {
          if (err && err.name !== "AbortError") {
            showToast("分享已取消或裝置不支援檔案分享，建議改用複製 JSON");
          }
        }
      });
      btnRow.appendChild(btnShare);
    }

    const btnRestore = createEl("button", "btn btn-sm", "⬆ 從上方文字匯入還原");
    btnRestore.type = "button";
    btnRestore.addEventListener("click", () => {
      const res = PE.parseImportedData(textarea.value);
      if (applyImportedResult(res)) {
        closeModal();
      }
    });
    btnRow.appendChild(btnRestore);

    wrap.appendChild(btnRow);
    openModal("手機快速備份 / 貼上還原（iOS & Android）", wrap);
  }

  function bindToolbarActions() {
    $("btn-export-json").addEventListener("click", () => {
      const content = PE.exportToJSON(calculatedPortfolio, fireState);
      downloadBlob(
        content,
        `tw-portfolio-${getDateStamp()}.json`,
        "application/json;charset=utf-8"
      );
      showToast("已匯出 JSON 資產紀錄檔");
    });

    $("btn-export-csv").addEventListener("click", () => {
      const content = PE.exportToCSV(calculatedPortfolio);
      downloadBlob(
        content,
        `tw-portfolio-${getDateStamp()}.csv`,
        "text/csv;charset=utf-8"
      );
      showToast("已匯出 CSV（支援 Excel / Apple Numbers / Google 試算表）");
    });

    const fileInput = $("file-import-input");
    $("btn-import-file").addEventListener("click", () => {
      fileInput.value = "";
      fileInput.click();
    });

    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      if (file.size > 1024 * 1024) {
        showToast("檔案超過 1MB 安全上限");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const res = PE.parseImportedData(String(reader.result || ""));
        applyImportedResult(res);
      };
      reader.onerror = () => showToast("讀取檔案失敗，請重試");
      reader.readAsText(file, "UTF-8");
    });

    $("btn-mobile-backup").addEventListener("click", openMobileBackupModal);

    $("btn-load-sample").addEventListener("click", () => {
      holdings = PE.DEFAULT_SAMPLE_ASSETS.map((item, idx) => ({
        id: "sample_v2_" + Date.now() + "_" + idx,
        ticker: item.ticker,
        shares: item.shares,
        customPrice: null,
        customBeta: null,
      }));
      fireState.syncNetWorthFromPortfolio = true;
      recalcAndRenderAll();
      showToast("已載入預設範例配置（0050 + 006208 + 00662 + 00685L + 現金）");
    });

    $("btn-clear-all").addEventListener("click", () => {
      if (holdings.length === 0) return;
      holdings = [];
      recalcAndRenderAll();
      showToast("已清空資產清單");
    });

    $("btn-view-cards").addEventListener("click", () => setPortfolioViewMode("cards"));
    $("btn-view-table").addEventListener("click", () => setPortfolioViewMode("table"));

    $("btn-refresh-prices").addEventListener("click", async () => {
      const btn = $("btn-refresh-prices");
      btn.disabled = true;
      const oldText = btn.textContent;
      btn.textContent = "校對更新中…";
      try {
        const tickers = Array.from(
          new Set(["0050", "006208", "00662", "00631L", "00685L"].concat(holdings.map((h) => h.ticker)))
        );
        const res = await PS.refreshPortfolioTickers(tickers);
        renderMarketStatusBar();
        recalcAndRenderAll();
        showToast(`已完成即時多方校對（成功更新 ${res.succeeded}/${res.requested} 檔）`);
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });

    $("btn-open-audit").addEventListener("click", openAllSourcesAuditModal);

    // CLEC preset switcher
    $("btn-clec-433").addEventListener("click", () => {
      clecPresetKey = "CLEC_433";
      $("btn-clec-433").classList.add("active");
      $("btn-clec-703").classList.remove("active");
      renderPortfolioKPIs();
      renderClecPanel();
    });
    $("btn-clec-703").addEventListener("click", () => {
      clecPresetKey = "CLEC_703";
      $("btn-clec-703").classList.add("active");
      $("btn-clec-433").classList.remove("active");
      renderPortfolioKPIs();
      renderClecPanel();
    });

    // Historical backtest range buttons (5D / 1M / 3M / 6M / YTD / 1Y / 3Y / 5Y / 10Y)
    document.querySelectorAll("[data-history-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        historyRangeKey = btn.getAttribute("data-history-range") || "1Y";
        document.querySelectorAll("[data-history-range]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderHistorySection();
      });
    });

    // Unpin day inspector button
    $("btn-unpin-history").addEventListener("click", () => {
      historyPinnedIndex = null;
      historyActiveIndex = null;
      if (currentHistoryResult && currentHistoryResult.ok) {
        renderHistoryInspectorPoint(currentHistoryResult.points.length - 1);
      }
      if (historyChart) historyChart.draw();
    });
  }

  // ---- Part 2: Exact AlphaLab Die With Zero Calculator ----
  function getFireSimulationInput() {
    const curAge = fireState.currentAge;
    return {
      currentAge: curAge,
      retirementAge: fireState.isRetired
        ? fireState.retirementAge
        : Math.max(fireState.retirementAge, curAge + 1),
      lifeExpectancy: Math.max(fireState.lifeExpectancy, curAge + 1),
      currentSavings: fireState.currentSavings,
      monthlySavings: fireState.monthlySavings,
      monthlyExpenses: fireState.monthlyExpenses,
      retirementMonthlyExpenses: fireState.monthlyExpenses,
      monthlyRetirementIncome: 0,
      nominalReturnRate: fireState.nominalReturnPct / 100,
      inflationRate: fireState.inflationPct / 100,
      incomeGrowthRate: fireState.inflationPct / 100,
      isRetired: fireState.isRetired,
    };
  }

  function renderNetWorthSyncPill() {
    const pill = $("networth-sync-pill");
    if (!pill || !calculatedPortfolio) return;
    const total = calculatedPortfolio.summary.totalValueTwd;
    if (fireState.syncNetWorthFromPortfolio) {
      pill.className = "sync-pill synced";
      pill.textContent = `🔗 已自動帶入總資產 ($${fmtInt(total)})`;
      pill.disabled = true;
    } else {
      pill.className = "sync-pill manual";
      pill.textContent = `✎ 已自訂 · 點此重新帶入 ($${fmtInt(total)})`;
      pill.disabled = false;
    }
  }

  function syncCurrencyInputDisplay(inputId, numericValue) {
    const el = $(inputId);
    if (!el) return;
    const currentDigits = Number(el.value.replace(/\D/g, "")) || 0;
    const targetVal = Math.max(0, Math.round(numericValue || 0));
    if (currentDigits !== targetVal || (targetVal === 0 && el.value !== "")) {
      el.value = targetVal ? FE.addCommas(targetVal) : "";
    }
  }

  function hydrateFireControlsFromState() {
    // Radio status
    $("btn-status-working").setAttribute("aria-checked", String(!fireState.isRetired));
    $("btn-status-retired").setAttribute("aria-checked", String(fireState.isRetired));
    $("wrap-retire-age").classList.toggle("hidden", fireState.isRetired);
    $("wrap-monthly-savings").classList.toggle("hidden", fireState.isRetired);

    // Sliders & number boxes
    $("fire-age-num").value = fireState.currentAge;
    $("fire-age-range").value = fireState.currentAge;

    $("fire-retire-num").value = fireState.retirementAge;
    $("fire-retire-range").value = fireState.retirementAge;

    $("fire-life-num").value = fireState.lifeExpectancy;
    $("fire-life-range").value = fireState.lifeExpectancy;

    $("fire-return-num").value = fireState.nominalReturnPct;
    $("fire-return-range").value = fireState.nominalReturnPct;

    $("fire-inflation-num").value = fireState.inflationPct;
    $("fire-inflation-range").value = fireState.inflationPct;

    // Currency inputs
    syncCurrencyInputDisplay("fire-net-worth", fireState.currentSavings);
    syncCurrencyInputDisplay("fire-monthly-savings", fireState.monthlySavings);
    syncCurrencyInputDisplay("fire-monthly-expenses", fireState.monthlyExpenses);

    // Real / Nominal mode buttons
    $("btn-mode-real").classList.toggle("active", fireState.displayMode === "real");
    $("btn-mode-nominal").classList.toggle("active", fireState.displayMode === "nominal");
  }

  const fireMarkersPlugin = {
    id: "fire-markers",
    afterDraw(chart) {
      const ctx = chart.ctx;
      const chartArea = chart.chartArea;
      const scales = chart.scales;
      if (!chartArea) return;

      const drawMarker = (age, color, labelPrefix, dashed) => {
        if (age == null) return;
        const idx = chart.data.labels.indexOf(age);
        if (idx < 0) return;
        const x = scales.x.getPixelForValue(idx);
        if (x < chartArea.left || x > chartArea.right) return;

        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        if (dashed) ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x, chartArea.top);
        ctx.lineTo(x, chartArea.bottom);
        ctx.stroke();
        ctx.setLineDash([]);

        const text = `${labelPrefix} · ${age}`;
        ctx.font =
          "600 11px -apple-system, BlinkMacSystemFont, 'PingFang TC', 'Segoe UI', sans-serif";
        const boxW = ctx.measureText(text).width + 12;
        const boxX = Math.min(Math.max(x - boxW / 2, chartArea.left), chartArea.right - boxW);
        const boxY = chartArea.top + 6;

        ctx.fillStyle = color;
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(boxX, boxY, boxW, 20, 6);
        } else {
          ctx.rect(boxX, boxY, boxW, 20);
        }
        ctx.fill();

        ctx.fillStyle = "#ffffff";
        ctx.textBaseline = "middle";
        ctx.fillText(text, boxX + 6, boxY + 10);
        ctx.restore();
      };

      drawMarker(chartMarkerRef.retirementAge, "#f59e0b", "退休", false);
      drawMarker(chartMarkerRef.depletionAge, "#ef4444", "花光", true);
    },
  };

  function renderFireAll() {
    const input = getFireSimulationInput();
    const result = FE.simulateFire(input);
    const dwzNumber = FE.solveDieWithZeroNumber(input);
    const maxMonthlySpend = FE.solveMaxMonthlySpend(input);
    const retireMarkerAge = fireState.isRetired ? null : input.retirementAge;

    // Update legend & mode descriptions
    $("chart-mode-desc").textContent =
      fireState.displayMode === "real"
        ? "以今天的幣值顯示，已調整通膨。"
        : "以未來幣值顯示，各年齡的實際金額。";
    $("legend-retire").classList.toggle("hidden", retireMarkerAge == null);
    $("legend-deplete").classList.toggle("hidden", result.depletionAge == null);

    // Update Dark Gradient Banner KPIs (Exact AlphaLab copy & numbers)
    $("dwz-number-val").textContent = dwzNumber != null ? FE.formatCurrency(dwzNumber) : "—";
    $("dwz-life-age-1").textContent = String(input.lifeExpectancy);
    $("btn-apply-dwz").disabled = dwzNumber == null;
    $("btn-apply-dwz").dataset.value = dwzNumber != null ? String(Math.round(dwzNumber)) : "";

    $("dwz-max-spend-val").textContent = FE.formatCurrency(maxMonthlySpend);
    $("dwz-life-age-2").textContent = String(input.lifeExpectancy);
    $("btn-apply-spend").dataset.value = String(Math.round(maxMonthlySpend));

    // Render / Update Chart.js
    const canvas = $("fire-chart-canvas");
    if (!canvas || typeof window.Chart === "undefined") return;

    const isDark = document.documentElement.classList.contains("dark");
    const tickColor = isDark ? "#a1a1aa" : "#94a3b8";
    const gridColor = isDark ? "rgba(255,255,255,0.07)" : "#eef0f5";
    const axisBorderColor = isDark ? "rgba(255,255,255,0.12)" : "#e5e8f0";

    const labels = result.projections.map((pt) => pt.age);
    const values = result.projections.map((pt) =>
      Math.max(
        0,
        Math.round(
          FE.adjustForDisplayMode(pt.balance, pt.year, input.inflationRate, fireState.displayMode)
        )
      )
    );

    chartMarkerRef.retirementAge = retireMarkerAge;
    chartMarkerRef.depletionAge = result.depletionAge;

    const tooltipCallbacks = {
      title: (items) => `${items[0].label} 歲`,
      label: (ctx) => {
        const pt = result.projections[ctx.dataIndex];
        if (!pt) return "";
        const adjBal = FE.adjustForDisplayMode(
          pt.balance,
          pt.year,
          input.inflationRate,
          fireState.displayMode
        );
        const lines = [FE.formatCurrency(Math.max(0, adjBal))];
        if (pt.isRetired) {
          if (pt.withdrawals > 0) {
            const adjW = FE.adjustForDisplayMode(
              pt.withdrawals,
              pt.year,
              input.inflationRate,
              fireState.displayMode
            );
            lines.push(`每年提領 ${FE.formatCurrency(adjW)}`);
          }
        } else if (pt.contributions > 0) {
          const adjC = FE.adjustForDisplayMode(
            pt.contributions,
            pt.year,
            input.inflationRate,
            fireState.displayMode
          );
          lines.push(`每年存入 ${FE.formatCurrency(adjC)}`);
        }
        return lines;
      },
    };

    if (!fireChart) {
      fireChart = new window.Chart(canvas.getContext("2d"), {
        type: "line",
        data: {
          labels: labels,
          datasets: [
            {
              label: "淨值",
              data: values,
              borderColor: "#6366f1",
              borderWidth: 2.5,
              fill: true,
              backgroundColor: (context) => {
                const chart = context.chart;
                const { ctx, chartArea } = chart;
                if (!chartArea) return "rgba(99, 102, 241, 0.15)";
                const grad = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
                grad.addColorStop(0, "rgba(99, 102, 241, 0.32)");
                grad.addColorStop(0.6, "rgba(124, 58, 237, 0.12)");
                grad.addColorStop(1, "rgba(124, 58, 237, 0)");
                return grad;
              },
              tension: 0.32,
              pointRadius: 0,
              pointHoverRadius: 5,
              pointHoverBackgroundColor: "#6366f1",
              pointHoverBorderColor: "#ffffff",
              pointHoverBorderWidth: 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: { duration: 450, easing: "easeOutQuart" },
          interaction: { mode: "index", intersect: false },
          layout: { padding: { top: 36, right: 12, bottom: 4, left: 4 } },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: "rgba(15, 23, 42, 0.95)",
              titleFont: { size: 12, weight: "600" },
              bodyFont: { size: 13 },
              padding: 10,
              cornerRadius: 8,
              displayColors: false,
              callbacks: tooltipCallbacks,
            },
          },
          scales: {
            x: {
              title: { display: true, text: "年齡", color: tickColor, font: { size: 12, weight: "500" } },
              grid: { display: false },
              ticks: { color: tickColor, font: { size: 11 }, maxRotation: 0, autoSkipPadding: 12 },
              border: { color: axisBorderColor },
            },
            y: {
              beginAtZero: true,
              grid: { color: gridColor },
              border: { display: false },
              ticks: {
                color: tickColor,
                font: { size: 11 },
                callback: (v) => FE.formatCompactTick(v),
              },
            },
          },
        },
        plugins: [fireMarkersPlugin],
      });
    } else {
      fireChart.data.labels = labels;
      fireChart.data.datasets[0].data = values;
      fireChart.options.plugins.tooltip.callbacks = tooltipCallbacks;
      fireChart.options.scales.x.title.color = tickColor;
      fireChart.options.scales.x.ticks.color = tickColor;
      fireChart.options.scales.x.border.color = axisBorderColor;
      fireChart.options.scales.y.grid.color = gridColor;
      fireChart.options.scales.y.ticks.color = tickColor;
      fireChart.update("none");
    }
  }

  function bindCurrencyFormattedInput(inputId, onValueChange) {
    const el = $(inputId);
    if (!el) return;
    el.addEventListener("input", () => {
      const selStart = el.selectionStart != null ? el.selectionStart : el.value.length;
      const digitsBeforeCursor = (el.value.slice(0, selStart).match(/\d/g) || []).length;
      const rawDigits = el.value.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
      const formatted = rawDigits ? FE.addCommas(rawDigits) : "";
      el.value = formatted;
      onValueChange(rawDigits ? parseInt(rawDigits, 10) : 0);

      requestAnimationFrame(() => {
        let pos = 0;
        let seen = 0;
        while (pos < formatted.length && seen < digitsBeforeCursor) {
          if (/\d/.test(formatted[pos])) seen++;
          pos++;
        }
        try {
          el.setSelectionRange(pos, pos);
        } catch (_e) {}
      });
    });
  }

  function bindFireControls() {
    // Working / Retired toggle
    $("btn-status-working").addEventListener("click", () => {
      fireState.isRetired = false;
      hydrateFireControlsFromState();
      renderFireAll();
      saveStateToLocal();
    });
    $("btn-status-retired").addEventListener("click", () => {
      fireState.isRetired = true;
      hydrateFireControlsFromState();
      renderFireAll();
      saveStateToLocal();
    });

    // Helper for synced number + range slider
    function wireSliderPair(numId, rangeId, decimals, onChange, onCommit) {
      const numEl = $(numId);
      const rngEl = $(rangeId);
      const parseVal = (raw) => {
        if (raw === "") return 0;
        const n = Number(raw);
        return Number.isFinite(n) ? Number(n.toFixed(decimals)) : 0;
      };
      numEl.addEventListener("input", () => {
        const v = parseVal(numEl.value);
        rngEl.value = v;
        onChange(v);
      });
      numEl.addEventListener("blur", () => {
        if (onCommit) onCommit();
        hydrateFireControlsFromState();
        renderFireAll();
        saveStateToLocal();
      });
      rngEl.addEventListener("input", () => {
        const v = parseVal(rngEl.value);
        numEl.value = v;
        onChange(v);
      });
    }

    // Current Age (auto-adjusts Taiwan MOI life expectancy unless manually changed)
    wireSliderPair(
      "fire-age-num",
      "fire-age-range",
      0,
      (v) => {
        fireState.currentAge = v;
        if (!fireState.lifeExpectancyManual) {
          fireState.lifeExpectancy = FE.lookupLifeExpectancy(v);
          $("fire-life-num").value = fireState.lifeExpectancy;
          $("fire-life-range").value = fireState.lifeExpectancy;
        }
        renderFireAll();
        saveStateToLocal();
      },
      () => {
        fireState.currentAge = Math.min(100, Math.max(16, fireState.currentAge));
      }
    );

    // Retirement Age
    wireSliderPair(
      "fire-retire-num",
      "fire-retire-range",
      0,
      (v) => {
        fireState.retirementAge = v;
        renderFireAll();
        saveStateToLocal();
      },
      () => {
        fireState.retirementAge = Math.min(
          100,
          Math.max(fireState.currentAge + 1, fireState.retirementAge)
        );
      }
    );

    // Life Expectancy
    wireSliderPair(
      "fire-life-num",
      "fire-life-range",
      0,
      (v) => {
        fireState.lifeExpectancyManual = true;
        fireState.lifeExpectancy = v;
        renderFireAll();
        saveStateToLocal();
      },
      () => {
        fireState.lifeExpectancy = Math.min(
          110,
          Math.max(fireState.currentAge + 1, fireState.lifeExpectancy)
        );
      }
    );

    // Nominal Return Rate
    wireSliderPair(
      "fire-return-num",
      "fire-return-range",
      1,
      (v) => {
        fireState.nominalReturnPct = v;
        renderFireAll();
        saveStateToLocal();
      },
      () => {
        fireState.nominalReturnPct = Math.min(15, Math.max(0, fireState.nominalReturnPct));
      }
    );

    // Inflation Rate
    wireSliderPair(
      "fire-inflation-num",
      "fire-inflation-range",
      1,
      (v) => {
        fireState.inflationPct = v;
        renderFireAll();
        saveStateToLocal();
      },
      () => {
        fireState.inflationPct = Math.min(10, Math.max(0, fireState.inflationPct));
      }
    );

    // Net Worth (Editable override of synced total)
    bindCurrencyFormattedInput("fire-net-worth", (val) => {
      fireState.syncNetWorthFromPortfolio = false;
      fireState.currentSavings = val;
      renderNetWorthSyncPill();
      renderPortfolioKPIs();
      renderFireAll();
      saveStateToLocal();
    });

    // Re-sync button
    $("networth-sync-pill").addEventListener("click", () => {
      if (!calculatedPortfolio) return;
      fireState.syncNetWorthFromPortfolio = true;
      fireState.currentSavings = calculatedPortfolio.summary.totalValueTwd;
      syncCurrencyInputDisplay("fire-net-worth", fireState.currentSavings);
      renderNetWorthSyncPill();
      renderPortfolioKPIs();
      renderFireAll();
      saveStateToLocal();
      showToast("已重新同步台股與現金總資產至「你的淨資產」");
    });

    bindCurrencyFormattedInput("fire-monthly-savings", (val) => {
      fireState.monthlySavings = val;
      renderFireAll();
      saveStateToLocal();
    });

    bindCurrencyFormattedInput("fire-monthly-expenses", (val) => {
      fireState.monthlyExpenses = val;
      renderFireAll();
      saveStateToLocal();
    });

    // Display Mode (今天幣值 / 未來幣值)
    $("btn-mode-real").addEventListener("click", () => {
      fireState.displayMode = "real";
      hydrateFireControlsFromState();
      renderFireAll();
      saveStateToLocal();
    });
    $("btn-mode-nominal").addEventListener("click", () => {
      fireState.displayMode = "nominal";
      hydrateFireControlsFromState();
      renderFireAll();
      saveStateToLocal();
    });

    // Exact AlphaLab CTA Buttons
    $("btn-apply-dwz").addEventListener("click", () => {
      const val = Number($("btn-apply-dwz").dataset.value);
      if (!Number.isFinite(val) || val <= 0) return;
      fireState.syncNetWorthFromPortfolio = false;
      fireState.currentSavings = val;
      fireState.isRetired = true;
      hydrateFireControlsFromState();
      renderNetWorthSyncPill();
      renderPortfolioKPIs();
      renderFireAll();
      saveStateToLocal();
      showToast("已套用 Die with Zero 退休數字並切換為「已經退休」");
    });

    $("btn-apply-spend").addEventListener("click", () => {
      const val = Number($("btn-apply-spend").dataset.value);
      if (!Number.isFinite(val) || val <= 0) return;
      fireState.monthlyExpenses = val;
      hydrateFireControlsFromState();
      renderFireAll();
      saveStateToLocal();
      showToast(`已將每月開銷套用為 $${fmtInt(val)}`);
    });
  }

  // ---- Mobile Tap Tooltips & Modal Close ----
  function bindGlobalInteractions() {
    $("btn-theme-toggle").addEventListener("click", () => {
      const isDark = document.documentElement.classList.contains("dark");
      applyTheme(isDark ? "light" : "dark");
    });

    $("modal-close-btn").addEventListener("click", closeModal);
    $("app-modal").addEventListener("click", (e) => {
      if (e.target === $("app-modal")) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeModal();
    });

    // Touch-friendly tooltip toggle for iOS/Android
    document.querySelectorAll(".tip-trigger").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const wrap = btn.closest(".tip-wrap");
        const wasOpen = wrap.classList.contains("open");
        document.querySelectorAll(".tip-wrap.open").forEach((w) => w.classList.remove("open"));
        if (!wasOpen) wrap.classList.add("open");
      });
    });
    document.addEventListener("click", () => {
      document.querySelectorAll(".tip-wrap.open").forEach((w) => w.classList.remove("open"));
    });
  }

  // ---- Bootstrap ----
  async function bootstrap() {
    initTheme();
    initPortfolioViewMode();
    loadStateFromLocal();
    bindAddAssetForm();
    bindToolbarActions();
    bindFireControls();
    bindGlobalInteractions();

    await PS.init();
    renderMarketStatusBar();
    hydrateFireControlsFromState();
    recalcAndRenderAll();

    // Load 10Y aligned historical closes asynchronously so initial UI renders instantly
    await PS.initHistory();
    renderHistorySection();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
