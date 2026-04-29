// In-memory PAT cache(SPEC §10.1)。
//
// Workship 從不 persist GitHub credential。Process 記憶體裡只留一個
// slot(單人使用,無多 tenant)+ 30min TTL。重啟 process 就消失。
//
// 使用:
//   storePat(token)   → 存進 cache,自動 30min 後清掉
//   getPat()          → 若還活著回 token,否則 null
//   clearPat()        → 立即清除(使用在 401/403 回應之後)

let slot = null;    // { token, expiresAt (ms) }
let timer = null;

const TTL_MS = 30 * 60 * 1000;

function storePat(token) {
  clearPat();
  slot = { token, expiresAt: Date.now() + TTL_MS };
  timer = setTimeout(() => {
    // Only clear if it's still the same token (defensive)
    if (slot?.token === token) clearPat();
  }, TTL_MS);
  // Don't keep process alive just for this cache
  if (timer.unref) timer.unref();
}

function getPat() {
  if (!slot) return null;
  if (slot.expiresAt < Date.now()) {
    clearPat();
    return null;
  }
  return slot.token;
}

function clearPat() {
  slot = null;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function remainingSec() {
  if (!slot) return 0;
  return Math.max(0, Math.floor((slot.expiresAt - Date.now()) / 1000));
}

module.exports = { storePat, getPat, clearPat, remainingSec };
