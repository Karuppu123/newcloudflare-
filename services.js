import {
  NL, CR, HEADERS, MIN_LISTING_TO_PEAK_PCT, MIN_FALL_PCT, MAX_FALL_PCT,
  MIN_RECOVERY_PCT, MAX_RECOVERY_PCT, MIN_TODAY_GAIN_PCT, MAX_TODAY_GAIN_PCT,
  MIN_RELATIVE_VOLUME, MIN_INTRADAY_RSI, MAX_INTRADAY_RSI, MAX_VWAP_STRETCH_PCT,
  MIN_RISK_REWARD_RATIO, DEAL_PROMOTER_KEYWORDS, GOOD_NEWS_KEYWORDS,
  BAD_NEWS_KEYWORDS, NON_INDIAN_EXCHANGE_KEYWORDS, INDIAN_CONTEXT_KEYWORDS,
  INDIAN_NEWS_DOMAINS, FALLBACK_ENTRIES
} from "./config.js";
import {
  formatDateDmy, formatIstFull, calcWilderRsi,
  escapeRegExpSafe, hasWordMatch, cleanCompanyName, extractXmlTag
} from "./utils.js";

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    clearTimeout(id);
    return res;
  } catch (e) {
    clearTimeout(id);
    throw e;
  }
}

export async function getNseEntries() {
  const cache = caches.default;
  const cacheKey = new Request("https://nse-entries-cache.internal");
  const cachedRes = await cache.match(cacheKey);
  if (cachedRes) {
    const cachedJson = await cachedRes.json();
    if (Array.isArray(cachedJson) && cachedJson.length > 50) {
      return cachedJson;
    }
  }

  const ghHost = ["raw", "githubusercontent", "com"].join(".");
  const nseArchHost = ["nsearchives", "nseindia", "com"].join(".");
  const sources = [
    `https://${nseArchHost}/content/equities/EQUITY_L.csv`,
    `https://${ghHost}/navikaran2/Schedule_data/main/EQUITY_L.csv`,
    `https://${ghHost}/feroze/YFinance-stock-history/master/EQUITY_L.csv`,
    `https://${ghHost}/pkjmesra/PKScreener/main/results/Data/EQUITY_L.csv`
  ];

  for (const csvUrl of sources) {
    try {
      const res = await fetchWithTimeout(
        csvUrl,
        {
          headers: {
            "User-Agent": HEADERS["User-Agent"],
            "Accept": "text/csv,text/plain,*/*"
          }
        },
        4500
      );
      if (!res || !res.ok) continue;
      const text = await res.text();
      const lines = text.split(CR).join("").split(NL);
      const map = new Map();

      for (let i = 1; i < lines.length; i++) {
        const cols = lines.at(i).split(",");
        const sym = (cols.at(0) || "").trim().toUpperCase();
        const rawName = (cols.at(1) || "").trim();
        const ser = (cols.at(2) || "").trim().toUpperCase();
        if (sym && (!ser || ser === "EQ") && !map.has(sym)) {
          map.set(sym, { symbol: sym, name: cleanCompanyName(rawName) });
        }
      }

      if (map.size > 50) {
        const sortedList = [...map.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
        await cache.put(
          cacheKey,
          new Response(JSON.stringify(sortedList), {
            headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" }
          })
        );
        return sortedList;
      }
    } catch (e) {}
  }

  return [...FALLBACK_ENTRIES].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export async function fetchYahooChartSingle(sym, range = "max", interval = "1d") {
  const ticker = sym.startsWith("^") ? sym : `${sym}.NS`;
  const yHost = ["query1", "finance", "yahoo", "com"].join(".");
  try {
    const url = `https://${yHost}/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}&includePrePost=true`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": HEADERS["User-Agent"],
          "Accept": "application/json,*/*",
          "Accept-Language": "en-US,en;q=0.9"
        }
      },
      4500
    );
    if (!res.ok) return null;
    const json = await res.json();
    const resultList = json?.chart?.result;
    const result = Array.isArray(resultList) ? resultList.at(0) : null;
    if (result && Array.isArray(result.timestamp) && result.timestamp.length > 0) {
      return result;
    }
  } catch (e) {}
  return null;
}

