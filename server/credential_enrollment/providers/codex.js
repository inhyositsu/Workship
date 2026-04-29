const pool = require('../../codex_credential_pool');

const id = 'codex';
const label = 'Codex';
const authPath = '/home/worker/.codex/auth.json';
const loginHint = 'codex login --device-auth';
const publicSlotPath = '/codex-credentials';
const supportsDeviceCode = true;
const deviceCodeTtlSeconds = 15 * 60;
const enrollmentUi = {
  title: 'Codex 登入憑證',
  description: '使用 Codex 官方 device auth。Workship 只會在登入完成後匯入 auth.json 到 credential slot。',
  pendingText: '正在啟動 Codex 登入流程，稍候會顯示授權網址與機器碼。',
  instructionText: '請在瀏覽器開啟上方網址並輸入機器碼。登入完成後本頁會自動偵測、匯入憑證並銷毀登入 runtime。',
  importedText: 'Codex auth.json 已匯入 credential slot，登入 runtime 已關閉。',
  stoppedText: '目前 Codex 登入 runtime 已關閉，沒有繼續佔用 VM。需要時可以重新產生機器碼。',
  restartLabel: '重新產生機器碼',
  cancelConfirm: '確定要停止並銷毀目前 Codex 登入 VM?',
  urlLabel: 'Codex 授權網址',
  codeLabel: '機器碼',
  credentialFileLabel: 'auth.json',
  requiresCode: true,
  requiresToken: false,
};
const helpMd = [
  '1. 開啟登入憑證專用的終端機，並在其中執行 `codex login --device-auth`。',
  '2. 複製終端顯示的 device code，並用你的本機瀏覽器開啟 Codex 提供的驗證網址。',
  '3. 在瀏覽器完成官方登入與授權後，回到 Workship terminal 等待 CLI 寫入 auth file。',
  '4. 完成官方登入流程後，保持終端開啟。',
  '5. Workship 只會讀取 `/home/worker/.codex/auth.json`，不會顯示內容。',
].join('\n');

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function parseDeviceAuth(text, session) {
  const clean = stripAnsi(text);
  const urlMatch = clean.match(/https:\/\/auth\.openai\.com\/codex\/device\b/);
  const codeMatch = clean.match(/\b([A-Z0-9]{4}-[A-Z0-9]{5})\b/);
  if (!urlMatch || !codeMatch) {
    return {
      ready: false,
      url: null,
      code: null,
      expires_at: null,
    };
  }
  return {
    ready: true,
    url: urlMatch[0],
    code: codeMatch[1],
    expires_at: (session?.updated_at || session?.created_at || Math.floor(Date.now() / 1000)) + deviceCodeTtlSeconds,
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
    has_auth: Boolean(row.auth_json),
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
    throw new Error('no available Codex credential slot');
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
  deviceCodeTtlSeconds,
  enrollmentUi,
  helpMd,
  parseDeviceAuth,
  validate,
  importToSlot,
};
