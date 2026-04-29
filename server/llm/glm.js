// GLM (z.ai) chat adapter — OpenAI-compatible Chat Completions over SSE.
//
// Z.ai's OpenAI-compatible base URL already includes the API version
// segment (e.g. https://api.z.ai/api/paas/v4), so the chat endpoint is
// `<baseUrl>/chat/completions` rather than `/v1/chat/completions` like
// vanilla openai_compat assumes. That's the only reason this isn't a
// straight reuse of openai_compat.js.

const { parseSSE } = require('./_sse_helper');

async function* chat({ baseUrl, apiKey, model, messages, signal }) {
  const url = `${baseUrl}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify({
      model,
      stream: true,
      messages,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`glm ${res.status}: ${errText.slice(0, 500)}`);
  }
  for await (const payload of parseSSE(res.body)) {
    if (payload === '[DONE]') break;
    let ev;
    try { ev = JSON.parse(payload); } catch { continue; }
    const delta = ev.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta.length) yield delta;
    if (ev.choices?.[0]?.finish_reason) break;
  }
}

module.exports = { chat };
