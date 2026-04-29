// Shared stream-parsing helpers for LLM adapters.
// Extracted into its own module so adapters can require them without
// pulling index.js (which would cause a circular require since index.js
// requires the adapters).

/**
 * Reads a fetch-style ReadableStream body and yields SSE `data:` payloads
 * as raw strings. Callers JSON.parse themselves because `[DONE]` is not
 * JSON. Multi-line data blocks are joined with \n per spec.
 */
async function* parseSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      const dataLines = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length) yield dataLines.join('\n');
    }
  }
  if (buf.trim().length) {
    const dataLines = [];
    for (const line of buf.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length) yield dataLines.join('\n');
  }
}

/**
 * NDJSON stream reader — one JSON object per line. Used by Ollama.
 */
async function* parseNDJSON(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try { yield JSON.parse(line); } catch { /* skip */ }
    }
  }
  const tail = buf.trim();
  if (tail) {
    try { yield JSON.parse(tail); } catch { /* skip */ }
  }
}

module.exports = { parseSSE, parseNDJSON };
