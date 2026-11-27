/**
 * Taiwan Stock (ETF) & Cash Portfolio Calculation, Beta & Import/Export Engine.
 *
 * Explicit Beta Rules:
 *   - 0050, 006208, 00662 => Beta = 1
 *   - 00631L, 00685L      => Beta = 2
 *   - CASH / 現金          => Beta = 0
 *
 * Also supports JSON & CSV (UTF-8 BOM) export/import with strict sanitization.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PortfolioEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SCHEMA_VERSION = "1.0.0";
  const MAX_ROWS = 200;
  const MAX_IMPORT_BYTES = 1024 * 1024; // 1 MB security limit

  const EXPLICIT_BETA_RULES = Object.freeze({
    "0050": 1,
    "006208": 1,
    "00662": 1,
    "00631L": 2,
    "00685L": 2,
    CASH: 0,
  });

  const CASH_ALIASES = new Set(["CASH", "現金", "台幣", "TWD", "NTD", "新台幣"]);

  const DEFAULT_SAMPLE_ASSETS = Object.freeze([
    { ticker: "0050", shares: 2000 },
    { ticker: "006208", shares: 1000 },
    { ticker: "00662", shares: 4000 },
    { ticker: "00685L", shares: 44000 },
    { ticker: "CASH", shares: 370000 },
  ]);

  function normalizeTicker(raw) {
    const cleaned = String(raw == null ? "" : raw)
      .trim()
      .toUpperCase()
      .replace(/\.TW[O]?$/i, "")
      .replace(/^TPE:/i, "");
    if (!cleaned) return "";
    if (CASH_ALIASES.has(cleaned)) return "CASH";
    return cleaned.replace(/[^A-Z0-9]/g, "").slice(0, 12);
  }

  function isCashTicker(ticker) {
    return normalizeTicker(ticker) === "CASH";
  }

  function getDefaultBeta(ticker) {
    const t = normalizeTicker(ticker);
    if (!t) return 1;
    if (Object.prototype.hasOwnProperty.call(EXPLICIT_BETA_RULES, t)) {
      return EXPLICIT_BETA_RULES[t];
    }
    if (/^00\d+L$/.test(t)) return 2;
    if (/^00\d+R$/.test(t)) return -1;
    if (/^00\d+B$/.test(t)) return 0;
    return 1;
  }

  function getBetaRuleTag(ticker) {
    const t = normalizeTicker(ticker);
    if (t === "CASH") return "現金規則 (β=0)";
    if (t === "0050" || t === "006208" || t === "00662") return "指定指數規則 (β=1)";
    if (t === "00631L" || t === "00685L") return "指定正2規則 (β=2)";
    if (/^00\d+L$/.test(t)) return "槓桿2倍ETF (β=2)";
    if (/^00\d+R$/.test(t)) return "反向1倍ETF (β=-1)";
    if (/^00\d+B$/.test(t)) return "債券ETF (β=0)";
    return "一般股票/ETF (β=1)";
  }

  function sanitizeNumber(val, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback != null ? fallback : 0;
    return n;
  }

  function sanitizeBeta(val, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < -5 || n > 10) {
      return fallback != null ? fallback : 1;
    }
    return Math.round(n * 100) / 100;
  }

  function sanitizeText(str, maxLen) {
    return String(str == null ? "" : str)
      .replace(/[\u0000-\u001F\u007F]/g, "")
      .trim()
      .slice(0, maxLen || 60);
  }

  /**
   * Computes enriched asset rows, total value (TWD), portfolio weighted Beta,
   * effective market exposure, and equity/cash split.
   *
   * @param {Array} holdings - [{ id, ticker, shares, customPrice?, customBeta?, customName? }]
   * @param {Function} priceResolver - (ticker) => { name, price, verification, sources, tradeDate, ... } | null
   */
  function calculatePortfolio(holdings, priceResolver) {
    const list = Array.isArray(holdings) ? holdings : [];
    const resolver = typeof priceResolver === "function" ? priceResolver : () => null;

    const preliminary = list.map((item, idx) => {
      const ticker = normalizeTicker(item.ticker);
      const cash = ticker === "CASH";
      const shares = sanitizeNumber(item.shares, 0);
      const quote = cash ? null : resolver(ticker);

      let name = cash ? "現金 (TWD)" : sanitizeText(item.customName, 40) || ticker;
      if (!cash && quote && quote.name) {
        name = sanitizeText(quote.name, 40);
      }

      const hasCustomPrice =
        !cash &&
        item.customPrice != null &&
        item.customPrice !== "" &&
        Number.isFinite(Number(item.customPrice)) &&
        Number(item.customPrice) >= 0;

      const autoPrice = cash ? 1 : quote && Number.isFinite(Number(quote.price)) ? Number(quote.price) : 0;
      const price = cash ? 1 : hasCustomPrice ? Number(item.customPrice) : autoPrice;

      const defaultBeta = getDefaultBeta(ticker);
      const hasCustomBeta =
        item.customBeta != null &&
        item.customBeta !== "" &&
        Number.isFinite(Number(item.customBeta));
      const beta = hasCustomBeta ? sanitizeBeta(item.customBeta, defaultBeta) : defaultBeta;

      const valueTwd = Math.round(shares * price * 100) / 100;

      return {
        id: item.id || "row_" + idx + "_" + ticker,
        ticker: ticker,
        isCash: cash,
        name: name,
        shares: shares,
        price: price,
        autoPrice: autoPrice,
        hasCustomPrice: hasCustomPrice,
        valueTwd: valueTwd,
        weight: 0,
        beta: beta,
        defaultBeta: defaultBeta,
        hasCustomBeta: hasCustomBeta,
        betaRuleTag: getBetaRuleTag(ticker),
        quote: quote,
      };
    });

    const totalValueTwd = preliminary.reduce((sum, r) => sum + r.valueTwd, 0);
    let weightedBetaSum = 0;
    let cashValueTwd = 0;
    let pureCashValueTwd = 0;
    let bondBeta0ValueTwd = 0;
    let equityValueTwd = 0;
    let beta1ValueTwd = 0;
    let beta2ValueTwd = 0;
    let otherBetaValueTwd = 0;

    const rows = preliminary.map((r) => {
      const weight = totalValueTwd > 0 ? r.valueTwd / totalValueTwd : 0;
      weightedBetaSum += weight * r.beta;
      if (r.isCash) {
        cashValueTwd += r.valueTwd;
        pureCashValueTwd += r.valueTwd;
      } else {
        equityValueTwd += r.valueTwd;
        if (Math.abs(r.beta) < 0.05) {
          cashValueTwd += r.valueTwd;
          bondBeta0ValueTwd += r.valueTwd;
        } else if (Math.abs(r.beta - 1) < 0.05) {
          beta1ValueTwd += r.valueTwd;
        } else if (Math.abs(r.beta - 2) < 0.05) {
          beta2ValueTwd += r.valueTwd;
        } else {
          otherBetaValueTwd += r.valueTwd;
        }
      }
      return Object.assign({}, r, {
        weight: weight,
        weightPct: weight * 100,
        betaContribution: weight * r.beta,
      });
    });

    const totalBeta = totalValueTwd > 0 ? Math.round(weightedBetaSum * 10000) / 10000 : 0;
    const effectiveExposureTwd = totalValueTwd * totalBeta;
    const pct = (v) => (totalValueTwd > 0 ? Math.round((v / totalValueTwd) * 1000) / 10 : 0);

    const summary = {
      totalValueTwd: Math.round(totalValueTwd),
      exactTotalValueTwd: totalValueTwd,
      totalBeta: totalBeta,
      effectiveExposureTwd: Math.round(effectiveExposureTwd),
      cashValueTwd: Math.round(cashValueTwd),
      pureCashValueTwd: Math.round(pureCashValueTwd),
      bondBeta0ValueTwd: Math.round(bondBeta0ValueTwd),
      equityValueTwd: Math.round(equityValueTwd),
      beta1ValueTwd: Math.round(beta1ValueTwd),
      beta2ValueTwd: Math.round(beta2ValueTwd),
      otherBetaValueTwd: Math.round(otherBetaValueTwd),
      cashRatioPct: pct(cashValueTwd),
      equityRatioPct: pct(equityValueTwd),
      beta1RatioPct: pct(beta1ValueTwd),
      beta2RatioPct: pct(beta2ValueTwd),
      otherBetaRatioPct: pct(otherBetaValueTwd),
      assetCount: rows.length,
    };

    return {
      rows: rows,
      summary: summary,
      clec: evaluateClecStrategy(summary, "CLEC_433"),
    };
  }

  const CLEC_PRESETS = Object.freeze({
    CLEC_433: Object.freeze({
      key: "CLEC_433",
      name: "CLEC 經典 4-3-3",
      beta1Pct: 40,
      beta2Pct: 30,
      cashPct: 30,
      targetBeta: 1.0,
      desc: "40% 原型(β=1) + 30% 正2(β=2) + 30% 現金(β=0)，兼顧大盤 β=1.0 報酬與 30% 防禦護城河",
    }),
    CLEC_703: Object.freeze({
      key: "CLEC_703",
      name: "CLEC 穩健 7-0-3",
      beta1Pct: 70,
      beta2Pct: 0,
      cashPct: 30,
      targetBeta: 0.7,
      desc: "70% 原型(β=1) + 0% 正2 + 30% 現金(β=0)，不開槓桿之穩健防守型配置",
    }),
  });

  /**
   * Evaluates portfolio compliance against James老師 CLEC Strategy core rules:
   *   1. 現金 / 類現金護城河 >= 30% ("活著第一")
   *   2. 投資組合總 Beta <= 1.0 (風險不超過大盤)
   *   3. 槓桿 (Beta=2) <= 現金 (保有足夠再平衡防禦子彈)
   *   4. 槓桿 (Beta=2) <= 原型 (Beta=1) (原型為主、槓桿為輔)
   */
  function evaluateClecStrategy(summary, presetKey) {
    const preset = CLEC_PRESETS[presetKey] || CLEC_PRESETS.CLEC_433;
    const total = summary ? summary.exactTotalValueTwd || summary.totalValueTwd || 0 : 0;

    if (total <= 0) {
      return {
        preset: preset,
        status: "empty",
        verdictLabel: "尚無資產資料",
        passedRules: 0,
        totalRules: 4,
        rules: [],
        deltas: { beta1Twd: 0, beta2Twd: 0, cashTwd: 0 },
      };
    }

    const b1 = summary.beta1RatioPct || 0;
    const b2 = summary.beta2RatioPct || 0;
    const cash = summary.cashRatioPct || 0;
    const totalBeta = summary.totalBeta || 0;

    const rules = [
      {
        id: "cashMoat",
        label: "現金 ≥ 30%",
        passed: cash >= 29.95,
        actual: cash.toFixed(1) + "%",
        hint: cash >= 29.95 ? "符合活著第一護城河" : `尚缺 ${(30 - cash).toFixed(1)}%`,
      },
      {
        id: "betaCap",
        label: "總 Beta ≤ 1.0",
        passed: totalBeta <= 1.005,
        actual: totalBeta.toFixed(2),
        hint: totalBeta <= 1.005 ? "波動控管於大盤內" : `超出 ${(totalBeta - 1).toFixed(2)}`,
      },
      {
        id: "levVsCash",
        label: "Beta=2 ≤ 現金",
        passed: b2 <= cash + 0.05,
        actual: `${b2.toFixed(1)}% vs ${cash.toFixed(1)}%`,
        hint: b2 <= cash + 0.05 ? "現金足以支撐槓桿再平衡" : "槓桿高於防禦現金",
      },
      {
        id: "levVsCore",
        label: "Beta=2 ≤ Beta=1",
        passed: b2 <= b1 + 0.05,
        actual: `${b2.toFixed(1)}% vs ${b1.toFixed(1)}%`,
        hint: b2 <= b1 + 0.05 ? "原型指數為主體" : "槓桿部位高於原型指數",
      },
    ];

    const passedRules = rules.filter((r) => r.passed).length;
    const maxPresetDiff = Math.max(
      Math.abs(b1 - preset.beta1Pct),
      Math.abs(b2 - preset.beta2Pct),
      Math.abs(cash - preset.cashPct)
    );

    let status;
    let verdictLabel;
    if (passedRules === 4) {
      status = "pass";
      verdictLabel =
        maxPresetDiff <= 5
          ? `✓ 完美貼近 ${preset.name}`
          : "✓ 符合 James 老師 CLEC 鐵律";
    } else if (passedRules === 3) {
      status = "close";
      verdictLabel = "△ 接近 CLEC 策略（1 項待微調）";
    } else {
      status = "warn";
      verdictLabel = `⚠ 偏離 CLEC 鐵律（${4 - passedRules} 項未達標）`;
    }

    const deltas = {
      beta1Twd: Math.round((total * preset.beta1Pct) / 100 - (summary.beta1ValueTwd || 0)),
      beta2Twd: Math.round((total * preset.beta2Pct) / 100 - (summary.beta2ValueTwd || 0)),
      cashTwd: Math.round((total * preset.cashPct) / 100 - (summary.cashValueTwd || 0)),
    };

    return {
      preset: preset,
      status: status,
      verdictLabel: verdictLabel,
      passedRules: passedRules,
      totalRules: 4,
      maxPresetDiffPct: Math.round(maxPresetDiff * 10) / 10,
      rules: rules,
      deltas: deltas,
    };
  }

  function describeBetaProfile(beta) {
    if (!Number.isFinite(beta) || beta === 0) return { label: "純防禦 / 零曝險", level: "neutral" };
    if (beta < 0) return { label: "反向避險曝險", level: "inverse" };
    if (beta < 0.6) return { label: "保守防禦型", level: "low" };
    if (beta <= 1.15) return { label: "穩健市場型", level: "balanced" };
    if (beta <= 1.6) return { label: "適度槓桿型", level: "growth" };
    return { label: "高槓桿積極型", level: "high" };
  }

  function buildExportPayload(calculatedPortfolio, fireState) {
    const now = new Date();
    return {
      app: "dwz-beta-tw-portfolio",
      schemaVersion: SCHEMA_VERSION,
      exportedAt: now.toISOString(),
      currency: "TWD",
      summary: calculatedPortfolio.summary,
      assets: calculatedPortfolio.rows.map((r) => ({
        ticker: r.ticker,
        name: r.name,
        shares: r.shares,
        price: r.price,
        valueTwd: Math.round(r.valueTwd),
        weightPct: Math.round(r.weightPct * 100) / 100,
        beta: r.beta,
        customPrice: r.hasCustomPrice ? r.price : null,
        customBeta: r.hasCustomBeta ? r.beta : null,
      })),
      fireSettings: fireState || null,
    };
  }

  function exportToJSON(calculatedPortfolio, fireState) {
    return JSON.stringify(buildExportPayload(calculatedPortfolio, fireState), null, 2);
  }

  function escapeCsvCell(value) {
    const str = String(value == null ? "" : value);
    // Neutralize CSV formula injection (Excel / Google Sheets / Numbers)
    const safe = /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
    if (/[",\n\r]/.test(safe)) {
      return '"' + safe.replace(/"/g, '""') + '"';
    }
    return safe;
  }

  function exportToCSV(calculatedPortfolio) {
    const header = ["Ticker", "名稱", "股數", "現價", "台幣總額", "占比(%)", "Beta"];
    const lines = [header.map(escapeCsvCell).join(",")];
    for (const r of calculatedPortfolio.rows) {
      lines.push(
        [
          r.ticker,
          r.name,
          r.shares,
          r.price,
          Math.round(r.valueTwd),
          (Math.round(r.weightPct * 100) / 100).toFixed(2),
          r.beta,
        ]
          .map(escapeCsvCell)
          .join(",")
      );
    }
    // Add summary row
    lines.push(
      [
        "TOTAL",
        "總計",
        "",
        "",
        calculatedPortfolio.summary.totalValueTwd,
        "100.00",
        calculatedPortfolio.summary.totalBeta.toFixed(2),
      ]
        .map(escapeCsvCell)
        .join(",")
    );
    return "\uFEFF" + lines.join("\r\n");
  }

  function parseCsvLine(line) {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cur += ch;
        }
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") {
          out.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
    }
    out.push(cur.trim());
    return out;
  }

  /**
   * Strict, security-hardened parser for imported JSON or CSV text.
   * Returns { ok: boolean, assets: Array, fireSettings: Object|null, format: string, error?: string }
   */
  function parseImportedData(rawText) {
    if (typeof rawText !== "string") {
      return { ok: false, error: "匯入內容格式錯誤。" };
    }
    if (rawText.length > MAX_IMPORT_BYTES) {
      return { ok: false, error: "檔案過大（超過 1MB 安全上限）。" };
    }
    const text = rawText.replace(/^\uFEFF/, "").trim();
    if (!text) {
      return { ok: false, error: "匯入內容為空。" };
    }

    // Attempt JSON parse first if starts with { or [
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text, (key, value) => {
          if (key === "__proto__" || key === "constructor" || key === "prototype") {
            return undefined;
          }
          return value;
        });

        const rawAssets = Array.isArray(parsed)
          ? parsed
          : parsed && Array.isArray(parsed.assets)
          ? parsed.assets
          : null;

        if (!rawAssets) {
          return { ok: false, error: "JSON 缺少 assets 資產陣列。" };
        }
        if (rawAssets.length > MAX_ROWS) {
          return { ok: false, error: "資產筆數超過上限（最多 200 筆）。" };
        }

        const assets = [];
        for (const item of rawAssets) {
          if (!item || typeof item !== "object") continue;
          const ticker = normalizeTicker(item.ticker || item.code || item.symbol);
          if (!ticker || ticker === "TOTAL") continue;
          const shares = sanitizeNumber(
            item.shares != null ? item.shares : item.quantity != null ? item.quantity : item.amount,
            NaN
          );
          if (!Number.isFinite(shares)) continue;
          const rec = {
            ticker: ticker,
            shares: shares,
          };
          if (item.customPrice != null && Number.isFinite(Number(item.customPrice))) {
            rec.customPrice = Number(item.customPrice);
          }
          if (item.customBeta != null && Number.isFinite(Number(item.customBeta))) {
            rec.customBeta = sanitizeBeta(item.customBeta, getDefaultBeta(ticker));
          }
          assets.push(rec);
        }

        if (assets.length === 0) {
          return { ok: false, error: "未在 JSON 中找到有效的資產紀錄。" };
        }

        const fireSettings =
          parsed &&
          !Array.isArray(parsed) &&
          parsed.fireSettings &&
          typeof parsed.fireSettings === "object"
            ? parsed.fireSettings
            : null;

        return { ok: true, assets: assets, fireSettings: fireSettings, format: "json" };
      } catch (err) {
        return { ok: false, error: "JSON 語法解析失敗，請確認檔案未損毀。" };
      }
    }

    // Fallback: CSV parse
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      return { ok: false, error: "無法辨識為有效的 JSON 或 CSV 紀錄檔。" };
    }

    const headerCells = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
    const idxTicker = headerCells.findIndex((h) =>
      ["ticker", "代號", "股票代號", "code", "symbol"].includes(h)
    );
    const idxShares = headerCells.findIndex((h) =>
      ["股數", "shares", "quantity", "qty", "金額", "數量"].includes(h)
    );
    const idxBeta = headerCells.findIndex((h) => h === "beta");

    const tCol = idxTicker >= 0 ? idxTicker : 0;
    const sCol = idxShares >= 0 ? idxShares : 2;

    const assets = [];
    for (let i = 1; i < lines.length && assets.length < MAX_ROWS; i++) {
      const cells = parseCsvLine(lines[i]);
      const rawTicker = (cells[tCol] || "").replace(/^'/, "");
      const ticker = normalizeTicker(rawTicker);
      if (!ticker || ticker === "TOTAL") continue;
      const rawShares = String(cells[sCol] || "").replace(/[,$\s']/g, "");
      const shares = sanitizeNumber(rawShares, NaN);
      if (!Number.isFinite(shares)) continue;

      const rec = { ticker: ticker, shares: shares };
      if (idxBeta >= 0 && cells[idxBeta]) {
        const bVal = Number(String(cells[idxBeta]).replace(/^'/, ""));
        const defBeta = getDefaultBeta(ticker);
        if (Number.isFinite(bVal) && Math.abs(bVal - defBeta) > 0.001) {
          rec.customBeta = sanitizeBeta(bVal, defBeta);
        }
      }
      assets.push(rec);
    }

    if (assets.length === 0) {
      return { ok: false, error: "CSV 中未找到有效的 Ticker 與股數資料。" };
    }
    return { ok: true, assets: assets, fireSettings: null, format: "csv" };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    EXPLICIT_BETA_RULES: EXPLICIT_BETA_RULES,
    CLEC_PRESETS: CLEC_PRESETS,
    DEFAULT_SAMPLE_ASSETS: DEFAULT_SAMPLE_ASSETS,
    normalizeTicker: normalizeTicker,
    isCashTicker: isCashTicker,
    getDefaultBeta: getDefaultBeta,
    getBetaRuleTag: getBetaRuleTag,
    calculatePortfolio: calculatePortfolio,
    evaluateClecStrategy: evaluateClecStrategy,
    describeBetaProfile: describeBetaProfile,
    buildExportPayload: buildExportPayload,
    exportToJSON: exportToJSON,
    exportToCSV: exportToCSV,
    parseImportedData: parseImportedData,
  };
});
