const liveAgentRuntime = require('./live_agent_runtime');

function createSession({ title, backend, user }) {
  return liveAgentRuntime.createSession({
    title,
    backend,
    user,
    sessionKind: 'main-agent',
  });
}

function getSession(id) {
  const session = liveAgentRuntime.getSession(id);
  if (!session || session.session_kind !== 'main-agent') return null;
  return session;
}

function listSessions() {
  return liveAgentRuntime.listSessions().filter((session) => session.session_kind === 'main-agent');
}

async function startSession(id) {
  if (!getSession(id)) return null;
  return liveAgentRuntime.startSession(id);
}

async function stopSession(id) {
  if (!getSession(id)) return null;
  return liveAgentRuntime.stopSession(id);
}

async function deleteSession(id) {
  if (!getSession(id)) return null;
  return liveAgentRuntime.deleteSession(id);
}

module.exports = {
  createSession,
  startSession,
  stopSession,
  deleteSession,
  getSession,
  listSessions,
};
