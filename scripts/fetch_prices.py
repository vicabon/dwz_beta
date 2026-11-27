#!/usr/bin/env python3
"""
Multi-Source Taiwan Stock / ETF Price Fetcher & Cross-Verification Engine.

Fetches Taiwan equity/ETF prices from 5+ authoritative sources:
  1. TWSE MIS (台灣證券交易所即時行情 / 收盤價 — TSE & OTC)
  2. Yahoo Finance (query2.finance.yahoo.com v8 chart API)
  3. Google Finance (www.google.com/finance/quote/{ticker}:TPE)
  4. Cnyes 鉅亨網 (ws.api.cnyes.com)
  5. FinMind (api.finmindtrade.com)
  6. TWSE OpenAPI (STOCK_DAY_ALL) & TPEx OpenAPI (tpex_mainboard_quotes) for full catalog

Reconciliation Rules:
  - Detects Taiwan market status (Asia/Taipei, Mon-Fri 09:00-13:30 = intraday; otherwise closed).
  - Aligns closing sources by the latest available trading date so stale feeds never pollute verification.
  - Intraday: uses the most real-time authoritative quote (TWSE MIS -> Cnyes -> Yahoo -> Google) and flags intraday fluctuation.
  - Closed: requires >=3 agreeing sources (max spread <= 0.5%) for "verified" status; computes median consensus price & exact spread %.

Outputs:
  - data/tw_stock_prices.json  (rich multi-source verified dataset for core & popular tickers)
  - data/tw_stock_catalog.json (compact full TWSE + TPEx lookup catalog for ~2,400 Taiwan stocks & ETFs)
"""

from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

TZ_TAIPEI = dt.timezone(dt.timedelta(hours=8))
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
)

# Core user-specified ETFs + popular Taiwan ETFs & blue-chip stocks for full 5-source cross-verification
FEATURED_TICKERS: list[str] = [
    # User-specified core ETFs
    "0050",
    "006208",
    "00662",
    "00631L",
    "00685L",
    # Popular leveraged / market-cap / high-dividend / bond / US-index Taiwan ETFs
    "00675L",
    "00670L",
    "00663L",
    "00646",
    "00757",
    "0056",
    "00878",
    "00919",
    "00713",
    "00929",
    "00692",
    "00850",
    "00881",
    "00922",
    "00923",
    "00915",
    "00918",
    "00940",
    "00733",
    "00679B",
    "00687B",
    "00937B",
    "00632R",
    # Major Taiwan blue chips
    "2330",
    "2317",
    "2454",
    "2308",
    "2881",
    "2882",
    "2891",
    "2412",
]

# Explicit Beta rules from project spec
EXPLICIT_BETA_MAP: dict[str, float] = {
    "0050": 1.0,
    "006208": 1.0,
    "00662": 1.0,
    "00631L": 2.0,
    "00685L": 2.0,
    "CASH": 0.0,
}

# Spread threshold (%) for multi-source closing verification
SPREAD_TOLERANCE_PCT = 0.5


def infer_default_beta(ticker: str) -> float:
    t = ticker.upper().strip()
    if t in EXPLICIT_BETA_MAP:
        return EXPLICIT_BETA_MAP[t]
    if re.match(r"^00\d+L$", t):
        return 2.0
    if re.match(r"^00\d+R$", t):
        return -1.0
    if re.match(r"^00\d+B$", t):
        return 0.0
    return 1.0


def detect_market_status(now: dt.datetime | None = None) -> dict[str, Any]:
    now = now or dt.datetime.now(TZ_TAIPEI)
    weekday = now.weekday()  # 0=Mon, 6=Sun
    hhmm = now.hour * 100 + now.minute
    is_trading_day = weekday < 5
    is_intraday = is_trading_day and (900 <= hhmm < 1330)
    if is_intraday:
        status = "intraday"
        label = "盤中即時（報價波動中，以即時基準為主）"
    elif is_trading_day and hhmm < 900:
        status = "pre_market"
        label = "盤前（以前一交易日三方校對收盤價為基準）"
    else:
        status = "closed"
        label = "已收盤（三方以上收盤價校對驗證）"
    return {
        "status": status,
        "label": label,
        "checkedAt": now.isoformat(timespec="seconds"),
        "checkedAtDisplay": now.strftime("%Y-%m-%d %H:%M:%S (UTC+8)"),
    }