export function extractLatest24x7Price(chartResult, fallbackClose = 0) {
  if (!chartResult) {
    return {
      price: fallbackClose,
      prevClose: fallbackClose,
      dayHigh: fallbackClose,
      dayLow: fallbackClose
    };
  }

  const meta = chartResult.meta || {};
  const ts = chartResult.timestamp || [];
  const quoteList = chartResult.indicators?.quote;
  const quote = Array.isArray(quoteList) ? quoteList.at(0) || {} : {};
  const closes = quote.close || [];
  const highs = quote.high || [];
  const lows = quote.low || [];

  let lastCandlePrice = 0;
  let lastCandleTs = 0;
  for (let i = closes.length - 1; i >= 0; i--) {
    if (typeof closes.at(i) === "number" && closes.at(i) > 0) {
      lastCandlePrice = closes.at(i);
      lastCandleTs = ts.at(i) || 0;
      break;
    }
  }

  const metaPrice = Number(meta.regularMarketPrice || 0);
  const metaTs = Number(meta.regularMarketTime || 0);

  let livePrice = metaPrice > 0 ? metaPrice : lastCandlePrice;
  if (lastCandlePrice > 0 && lastCandleTs >= metaTs) {
    livePrice = lastCandlePrice;
  }
  if (livePrice <= 0) livePrice = fallbackClose;

  const prevClose = Number(
    (meta.chartPreviousClose || meta.previousClose || fallbackClose || livePrice).toFixed(2)
  );

  const validHighs = highs.filter(v => typeof v === "number" && v > 0);
  const validLows = lows.filter(v => typeof v === "number" && v > 0);
  const dayHigh = Math.max(
    validHighs.length ? Math.max(...validHighs) : livePrice,
    Number(meta.regularMarketDayHigh || 0),
    livePrice
  );
  const rawLow = validLows.length ? Math.min(...validLows) : Number(meta.regularMarketDayLow || livePrice);
  const dayLow = rawLow > 0 ? Math.min(rawLow, livePrice) : livePrice;

  return {
    price: Number(livePrice.toFixed(2)),
    prevClose,
    dayHigh: Number(dayHigh.toFixed(2)),
    dayLow: Number(dayLow.toFixed(2))
  };
}

export async function fetchSharedNiftyBanner() {
  try {
    const niftyChart = await fetchYahooChartSingle("^NSEI", "2d", "1m");
    if (niftyChart?.meta) {
      const nLive = extractLatest24x7Price(niftyChart, 0);
      const np = nLive.price;
      const npc = nLive.prevClose;
      const npct = npc > 0 ? (((np - npc) / npc) * 100).toFixed(2) : "0.00";
      const nIcon = Number(npct) >= 0 ? "🟢" : "🔴";
      return {
        banner: `${nIcon} Nifty 50: ${np.toLocaleString("en-IN", { maximumFractionDigits: 1 })} (${Number(npct) >= 0 ? "+" : ""}${npct}%)`,
        niftyPct: Number(npct)
      };
    }
  } catch (e) {}
  return { banner: "🟡 Nifty 50: Neutral", niftyPct: 0 };
}

export async function fetchBatchGainMap(symbols, maxChecks = 25) {
  const gainMap = new Map();
  if (!Array.isArray(symbols) || symbols.length === 0 || maxChecks <= 0) {
    return { gainMap, subrequestsUsed: 0 };
  }

  let subrequestsUsed = 0;
  const yHost = ["query1", "finance", "yahoo", "com"].join(".");
  const targets = symbols.slice(0, Math.min(maxChecks, symbols.length));

  await Promise.all(
    targets.map(async sym => {
      const url = `https://${yHost}/v8/finance/chart/${encodeURIComponent(sym + ".NS")}?interval=1d&range=2d`;
      try {
        subrequestsUsed++;
        const res = await fetchWithTimeout(
          url,
          {
            headers: {
              "User-Agent": HEADERS["User-Agent"],
              "Accept": "application/json,*/*",
              "Accept-Language": "en-US,en;q=0.9"
            }
          },
          4000
        );
        if (!res.ok) return;
        const json = await res.json();
        const meta = json?.chart?.result?.[0]?.meta;
        const price = Number(meta?.regularMarketPrice || 0);
        const prevClose = Number(meta?.chartPreviousClose || meta?.previousClose || 0);
        if (price > 0 && prevClose > 0) {
          const pctToday = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
          gainMap.set(sym, { price, prevClose, pctToday });
        }
      } catch (e) {}
    })
  );

  return { gainMap, subrequestsUsed };
}


