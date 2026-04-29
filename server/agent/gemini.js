// Gemini tool-use loop for the chat agent.
//
// Uses Generative Language API non-streaming `:generateContent`. Gemini returns
// `candidates[0].content.parts[]` where each part is either `{text}` or
// `{functionCall: {name, args}}`. Tool results are posted back as a user-role
// content with `{functionResponse: {name, response}}` parts.
//
// Role mapping: user → user, assistant → model, system → systemInstruction.
// Gemini does not emit a call id, so we synthesize one for the UI.

const { toolSchemasAnthropic, executeTool, getAgentSystemPrompt } = require('./tools');

const MAX_ITERS       = 10;
const PREVIEW_CHARS   = 400;
const TOOL_RESULT_CAP = 40_000;

function previewOf(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  return s.length <= PREVIEW_CHARS ? s : s.slice(0, PREVIEW_CHARS) + '…';
}

function toolResponsePayload(obj) {
  // Gemini functionResponse requires a JSON object (not string) in `response`.
  if (obj == null) return { result: null };
  if (typeof obj === 'string') {
    const clipped = obj.length <= TOOL_RESULT_CAP ? obj : obj.slice(0, TOOL_RESULT_CAP) + '\n…[truncated]';
    return { result: clipped };
  }
  const asStr = JSON.stringify(obj);
  if (asStr.length <= TOOL_RESULT_CAP) return obj;
  // Too large — collapse to truncated string form so we don't blow the context.
  return { result: asStr.slice(0, TOOL_RESULT_CAP) + '\n…[truncated]' };
}

function toGeminiTools() {
  // Reuse the Anthropic-flavoured shape (name / description / input_schema);
  // the JSON-Schema subset we use is accepted as OpenAPI parameters too.
  const decls = toolSchemasAnthropic().map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  }));
  return [{ functionDeclarations: decls }];
}

function toGeminiContents(messages) {
  const systemParts = [];
  const contents = [];
  for (const m of messages) {
    const text = typeof m.content === 'string' ? m.content : '';
    if (m.role === 'system') {
      if (text) systemParts.push({ text });
      continue;
    }
    if (!text) continue;
    const role = m.role === 'assistant' ? 'model' : 'user';
    contents.push({ role, parts: [{ text }] });
  }
  return { contents, systemParts };
}

async function* agentChat({ baseUrl, apiKey, model, messages, signal }) {
  const tools = toGeminiTools();
  const { contents: working, systemParts } = toGeminiContents(messages);
  // Always prepend the agent system prompt before any caller-supplied system parts.
  systemParts.unshift({ text: getAgentSystemPrompt() });

  for (let iter = 0; iter < MAX_ITERS; iter++) {
    const body = {
      contents: working,
      tools,
    };
    if (systemParts.length) body.systemInstruction = { parts: systemParts };

    const res = await fetch(
      `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`gemini ${res.status}: ${errText.slice(0, 500)}`);
    }
    const payload = await res.json();
    const parts = payload.candidates?.[0]?.content?.parts || [];

    // Emit text parts in order so the UI can keep streaming-like ordering.
    const functionCalls = [];
    for (const p of parts) {
      if (typeof p.text === 'string' && p.text.length) {
        yield { text: p.text };
      } else if (p.functionCall) {
        functionCalls.push(p.functionCall);
      }
    }

    if (functionCalls.length === 0) return;

    // Record the assistant turn (model role) including its functionCall parts.
    working.push({
      role: 'model',
      parts: parts.filter(p => p.text || p.functionCall),
    });

    // Execute each call, stream events, and post results back as a single
    // user-role content with one functionResponse part per call.
    const responseParts = [];
    for (let i = 0; i < functionCalls.length; i++) {
      const fc = functionCalls[i];
      const name = fc.name;
      const input = fc.args || {};
      const id = `${iter}-${i}-${name}`;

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
      responseParts.push({
        functionResponse: {
          name,
          response: toolResponsePayload(output),
        },
      });
    }

    working.push({ role: 'user', parts: responseParts });
  }

  yield { text: `\n[agent loop hit max iterations (${MAX_ITERS})]` };
}

module.exports = { agentChat };