def http_get_text(url: str, timeout: float = 12.0, retries: int = 2) -> str:
    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "application/json,text/html,*/*",
                    "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(0.6 * (attempt + 1))
    raise RuntimeError(f"HTTP fetch failed for {url}: {last_err}")


def safe_float(val: Any) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val) if val > 0 else None
    s = str(val).strip().replace(",", "")
    if not s or s in ("-", "--", "N/A", "null"):
        return None
    try:
        v = float(s)
        return v if v > 0 else None
    except ValueError:
        return None


def roc_to_iso(roc_str: str) -> str | None:
    s = re.sub(r"\D", "", str(roc_str or ""))
    if len(s) == 7:
        year = int(s[:3]) + 1911
        return f"{year:04d}-{s[3:5]}-{s[5:7]}"
    if len(s) == 8:
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return None


def fetch_twse_tpex_catalog() -> dict[str, dict[str, Any]]:
    """Fetch complete listed (TWSE) and OTC (TPEx) official closing data."""
    catalog: dict[str, dict[str, Any]] = {}

    # 1. TWSE OpenAPI (Listed)
    try:
        raw = http_get_text(
            "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", timeout=15.0
        )
        rows = json.loads(raw)
        for row in rows:
            code = str(row.get("Code", "")).strip().upper()
            name = str(row.get("Name", "")).strip()
            close = safe_float(row.get("ClosingPrice"))
            trade_date = roc_to_iso(row.get("Date", ""))
            if code and name and close is not None:
                catalog[code] = {
                    "ticker": code,
                    "name": name,
                    "close": round(close, 2),
                    "market": "TSE",
                    "date": trade_date,
                }
        print(f"[Catalog] TWSE OpenAPI loaded {len(catalog)} listed tickers.")
    except Exception as exc:
        print(f"[Catalog][WARN] TWSE OpenAPI failed: {exc}", file=sys.stderr)

    # 2. TPEx OpenAPI (OTC)
    otc_count = 0
    try:
        raw = http_get_text(
            "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes", timeout=15.0
        )
        rows = json.loads(raw)
        for row in rows:
            code = str(row.get("SecuritiesCompanyCode", "")).strip().upper()
            name = str(row.get("CompanyName", "")).strip()
            close = safe_float(row.get("Close"))
            trade_date = roc_to_iso(row.get("Date", ""))
            if code and name and close is not None and code not in catalog:
                catalog[code] = {
                    "ticker": code,
                    "name": name,
                    "close": round(close, 2),
                    "market": "OTC",
                    "date": trade_date,
                }
                otc_count += 1
        print(f"[Catalog] TPEx OpenAPI loaded {otc_count} OTC tickers.")
    except Exception as exc:
        print(f"[Catalog][WARN] TPEx OpenAPI failed: {exc}", file=sys.stderr)

    return catalog


def fetch_twse_mis_batch(
    tickers: list[str], catalog: dict[str, dict[str, Any]]
) -> dict[str, dict[str, Any]]:
    """Source 1: TWSE MIS real-time / official post-close quotes (TSE & OTC)."""
    results: dict[str, dict[str, Any]] = {}
    batch_size = 25
    for i in range(0, len(tickers), batch_size):
        chunk = tickers[i : i + batch_size]
        ex_list = []
        for t in chunk:
            mkt = catalog.get(t, {}).get("market", "TSE")
            prefix = "otc" if mkt == "OTC" else "tse"
            ex_list.append(f"{prefix}_{t}.tw")
        url = (
            "https://mis.twse.com.tw/stock/api/getStockInfo.jsp?"
            f"ex_ch={'|'.join(ex_list)}&json=1&delay=0"
        )
        try:
            data = json.loads(http_get_text(url, timeout=12.0))
            for item in data.get("msgArray", []):
                code = str(item.get("c", "")).strip().upper()
                if not code:
                    continue
                # z = latest trade price; fallback to pz (trial match) or y (prev close)
                price = (
                    safe_float(item.get("z"))
                    or safe_float(item.get("pz"))
                    or safe_float(item.get("y"))
                )
                prev_close = safe_float(item.get("y"))
                d_raw = str(item.get("d", "")).strip()
                t_raw = str(item.get("t", "")).strip()
                trade_date = (
                    f"{d_raw[:4]}-{d_raw[4:6]}-{d_raw[6:8]}"
                    if len(d_raw) == 8
                    else None
                )
                if price is not None:
                    results[code] = {
                        "source": "TWSE MIS (台灣證券交易所)",
                        "price": round(price, 2),
                        "prevClose": round(prev_close, 2) if prev_close else None,
                        "name": str(item.get("n", "")).strip() or None,
                        "date": trade_date,
                        "time": t_raw or None,
                        "realtime": True,
                    }
        except Exception as exc:
            print(f"[TWSE MIS][WARN] batch failed: {exc}", file=sys.stderr)
    return results


