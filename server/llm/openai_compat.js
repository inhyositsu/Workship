// OpenAI-compatible Chat Completions adapter.
//
// Works against https://api.openai.com, LM Studio, llama.cpp server,
// vLLM, Together, etc. — anything that speaks /v1/chat/completions with
// SSE streaming.
//
// If apiKey is empty the Authorization header is omitted; some local
// servers reject any Bearer prefix, and others don't care either way.

const { parseSSE } = require('./_sse_helper');

async function* chat({ baseUrl, apiKey, model, messages, signal }) {
  const url = `${baseUrl}/v1/chat/completions`;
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
    throw new Error(`openai ${res.status}: ${errText.slice(0, 500)}`);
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
