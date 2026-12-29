import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { notifyFailure, notifyResult } from "./notifications.mjs";
import { cookieExpiryInfo, cookieExpiryLine, cookieRenewalHint } from "./cookie-health.mjs";

const ROOT = process.cwd();
const ARTIFACT_DIR = path.join(ROOT, "artifacts");
const STORAGE_STATE_PATH = path.join(ARTIFACT_DIR, "storage_state.json");
const UPDATED_STORAGE_STATE_PATH = path.join(ARTIFACT_DIR, "storage_state.updated.json");
const SCREENSHOT_PATH = path.join(ARTIFACT_DIR, "failure.png");
const NOTIFICATION_SENT_PATH = path.join(ARTIFACT_DIR, "notification.sent");

// 扣子升级成 TRAE 轻量版后 (2026-12-11)：www.coze.cn 只剩「去新网站」的提示页，
// lite.trae.cn/home 在已登录状态下会跳到 code-lite.trae.cn/home，未登录时仍会跳去
// 已经不能用的火山引擎 SSO —— 所以手动登录窗口走 lite.trae.cn/sign 的登录弹窗。
const DEFAULT_TARGET_URL = "https://lite.trae.cn/home";
const targetUrl = process.env.COZE_TARGET_URL || DEFAULT_TARGET_URL;
// 积分管理页的「获取明细」：免费版每天 60 新积分（1 新积分 = 25 原积分，即 1500 原积分）
// 在登录时自动到账，没有领取按钮可点。
const CREDIT_PAGE_URL = process.env.COZE_CREDIT_URL || "https://code-lite.trae.cn/subscription/usage";
const USAGE_TAB = "获取明细";
const DAILY_GRANT_METHOD = "每日登录";
// 新的豆包飞书账号登录也在 accounts.doubao.com；lite.trae.cn/sign 会带 ?login=true。
const LOGIN_URL_PATTERN =
  /\/sign(\/|\?|$)|[?&]login=true|\/login|passport|sso|signin|accounts\.doubao\.com|volccloudidentity|volcengine\.com\/auth|oauth_error/i;
const LOGIN_PROMPT_PATTERN = /豆包账号登录|立即登录|抖音登录|飞书登录|火山登录/;
// .trae.cn 的 sessionid cookie 是登录时按固定 60 天有效期签发的，到期时间减 60 天就是登录时刻。
const SESSION_COOKIE_TTL_DAYS = 60;

const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
  : "";