def fetch_cnyes_batch(tickers: list[str]) -> dict[str, dict[str, Any]]:
    """Source 4: Cnyes 鉅亨網 quote API."""
    results: dict[str, dict[str, Any]] = {}
    batch_size = 25
    for i in range(0, len(tickers), batch_size):
        chunk = tickers[i : i + batch_size]
        syms = ",".join(f"TWS:{t}:STOCK" for t in chunk)
        url = f"https://ws.api.cnyes.com/ws/api/v1/quote/quotes/{syms}"
        try:
            data = json.loads(http_get_text(url, timeout=12.0))
            for item in data.get("data", []):
                code = str(item.get("200010", "")).strip().upper()
                price = safe_float(item.get("6"))
                prev_close = safe_float(item.get("21"))
                ts = item.get("200007")
                trade_date = None
                trade_time = None
                if isinstance(ts, (int, float)) and ts > 0:
                    d_obj = dt.datetime.fromtimestamp(ts, TZ_TAIPEI)
                    trade_date = d_obj.strftime("%Y-%m-%d")
                    trade_time = d_obj.strftime("%H:%M:%S")
                if code and price is not None:
                    results[code] = {
                        "source": "鉅亨網 Cnyes",
                        "price": round(price, 2),
                        "prevClose": round(prev_close, 2) if prev_close else None,
                        "name": str(item.get("200009", "")).strip() or None,
                        "date": trade_date,
                        "time": trade_time,
                        "realtime": True,
                    }
        except Exception as exc:
            print(f"[Cnyes][WARN] batch failed: {exc}", file=sys.stderr)
    return results


def fetch_yahoo_single(ticker: str, market: str) -> dict[str, Any] | None:
    """Source 2: Yahoo Finance v8 chart API."""
    suffixes = [".TWO", ".TW"] if market == "OTC" else [".TW", ".TWO"]
    for suffix in suffixes:
        url = f"https://query2.finance.yahoo.com/v8/finance/chart/{ticker}{suffix}?range=5d&interval=1d"
        try:
            data = json.loads(http_get_text(url, timeout=10.0, retries=1))
            res = data.get("chart", {}).get("result")
            if not res:
                continue
            meta = res[0].get("meta", {})
            price = safe_float(meta.get("regularMarketPrice"))
            prev_close = safe_float(meta.get("previousClose")) or safe_float(
                meta.get("chartPreviousClose")
            )
            ts = meta.get("regularMarketTime")
            trade_date = None
            trade_time = None
            if isinstance(ts, (int, float)) and ts > 0:
                d_obj = dt.datetime.fromtimestamp(ts, TZ_TAIPEI)
                trade_date = d_obj.strftime("%Y-%m-%d")
                trade_time = d_obj.strftime("%H:%M:%S")
            if price is not None:
                return {
                    "source": "Yahoo Finance",
                    "price": round(price, 2),
                    "prevClose": round(prev_close, 2) if prev_close else None,
                    "date": trade_date,
                    "time": trade_time,
                    "realtime": True,
                }
        except Exception:
            continue
    return None


