import { CORS_HEADERS, MIN_TODAY_GAIN_PCT, MAX_TODAY_GAIN_PCT } from "./config.js";
import {
  getNseEntries,
  fetchSharedNiftyBanner,
  fetchBatchQuotes300,
  analyzeIntradayFusion,
  buildTelegramMessage
} from "./services.js";

const memoryAlertCache = new Map();
let memoryCursor = 0;
const SLICE_SIZE = 35;
const MAX_TOTAL_SUBREQUESTS = 46;

function getTodayIstStr() {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

// SEBI Market Session Clock (includes Aug 3, 2026 CAS timings)
function getNseIntradaySessionInfo() {
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  const day = istNow.getUTCDay();
  const mins = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();

  if (day === 0 || day === 6) {
    return { isLive: false, allowNewEntries: false, session: "WEEKEND_OFF_HOURS (24/7 Active)" };
  }
  if (mins >= 9 * 60 && mins < 9 * 60 + 15) {
    return { isLive: true, allowNewEntries: false, session: "PRE_MARKET_SESSION (09:00–09:15 IST)" };
  }
  if (mins >= 9 * 60 + 15 && mins < 9 * 60 + 30) {
    return {
      isLive: true,
      allowNewEntries: false,
      session: "OPENING_VOLATILITY_WAIT_TILL_9_30 (09:15–09:30 IST)"
    };
  }
  if (mins >= 9 * 60 + 30 && mins <= 15 * 60 + 10) {
    return {
      isLive: true,
      allowNewEntries: true,
      session: "PRIME_INTRADAY_SESSION (09:30–15:10 IST | Cash Auto-SquareOff 3:10 PM)"
    };
  }
  if (mins > 15 * 60 + 10 && mins <= 15 * 60 + 35) {
    return {
      isLive: true,
      allowNewEntries: false,
      session: "CLOSING_AUCTION_SESSION_CAS (15:15–15:35 IST | F&O SquareOff 3:20 PM)"
    };
  }
  if (mins > 15 * 60 + 35 && mins <= 16 * 60) {
    return {
      isLive: true,
      allowNewEntries: false,
      session: "BUFFER_AND_POST_CLOSE (15:35–16:00 IST)"
    };
  }
  return { isLive: false, allowNewEntries: false, session: "AFTER_HOURS (24/7 Active)" };
}

async function tgApi(env, method, payload = null) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, error: "Missing TELEGRAM_BOT_TOKEN" };
  const tgHost = ["api", "telegram", "org"].join(".");
  const url = `https://${tgHost}/bot${token}/${method}`;
  const opts = payload
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
    : { method: "GET" };
  const res = await fetch(url, opts);
  return await res.json();
}

async function getTrackerState(env, totalStocks) {
  const todayStr = getTodayIstStr();
  const todayTag = `ALERTED_${todayStr}`;

  for (const key of memoryAlertCache.keys()) {
    if (key !== todayTag) memoryAlertCache.delete(key);
  }

  let fallbackSet = memoryAlertCache.get(todayTag) || new Set();
  let cursor = memoryCursor % totalStocks;

  // 1. Read durable cursor + alerted set from Cloudflare Edge Cache (0 subrequests)
  try {
    const cache = caches.default;
    const stateUrl = new Request(`https://screener-state.internal{todayTag}`);
    const cached = await cache.match(stateUrl);
    if (cached) {
      const data = await cached.json();
      if (typeof data.cursor === "number" && data.cursor >= 0) {
        cursor = data.cursor % totalStocks;
      }
      if (Array.isArray(data.alerted)) {
        fallbackSet = new Set([...fallbackSet, ...data.alerted]);
      }
    }
  } catch (e) {}

  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return { todayTag, set: fallbackSet, cursor, messageId: null, subrequestsUsed: 0 };
  }

  // 2. Sync with Telegram pinned message if configured
  let subrequestsUsed = 0;
  try {
    subrequestsUsed++;
    const chatInfo = await tgApi(env, "getChat", { chat_id: env.TELEGRAM_CHAT_ID });
    const pinned = chatInfo?.result?.pinned_message;
    const pinnedText = pinned?.text || "";

    if (pinnedText.startsWith(todayTag)) {
      const lines = pinnedText.split("\n");
      const symTokens = new Array();

      for (const line of lines.slice(1)) {
        const trimmed = line.trim();
        if (trimmed.startsWith("CURSOR:")) {
          const parsed = parseInt(trimmed.split(":").at(1), 10);
          if (!Number.isNaN(parsed) && parsed >= 0) {
            cursor = Math.max(cursor, parsed) % totalStocks;
          }
          continue;
        }
        if (trimmed.startsWith("MODE:") || trimmed.startsWith("BATCH:")) continue;
        const parts = trimmed.split(/[\s,]+/).map(s => s.trim().toUpperCase());
        for (const p of parts) {
          if (p && p !== "NONE") symTokens.push(p);
        }
      }

      const merged = new Set([...fallbackSet, ...symTokens]);
      memoryAlertCache.set(todayTag, merged);
      return { todayTag, set: merged, cursor, messageId: pinned.message_id, subrequestsUsed };
    }

    if (pinnedText.startsWith("ALERTED_") && !pinnedText.startsWith(todayTag) && pinned?.message_id) {
      subrequestsUsed++;
      await tgApi(env, "unpinChatMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: pinned.message_id
      });
      subrequestsUsed++;
      await tgApi(env, "deleteMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: pinned.message_id
      });
    }
  } catch (e) {}

  return { todayTag, set: fallbackSet, cursor, messageId: null, subrequestsUsed };
}

