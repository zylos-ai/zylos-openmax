/**
 * Provider rate-limit hint for conn.invoke results.
 *
 * A provider rate limit (HTTP 429, or TikTok Shop's 36009002 "shared app-group
 * rate limit" body code) used to reach the Agent as the raw provider envelope
 * only, e.g. {status_code: 429, body: {code: 36009002, message: "...",
 * request_id: "..."}}. This adds one readable `rate_limit` block next to it:
 *
 *   rate_limit: {
 *     message,               // what happened + what to tell the user
 *     retried: false,        // conn.invoke never retries because of a rate limit
 *     retry_after_seconds,   // from Retry-After, when the provider sent one
 *     provider_code,         // body.code, when present (e.g. 36009002)
 *     provider_request_id,   // body.request_id, kept for provider tickets
 *   }
 *
 * The original status_code / headers / body are left untouched.
 *
 * No automatic retry on purpose: TikTok's affiliate quota is per app group and
 * very small, so a retry inside one invoke spends the same quota again and
 * keeps the app limited longer. The Agent gets the wait time and decides.
 */

/** TikTok Shop "shared app-group rate limit" business code. */
export const TIKTOK_SHOP_RATE_LIMIT_CODE = 36009002;

// TikTok Shop family slugs (tiktok_shop, tiktok_shop_affiliate, ...): a 429
// from them gets the TikTok wording even when the body carries no 36009002.
const TIKTOK_SLUG_RE = /^tiktok_shop(_|$)/;

// RFC 9110 IMF-fixdate, the only HTTP-date form accepted (Date.parse alone is
// lenient: "May 5", "-5" or "2026" would parse).
const IMF_FIXDATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Longest Retry-After we report; anything larger is treated as unknown. */
const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

/**
 * Retry-After as whole seconds (delta-seconds or an HTTP-date), or undefined
 * when absent, malformed or out of range.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  let secs;
  if (/^\d+$/.test(s)) {
    secs = Number(s);
  } else {
    if (!IMF_FIXDATE_RE.test(s)) return undefined;
    const at = Date.parse(s);
    if (Number.isNaN(at)) return undefined;
    secs = Math.max(0, Math.ceil((at - now) / 1000));
  }
  if (!Number.isFinite(secs) || secs > MAX_RETRY_AFTER_SECONDS) return undefined;
  return secs;
}

function bodyObject(result) {
  const b = result && result.body;
  if (b && typeof b === 'object' && !Array.isArray(b)) return b;
  if (typeof b === 'string' && result.body_encoding !== 'base64') {
    try {
      const parsed = JSON.parse(b);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* not JSON */ }
  }
  return null;
}

function scalar(v) {
  return (typeof v === 'string' && v) || (typeof v === 'number' && Number.isFinite(v)) ? v : undefined;
}

/**
 * Return `result` with a `rate_limit` block when it is a provider rate limit,
 * otherwise `result` unchanged (same object).
 *
 * @param {object} result  conn.invoke provider passthrough {status_code, headers?, body}
 * @param {{slug?: string, now?: number}} [ctx]
 */
export function annotateRateLimit(result, { slug, now = Date.now() } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const body = bodyObject(result);
  const providerCode = body ? scalar(body.code) : undefined;
  const tiktokLimited = Number(providerCode) === TIKTOK_SHOP_RATE_LIMIT_CODE;
  if (Number(result.status_code) !== 429 && !tiktokLimited) return result;

  const tiktok = tiktokLimited || (typeof slug === 'string' && TIKTOK_SLUG_RE.test(slug));
  const retryAfter = parseRetryAfter(headerValue(result.headers, 'retry-after'), now);
  const requestId = body ? scalar(body.request_id) : undefined;

  const wait = retryAfter
    ? `wait at least ${retryAfter} seconds before trying again`
    : 'try again later, not right away';
  const lead = tiktok
    ? `TikTok 平台限频，请稍后再试 (TikTok rate limit: HTTP ${result.status_code}${providerCode !== undefined ? ` / code ${providerCode}` : ''}${tiktokLimited ? ', shared app-group rate limit' : ''}).`
    : `The provider is rate-limiting this app (HTTP ${result.status_code}${providerCode !== undefined ? ` / code ${providerCode}` : ''}); please try again later.`;
  const message = `${lead} It was NOT retried because of the rate limit. `
    + `Tell the user the platform is limiting requests and ${wait}; do not retry in a loop or call other actions of this app to work around it.`
    + (requestId !== undefined ? ` Quote request_id ${requestId} when reporting it to the platform.` : '');

  const rateLimit = { message, retried: false };
  if (retryAfter !== undefined) rateLimit.retry_after_seconds = retryAfter;
  if (providerCode !== undefined) rateLimit.provider_code = providerCode;
  if (requestId !== undefined) rateLimit.provider_request_id = requestId;
  return { ...result, rate_limit: rateLimit };
}
