// Cookie health helpers, kept free of Playwright imports so they can be unit tested directly.
// They only look at the secret payload that the workflow injects, never at the browser.

// Cookie names that actually carry the Coze / Volcengine login. When the earliest of these
// expires, the daily run stops being able to do anything, so the script reports it in advance.
export const AUTH_COOKIE_PATTERN = /^(sessionid|sid_tt|sid_guard|sid_ucp|uid_tt|ttwid|passport_)/i;

// The old coze.cn / Volcengine SSO login died about 6 days in on every one of three logins while
// the cookies advertised 30/60 days. That SSO has since been retired in favour of the 豆包飞书
// account (2026-12-02), so the 6-day figure is no longer applied by default — set
// COZE_SESSION_LIFETIME_DAYS to bring the measured-lifetime countdown back if it proves true again.
export const OBSERVED_SESSION_LIFETIME_DAYS = 0;

export function readSecretCookies(env = process.env) {
  const parsed = parseSecret(env);
  const list = Array.isArray(parsed) ? parsed : parsed?.cookies;
  return Array.isArray(list) ? list.filter((cookie) => cookie && cookie.name && cookie.value) : [];
}

function parseSecret(env) {
  const raw = (env.COZE_STORAGE_STATE_JSON || env.COZE_COOKIES_JSON || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function cookieExpiryInfo(env = process.env) {
  const nowSeconds = Date.now() / 1000;
  const expiryOf = (cookie) => Number(cookie.expires ?? cookie.expirationDate);
  const parsed = parseSecret(env);
  const list = Array.isArray(parsed) ? parsed : parsed?.cookies;
  const cookies = Array.isArray(list) ? list.filter((cookie) => cookie && cookie.name && cookie.value) : [];
  const authCookies = cookies.filter((cookie) => AUTH_COOKIE_PATTERN.test(cookie.name));
  const dated = authCookies
    .filter((cookie) => Number.isFinite(expiryOf(cookie)) && expiryOf(cookie) > 0)
    .sort((a, b) => expiryOf(a) - expiryOf(b));
  const sessionOnly = authCookies
    .filter((cookie) => !(Number.isFinite(expiryOf(cookie)) && expiryOf(cookie) > 0))
    .map((cookie) => cookie.name);
  const first = dated[0] || null;
  const lifetimeDays = Number(env.COZE_SESSION_LIFETIME_DAYS) || OBSERVED_SESSION_LIFETIME_DAYS;
  const importedAt = Math.floor(Date.parse(parsed?._importedAt || "") / 1000);
  const loginAge = Number.isFinite(importedAt) ? Math.max(0, Math.floor((nowSeconds - importedAt) / 86400)) : null;
  const declaredDaysLeft = first ? Math.round((expiryOf(first) - nowSeconds) / 86400) : null;
  const observedDaysLeft = loginAge === null || !lifetimeDays ? null : lifetimeDays - loginAge;
  const estimates = [declaredDaysLeft, observedDaysLeft].filter((value) => value !== null);
  return {
    total: cookies.length,
    authCount: authCookies.length,
    sessionOnly,
    name: first ? first.name : "",
    date: first ? new Date(expiryOf(first) * 1000).toISOString().slice(0, 10) : "",
    daysLeft: estimates.length ? Math.min(...estimates) : null,
    declaredDaysLeft,
    observedDaysLeft,
    loginAge,
    loginDate: Number.isFinite(importedAt) ? new Date(importedAt * 1000).toISOString().slice(0, 10) : "",
    lifetimeDays
  };
}

export function cookieExpiryLine(info) {
  if (!info.total) return "Cookie：Secret 里读不到任何 Cookie";
  if (!info.authCount) {
    return `Cookie：共 ${info.total} 条，但没有识别到登录条目（sessionid / sid_tt / sid_guard 之类）`;
  }
  if (info.daysLeft === null) {
    return (
      `Cookie：共 ${info.total} 条，登录条目 ${info.authCount} 条均为会话级（无固定到期日，` +
      `由服务端决定何时作废，随时可能掉登录）`
    );
  }
  const state = info.daysLeft <= 0 ? `已到期 ${-info.daysLeft} 天` : `还剩约 ${info.daysLeft} 天`;
  const measuredFirst =
    info.observedDaysLeft !== null &&
    (info.declaredDaysLeft === null || info.observedDaysLeft <= info.declaredDaysLeft);
  if (measuredFirst) {
    const since = info.loginDate
      ? `登录于 ${info.loginDate}，已用 ${info.loginAge} 天`
      : `按实测登录态寿命 ${info.lifetimeDays} 天估算`;
    return `Cookie：共 ${info.total} 条，${since}；实测登录态约 ${info.lifetimeDays} 天就作废（Cookie 名义到期日 ${info.date || "未知"} 不作准），${state}`;
  }
  return `Cookie：共 ${info.total} 条，最早过期的登录条目 ${info.name} 在 ${info.date}（${state}）`;
}

export function cookieRenewalHint(error, info) {
  if (!/Login appears expired|signin|passport/i.test(String(error?.message || ""))) return "";
  const detail = !info || !info.authCount
    ? ""
    : info.daysLeft === null
      ? `（当前 Cookie 里的登录条目 ${info.sessionOnly.slice(0, 3).join("、")} 都是会话级，服务端已经把它们作废了）`
      : info.observedDaysLeft !== null && info.observedDaysLeft <= 0
        ? `（登录于 ${info.loginDate}，已用 ${info.loginAge} 天，超过实测的约 ${info.lifetimeDays} 天寿命，属正常作废）`
        : `（Cookie 名义到期 ${info.name} ${info.date} 还没到，但服务端已把登录态注销，只能重新登录）`;
  return (
    "处理办法：双击 local\\run-login-once.bat，在弹出的窗口里走「飞书登录 / 豆包账号登录」重新登录 " +
    `https://lite.trae.cn ，登录态就写在 local profile 里，不需要再导出 Cookie。${detail}`
  );
}