def fetch_google_single(ticker: str, market: str) -> dict[str, Any] | None:
    """Source 3: Google Finance quote page parser."""
    exchanges = ["TWO", "TPE"] if market == "OTC" else ["TPE", "TWO"]
    for ex in exchanges:
        url = f"https://www.google.com/finance/quote/{ticker}:{ex}"
        try:
            html = http_get_text(url, timeout=12.0, retries=1)
            # Match embedded AF_initDataCallback quote tuple: ["0050","TPE"],"Name",5,"TWD",[92.4,...
            m = re.search(
                rf'"{re.escape(ticker)}","{ex}"\],"[^"]*",\d+,"TWD",\[([0-9.]+)',
                html,
            )
            price = safe_float(m.group(1)) if m else None
            if price is None:
                # Secondary pattern: NT$92.40 inside jsname="Pdsbrc"
                m2 = re.search(r'jsname="Pdsbrc"[^>]*><span>NT\$([0-9,.]+)</span>', html)
                price = safe_float(m2.group(1)) if m2 else None
            if price is not None:
                # Try extracting trade timestamp if present in tuple
                m_ts = re.search(
                    rf'"{re.escape(ticker)}","{ex}"\][^\n]{{0,320}}\[\[(\d{{10}})\]\]|"{re.escape(ticker)}","{ex}"\][^\n]{{0,240}},\[(\d{{10}})\],"Asia/Taipei"',
                    html,
                )
                trade_date = None
                trade_time = None
                if m_ts:
                    ts_val = int(m_ts.group(1) or m_ts.group(2))
                    d_obj = dt.datetime.fromtimestamp(ts_val, TZ_TAIPEI)
                    trade_date = d_obj.strftime("%Y-%m-%d")
                    trade_time = d_obj.strftime("%H:%M:%S")
                return {
                    "source": "Google Finance",
                    "price": round(price, 2),
                    "date": trade_date,
                    "time": trade_time,
                    "realtime": True,
                }
        except Exception:
            continue
    return None


def fetch_finmind_single(ticker: str) -> dict[str, Any] | None:
    """Source 5: FinMind TaiwanStockPrice API."""
    start = (dt.datetime.now(TZ_TAIPEI) - dt.timedelta(days=10)).strftime("%Y-%m-%d")
    url = (
        "https://api.finmindtrade.com/api/v4/data?"
        f"dataset=TaiwanStockPrice&data_id={urllib.parse.quote(ticker)}&start_date={start}"
    )
    try:
        data = json.loads(http_get_text(url, timeout=10.0, retries=1))
        rows = data.get("data", [])
        if rows:
            latest = rows[-1]
            price = safe_float(latest.get("close"))
            if price is not None:
                return {
                    "source": "FinMind",
                    "price": round(price, 2),
                    "date": str(latest.get("date", "")) or None,
                    "time": "13:30:00",
                    "realtime": False,
                }
    except Exception:
        pass
    return None


