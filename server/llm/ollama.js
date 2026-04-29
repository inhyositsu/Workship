// Ollama chat adapter.
//
// https://github.com/ollama/ollama/blob/main/docs/api.md#generate-a-chat-completion
//
// Response format is NDJSON (not SSE): one JSON object per line, with
// the final object carrying `done: true`. No auth header — local Ollama
// doesn't implement one; if someone exposes it behind a reverse proxy
// with auth, they can bake it into the base URL as query string (or we
// add a key later).

const { parseNDJSON } = require('./_sse_helper');

async function* chat({ baseUrl, model, messages, signal }) {
  const url = `${baseUrl}/api/chat`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      keep_alive: '30m',
      messages,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ollama ${res.status}: ${errText.slice(0, 500)}`);
  }
  for await (const ev of parseNDJSON(res.body)) {
    const delta = ev.message?.content;
    if (typeof delta === 'string' && delta.length) yield delta;
    if (ev.done) break;
    if (ev.error) throw new Error(`ollama stream error: ${ev.error}`);
  }
}

module.exports = { chat };