async function saveTrackerState(env, state) {
  memoryAlertCache.set(state.todayTag, state.set);
  memoryCursor = state.cursor;

  // 1. Always save cursor + alerted list to Cloudflare Edge Cache (0 subrequests)
  try {
    const cache = caches.default;
    const stateUrl = new Request(`https://screener-state.internal{state.todayTag}`);
    await cache.put(
      stateUrl,
      new Response(
        JSON.stringify({ cursor: state.cursor, alerted: [...state.set] }),
        { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" } }
      )
    );
  } catch (e) {}

  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 0;

  // 2. Also update Telegram pinned message
  let subrequestsUsed = 0;
  const listStr = [...state.set].join(", ");
  const text = `${state.todayTag}\nMODE:CONTINUOUS_INTRADAY_1BY1_FUSION\nCURSOR:${state.cursor}\n${listStr || "NONE"}`.slice(0, 4000);

  try {
    if (state.messageId) {
      subrequestsUsed++;
      await tgApi(env, "editMessageText", {
        chat_id: env.TELEGRAM_CHAT_ID,
        message_id: state.messageId,
        text
      });
    } else {
      subrequestsUsed++;
      const sent = await tgApi(env, "sendMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        disable_notification: true
      });
      if (sent?.ok && sent.result?.message_id) {
        state.messageId = sent.result.message_id;
        subrequestsUsed++;
        await tgApi(env, "pinChatMessage", {
          chat_id: env.TELEGRAM_CHAT_ID,
          message_id: state.messageId,
          disable_notification: true
        });
      }
    }
  } catch (e) {}
  return subrequestsUsed;
}