def reconcile_ticker(
    ticker: str,
    sources: dict[str, dict[str, Any]],
    market_info: dict[str, Any],
    catalog_entry: dict[str, Any] | None,
) -> dict[str, Any]:
    """
    Cross-verify prices across >=3 sources with date alignment and intraday handling.
    """
    valid_sources = {k: v for k, v in sources.items() if v and safe_float(v.get("price"))}

    # Determine latest trading date among all sources that report a date
    dates = [v["date"] for v in valid_sources.values() if v.get("date")]
    latest_date = max(dates) if dates else None

    # Partition sources into latest-date aligned vs stale
    aligned: dict[str, dict[str, Any]] = {}
    stale: dict[str, dict[str, Any]] = {}
    for k, v in valid_sources.items():
        if latest_date is None or v.get("date") in (None, latest_date):
            aligned[k] = v
        else:
            stale[k] = v

    if not aligned and stale:
        aligned = stale
        stale = {}

    aligned_prices = [v["price"] for v in aligned.values()]
    is_intraday = market_info["status"] == "intraday"

    # Choose authoritative price
    selected_price: float | None = None
    selected_source: str = ""
    if is_intraday:
        # Intraday priority: most real-time authoritative source
        for key in ("twse_mis", "cnyes", "yahoo", "google", "finmind", "twse_openapi"):
            if key in aligned:
                selected_price = aligned[key]["price"]
                selected_source = aligned[key]["source"]
                break
    else:
        # Closed market: median of aligned multi-source closing quotes
        if aligned_prices:
            selected_price = round(statistics.median(aligned_prices), 2)
            # If TWSE MIS exists and agrees closely with median, anchor display label
            if "twse_mis" in aligned and abs(aligned["twse_mis"]["price"] - selected_price) <= 0.01:
                selected_price = aligned["twse_mis"]["price"]
                selected_source = "多方收盤校對中位數 (TWSE基準)"
            else:
                selected_source = "多方收盤校對中位數"

    # Compute spread across aligned sources
    spread_pct = 0.0
    if len(aligned_prices) >= 2 and selected_price and selected_price > 0:
        spread_pct = round(
            ((max(aligned_prices) - min(aligned_prices)) / selected_price) * 100.0, 4
        )

    aligned_count = len(aligned)
    if is_intraday:
        verification_status = "intraday"
        verification_label = f"盤中即時 · {aligned_count}方報價參考"
    elif aligned_count >= 3 and spread_pct <= SPREAD_TOLERANCE_PCT:
        verification_status = "verified"
        verification_label = f"✓ {aligned_count}方收盤校對一致"
    elif aligned_count >= 3:
        verification_status = "divergent"
        verification_label = f"⚠ {aligned_count}方價差 {spread_pct:.2f}%"
    elif aligned_count >= 1:
        verification_status = "partial"
        verification_label = f"部分來源 ({aligned_count}方)"
    else:
        verification_status = "unavailable"
        verification_label = "無法取得報價"

    # Resolve best Traditional Chinese name
    name = (
        (catalog_entry or {}).get("name")
        or (valid_sources.get("twse_mis") or {}).get("name")
        or (valid_sources.get("cnyes") or {}).get("name")
        or ticker
    )
    market = (catalog_entry or {}).get("market", "TSE")
    prev_close = (
        (valid_sources.get("twse_mis") or {}).get("prevClose")
        or (valid_sources.get("cnyes") or {}).get("prevClose")
        or (valid_sources.get("yahoo") or {}).get("prevClose")
    )
    change_pct = None
    if selected_price and prev_close and prev_close > 0:
        change_pct = round(((selected_price - prev_close) / prev_close) * 100.0, 2)

    return {
        "ticker": ticker,
        "name": name,
        "market": market,
        "price": selected_price,
        "prevClose": prev_close,
        "changePct": change_pct,
        "beta": infer_default_beta(ticker),
        "tradeDate": latest_date,
        "selectedSource": selected_source,
        "verification": {
            "status": verification_status,
            "label": verification_label,
            "alignedSourceCount": aligned_count,
            "totalSourceCount": len(valid_sources),
            "spreadPct": spread_pct,
            "tolerancePct": SPREAD_TOLERANCE_PCT,
        },
        "sources": {
            k: {
                "name": v["source"],
                "price": v["price"],
                "date": v.get("date"),
                "time": v.get("time"),
                "aligned": k in aligned,
            }
            for k, v in valid_sources.items()
        },
    }


