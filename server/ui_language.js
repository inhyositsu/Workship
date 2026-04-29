const COOKIE_NAME = 'workship_ui_lang';
const DEFAULT_LANG = 'zh-TW';
const SUPPORTED = new Set(['zh-TW', 'en']);

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    out[key] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function normalizeLang(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'en' || raw === 'english') return 'en';
  if (raw === 'zh' || raw === 'zh-tw' || raw === 'tw' || raw === '繁體中文') return 'zh-TW';
  return '';
}

function getLanguage(req) {
  const queryLang = normalizeLang(req?.query?.lang);
  if (queryLang) return queryLang;
  const cookieLang = normalizeLang(parseCookies(req?.headers?.cookie || '')[COOKIE_NAME]);
  return cookieLang || DEFAULT_LANG;
}

function hasLanguageCookie(req) {
  return Boolean(normalizeLang(parseCookies(req?.headers?.cookie || '')[COOKIE_NAME]));
}

function setCookie(res, cookie) {
  const prior = res.getHeader('Set-Cookie');
  if (!prior) return res.setHeader('Set-Cookie', cookie);
  if (Array.isArray(prior)) return res.setHeader('Set-Cookie', [...prior, cookie]);
  return res.setHeader('Set-Cookie', [prior, cookie]);
}

function setLanguageCookie(req, res, lang) {
  const normalized = normalizeLang(lang) || DEFAULT_LANG;
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(normalized)}`,
    'Path=/',
    'Max-Age=31536000',
    'SameSite=Lax',
  ];
  if (process.env.WORKSHIP_COOKIE_SECURE === '1' || Boolean(req?.secure)) attrs.push('Secure');
  setCookie(res, attrs.join('; '));
  return normalized;
}

function languageFromRequest(req, res = null) {
  const queryLang = normalizeLang(req?.query?.lang);
  if (queryLang && res) return setLanguageCookie(req, res, queryLang);
  return getLanguage(req);
}

function pick(lang, zh, en) {
  return lang === 'en' ? en : zh;
}

module.exports = {
  COOKIE_NAME,
  DEFAULT_LANG,
  SUPPORTED,
  normalizeLang,
  getLanguage,
  hasLanguageCookie,
  setLanguageCookie,
  languageFromRequest,
  pick,
};