export async function runContinuousIntradayScan(env) {
  const sessionInfo = getNseIntradaySessionInfo();
  let subrequestsActual = 0;

  const entries = await getNseEntries();
  if (!entries.length) return { scanned: 0, alertsSent: 0 };

  const totalStocks = entries.length;
  const trackerState = await getTrackerState(env, totalStocks);
  subrequestsActual += trackerState.subrequestsUsed;

  // Sequential 35-stock slice starting from exact saved cursor
  const startIdx = trackerState.cursor;
  const endIdx = Math.min(startIdx + SLICE_SIZE, totalStocks);
  const windowEntries = entries.slice(startIdx, endIdx);

  const [batchRes, sharedNifty] = await Promise.all([
    fetchBatchQuotes300(windowEntries.map(e => e.symbol)),
    fetchSharedNiftyBanner()
  ]);
  subrequestsActual += batchRes.subrequestsUsed + 1;

  const passedStocks = new Array();
  const diagnostics = new Array();
  let evaluatedCount = 0;
  let gainMatchedCount = 0;
  let deepCheckedCount = 0;
  let nextCursor = endIdx >= totalStocks ? 0 : endIdx;

  for (let i = 0; i < windowEntries.length; i++) {
    const entry = windowEntries.at(i);
    const absoluteIdx = startIdx + i;
    evaluatedCount++;

    if (trackerState.set.has(entry.symbol)) continue;

    const q = batchRes.quoteMap.get(entry.symbol);
    if (!q) continue;

    if (q.pctToday < MIN_TODAY_GAIN_PCT || q.pctToday > MAX_TODAY_GAIN_PCT) {
      continue;
    }

    gainMatchedCount++;

    // Pause cursor right here if subrequest budget nears 46 so zero stocks are missed
    if (subrequestsActual + 4 > MAX_TOTAL_SUBREQUESTS) {
      nextCursor = absoluteIdx;
      break;
    }

    deepCheckedCount++;
    const result = await analyzeIntradayFusion(entry.symbol, entry.name, sharedNifty, sessionInfo);
    subrequestsActual += result.subrequestsUsed || 3;

    if (result.allPassed) {
      passedStocks.push(result);
    } else {
      diagnostics.push({
        symbol: entry.symbol,
        pctToday: result.pctToday ?? q.pctToday,
        fusionScore: result.fusionScore ?? 0,
        reasons: result.reject_reasons || ["Checklist failed"]
      });
    }
  }

  trackerState.cursor = nextCursor;

  // Sort by highest Fusion Confidence Score first
  passedStocks.sort((a, b) => (b.fusionScore || 0) - (a.fusionScore || 0));

  let alertsSent = 0;
  const telegramErrors = new Array();

  for (const stock of passedStocks) {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
      telegramErrors.push("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID");
      break;
    }
    if (subrequestsActual + 3 >= 49) {
      telegramErrors.push(`Deferred ${stock.symbol} to protect subrequest limit`);
      break;
    }

    trackerState.set.add(stock.symbol);
    const alertNum = trackerState.set.size;
    const msg = buildTelegramMessage(stock, alertNum);

    subrequestsActual += 1;
    const res = await tgApi(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: msg.slice(0, 4096),
      parse_mode: "HTML",
      disable_web_page_preview: true
    });

        if (res?.ok) {
      alertsSent++;
      diagnostics.push({
        symbol: stock.symbol,
        pctToday: stock.pctToday,
        fusionScore: stock.fusionScore,
        entry: stock.price,
        stopLoss: stock.stopLoss,
        target: stock.targetPrice,
        status: "CONTINUOUS_INTRADAY_ALERT_SENT"
      });
    } else {
      trackerState.set.delete(stock.symbol);
      telegramErrors.push(`${stock.symbol}: ${res?.description || "Unknown TG error"}`);
    }
  }

  if (subrequestsActual < 49) {
    subrequestsActual += await saveTrackerState(env, trackerState);
  }

  return {
    dateIst: getTodayIstStr(),
    istTime: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST",
    runs24x7Continuous: true,
    session: sessionInfo.session,
    allowNewEntries: sessionInfo.allowNewEntries,
    totalNseStocks: totalStocks,
    fullSweepMinutes: Math.ceil(totalStocks / SLICE_SIZE),
    scannedRange: `Stock #${startIdx + 1} to #${startIdx + evaluatedCount} (Next Cursor: #${nextCursor + 1})`,
    quoteFetchMode: batchRes.mode,
    batchQuotesFetched: batchRes.quoteMap.size,
    gainMatchedCount,
    deepCheckedCount,
    passedCount: passedStocks.length,
    alertsSent,
    subrequestsUsed: subrequestsActual,
    telegramErrors: telegramErrors.length ? telegramErrors : undefined,
    alertedTodayCount: trackerState.set.size,
    alertedSymbolsToday: [...trackerState.set],
    diagnostics
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    const url = new URL(request.url);

    // Live single-stock intraday analysis endpoint
    if (url.pathname === "/api/analyze-intraday") {
      const sym = (url.searchParams.get("sym") || "").trim().toUpperCase();
      if (!sym) return Response.json({ error: "Missing sym parameter" }, { status: 400, headers: CORS_HEADERS });
      const [entries, sharedNifty] = await Promise.all([getNseEntries(), fetchSharedNiftyBanner()]);
      const found = entries.find(e => e.symbol === sym);
      const sessionInfo = getNseIntradaySessionInfo();
      const result = await analyzeIntradayFusion(sym, found?.name || "", sharedNifty, sessionInfo);
      return Response.json(result, { headers: CORS_HEADERS });
    }

    // Manual trigger for 1-by-1 full-market continuous intraday scan
    if (url.pathname === "/api/scan-intraday") {
      try {
        const summary = await runContinuousIntradayScan(env);
        return Response.json({ status: "ok", ...summary }, { headers: CORS_HEADERS });
      } catch (err) {
        return Response.json({ status: "error", message: String(err) }, { status: 500, headers: CORS_HEADERS });
      }
    }

    // Test Telegram message formatting on a specific stock
    if (url.pathname === "/api/test-telegram") {
      const sym = (url.searchParams.get("sym") || "RELIANCE").trim().toUpperCase();
      const [entries, sharedNifty] = await Promise.all([getNseEntries(), fetchSharedNiftyBanner()]);
      const found = entries.find(e => e.symbol === sym);
      const sessionInfo = getNseIntradaySessionInfo();
      const result = await analyzeIntradayFusion(sym, found?.name || "", sharedNifty, sessionInfo);
      const msg = buildTelegramMessage(result, 1);
      const tgRes = await tgApi(env, "sendMessage", {
        chat_id: env.TELEGRAM_CHAT_ID,
        text: msg.slice(0, 4096),
        parse_mode: "HTML",
        disable_web_page_preview: true
      });
      return Response.json({ symbol: sym, passed: result.allPassed, result, telegram: tgRes }, { headers: CORS_HEADERS });
    }

    return Response.json(
      {
        status: "ok",
        mode: "NSE Continuous 24/7 Intraday 1-by-1 Fusion Screener (35/min direct cookie-free, SEBI CAS & Risk Checklist)",
        currentSession: getNseIntradaySessionInfo(),
        endpoints: ["/api/scan-intraday", "/api/analyze-intraday?sym=RELIANCE", "/api/test-telegram?sym=RELIANCE"]
      },
      { headers: CORS_HEADERS }
    );
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runContinuousIntradayScan(env));
  }
};