def build_datasets(tickers: list[str] | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    t0 = time.time()
    target_tickers = [t.upper().strip() for t in (tickers or FEATURED_TICKERS)]
    market_info = detect_market_status()

    print(f"[Start] Taiwan Market Status: {market_info['status']} ({market_info['checkedAtDisplay']})")

    # Step 1: Official full catalog (TWSE OpenAPI + TPEx OpenAPI)
    catalog = fetch_twse_tpex_catalog()

    # Step 2: Batch sources (TWSE MIS + Cnyes)
    mis_map = fetch_twse_mis_batch(target_tickers, catalog)
    cnyes_map = fetch_cnyes_batch(target_tickers)
    print(f"[Batch] TWSE MIS: {len(mis_map)}/{len(target_tickers)}, Cnyes: {len(cnyes_map)}/{len(target_tickers)}")

    # Step 3: Per-ticker sources concurrently (Yahoo Finance, Google Finance, FinMind)
    yahoo_map: dict[str, dict[str, Any]] = {}
    google_map: dict[str, dict[str, Any]] = {}
    finmind_map: dict[str, dict[str, Any]] = {}

    def _fetch_per_ticker(t: str) -> tuple[str, Any, Any, Any]:
        mkt = catalog.get(t, {}).get("market", "TSE")
        y = fetch_yahoo_single(t, mkt)
        g = fetch_google_single(t, mkt)
        # FinMind has generous rate limits; query core ETFs + top tickers
        fm = fetch_finmind_single(t)
        return t, y, g, fm

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(_fetch_per_ticker, t) for t in target_tickers]
        for fut in concurrent.futures.as_completed(futures):
            t, y, g, fm = fut.result()
            if y:
                yahoo_map[t] = y
            if g:
                google_map[t] = g
            if fm:
                finmind_map[t] = fm

    print(
        f"[Single] Yahoo: {len(yahoo_map)}/{len(target_tickers)}, "
        f"Google: {len(google_map)}/{len(target_tickers)}, "
        f"FinMind: {len(finmind_map)}/{len(target_tickers)}"
    )

    # Step 4: Reconcile each featured ticker across all available sources
    verified_quotes: dict[str, dict[str, Any]] = {}
    verified_count = 0
    for t in target_tickers:
        cat_entry = catalog.get(t)
        sources: dict[str, dict[str, Any]] = {}
        if t in mis_map:
            sources["twse_mis"] = mis_map[t]
        if t in yahoo_map:
            sources["yahoo"] = yahoo_map[t]
        if t in google_map:
            sources["google"] = google_map[t]
        if t in cnyes_map:
            sources["cnyes"] = cnyes_map[t]
        if t in finmind_map:
            sources["finmind"] = finmind_map[t]
        if cat_entry:
            sources["twse_openapi"] = {
                "source": "TWSE/TPEx 官方盤後OpenAPI",
                "price": cat_entry["close"],
                "date": cat_entry.get("date"),
                "time": "13:30:00",
                "realtime": False,
            }

        rec = reconcile_ticker(t, sources, market_info, cat_entry)
        verified_quotes[t] = rec
        if rec["verification"]["alignedSourceCount"] >= 3:
            verified_count += 1

        # Update catalog price with latest reconciled price so catalog is always fresh for featured tickers
        if rec["price"] is not None:
            catalog[t] = {
                "ticker": t,
                "name": rec["name"],
                "close": rec["price"],
                "market": rec["market"],
                "date": rec["tradeDate"],
            }

    elapsed = round(time.time() - t0, 2)
    prices_payload = {
        "schemaVersion": "1.0.0",
        "generatedAt": market_info["checkedAt"],
        "generatedAtDisplay": market_info["checkedAtDisplay"],
        "marketStatus": market_info["status"],
        "marketStatusLabel": market_info["label"],
        "elapsedSeconds": elapsed,
        "sourceList": [
            "TWSE MIS (台灣證券交易所)",
            "Yahoo Finance",
            "Google Finance",
            "鉅亨網 Cnyes",
            "FinMind",
            "TWSE/TPEx 官方盤後OpenAPI",
        ],
        "betaRules": EXPLICIT_BETA_MAP,
        "summary": {
            "featuredCount": len(target_tickers),
            "multiSourceVerifiedCount": verified_count,
            "catalogCount": len(catalog),
        },
        "quotes": verified_quotes,
    }

    # Compact catalog array format: {ticker: [name, price, market, date]}
    compact_catalog = {
        "schemaVersion": "1.0.0",
        "generatedAt": market_info["checkedAt"],
        "count": len(catalog),
        "fields": ["name", "price", "market", "date"],
        "items": {
            code: [entry["name"], entry["close"], entry["market"], entry.get("date")]
            for code, entry in sorted(catalog.items())
        },
    }

    return prices_payload, compact_catalog


def round_history_price(val: float) -> float:
    return round(val, 3) if val < 10.0 else round(val, 2)


