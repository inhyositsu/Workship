const pool = require('../../credential_pool');

const id = 'claude';
const label = 'Claude';
const authPath = '/home/worker/.claude/.credentials.json';
const loginHint = 'claude';
const publicSlotPath = '/credentials';
const supportsDeviceCode = true;
const enrollmentUi = {
  title: 'Claude Code 登入憑證',
  description: '使用 Claude Code 官方 OAuth。Workship 只會在登入完成後匯入 .credentials.json 到 credential slot。',
  pendingText: '正在啟動 Claude Code 登入流程，稍候會顯示授權網址。',
  instructionText: '請在瀏覽器開啟上方網址完成登入。Claude 會給你一段 token，把它貼回本頁送出；成功後本頁會自動偵測、匯入憑證並銷毀登入 runtime。',
  importedText: 'Claude Code .credentials.json 已匯入 credential slot，登入 runtime 已關閉。',
  stoppedText: '目前 Claude Code 登入 runtime 已關閉，沒有繼續佔用 VM。需要時可以重新產生授權網址。',
  restartLabel: '重新產生授權網址',
  cancelConfirm: '確定要停止並銷毀目前 Claude Code 登入 VM?',
  urlLabel: 'Claude 授權網址',
  tokenLabel: '貼回 token',
  tokenPlaceholder: '把 Claude 網頁回傳的 token 貼在這裡',
  tokenSubmitLabel: '送出 token',
  credentialFileLabel: '.credentials.json',
  requiresCode: false,
  requiresToken: true,
};
const helpMd = [
  '1. Workship 會在登入憑證專用 runtime 內執行 `claude`，並自動送出兩次 Enter 進入登入流程。',
  '2. 用你的本機瀏覽器開啟 Claude CLI 顯示的授權網址。',
  '3. Claude 會回傳授權 token；把 token 貼回 Workship 頁面送出。',
  '4. Workship 只會讀取 `/home/worker/.claude/.credentials.json`，不會顯示內容。',
].join('\n');

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function leadingUrlPart(line) {
  return String(line || '').trimStart().match(/^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/)?.[0] || '';
}

function isLikelyPromptWord(value) {
  return /^(paste|enter|copy|open|visit|token|code|authorization|login|browser)$/i.test(value);
}

function extractClaudeAuthUrl(text) {
  const clean = stripAnsi(text).replace(/\r/g, '');
  const prefix = 'https://claude.com/cai/oauth/authorize?';
  const lines = clean.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const start = lines[i].indexOf(prefix);
    if (start < 0) continue;
    let url = leadingUrlPart(lines[i].slice(start));
    for (let next = i + 1; next < lines.length; next += 1) {
      const part = leadingUrlPart(lines[next]);
      if (!part || isLikelyPromptWord(part)) break;
      url += part;
    }
    return url;
  }
  return null;
}

function parseDeviceAuth(text) {
  const clean = stripAnsi(text);
  const url = extractClaudeAuthUrl(clean);
  const tokenPrompt = /paste|enter|code|token|authorization/i.test(clean);
  if (!url) {
    return {
      ready: false,
      url: null,
      code: null,
      expires_at: null,
      requires_token: true,
      token_prompt: tokenPrompt,
    };
  }
  return {
    ready: true,
    url,
    code: null,
    expires_at: null,
    requires_token: true,
    token_prompt: true,
  };
}

function validate(raw) {
  return pool.parseAndValidate(raw);
}

function slotToPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    task_id: row.task_id,
    last_used_at: row.last_used_at,
    last_rotated_at: row.last_rotated_at,
    note: row.note,
    has_credentials: Boolean(row.credentials_json),
  };
}

function pickSlot(targetSlotId) {
  const slots = pool.list();
  if (targetSlotId != null) {
    const selected = slots.find((row) => Number(row.id) === Number(targetSlotId));
    if (!selected) {
      throw new Error(`target slot ${targetSlotId} not found`);
    }
    if (selected.status === 'in-use') {
      const holder = selected.task_id || `live session ${selected.live_session_id}`;
      throw new Error(`target slot ${selected.id} is in-use by ${holder}`);
    }
    return selected;
  }
  const preferred = slots.find((row) => row.status === 'empty')
    || slots.find((row) => row.status === 'dead')
    || slots.find((row) => row.status === 'idle');
  if (!preferred) {
    throw new Error('no available Claude credential slot');
  }
  return preferred;
}

function importToSlot(raw, { targetSlotId } = {}) {
  validate(raw);
  const slot = pickSlot(targetSlotId);
  pool.upsertSlot(slot.id, raw);
  return slotToPublic(pool.getById(slot.id));
}

module.exports = {
  id,
  label,
  authPath,
  loginHint,
  publicSlotPath,
  supportsDeviceCode,
  enrollmentUi,
  helpMd,
  parseDeviceAuth,
  validate,
  importToSlot,
  _extractClaudeAuthUrl: extractClaudeAuthUrl,
};
