const express = require('express');
const uiAuth = require('../ui_auth');
const { setSetting } = require('../settings');
const { getSetupState } = require('../setup_readiness');
const uiLanguage = require('../ui_language');

const router = express.Router();

function isTruthy(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function wantsDebug(req) {
  return isTruthy(req.query?.debug) || isTruthy(req.query?.force) || isTruthy(req.body?.debug);
}

function renderSetup(req, res, status = 200, error = '') {
  const debug = wantsDebug(req);
  const lang = uiLanguage.languageFromRequest(req, res);
  const state = getSetupState({ debug });
  if (state.completed_at && !debug) {
    return res.redirect('/');
  }
  return res.status(status).render('setup/index', {
    title: uiLanguage.pick(lang, '設定', 'Setup'),
    setupState: state,
    debug,
    lang,
    error,
  });
}

router.get('/', (req, res) => renderSetup(req, res));

function renderDockerSocketConfirm(req, res, status = 200, error = '') {
  const debug = wantsDebug(req);
  const lang = uiLanguage.languageFromRequest(req, res);
  const state = getSetupState({ debug });
  if (state.docker_socket_ack_at) {
    return res.redirect(debug ? '/setup?debug=1' : '/setup');
  }
  return res.status(status).render('setup/docker-socket', {
    title: uiLanguage.pick(lang, 'Docker socket 信任', 'Docker socket trust'),
    setupState: state,
    debug,
    lang,
    error,
  });
}

router.get('/docker-socket', (req, res) => renderDockerSocketConfirm(req, res));

router.post('/docker-socket/confirm', uiAuth.csrfProtection, (req, res) => {
  if (!isTruthy(req.body?.docker_socket_trust)) {
    const lang = uiLanguage.languageFromRequest(req, res);
    return renderDockerSocketConfirm(req, res, 400, uiLanguage.pick(lang, '請先勾選同意後再提交。', 'Please check the agreement before continuing.'));
  }
  setSetting('setup_docker_socket_ack_at', String(Math.floor(Date.now() / 1000)));
  return res.redirect(wantsDebug(req) ? '/setup?debug=1' : '/setup');
});

router.post('/complete', uiAuth.csrfProtection, (req, res) => {
  const lang = uiLanguage.languageFromRequest(req, res);
  const state = getSetupState({ debug: wantsDebug(req) });
  if (!state.can_complete) {
    return renderSetup(req, res, 400, uiLanguage.pick(lang, 'Setup 尚未準備完成，請先處理阻擋項目。', 'Setup is not ready. Resolve the blocking items first.'));
  }
  setSetting('setup_completed_at', String(Math.floor(Date.now() / 1000)));
  return res.redirect('/');
});

module.exports = router;