def heal_unadjusted_splits(
    points: list[tuple[str, float]], splits: dict[str, Any]
) -> tuple[list[tuple[str, float]], list[dict[str, Any]]]:
    """
    Detect and retroactively fix unadjusted split cliffs in Yahoo Finance history
    (e.g., Taiwan ETF 5:1 / 7:1 splits or 1:7 reverse splits where pre-split bars
    were not divided/multiplied by Yahoo).
    """
    if len(points) < 2:
        return points, []

    pts = [[d, float(p)] for d, p in points]
    healed_events: list[dict[str, Any]] = []

    # Parse known Yahoo split events sorted newest -> oldest
    split_list = []
    for sp in (splits or {}).values():
        num = safe_float(sp.get("numerator"))
        den = safe_float(sp.get("denominator"))
        ts = sp.get("date")
        if num and den and ts:
            sp_date = dt.datetime.fromtimestamp(int(ts), TZ_TAIPEI).strftime("%Y-%m-%d")
            split_list.append((sp_date, num / den, sp.get("splitRatio", f"{num}:{den}")))
    split_list.sort(key=lambda x: x[0], reverse=True)

    # Pass 1: match explicit major split/reverse-split metadata against actual anomalous cliffs
    for sp_date, factor, ratio_label in split_list:
        # Ignore small stock dividends (e.g., 5-10%) that Yahoo already back-adjusted cleanly
        if 0.67 < factor < 1.5:
            continue
        expected_jump = 1.0 / factor
        for i in range(1, len(pts)):
            d_prev, p_prev = pts[i - 1]
            d_cur, p_cur = pts[i]
            if p_prev <= 0 or p_cur <= 0:
                continue
            # Check date proximity to reported split date (within 25 calendar days)
            try:
                day_diff = abs(
                    (dt.date.fromisoformat(d_cur) - dt.date.fromisoformat(sp_date)).days
                )
            except ValueError:
                continue
            if day_diff > 25:
                continue
            actual_jump = p_cur / p_prev
            # Must be a genuine unadjusted cliff (impossible under Taiwan daily limits)
            if 0.68 <= actual_jump <= 1.48:
                continue
            if abs(actual_jump - expected_jump) / expected_jump <= 0.22:
                # Yahoo forgot to adjust bars 0..i-1! Divide all pre-cliff bars by factor.
                for j in range(i):
                    pts[j][1] = pts[j][1] / factor
                healed_events.append(
                    {
                        "splitDate": sp_date,
                        "cliffDate": d_cur,
                        "ratio": ratio_label,
                        "factor": round(factor, 4),
                    }
                )
                break

    return [(d, round_history_price(p)) for d, p in pts], healed_events


def fetch_yahoo_history_10y(
    ticker: str, market: str, latest_verified_price: float | None = None, latest_trade_date: str | None = None
) -> dict[str, Any] | None:
    """Fetch 10+ year split-adjusted daily close history from Yahoo Finance."""
    suffixes = [".TWO", ".TW"] if market == "OTC" else [".TW", ".TWO"]
    for suffix in suffixes:
        # Fetch 11y so 10Y range always has an exact start anchor on/before today-10y
        url = (
            f"https://query2.finance.yahoo.com/v8/finance/chart/{ticker}{suffix}"
            "?range=11y&interval=1d&events=splits"
        )
        try:
            data = json.loads(http_get_text(url, timeout=15.0, retries=1))
            res_list = data.get("chart", {}).get("result")
            if not res_list:
                continue
            res = res_list[0]
            timestamps = res.get("timestamp") or []
            closes = (res.get("indicators", {}).get("quote") or [{}])[0].get("close") or []
            splits = res.get("events", {}).get("splits") or {}

            # Deduplicate by date (keep latest timestamp per Taipei calendar date)
            by_date: dict[str, float] = {}
            for ts, c in zip(timestamps, closes):
                val = safe_float(c)
                if val is not None:
                    d_str = dt.datetime.fromtimestamp(int(ts), TZ_TAIPEI).strftime("%Y-%m-%d")
                    by_date[d_str] = val

            if not by_date:
                continue

            ordered = sorted(by_date.items(), key=lambda x: x[0])
            healed_pts, healed_events = heal_unadjusted_splits(ordered, splits)

            # Anchor latest trading date with our >=3-source verified price for 0-gap continuity
            if latest_verified_price and latest_trade_date:
                if healed_pts and healed_pts[-1][0] == latest_trade_date:
                    healed_pts[-1] = (latest_trade_date, round_history_price(latest_verified_price))
                elif not healed_pts or latest_trade_date > healed_pts[-1][0]:
                    healed_pts.append((latest_trade_date, round_history_price(latest_verified_price)))

            return {
                "ticker": ticker,
                "points": healed_pts,
                "healedSplits": healed_events,
            }
        except Exception:
            continue
    return None


