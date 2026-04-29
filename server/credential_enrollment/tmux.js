function sessionIdSuffix(rawId) {
  return String(rawId || '')
    .replace(/[^a-zA-Z0-9-]/g, '')
    .replace(/^(?:enroll-)+/, '')
    .slice(0, 8);
}

function enrollmentTmuxSessionName(sessionId) {
  const suffix = sessionIdSuffix(sessionId);
  return suffix ? `enroll-${suffix}` : 'enroll';
}

module.exports = {
  enrollmentTmuxSessionName,
};
