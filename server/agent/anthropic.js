// Anthropic tool-use loop for the chat agent.
//
// Non-streaming per iteration (stream=false) for implementation
// simplicity. The route layer turns the yielded events into SSE frames
// so the browser can render incrementally across iterations.
//
// Yields objects of shape:
//   { text: string }                                  incremental assistant prose
//   { tool_call: { id, name, input } }                before executing a tool
//   { tool_result: { id, preview, error?, truncated? } } after executing
//
// Loops until stop_reason !== 'tool_use' or MAX_ITERS reached.

const { toolSchemasAnthropic, executeTool, getAgentSystemPrompt } = require('./tools');

const MAX_ITERS        = 10;
const MAX_TOKENS       = 4096;
const PREVIEW_CHARS    = 400;  // how much of tool output the UI sees
const TOOL_RESULT_CAP  = 40_000; // char cap for what goes back to the model

function previewOf(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  if (s.length <= PREVIEW_CHARS) return s;
  return s.slice(0, PREVIEW_CHARS) + '…';
}

function toolResultPayload(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
  if (s.length <= TOOL_RESULT_CAP) return s;
  return s.slice(0, TOOL_RESULT_CAP) + '\n…[truncated for model]';
}

async function* agentChat({ baseUrl, apiKey, model, messages, signal }) {
  const tools = toolSchemasAnthropic();
  // Anthropic takes system as a top-level field. Pull any system messages
  // out of `messages` and concat with our agent prompt.
  const systemFromMsgs = messages
    .filter(m => m.role === 'system' && typeof m.content === 'string')
    .map(m => m.content)
    .join('\n\n');
  const agentPrompt = getAgentSystemPrompt();
  const system = systemFromMsgs
    ? `${agentPrompt}\n\n${systemFromMsgs}`
    : agentPrompt;
  // Work on a local copy — we append assistant + tool_result turns.
  const working = messages.filter(m => m.role !== 'system').map(m => ({ ...m }));

  for (let iter = 0; iter < MAX_ITERS; iter++) {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: MAX_TOKENS,
        system,
        tools,
        messages: working,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`anthropic ${res.status}: ${errText.slice(0, 500)}`);
    }
    const body = await res.json();

    // Emit any text the model produced this turn.
    for (const block of body.content || []) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length) {
        yield { text: block.text };
      }
    }

    if (body.stop_reason !== 'tool_use') return;

    // Preserve the full assistant turn (including tool_use blocks) so the
    // next request can reference tool_use_ids.
    working.push({ role: 'assistant', content: body.content });

    const toolUses = (body.content || []).filter(b => b.type === 'tool_use');
    const resultBlocks = [];
    for (const tu of toolUses) {
      yield { tool_call: { id: tu.id, name: tu.name, input: tu.input } };
      let output, errMsg = null;
      try {
        output = await executeTool(tu.name, tu.input);
      } catch (err) {
        errMsg = err && err.message ? err.message : String(err);
        output = { error: errMsg };
      }
      yield {
        tool_result: {
          id: tu.id,
          preview: previewOf(output),
          error: errMsg,
          truncated: !!output?.truncated,
        },
      };
      resultBlocks.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: toolResultPayload(output),
        is_error: !!errMsg,
      });
    }
    working.push({ role: 'user', content: resultBlocks });
  }

  yield { text: `\n[agent loop hit max iterations (${MAX_ITERS})]` };
}

module.exports = { agentChat };