def build_history_dataset(
    verified_quotes: dict[str, dict[str, Any]], market_info: dict[str, Any]
) -> dict[str, Any]:
    """Build compact aligned 10Y daily close matrix for all featured tickers."""
    raw_series: dict[str, dict[str, float]] = {}
    healed_log: dict[str, list[dict[str, Any]]] = {}
    all_dates: set[str] = set()

    def _job(item: tuple[str, dict[str, Any]]) -> tuple[str, dict[str, Any] | None]:
        t, q = item
        return t, fetch_yahoo_history_10y(t, q.get("market", "TSE"), q.get("price"), q.get("tradeDate"))

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(_job, item) for item in verified_quotes.items()]
        for fut in concurrent.futures.as_completed(futures):
            t, res = fut.result()
            if res and res["points"]:
                d_map = dict(res["points"])
                raw_series[t] = d_map
                all_dates.update(d_map.keys())
                if res["healedSplits"]:
                    healed_log[t] = res["healedSplits"]

    sorted_dates = sorted(all_dates)
    series_out: dict[str, dict[str, Any]] = {}
    for t in sorted(raw_series.keys()):
        d_map = raw_series[t]
        first_date = min(d_map.keys())
        start_idx = sorted_dates.index(first_date)
        # Forward-fill occasional single-day trading suspensions after listing date
        vals: list[float | None] = []
        last_val: float | None = None
        for d in sorted_dates[start_idx:]:
            if d in d_map:
                last_val = d_map[d]
            vals.append(last_val)
        series_out[t] = {
            "startIdx": start_idx,
            "firstDate": first_date,
            "prices": vals,
        }

    print(
        f"[History] Built 10Y+ aligned daily history: {len(series_out)} tickers, "
        f"{len(sorted_dates)} trading dates ({sorted_dates[0] if sorted_dates else '-'} ~ "
        f"{sorted_dates[-1] if sorted_dates else '-'}), healed splits={list(healed_log.keys())}"
    )

    return {
        "schemaVersion": "1.0.0",
        "generatedAt": market_info["checkedAt"],
        "dates": sorted_dates,
        "healedSplits": healed_log,
        "series": series_out,
    }


def main() -> int:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    prices_payload, compact_catalog = build_datasets()
    market_info = detect_market_status()
    history_payload = build_history_dataset(prices_payload["quotes"], market_info)

    prices_path = DATA_DIR / "tw_stock_prices.json"
    catalog_path = DATA_DIR / "tw_stock_catalog.json"
    history_path = DATA_DIR / "tw_stock_history.json"

    with prices_path.open("w", encoding="utf-8") as f:
        json.dump(prices_payload, f, ensure_ascii=False, indent=2)
    with catalog_path.open("w", encoding="utf-8") as f:
        json.dump(compact_catalog, f, ensure_ascii=False, separators=(",", ":"))
    with history_path.open("w", encoding="utf-8") as f:
        json.dump(history_payload, f, ensure_ascii=False, separators=(",", ":"))

    print(f"[Done] Wrote {prices_path} ({prices_path.stat().st_size:,} bytes)")
    print(f"[Done] Wrote {catalog_path} ({catalog_path.stat().st_size:,} bytes)")
    print(f"[Done] Wrote {history_path} ({history_path.stat().st_size:,} bytes)")

    # Print core ETF verification table
    print("\n=== 核心 ETF 三方以上收盤價校對結果 ===")
    for t in ("0050", "006208", "00662", "00631L", "00685L"):
        q = prices_payload["quotes"][t]
        v = q["verification"]
        h = history_payload["series"].get(t, {})
        print(
            f"  {t:6s} {q['name']:10s} | 價格={q['price']:>7.2f} | Beta={q['beta']:.0f} | "
            f"{v['label']} (價差 {v['spreadPct']:.3f}%, 歷史起始 {h.get('firstDate', '-')})"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
