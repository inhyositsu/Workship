// Anthropic Messages API adapter.
//
// https://docs.anthropic.com/en/api/messages-streaming
//
// Stream events of interest:
//   - content_block_delta with delta.type === 'text_delta'
//   - message_stop ends the stream
//
// The API version header is pinned to 2023-06-01 (current stable).
// Upgrading is an adapter change, not a user-settable knob, to avoid
// users typing random version strings.

const { parseSSE } = require('./_sse_helper');

async function* chat({ baseUrl, apiKey, model, messages, signal }) {
  const url = `${baseUrl}/v1/messages`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      stream: true,
      messages,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`anthropic ${res.status}: ${errText.slice(0, 500)}`);
  }
  for await (const payload of parseSSE(res.body)) {
    if (payload === '[DONE]') break;
    let ev;
    try { ev = JSON.parse(payload); } catch { continue; }
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      if (typeof ev.delta.text === 'string') yield ev.delta.text;
    } else if (ev.type === 'message_stop') {
      break;
    } else if (ev.type === 'error') {
      throw new Error(`anthropic stream error: ${ev.error?.message || 'unknown'}`);
    }
  }
}

module.exports = { chat };