// Cookie-free batch fetcher: gets 250 stocks/min using 10 parallel /v8/finance/spark calls (25 symbols each)
export async function fetchBatchQuotes300(symbols) {
  const quoteMap = new Map();
  if (!Array.isArray(symbols) || symbols.length === 0) {
    return { quoteMap, subrequestsUsed: 0, mode: "EMPTY" };
  }

  const yHost = ["query1", "finance", "yahoo", "com"].join(".");
  const targets = symbols.slice(0, 250); // 10 chunks x 25 symbols = 250 stocks in 10 subrequests
  const chunkSize = 25;
  const chunks = [];
  for (let i = 0; i < targets.length; i += chunkSize) {
    chunks.push(targets.slice(i, i + chunkSize));
  }

  let subrequestsUsed = 0;

  await Promise.all(
    chunks.map(async chunk => {
      const nsList = chunk.map(s => `${s}.NS`).join(",");
      const url = `https://${yHost}/v8/finance/spark?symbols=${encodeURIComponent(nsList)}&range=2d&interval=1d`;
      try {
        subrequestsUsed++;
        const res = await fetchWithTimeout(
          url,
          {
            headers: {
              "User-Agent": HEADERS["User-Agent"],
              "Accept": "application/json,*/*"
            }
          },
          4500
        );
        if (!res.ok) return;
        const json = await res.json();

        for (const sym of chunk) {
          const item = json?.[`${sym}.NS`] || json?.spark?.result?.find(r => r.symbol === `${sym}.NS`)?.response?.[0];
          if (!item) continue;

          const closes = (item.close || item.indicators?.quote?.[0]?.close || []).filter(v => typeof v === "number" && v > 0);
          const metaPrev = Number(item.chartPreviousClose || item.previousClose || item.meta?.chartPreviousClose || 0);
          const price = closes.length ? closes[closes.length - 1] : 0;
          const prevClose = closes.length >= 2 ? closes[closes.length - 2] : metaPrev;

          if (price > 0 && prevClose > 0) {
            const pctToday = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
            quoteMap.set(sym, { price, prevClose, pctToday });
          }
        }
      } catch (e) {}
    })
  );

  if (quoteMap.size > 0) {
    return { quoteMap, subrequestsUsed, mode: "SPARK_BATCH_250" };
  }

  // Fallback if spark is temporarily unreachable
  const fallback = await fetchBatchGainMap(symbols, 25);
  return {
    quoteMap: fallback.gainMap,
    subrequestsUsed: subrequestsUsed + fallback.subrequestsUsed,
    mode: "FALLBACK_25"
  };
}

export function isStrictlyIndianNseNews(upperHeadline, upperChannel, sym, companyName) {
  if (NON_INDIAN_EXCHANGE_KEYWORDS.some(badEx => upperHeadline.includes(badEx))) {
      return false;
  }

  const escapedSym = escapeRegExpSafe(sym);
  if (new RegExp(`(?:^|[^A-Z0-9])${escapedSym}-[0-9]+(?:$|[^A-Z0-9])`).test(upperHeadline)) {
    return false;
  }

  let entityMatched = hasWordMatch(upperHeadline, sym);
  if (!entityMatched && companyName && companyName.length >= 4) {
    const words = companyName.split(" ").filter(w => w.length >= 3);
    const shortName2 = words.slice(0, 2).join(" ");
    if (words.length >= 2 && shortName2.length >= 5) {
      entityMatched = hasWordMatch(upperHeadline, shortName2);
    } else if (words.length === 1 && words[0].length >= 6) {
      entityMatched = hasWordMatch(upperHeadline, words[0]);
    }
  }
  if (!entityMatched) return false;

  const isIndianChannel = INDIAN_NEWS_DOMAINS.some(src => upperChannel.includes(src));
  const hasIndianContext =
    upperHeadline.includes("₹") ||
    INDIAN_CONTEXT_KEYWORDS.some(kw => hasWordMatch(upperHeadline, kw));

  return isIndianChannel || hasIndianContext;
}