async function main() {
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  await materializeStorageState();

  const cookieInfo = cookieExpiryInfo(await resolveCookieEnv());
  console.log(`Cookie expiry check: ${JSON.stringify(cookieInfo)}`);
  console.log(cookieExpiryLine(cookieInfo));

  const launchOptions = {
    headless: process.env.HEADLESS !== "false"
  };
  if (process.env.PLAYWRIGHT_CHANNEL) {
    launchOptions.channel = process.env.PLAYWRIGHT_CHANNEL;
  }

  // A persistent profile lets the same script run on a real machine and keep the login
  // across days instead of relying on an exported cookie blob.
  const profileDir = process.env.COZE_PROFILE_DIR?.trim();
  let browser = null;
  let context = null;
  try {
    if (profileDir) {
      await fs.mkdir(profileDir, { recursive: true });
      context = await chromium.launchPersistentContext(profileDir, {
        ...launchOptions,
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai"
      });
    } else {
      browser = await chromium.launch(launchOptions);
      context = await browser.newContext({
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        storageState: STORAGE_STATE_PATH
      });
    }

    const page = await context.newPage();
    page.setDefaultTimeout(Number(process.env.PLAYWRIGHT_TIMEOUT_MS || 30000));

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(Number(process.env.POST_LOAD_WAIT_MS || 4000));
    await waitForManualLogin(page);
    await assertLoggedIn(page);

    let report = await readCreditUsage(page);
    if (report.outcome !== "granted") {
      // 刚登录完发放可能还在路上，刷新一次再读。
      console.log("No daily grant for today yet; reloading the credit page once...");
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
      report = await readCreditUsage(page, { navigate: false });
    }

    await context.storageState({ path: UPDATED_STORAGE_STATE_PATH });
    await carryLoginStamp(UPDATED_STORAGE_STATE_PATH);

    console.log("Credit report:", JSON.stringify(report, null, 2));

    if (report.outcome !== "granted") {
      const last = report.lastDailyGrant ? report.lastDailyGrant.grantedAt : "无";
      const grantError = new Error(
        `登录态有效，但今天没有查到“每日登录”积分发放记录（当前余额 ${report.balance || "未读到"}，` +
          `最近一条每日登录 ${last}）。完整清单见运行日志的 Credit report，页面截图在 failure.png。`
      );
      await captureFailure(context, grantError);
      throw grantError;
    }

    if (process.env.COZE_NOTIFY_SUCCESS !== "0") {
      const expiringSoon = cookieInfo.daysLeft !== null && cookieInfo.daysLeft <= 2;
      const notified = await notifyResult({
        title: `${expiringSoon ? `【登录态只剩 ${cookieInfo.daysLeft} 天】` : ""}${notificationTitle(report)}`,
        content: buildSuccessMessage(report, cookieInfo)
      });
      if (notified) {
        await fs.writeFile(NOTIFICATION_SENT_PATH, new Date().toISOString(), "utf8").catch(() => {});
      }
    }
  } catch (error) {
    await captureFailure(context, error);
    const notified = await notifyFailure({
      error,
      runUrl,
      repository: process.env.GITHUB_REPOSITORY,
      extra: cookieRenewalHint(error, cookieInfo)
    });
    if (notified) {
      await fs.writeFile(NOTIFICATION_SENT_PATH, new Date().toISOString(), "utf8").catch(() => {});
    }
    throw error;
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

async function materializeStorageState() {
  const storageStateJson = process.env.COZE_STORAGE_STATE_JSON?.trim();
  const cookiesJson = process.env.COZE_COOKIES_JSON?.trim();

  if (storageStateJson) {
    const storageState = JSON.parse(storageStateJson);
    validateStorageState(storageState);
    await fs.writeFile(STORAGE_STATE_PATH, JSON.stringify(storageState, null, 2), "utf8");
    return;
  }

  if (!cookiesJson) {
    if (process.env.COZE_PROFILE_DIR?.trim()) {
      // Local mode keeps its login in the browser profile, so an empty state is fine.
      await fs.writeFile(STORAGE_STATE_PATH, JSON.stringify({ cookies: [], origins: [] }, null, 2), "utf8");
      return;
    }
    throw new Error("Missing COZE_STORAGE_STATE_JSON or COZE_COOKIES_JSON secret.");
  }

  const rawCookies = JSON.parse(cookiesJson);
  const cookies = Array.isArray(rawCookies) ? rawCookies : rawCookies.cookies;
  if (!Array.isArray(cookies) || cookies.length === 0) {
    throw new Error("COZE_COOKIES_JSON must be a non-empty cookie array or a storage state object with cookies.");
  }

  const normalizedCookies = cookies
    .map(normalizeCookie)
    .filter((cookie) => cookie.name && cookie.value && isCozeCookieDomain(cookie.domain));
  if (normalizedCookies.length === 0) {
    throw new Error("COZE_COOKIES_JSON did not contain usable Coze/TRAE cookies.");
  }

  const storageState = {
    cookies: normalizedCookies,
    origins: Array.isArray(rawCookies.origins) ? rawCookies.origins : []
  };
  await fs.writeFile(STORAGE_STATE_PATH, JSON.stringify(storageState, null, 2), "utf8");
}

// Playwright writes only cookies/origins into the refreshed storage state, so the login timestamp
// that drives the expiry countdown has to be re-derived from the session cookie after each run.
async function carryLoginStamp(statePath) {
  try {
    const state = JSON.parse(await fs.readFile(statePath, "utf8"));
    const secret = parseSecretJson(process.env.COZE_STORAGE_STATE_JSON || process.env.COZE_COOKIES_JSON);
    const importedAt = sessionLoginStamp(state) || (secret && typeof secret === "object" ? secret._importedAt : "");
    if (!importedAt) return;
    state._importedAt = importedAt;
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // The stamp is telemetry only; never fail a successful run over it.
  }
}

// In profile mode there is no cookie secret to read, so the expiry warning falls back to the
// storage state written by the previous run; the login time comes from the sessionid cookie.
async function resolveCookieEnv() {
  const profileDir = process.env.COZE_PROFILE_DIR?.trim();
  if (!profileDir || process.env.COZE_COOKIES_JSON?.trim() || process.env.COZE_STORAGE_STATE_JSON?.trim()) {
    return process.env;
  }
  let state;
  try {
    state = JSON.parse(await fs.readFile(UPDATED_STORAGE_STATE_PATH, "utf8"));
  } catch {
    return process.env;
  }
  if (!state._importedAt) state._importedAt = sessionLoginStamp(state);
  return { ...process.env, COZE_STORAGE_STATE_JSON: JSON.stringify(state) };
}

function sessionLoginStamp(state) {
  const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
  const sid = cookies.find(
    (cookie) =>
      cookie &&
      cookie.name === "sessionid" &&
      /(^|\.)trae\.cn$/i.test(String(cookie.domain || "")) &&
      Number(cookie.expires ?? cookie.expirationDate) > 0
  );
  if (!sid) return "";
  const expiry = Number(sid.expires ?? sid.expirationDate);
  return new Date((expiry - SESSION_COOKIE_TTL_DAYS * 86400) * 1000).toISOString();
}

function parseSecretJson(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function validateStorageState(storageState) {
  if (!storageState || !Array.isArray(storageState.cookies) || storageState.cookies.length === 0) {
    throw new Error("COZE_STORAGE_STATE_JSON must be a Playwright storage_state object with cookies.");
  }
}

function normalizeCookie(cookie) {
  const normalized = {
    name: String(cookie.name || ""),
    value: String(cookie.value || ""),
    domain: cookie.domain || ".trae.cn",
    path: cookie.path || "/",
    httpOnly: Boolean(cookie.httpOnly),
    secure: cookie.secure !== false,
    sameSite: normalizeSameSite(cookie.sameSite)
  };

  // Playwright reports session cookies with expires === -1; writing that back would mean
  // "already expired", so the field is only kept for real expiry timestamps.
  const expiry = Number(cookie.expires ?? cookie.expirationDate);
  if (Number.isFinite(expiry) && expiry > 0) {
    normalized.expires = expiry;
  }

  return normalized;
}

function isCozeCookieDomain(domain) {
  return /trae\.cn|coze\.cn|volcengine\.com|volccloudidentity\.com|doubao\.com/i.test(String(domain || ""));
}

function normalizeSameSite(value) {
  if (["Strict", "Lax", "None"].includes(value)) {
    return value;
  }
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "strict") return "Strict";
    if (lower === "lax") return "Lax";
    if (lower === "none" || lower === "no_restriction") return "None";
  }
  return "Lax";
}

// The runner cannot complete an SMS or QR login by itself, so in local login mode the visible
// window stays open until the human finishes signing in.
async function waitForManualLogin(page) {
  const seconds = Number(process.env.COZE_LOGIN_WAIT_SECONDS || 0);
  if (!seconds) return;
  console.log(`Waiting up to ${seconds}s for the manual login to finish...`);
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (!isLoginUrl(page.url())) {
      console.log(`Login detected: ${page.url()}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  console.log("Manual login wait timed out.");
}

function isLoginUrl(url) {
  return LOGIN_URL_PATTERN.test(String(url || ""));
}

async function assertLoggedIn(page) {
  const url = page.url();
  if (isLoginUrl(url)) {
    // Login URLs (the doubao one carries a huge authorize query) swallow the pushplus message,
    // so only origin + path is quoted.
    let shownUrl = url;
    try {
      const parsed = new URL(url);
      shownUrl = `${parsed.origin}${parsed.pathname}`;
    } catch {
      shownUrl = url.slice(0, 120);
    }
    throw new Error(`Login appears expired; current URL is ${shownUrl}`);
  }

  const bodyText = (await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(0, 3000);
  if (LOGIN_PROMPT_PATTERN.test(bodyText)) {
    throw new Error("Login appears expired; the TRAE 轻量版 login prompt is showing.");
  }
  if (!/code-lite\.trae\.cn|trae\.cn/i.test(url)) {
    throw new Error(`Login appears expired; landed on an unexpected page: ${url.slice(0, 120)}`);
  }
}

// 积分管理 → 获取明细：读余额、确认今天的“每日登录”发放记录是否已经在表里。
async function readCreditUsage(page, { navigate = true } = {}) {
  const report = {
    outcome: "unknown",
    url: "",
    pageTitle: "",
    balance: null,
    quotaTotal: null,
    expiringSoon: "",
    grant: null,
    lastDailyGrant: null,
    recentGrants: [],
    beijingTime: new Date().toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour12: false
    })
  };

  if (navigate) {
    console.log(`Opening credit page: ${CREDIT_PAGE_URL}`);
    await page.goto(CREDIT_PAGE_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  }
  await assertLoggedIn(page);

  // 等余额数字出现再动手：只有标题文字时页面往往还没 hydrate 完，tab 点了不会响应。
  if (!(await waitForText(page, /当前总可用积分\s*[\d.,]+\s*\/\s*[\d.,]+/, 30000))) {
    await assertLoggedIn(page);
    throw new Error(`积分管理页没有渲染出来（URL: ${page.url()}）`);
  }

  const rows = await selectUsageTab(page);

  const bodyText = (await page.locator("body").innerText({ timeout: 8000 }).catch(() => "")).slice(0, 40000);
  const balanceMatch = bodyText.match(/当前总可用积分\s*([\d.,]+)\s*\/\s*([\d.,]+)/);
  if (balanceMatch) {
    report.balance = balanceMatch[1].replace(/,/g, "");
    report.quotaTotal = balanceMatch[2].replace(/,/g, "");
  }
  const expiringMatch = bodyText.match(/[\d.,]+\s*积分将于\s*[\d/]+\s*过期/);
  if (expiringMatch) report.expiringSoon = expiringMatch[0].replace(/\s+/g, " ");

  const header = rows[0] || [];
  const col = (name) => header.findIndex((cell) => cell.includes(name));
  const iMethod = col("获取方式");
  const iStatus = col("状态");
  const iAt = col("到账时间");
  const iExp = col("过期时间");
  const iTotal = col("总量");
  const iLeft = col("剩余");
  const iType = col("积分类型");
  const iClient = col("获取端");

  const records = rows
    .slice(1)
    .filter((cells) => cells.length > Math.max(iMethod, iAt))
    .map((cells) => ({
      method: cells[iMethod] || "",
      status: cells[iStatus] || "",
      grantedAt: cells[iAt] || "",
      expiresAt: cells[iExp] || "",
      total: cells[iTotal] || "",
      remaining: cells[iLeft] || "",
      type: cells[iType] || "",
      client: cells[iClient] || ""
    }));

  const todaySlash = beijingDate().replace(/-/g, "/");
  const daily = records.filter((item) => item.method.includes(DAILY_GRANT_METHOD));
  report.lastDailyGrant = daily[0] || null;
  report.grant = daily.find((item) => item.grantedAt.startsWith(todaySlash)) || null;
  report.recentGrants = records.slice(0, 5);
  report.outcome = report.grant ? "granted" : "no-grant";
  report.url = page.url();
  report.pageTitle = await page.title().catch(() => "");

  console.log(`Credit page rows: ${records.length}, today=${todaySlash}, grant=${report.grant ? report.grant.total : "none"}`);
  return report;
}

// Radix 的 tab 用 Playwright 的 locator.click 会卡在 scrollIntoView（实测 10s 超时），
// 直接对 tab 派发一串鼠标事件更稳，然后用表头是否变成“获取方式”来确认切换成功。
async function selectUsageTab(page) {
  const readTable = () =>
    page
      .evaluate(() => {
        const table = document.querySelector("table");
        if (!table) return [];
        return [...table.querySelectorAll("tr")].map((tr) =>
          [...tr.children].map((cell) => (cell.innerText || "").replace(/\s+/g, " ").trim())
        );
      })
      .catch(() => []);
  const isGrantTable = (rows) => (rows[0] || []).some((cell) => cell.includes("获取方式"));

  for (let attempt = 0; attempt < 3; attempt++) {
    let rows = await readTable();
    if (isGrantTable(rows)) return rows;

    const state = await page
      .evaluate((label) => {
        const tab = [...document.querySelectorAll('[role="tab"]')].find(
          (el) => (el.innerText || "").trim() === label
        );
        if (!tab) return "missing";
        if (tab.getAttribute("aria-selected") === "true") return "selected";
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          tab.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
        }
        return "clicked";
      }, USAGE_TAB)
      .catch(() => "error");
    console.log(`Usage tab attempt ${attempt + 1}: ${state}`);
    if (state === "missing") break;

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(500);
      rows = await readTable();
      if (isGrantTable(rows)) return rows;
    }
  }
  const diag = await page
    .evaluate(() => ({
      url: location.href,
      ready: document.readyState,
      tables: document.querySelectorAll("table").length,
      tabs: [...document.querySelectorAll('[role="tab"]')].map(
        (el) => `${(el.innerText || "").trim()}:${el.getAttribute("aria-selected")}`
      ),
      textLength: (document.body?.innerText || "").length
    }))
    .catch(() => null);
  console.log(`Tab "${USAGE_TAB}" did not switch; reading the table as-is.`, JSON.stringify(diag));
  return readTable();
}

async function waitForText(page, pattern, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const text = await page
      .evaluate(() => (document.body?.innerText || "").slice(0, 4000))
      .catch(() => "");
    if (pattern.test(text)) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

function beijingDate() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
}

function notificationTitle(report) {
  if (report.outcome === "granted") {
    return report.balance ? `Coze每日积分：余额已到账 ${report.balance}` : "Coze每日积分：今日积分已到账";
  }
  return "Coze每日积分：今日未见到账";
}

function buildSuccessMessage(report, cookieInfo = cookieExpiryInfo()) {
  const grant = report.grant;
  return [
    grant ? `结果：今日已自动到账 +${grant.total}（${grant.method}，到账 ${grant.grantedAt}，${grant.expiresAt} 过期）` : "",
    report.balance ? `积分余额：${report.balance}${report.quotaTotal ? ` / ${report.quotaTotal}` : ""}` : "",
    report.expiringSoon ? `即将过期：${report.expiringSoon}` : "",
    report.recentGrants?.length
      ? `最近发放：${report.recentGrants
          .map((item) => `${item.method} +${item.total}（${item.grantedAt.slice(0, 10)}）`)
          .join(" / ")}`
      : "",
    cookieExpiryLine(cookieInfo),
    `时间：${report.beijingTime}`,
    `积分页：${report.url}`,
    `页面：${report.pageTitle}`
  ]
    .filter(Boolean)
    .join("\n");
}

async function captureFailure(context, error) {
  const pages = context?.pages?.() || [];
  // A persistent profile can restore leftover tabs, so pages()[0] is not necessarily the one we drove.
  const page = pages.find((candidate) => /trae\.cn|doubao\.com/i.test(candidate.url())) || pages[pages.length - 1];
  if (!page) return;
  console.error(`Failure page: ${page.url()}`);

  await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true }).catch(() => {});
  const html = await page.content().catch(() => "");
  if (html) {
    await fs.writeFile(path.join(ARTIFACT_DIR, "failure.html"), html, "utf8").catch(() => {});
  }
  console.error(error);
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
