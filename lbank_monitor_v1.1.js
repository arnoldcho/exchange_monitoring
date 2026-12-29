// 프로젝트 알림 봇 (lbank_signal_bot.js)
// - 디믹스랩/스마트피그 관리 코인 시세 급등락 정보 제공
// - LBANK 거래소 API 기반 (다중 API URL 지원)
// - 최근 5분간 2% 이상 변동 시 알림
// - 정해진 주기(5분)를 정확히 준수
// - 공개 V2 티커에 없는 종목은 V3 시세 API로 폴백 (V3 키 IP가 등록된 OOJU 봇 서버에서 실행)

require("dotenv").config();
// Opt in to node-telegram-bot-api promise cancellation (silences the 0.50 deprecation warning)
process.env.NTBA_FIX_319 = "1";
const axios = require("axios");
const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");

// ----------------------------------------------------------------
// 설정 (Configuration)
// ----------------------------------------------------------------

// LBANK API URL 목록 (우선순위 순서대로) - 공개(인증 불필요) 조회용
const LBANK_API_DOMAINS = [
  "https://www.lbkex.net",
  "https://api.lbkex.com",
  "https://api.lbank.info",
];
const API_PATH = "/v2/ticker/24hr.do";

// V3 폴백: 공개 V2 티커에서 빠진 종목(위험경보/경고 종목 등)은 V3 시세 API로 조회.
// V3는 시세 조회도 서명이 필요하고, 키에 등록된 IP에서만 통과한다.
// -> OOJU(lp_lbank) 봇 서버에서 실행하고, 그 서버 IP가 등록된 V3 키를 사용한다.
const LBANK_V3_HOST = "openapi.lbank.com";
const LBANK_V3_API_KEY = process.env.LBANK_V3_API_KEY;
const LBANK_V3_SECRET_KEY = process.env.LBANK_V3_SECRET_KEY;

// 텔레그램 API 설정 (.env: SMARTPIG_SIGNAL_BOT_TOKEN / SMARTPIG_SIGNAL_CHAT_ID)
const TELEGRAM_TOKEN = process.env.SMARTPIG_SIGNAL_BOT_TOKEN; // Smartpig_Signal_bot
const CHAT_ID = process.env.SMARTPIG_SIGNAL_CHAT_ID; // Smartpig Signal Channel
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: false });

