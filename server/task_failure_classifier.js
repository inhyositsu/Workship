function normalizeText(value) {
  return String(value || '').toLowerCase();
}

const RULES = [
  {
    code: 'context-window-exceeded',
    label: 'Context window exceeded',
    severity: 'High',
    patterns: [
      'context_length_exceeded',
      'remote compaction failed',
      'error running remote compact task',
      'model_context_window_tokens',
    ],
    advice: [
      'Split the task into smaller slices.',
      'Revise with narrower scope or fewer repos.',
      'Use diff/log budgets and avoid full diff or full test output in agent context.',
    ],
  },
  {
    code: 'agent-stream-disconnected',
    label: 'Agent stream disconnected',
    severity: 'Medium',
    patterns: [
      'stream disconnected before completion',
      'reconnecting... 5/5',
    ],
    advice: [
      'Retry the task if the scope is small.',
      'If it repeats, split the task or reduce prompt/log volume.',
    ],
  },
  {
    code: 'credential-auth-failed',
    label: 'Agent credential/auth failed',
    severity: 'High',
    patterns: [
      '401',
      'unauthorized',
      'invalid api key',
      'authentication failed',
      'invalid_grant',
      'refresh token',
    ],
    advice: [
      'Check the assigned credential slot.',
      'Mark the slot dead or refresh auth if the provider rejected it.',
    ],
  },
];

function classifyFailure(errorText) {
  const text = normalizeText(errorText);
  if (!text) {
    return {
      code: null,
      label: null,
      severity: null,
      advice: [],
      matched: false,
    };
  }

  for (const rule of RULES) {
    if (rule.patterns.some((p) => text.includes(p))) {
      return {
        code: rule.code,
        label: rule.label,
        severity: rule.severity,
        advice: rule.advice,
        matched: true,
      };
    }
  }

  return {
    code: 'agent-failed',
    label: 'Agent failed',
    severity: 'Medium',
    advice: ['Inspect task logs and reviewer output for the underlying cause.'],
    matched: false,
  };
}

module.exports = {
  classifyFailure,
};
