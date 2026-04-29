// Google Gemini (Generative Language API) adapter.
//
// https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
//
// Streaming via `?alt=sse` returns standard SSE frames whose data payload is
// a GenerateContentResponse JSON. Text deltas live at
//   candidates[0].content.parts[*].text
//
// Role mapping: Gemini uses role='user' | 'model' (no 'assistant', no 'system'
// inside contents). System messages are lifted into systemInstruction.

const { parseSSE } = require('./_sse_helper');

function toGeminiPayload(messages) {
  const systemParts = [];
  const contents = [];
  for (const m of messages) {
    const text = typeof m.content === 'string' ? m.content : '';
    if (!text) continue;
    if (m.role === 'system') {
      systemParts.push({ text });
      continue;
    }
    const role = m.role === 'assistant' ? 'model' : 'user';
    contents.push({ role, parts: [{ text }] });
  }
  const payload = { contents };
  if (systemParts.length) {
    payload.systemInstruction = { parts: systemParts };
  }
  return payload;
}

async function* chat({ baseUrl, apiKey, model, messages, signal }) {
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(toGeminiPayload(messages)),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`gemini ${res.status}: ${errText.slice(0, 500)}`);
  }
  for await (const payload of parseSSE(res.body)) {
    if (payload === '[DONE]') break;
    let ev;
    try { ev = JSON.parse(payload); } catch { continue; }
    if (ev.error) {
      throw new Error(`gemini stream error: ${ev.error.message || 'unknown'}`);
    }
    const parts = ev.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (typeof p.text === 'string' && p.text.length) yield p.text;
      }
    }
  }
}

module.exports = { chat };
