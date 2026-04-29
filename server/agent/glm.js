// GLM (z.ai) tool-use loop for the chat agent.
//
// Z.ai exposes an OpenAI-compatible /chat/completions endpoint that
// accepts `tools` (function schemas) and returns
// `choices[0].message.tool_calls` with {id, function:{name, arguments}}
// where arguments is a JSON string. This adapter mirrors the structure
// of agent/anthropic.js and agent/ollama.js: stream=false per
// iteration, append assistant + tool role turns, loop until the model
// stops requesting tool calls.
//
// Reasoning / thinking fields (if any) are intentionally ignored; the
// chat UI doesn't surface them for this provider in this iteration.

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

async function* agentChat({ baseUrl, apiKey, model, messages, signal }) {
  const tools = toolSchemasOpenAI();
  const working = messages.some(m => m.role === 'system')
    ? messages.map(m => ({ ...m }))
    : [{ role: 'system', content: getAgentSystemPrompt() }, ...messages.map(m => ({ ...m }))];

  for (let iter = 0; iter < MAX_ITERS; iter++) {
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({
        model,
        stream: false,
        tools,
        messages: working,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`glm ${res.status}: ${errText.slice(0, 500)}`);
    }
    const body = await res.json();
    const choice = body.choices?.[0] || {};
    const msg    = choice.message || {};
    const finish = choice.finish_reason;

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (calls.length === 0) {
      // Final assistant turn (no more tool requests). Yield text once.
      if (typeof msg.content === 'string' && msg.content.length) {
        yield { text: msg.content };
      }
      return;
    }

    // Preserve the full assistant turn (text + tool_calls) so the next
    // request can reference tool_call ids.
    working.push({
      role: 'assistant',
      content: typeof msg.content === 'string' ? msg.content : '',
      tool_calls: calls,
    });

    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      const name = tc.function?.name;
      const input = coerceArgs(tc.function?.arguments);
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
        tool_call_id: id,
        content: toolResultPayload(output),
      });
    }

    if (finish === 'stop') return;
  }

  yield { text: `\n[agent loop hit max iterations (${MAX_ITERS})]` };
}

module.exports = { agentChat };