// 감시 대상 코인 목록 (.env: LBANK_TARGET_COINS, 콤마 구분 / 예: ctp_usdt,ucx_usdt)
// env 미설정 시 아래 기본 목록 사용
const DEFAULT_TARGET_COINS = ["ctp_usdt", "ooju_usdt"];
const envCoins = (process.env.LBANK_TARGET_COINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const TARGET_COINS = envCoins.length ? envCoins : DEFAULT_TARGET_COINS;

// 실행 주기 (5분 = 300,000ms)
const INTERVAL_MS = 300000;

// 이전 가격 저장용 객체
let previousPrices = {};

// ----------------------------------------------------------------
// 유틸리티 함수 (Utilities)
// ----------------------------------------------------------------

// 3자리마다 콤마 찍기
function numberWithCommas(x) {
  return x.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Promise 기반 지연 함수
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ----------------------------------------------------------------
// LBANK V3 유틸리티 (서명 시세 조회)
// ----------------------------------------------------------------

// V3 서명: HMAC-SHA256(secret, "METHOD\nPATH\nQUERY\nSHA256(body)\nTIMESTAMP_NS\nNONCE")
function v3Post(path, params) {
  const body = JSON.stringify(params);
  const timestamp = (BigInt(Date.now()) * BigInt(1000000)).toString();
  const nonce = crypto.randomBytes(16).toString("hex");
  const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
  const payload = ["POST", path, "", bodyHash, timestamp, nonce].join("\n");
  const signature = crypto
    .createHmac("sha256", LBANK_V3_SECRET_KEY)
    .update(payload)
    .digest("hex");

  return axios
    .post(`https://${LBANK_V3_HOST}${path}`, body, {
      timeout: 5000,
      headers: {
        "Content-Type": "application/json",
        "ex-api-key": LBANK_V3_API_KEY,
        "ex-timestamp": timestamp,
        "ex-nonce": nonce,
        "ex-signature": signature,
        "ex-client-type": "API",
      },
    })
    .then((response) => {
      const res = response.data || {};
      if (Number(res.code) !== 200) {
        throw new Error(`code ${res.code} ${res.message || ""}`.trim());
      }
      return res.data;
    });
}

let v3KeyWarned = false;

// V3 1시간봉 24개로 최신가 + 최근 24시간 거래대금(USDT)을 구해
// 공개 V2 티커와 같은 형태({ ticker: { latest, turnover } })로 돌려준다.
async function fetchTickerV3(symbol) {
  if (!LBANK_V3_API_KEY || !LBANK_V3_SECRET_KEY) {
    if (!v3KeyWarned) {
      v3KeyWarned = true;
      console.warn(
        "[V3] LBANK_V3_API_KEY / LBANK_V3_SECRET_KEY 미설정 - 공개 티커에 없는 종목은 조회 불가 (.env 확인)"
      );
    }
    return null;
  }

  try {
    const data = await v3Post("/api/v3/market/kline", {
      category: "spot",
      symbol,
      interval: "1h",
      limit: 24,
    });
    const candles = ((data && data.list) || [])
      .slice()
      .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
    if (candles.length === 0) {
      throw new Error("no candles");
    }

    const last = candles[candles.length - 1];
    const turnover = candles.reduce((sum, c) => sum + Number(c.amount || 0), 0);
    return {
      data: { symbol, ticker: { latest: last.close, turnover: String(turnover) } },
      source: `${LBANK_V3_HOST} (v3 kline)`,
    };
  } catch (error) {
    console.warn(`[Warning] V3 fetch failed ${symbol}: ${error.message}`);
    return null;
  }
}

// 티커 조회: 공개 도메인 우선 → 실패 시 V3 시세 조회 폴백
async function fetchTicker(symbol) {
  // 1) 공개(인증 불필요) 도메인 순차 시도
  for (const domain of LBANK_API_DOMAINS) {
    try {
      const response = await axios.get(`${domain}${API_PATH}`, {
        params: { symbol: symbol },
        timeout: 5000,
      });

      const data = response.data && response.data.data && response.data.data[0];
      if (data) {
        return { data, source: domain };
      }
    } catch (error) {
      console.warn(
        `[Warning] Public fetch failed ${symbol} @ ${domain}: ${error.message}`
      );
    }
  }

  // 2) 공개 조회 전부 실패 → V3 시세 API 폴백
  console.warn(`[Info] ${symbol} 공개 조회 실패 - V3 시세 조회로 폴백 시도`);
  return await fetchTickerV3(symbol);
}

// ----------------------------------------------------------------
// 메인 로직 (Main Logic)
// ----------------------------------------------------------------

// 개별 코인 시세 확인 함수 (공개 조회 → V3 조회 폴백)
async function checkCoinPrice(symbol) {
  // 공개 도메인 시도 후 실패하면 V3 시세 조회로 폴백
  const result = await fetchTicker(symbol);

  // 모든 방법(공개 + V3) 실패 시
  if (!result) {
    console.error(
      `[Error] All fetch methods failed for ${symbol}. Skipping this cycle.`
    );
    return;
  }

  const { data, source: domain } = result;

  try {
    if (!data.ticker) throw new Error("No ticker data received");

    // --- 데이터 처리 로직 시작 ---
    const currentPrice = parseFloat(data.ticker.latest);
    const turnover = parseFloat(data.ticker.turnover); // 거래대금(Volume)
    const symbolUpper = symbol.toUpperCase(); // 대문자 변환 (예: CTP_USDT)

    // 이전 가격 정보가 있을 때만 변동률 계산 및 알림 수행
    if (previousPrices[symbol]) {
      const prevPrice = previousPrices[symbol];
      const gapPercent =
        Math.round(((currentPrice - prevPrice) / prevPrice) * 100 * 100) / 100;

      // 로그 출력
      console.log(
        `[${symbolUpper}] Cur: ${currentPrice}, Prev: ${prevPrice}, Gap: ${gapPercent}%, Vol: ${numberWithCommas(
          turnover.toFixed(0)
        )}`
      );

      // 가격 표시 포맷 (1000 이상이면 콤마)
      const priceDisplay =
        currentPrice >= 1000 ? numberWithCommas(currentPrice) : currentPrice;

      // 공통 헤더
      const header = `🔔 <b>[Smartpig Signal]</b>\n<b>${symbolUpper}</b> (LBANK)`;
      let msg = "";

      // 1. 급등 알림 (2% 이상)
      if (gapPercent >= 2) {
        msg =
          `${header}\n\n` +
          `🚀 <b>Rapid Rise (급등)</b>: +${gapPercent}%\n` +
          `💵 <b>Price</b>: ${priceDisplay} USDT`;

        console.log(">> Alert Sending (UP):", `${symbol} +${gapPercent}%`);
        bot.sendMessage(CHAT_ID, msg, { parse_mode: "HTML" });
      }
      // 2. 급락 알림 (-2% 이하)
      else if (gapPercent <= -2) {
        msg =
          `${header}\n\n` +
          `📉 <b>Rapid Drop (급락)</b>: ${gapPercent}%\n` +
          `💵 <b>Price</b>: ${priceDisplay} USDT`;

        console.log(">> Alert Sending (DOWN):", `${symbol} ${gapPercent}%`);
        bot.sendMessage(CHAT_ID, msg, { parse_mode: "HTML" });
      }

      // 3. 거래량 부족 알림 (10,000 USDT 미만)
      if (turnover < 10000) {
        // 거래량 알림은 너무 자주 울리지 않도록 로그 위주로 남기거나,
        // 텔레그램 전송 시 주석을 풀어주세요.
        const volMsg =
          `⚠️ <b>[Volume Alert]</b>\n` +
          `<b>${symbolUpper}</b> volume is low.\n` +
          `📊 <b>24h Vol</b>: ${numberWithCommas(turnover.toFixed(0))} USDT`;

        console.log(`[Low Volume] ${symbol}: ${turnover}`);
        bot.sendMessage(CHAT_ID, volMsg, { parse_mode: "HTML" });
      }
    } else {
      // [수정됨] 초기 실행 시 로그에 볼륨(Volume) 정보 추가
      console.log(
        `[Init] ${symbolUpper} : Price ${currentPrice}, Vol ${numberWithCommas(
          turnover.toFixed(0)
        )} (via ${domain})`
      );
    }

    // 데이터 업데이트
    previousPrices[symbol] = currentPrice;
  } catch (error) {
    console.warn(
      `[Warning] Failed to process ${symbol} from ${domain}: ${error.message}`
    );
  }
}

// 봇 시작 및 루프 함수
async function startBot() {
  console.log("[System] Smartpig Signal Bot Started...", new Date());

  // [수정됨] 통합된 시작 메시지 (한글 + 영문)
  const startMsg =
    `📢 <b>[Smartpig Signal] Monitoring Service Started</b>\n\n` +
    `스마트피그 시그널 봇이 LBANK 내 주요 디지털 자산의 시세 변동을 실시간으로 감시합니다. 🚀\n` +
    `Smartpig Signal Bot is now monitoring real-time price fluctuations of major digital assets on LBANK.\n\n` +
    `✅ <b>Condition (알림 조건):</b>\n` +
    `5분 내 <b>2%</b> 이상 변동 시 (Change > 2% in 5 min)\n\n` +
    `🔴 <b>Rise(상승)</b> / 🔵 <b>Drop(하락)</b>`;

  await bot.sendMessage(CHAT_ID, startMsg, { parse_mode: "HTML" });

  // 무한 루프 시작
  while (true) {
    const startTime = Date.now();
    console.log("\n--- Checking Prices ---", new Date(startTime));

    for (const symbol of TARGET_COINS) {
      await checkCoinPrice(symbol);
      await delay(500); // API 과부하 방지용 0.5초 대기
    }

    const executionTime = Date.now() - startTime;
    // 5분(300,000ms)에서 실행 시간만큼 뺀 시간을 대기
    const waitTime = Math.max(0, INTERVAL_MS - executionTime);

    console.log(
      `--- Cycle Complete. Execution: ${executionTime / 1000}s. Waiting: ${
        waitTime / 1000
      }s ---`
    );

    await delay(waitTime);
  }
}

// 실행
startBot();
