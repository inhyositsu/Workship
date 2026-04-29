// Ollama tool-use loop for the chat agent.
//
// Ollama's /api/chat accepts `tools` (OpenAI-style function schemas) and
// returns `message.tool_calls` with {function: {name, arguments}}.
// Arguments come back as an *object* (not a JSON string) in current
// Ollama versions — we tolerate both shapes defensively.
//
// Runs stream=false per iteration (same rationale as the Anthropic
// loop). Requires a tool-capable model — llama3.1 / llama3.2 /
// qwen2.5 / mistral-nemo etc. Older / small models will silently
// ignore the tools field and just produce prose.

const { toolSchemasOpenAI, executeTool, getAgentSystemPrompt } = require('./tools');

const MAX_ITERS       = 10;
const PREVIEW_CHARS   = 400;
const TOOL_RESULT_CAP = 40_000;

function previewOf(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  return s.length <= PREVIEW_CHARS ? s : s.slice(0, PREVIEW_CHARS) + '…';
}

function toolResultPayload(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return s.length <= TOOL_RESULT_CAP ? s : s.slice(0, TOOL_RESULT_CAP) + '\n…[truncated for model]';
}

function coerceArgs(raw) {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return {};
}

// Cache think support per model name across this process lifetime. We start
// optimistic; a 400 "does not support thinking" response flips us to false
// and every subsequent call skips the field (avoids repeated 400s).
const thinkSupport = new Map();

async function* agentChat({ baseUrl, model, messages, signal }) {
  const tools = toolSchemasOpenAI();
  const working = messages.some(m => m.role === 'system')
    ? messages.map(m => ({ ...m }))
    : [{ role: 'system', content: getAgentSystemPrompt() }, ...messages.map(m => ({ ...m }))];

  for (let iter = 0; iter < MAX_ITERS; iter++) {
    const wantThink = thinkSupport.get(model) !== false;
    const buildBody = (withThink) => JSON.stringify({
      model,
      stream: false,
      ...(withThink ? { think: true } : {}),
      keep_alive: '30m',
      tools,
      messages: working,
    });
    let res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: buildBody(wantThink),
    });
    if (!res.ok && res.status === 400 && wantThink) {
      const errText = await res.text().catch(() => '');
      if (/does not support thinking/i.test(errText)) {
        thinkSupport.set(model, false);
        res = await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: buildBody(false),
        });
      } else {
        throw new Error(`ollama 400: ${errText.slice(0, 500)}`);
      }
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`ollama ${res.status}: ${errText.slice(0, 500)}`);
    }
    if (wantThink && !thinkSupport.has(model)) thinkSupport.set(model, true);
    const body = await res.json();
    const msg = body.message || {};

    if (typeof msg.thinking === 'string' && msg.thinking.length) {
      yield { thinking: msg.thinking };
    }
    if (typeof msg.content === 'string' && msg.content.length) {
      yield { text: msg.content };
    }

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length === 0) return;

    // Preserve the full assistant turn so the next request can see the
    // prior tool_calls alongside the tool role responses.
    working.push({
      role: 'assistant',
      content: msg.content || '',
      tool_calls: calls,
    });

    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      const name = tc.function?.name;
      const input = coerceArgs(tc.function?.arguments);
      // Ollama doesn't always return a tool_call id — synthesize one so
      // the UI can pair tool_call with tool_result.
      const id = tc.id || `${iter}-${i}-${name}`;

      yield { tool_call: { id, name, input } };
      let output, errMsg = null;
      try {
        output = await executeTool(name, input);
      } catch (err) {
        errMsg = err && err.message ? err.message : String(err);
        output = { error: errMsg };
      }
      yield {
        tool_result: {
          id,
          preview: previewOf(output),
          error: errMsg,
          truncated: !!output?.truncated,
        },
      };
      working.push({
        role: 'tool',
        content: toolResultPayload(output),
      });
    }
  }

  yield { text: `\n[agent loop hit max iterations (${MAX_ITERS})]` };
}

module.exports = { agentChat };