export async function checkGate1GlobalNews(sym, companyName = "") {
  const bHost = ["www", "bing", "com"].join(".");
  const cutoffMs = Date.now() - 48 * 3600 * 1000;
  const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
  const todayStr = nowIst.toISOString().slice(0, 10);

  const matched = [];
  const seen = new Set();
  const channels = new Set();
  const dealMatches = [];
  let badNewsHits = 0;

  const bQuery = `${sym} NSE share news`;
  const bUrl = `https://${bHost}/news/search?q=${encodeURIComponent(bQuery)}&format=rss&mkt=en-IN`;

  let xml = "";
  try {
    const bRes = await fetchWithTimeout(
      bUrl,
      {
        headers: {
          "User-Agent": HEADERS["User-Agent"],
          "Accept": "application/rss+xml, application/xml, text/xml, */*"
        }
      },
      4500
    );
    if (bRes.ok) xml = await bRes.text();
  } catch (e) {}

  if (xml) {
    const openItemTag = "<" + "item" + ">";
    const closeItemTag = "</" + "item" + ">";
    const parts = xml.split(openItemTag);

    for (let i = 1; i < parts.length; i++) {
      if (matched.length >= 6) break;
      const itemStr = parts.at(i);
      const endIdx = itemStr.indexOf(closeItemTag);
      const block = endIdx !== -1 ? itemStr.slice(0, endIdx) : itemStr;
      const titleRaw = decodeXmlEntities(extractXmlTag(block, "title"));
      const linkRaw = extractXmlTag(block, "link");
      const pubRaw = extractXmlTag(block, "pubDate");
      if (!titleRaw || !pubRaw) continue;

      const pubDate = new Date(pubRaw);
      if (Number.isNaN(pubDate.getTime()) || pubDate.getTime() < cutoffMs) continue;

      let cleanLink = linkRaw.replace(/&amp;/g, "&");
      let headline = titleRaw;
      let channel = decodeXmlEntities(
        extractXmlTag(block, "source") || extractXmlTag(block, "news:source") || "Indian Market News"
      );

      if (titleRaw.includes(" - ")) {
        const idx = titleRaw.lastIndexOf(" - ");
        headline = titleRaw.slice(0, idx).trim();
        channel = titleRaw.slice(idx + 3).trim();
      }

      const upper = headline.toUpperCase();
      if (!isStrictlyIndianNseNews(upper, channel.toUpperCase(), sym, companyName)) continue;

      if (BAD_NEWS_KEYWORDS.some(b => hasWordMatch(upper, b))) {
        badNewsHits++;
        continue;
      }
      if (!GOOD_NEWS_KEYWORDS.some(g => hasWordMatch(upper, g))) continue;

      const isDealOrPromoter = DEAL_PROMOTER_KEYWORDS.some(d => hasWordMatch(upper, d));
      if (isDealOrPromoter) dealMatches.push(headline);

      const key = `${channel.toUpperCase()}_${upper.slice(0, 50)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      channels.add(channel);

      const pubIstDay = new Date(pubDate.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

      matched.push({
        dayTag: pubIstDay === todayStr ? "TODAY" : "YESTERDAY",
        channel,
        headline,
        link: cleanLink,
        tsIst: formatIstFull(pubDate),
        isDealOrPromoter
      });
    }
  }

  const sentimentScore =
    badNewsHits > 0
      ? 0
      : Math.min(100, matched.length * 25 + (dealMatches.length > 0 ? 25 : 0));

  return {
    passed: matched.length > 0 && badNewsHits === 0,
    sentiment: badNewsHits > 0 ? "NEGATIVE NEWS BLOCKED" : matched.length > 0 ? "BULLISH CATALYST" : "NO CATALYST",
    sentimentScore,
    badNewsHits,
    hasDealOrPromoter: dealMatches.length > 0,
    dealHeadlines: dealMatches,
    items: matched,
    channels: [...channels]
  };
}

export async function analyzeIntradayFusion(sym, companyName = "", sharedNifty = null, sessionInfo = null) {
  const gate1 = await checkGate1GlobalNews(sym, companyName);
  let subrequestsUsed = 1;

  if (!gate1.passed) {
    return {
      passed: false,
      allPassed: false,
      symbol: sym,
      companyName,
      gate1,
      subrequestsUsed,
      reject_reasons: [`News Sentiment Rejected: ${gate1.sentiment}`]
    };
  }

  const [chartMax, intraChart] = await Promise.all([
    fetchYahooChartSingle(sym, "max", "1d"),
    fetchYahooChartSingle(sym, "2d", "1m")
  ]);
  subrequestsUsed += 2;

  if (!chartMax) {
    return {
      passed: false,
      allPassed: false,
      symbol: sym,
      companyName,
      gate1,
      subrequestsUsed,
      reject_reasons: ["Historical chart data unavailable"]
    };
  }

  const ts = chartMax.timestamp || [];
  const quote = chartMax.indicators?.quote?.[0] || {};
  const opens = quote.open || [];
  const closes = quote.close || [];
  const highs = quote.high || [];
  const lows = quote.low || [];
  const volumes = quote.volume || [];

  const validBars = [];
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (typeof c === "number" && c > 0) {
      validBars.push({
        ts: ts[i],
        open: typeof opens[i] === "number" && opens[i] > 0 ? opens[i] : c,
        close: c,
        high: typeof highs[i] === "number" && highs[i] > 0 ? highs[i] : c,
        low: typeof lows[i] === "number" && lows[i] > 0 ? lows[i] : c,
        volume: typeof volumes[i] === "number" ? volumes[i] : 0
      });
    }
  }

  if (validBars.length < 2) {
    return {
      passed: false,
      allPassed: false,
      symbol: sym,
      companyName,
      gate1,
      subrequestsUsed,
      reject_reasons: ["Insufficient price history"]
    };
  }

  const lastBar = validBars[validBars.length - 1];
  const prevBar = validBars[validBars.length - 2];
  const live = extractLatest24x7Price(intraChart, lastBar.close);
  const price = live.price;
  const prevClose = live.prevClose > 0 ? live.prevClose : prevBar.close;
  const pctToday = prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0;

  let buyVol = 0;
  let sellVol = 0;
  let pvSum = 0;
  let totalIntraVol = 0;
  let recentSwingLow = live.dayLow;

  if (intraChart?.timestamp?.length) {
    const iTs = intraChart.timestamp;
    const iQuote = intraChart.indicators?.quote?.[0] || {};
    const iOpens = iQuote.open || [];
    const iCloses = iQuote.close || [];
    const iHighs = iQuote.high || [];
    const iLows = iQuote.low || [];
    const iVols = iQuote.volume || [];
    const latestDay = new Date((iTs[iTs.length - 1] + 19800) * 1000).toISOString().slice(0, 10);

    const todayLows = [];
    for (let i = 0; i < iTs.length; i++) {
      const barDay = new Date((iTs[i] + 19800) * 1000).toISOString().slice(0, 10);
      if (barDay !== latestDay) continue;
      const c = Number(iCloses[i] || 0);
      const o = Number(iOpens[i] || c);
      const h = Number(iHighs[i] || c);
      const l = Number(iLows[i] || c);
      const v = Number(iVols[i] || 0);
      if (l > 0) todayLows.push(l);
      if (c > 0 && v > 0) {
        const typical = (h + l + c) / 3;
        pvSum += typical * v;
        totalIntraVol += v;
        if (c >= o) buyVol += v;
        else sellVol += v;
      }
    }
    const last45Lows = todayLows.slice(-45);
    if (last45Lows.length > 0) {
      recentSwingLow = Math.min(...last45Lows);
    }
  }

  const effectiveTotalVol = totalIntraVol > 0 ? totalIntraVol : (lastBar.volume || 0);
  if (totalIntraVol === 0 && effectiveTotalVol > 0) {
    if (price >= prevClose) buyVol = effectiveTotalVol;
    else sellVol = effectiveTotalVol;
  }

  const buyPct = effectiveTotalVol > 0 ? Math.round((buyVol / effectiveTotalVol) * 100) : 50;
  const sellPct = effectiveTotalVol > 0 ? 100 - buyPct : 50;
  const buyValCr = Number(((buyVol * price) / 1e7).toFixed(2));
  const sellValCr = Number(((sellVol * price) / 1e7).toFixed(2));
  const turnoverCr = Number(((effectiveTotalVol * price) / 1e7).toFixed(2));
  const vwap = totalIntraVol > 0 ? Number((pvSum / totalIntraVol).toFixed(2)) : price;
  const vwapDiffPct = vwap > 0 ? Number((((price - vwap) / vwap) * 100).toFixed(2)) : 0;

  const prior20Vols = validBars.slice(-21, -1).map(b => b.volume).filter(v => v > 0);
  const avg20Vol = prior20Vols.length ? prior20Vols.reduce((a, b) => a + b, 0) / prior20Vols.length : 0;
  const relVol = avg20Vol > 0 ? Number((effectiveTotalVol / avg20Vol).toFixed(2)) : 1.0;

  const closeSeries = validBars.map(b => b.close);
  const sma50 = closeSeries.length >= 50
    ? Number((closeSeries.slice(-50).reduce((a, b) => a + b, 0) / 50).toFixed(2))
    : null;
  const sma200 = closeSeries.length >= 200
    ? Number((closeSeries.slice(-200).reduce((a, b) => a + b, 0) / 200).toFixed(2))
    : null;
  const rsi14 = calcWilderRsi(closeSeries, 14);

  let atrSum = 0;
  let atrCount = 0;
  for (let i = Math.max(1, validBars.length - 14); i < validBars.length; i++) {
    const tr = Math.max(
      validBars[i].high - validBars[i].low,
      Math.abs(validBars[i].high - validBars[i - 1].close),
      Math.abs(validBars[i].low - validBars[i - 1].close)
    );
    atrSum += tr;
    atrCount++;
  }
  const atr14 = atrCount > 0 ? Number((atrSum / atrCount).toFixed(2)) : Number((price * 0.02).toFixed(2));

  const rawStopLoss = Math.min(vwap * 0.996, recentSwingLow * 0.998);
    const minRisk = price * 0.006;
  const maxRisk = Math.max(atr14 * 0.85, price * 0.025);
  const riskPerShare = Number(Math.min(Math.max(price - rawStopLoss, minRisk), maxRisk).toFixed(2));
  const stopLoss = Number((price - riskPerShare).toFixed(2));
  const targetPrice = Number((price + riskPerShare * MIN_RISK_REWARD_RATIO).toFixed(2));
  const rrRatio = riskPerShare > 0 ? Number(((targetPrice - price) / riskPerShare).toFixed(2)) : 0;

  const listingPrice = Number((validBars[0].open > 0 ? validBars[0].open : validBars[0].close).toFixed(2));
  const listingDate = formatDateDmy(validBars[0].ts);
  let athIdx = 0;
  for (let i = 1; i < validBars.length; i++) {
    if (validBars[i].high > validBars[athIdx].high) athIdx = i;
  }
  const athPrice = Number(validBars[athIdx].high.toFixed(2));
  const athDate = formatDateDmy(validBars[athIdx].ts);
  const listingToPeakPct = listingPrice > 0
    ? Number((((athPrice - listingPrice) / listingPrice) * 100).toFixed(1))
    : 0;

  let lowIdx = athIdx;
  for (let i = athIdx; i < validBars.length; i++) {
    if (validBars[i].low < validBars[lowIdx].low) lowIdx = i;
  }
  const lowPrice = Number(Math.min(validBars[lowIdx].low, price).toFixed(2));
  const lowDate = formatDateDmy(validBars[lowIdx].ts);
  const fallFromPeakPct = athPrice > 0 ? Number((((lowPrice - athPrice) / athPrice) * 100).toFixed(1)) : 0;
  const recoveryPct = lowPrice > 0 ? Number((((price - lowPrice) / lowPrice) * 100).toFixed(1)) : 0;

  const gainPass = pctToday >= MIN_TODAY_GAIN_PCT && pctToday <= MAX_TODAY_GAIN_PCT;
  const vwapTrendPass = price >= vwap && vwapDiffPct <= MAX_VWAP_STRETCH_PCT;
  const volumeFlowPass = relVol >= MIN_RELATIVE_VOLUME && buyPct >= 52;
  const rsiPass = rsi14 === null || (rsi14 >= MIN_INTRADAY_RSI && rsi14 <= MAX_INTRADAY_RSI);
  const rrPass = rrRatio >= MIN_RISK_REWARD_RATIO && targetPrice <= price + atr14 * 1.5;

  const reject_reasons = [];
  if (!gainPass) reject_reasons.push(`Gain Range Failed: ${pctToday}% (needs +${MIN_TODAY_GAIN_PCT}% to +${MAX_TODAY_GAIN_PCT}%)`);
  if (!vwapTrendPass) reject_reasons.push(`VWAP/Anti-FOMO Failed: Price ₹${price} vs VWAP ₹${vwap} (+${vwapDiffPct}%, max +${MAX_VWAP_STRETCH_PCT}%)`);
  if (!volumeFlowPass) reject_reasons.push(`Volume/OrderFlow Failed: RelVol ${relVol}x (min ${MIN_RELATIVE_VOLUME}x), BuyVol ${buyPct}%`);
  if (!rsiPass) reject_reasons.push(`RSI Filter Failed: 14D RSI is ${rsi14} (needs ${MIN_INTRADAY_RSI}–${MAX_INTRADAY_RSI})`);
  if (!rrPass) reject_reasons.push(`R:R / Realistic Target Failed: R:R ${rrRatio}:1 vs 14D ATR ₹${atr14}`);

  const allPassed = Boolean(gate1.passed && gainPass && vwapTrendPass && volumeFlowPass && rsiPass && rrPass);

  const fusionScore = Math.min(
    100,
    Math.round(
      gate1.sentimentScore * 0.35 +
      Math.min(35, relVol * 15) +
      Math.min(30, (buyPct - 40) * 0.8)
    )
  );

  const bars52w = validBars.slice(-252);
  const high52w = Number(Math.max(...bars52w.map(b => b.high), live.dayHigh).toFixed(2));
  const low52w = Number(Math.min(...bars52w.map(b => b.low), live.dayLow).toFixed(2));
  const from52wHighPct = high52w > 0 ? Number((((price - high52w) / high52w) * 100).toFixed(1)) : 0;

  return {
    passed: allPassed,
    allPassed,
    symbol: sym,
    companyName,
    price,
    prevClose,
    pctToday,
    dayHigh: live.dayHigh,
    dayLow: live.dayLow,
    vwap,
    vwapDiffPct,
    buyVol,
    sellVol,
    buyPct,
    sellPct,
    buyValCr,
    sellValCr,
    turnoverCr,
    relVol,
    sma50,
    sma200,
    rsi14,
    atr14,
    stopLoss,
    targetPrice,
    riskPerShare,
    rrRatio,
    fusionScore,
    listingPrice,
    listingDate,
    listingToPeakPct,
    athPrice,
    athDate,
    lowPrice,
    lowDate,
    fallFromPeakPct,
    recoveryPct,
    high52w,
    low52w,
    from52wHighPct,
    niftyBanner: sharedNifty?.banner || "🟡 Nifty 50: Neutral",
    sessionInfo,
    gate1,
    subrequestsUsed,
    reject_reasons
  };
}

export function buildTelegramMessage(res, alertNumberToday = 1) {
  const sign = res.pctToday >= 0 ? "+" : "";
  const channelCount = res.gate1?.channels?.length || 1;
  const nseHost = ["www", "nseindia", "com"].join(".");
  const nseUrl = `https://${nseHost}/get-quotes/equity?symbol=${encodeURIComponent(res.symbol)}`;

  let dmaLine = "🟡 DMA State: Insufficient history";
  if (res.sma50 && res.sma200) {
    if (res.price >= res.sma50 && res.price >= res.sma200) {
      dmaLine = `🟢 DMA Trend: Above 50 & 200 DMA (50D: ₹${res.sma50} | 200D: ₹${res.sma200})`;
    } else if (res.price < res.sma50 && res.price < res.sma200) {
      dmaLine = `🔴 DMA Trend: Below 50 & 200 DMA (50D: ₹${res.sma50} | 200D: ₹${res.sma200})`;
    } else {
      dmaLine = `🟡 DMA Trend: Mixed 50/200 DMA (50D: ₹${res.sma50} | 200D: ₹${res.sma200})`;
    }
  }

  const slPct = res.price > 0 ? (((res.stopLoss - res.price) / res.price) * 100).toFixed(2) : "0.00";
  const tgtPct = res.price > 0 ? (((res.targetPrice - res.price) / res.price) * 100).toFixed(2) : "0.00";
  const sessionBanner = res.sessionInfo?.session || "CONTINUOUS_24X7_ACTIVE";

  const lines = [
    `⚡ <b>Intraday Alert #${alertNumberToday}</b> | Fusion Score: <b>${res.fusionScore}/100</b> | ${res.niftyBanner}`,
    `🕒 <b>Session:</b> ${sessionBanner}`,
    ``,
    `🟢 <b>${res.symbol} — Live Price: ₹${res.price} (${sign}${res.pctToday}% today)</b>`,
    `✅ <b>Checklist Passed:</b> Trend + VWAP Anti-FOMO + Volume Flow + Catalyst + R:R ${res.rrRatio}:1`,
    ``,
    `🎯 <b>Intraday Trade Plan (R:R 1:${res.rrRatio}):</b>`,
    `  • <b>Entry Zone:</b> ₹${res.price} (VWAP: ₹${res.vwap} | +${res.vwapDiffPct}% above VWAP)`,
    `  • <b>Stop-Loss:</b> ₹${res.stopLoss} (${slPct}% | Risk: ₹${res.riskPerShare}/sh)`,
    `  • <b>Target (1:2 R:R):</b> ₹${res.targetPrice} (+${tgtPct}% | 14D ATR: ₹${res.atr14})`,
    `  • <b>SEBI Square-Off Reminder:</b> Cash MIS 3:10 PM | F&O CAS 3:15–3:35 PM (Auto-Exit 3:20 PM)`,
    ``,
    `📰 <b>News & Sentiment Stream (${channelCount} Channel(s) | Score ${res.gate1.sentimentScore}/100):</b>`
  ];

  const items = res.gate1?.items || [];
  for (const item of items.slice(0, 3)) {
    const safeTitle = item.headline.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    lines.push(
      `  🟢 [${item.dayTag} | ${item.channel}] <a href="${item.link}">${safeTitle}</a> [${item.tsIst}]`
    );
  }

  lines.push(
    `  🔗 <a href="${nseUrl}">Open NSE Live Quote</a>`,
    ``,
    `📊 <b>Intraday Order Flow & Technicals:</b>`,
    `  • <b>Today Range:</b> Low ₹${res.dayLow} — High ₹${res.dayHigh}`,
    `  • <b>Buy Vol:</b> ${res.buyVol.toLocaleString("en-IN")} (${res.buyPct}% | ₹${res.buyValCr} Cr)`,
    `  • <b>Sell Vol:</b> ${res.sellVol.toLocaleString("en-IN")} (${res.sellPct}% | ₹${res.sellValCr} Cr)`,
    `  • <b>Relative Vol:</b> ${res.relVol}x vs 20D Avg (Turnover: ₹${res.turnoverCr} Cr)`,
    `  • ${dmaLine}`,
    `  • <b>14D Wilder RSI:</b> ${res.rsi14 ?? "N/A"} | <b>52W Range:</b> ₹${res.low52w} – ₹${res.high52w} (${res.from52wHighPct}%)`
  );

  return lines.join("\n");
}

