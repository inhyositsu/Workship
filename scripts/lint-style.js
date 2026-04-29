#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const VIEWS = path.join(ROOT, 'server', 'views');
const UI_PARTIALS = path.join(VIEWS, 'partials', 'ui');
const COMPONENTS_CSS = path.join(ROOT, 'web', 'public', 'css', 'components.css');
const STRICT = process.argv.includes('--strict');

const violations = [];

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, files);
    else files.push(p);
  }
  return files;
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

function isUiPartial(file) {
  return file.startsWith(UI_PARTIALS + path.sep);
}

function isExemptView(file) {
  const r = rel(file);
  return r.startsWith('server/views/auth/') || isUiPartial(file);
}

function add(rule, file, line, snippet) {
  violations.push({ rule, file: rel(file), line, snippet: String(snippet || '').trim().slice(0, 180) });
}

const semantics = require(path.join(ROOT, 'server', 'ui', 'semantics'));
const knownStatuses = new Set(Object.keys(semantics.STATUS));
const knownHues = semantics.HUES;
const knownBadgeKinds = new Set(Object.keys(semantics.BADGE));

function mappedClassToken(token) {
  if (token === 'status') return token;
  if (token.startsWith('status--') && knownHues.has(token.slice('status--'.length))) return token;
  if (token.startsWith('status-') && knownStatuses.has(token.slice('status-'.length))) return token;
  if (token.startsWith('badge--')) {
    const rest = token.slice('badge--'.length);
    const kind = rest.split('-')[0];
    if (knownBadgeKinds.has(kind) || knownHues.has(rest)) return token;
  }
  if (['tl-active', 'tl-done', 'tl-fail', 'tl-wait', 'tl-neutral'].includes(token)) return token;
  if (['tl--active', 'tl--done', 'tl--fail', 'tl--wait', 'tl--neutral'].includes(token)) return token;
  return null;
}

for (const file of walk(VIEWS).filter((f) => f.endsWith('.ejs'))) {
  if (isExemptView(file)) continue;
  const src = fs.readFileSync(file, 'utf8');
  const lines = src.split('\n');
  lines.forEach((line, index) => {
    if (/\bstyle\s*=\s*"/.test(line)) add('no-inline-style', file, index + 1, line);
  });

  const re = /<\s*[a-zA-Z0-9:-]+\b[^>]*\bclass\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = re.exec(src)) !== null) {
    const cls = match[1];
    if (cls.includes('<%')) continue;
    const flagged = cls.split(/\s+/).map(mappedClassToken).find(Boolean);
    if (flagged) {
      const line = src.slice(0, match.index).split('\n').length;
      add('no-hand-rolled-semantic-class', file, line, `class="${cls}" token=${flagged}`);
    }
  }
}

if (fs.existsSync(COMPONENTS_CSS)) {
  const src = fs.readFileSync(COMPONENTS_CSS, 'utf8');
  src.split('\n').forEach((line, index) => {
    const stripped = line.replace(/\/\*.*?\*\//g, '');
    if (/#(?:[0-9a-fA-F]{3,8})\b/.test(stripped) ||
        /\brgba?\s*\(/.test(stripped) ||
        /\bhsla?\s*\(/.test(stripped) ||
        /\boklch\s*\(/.test(stripped) ||
        /\boklab\s*\(/.test(stripped) ||
        /\blch\s*\(/.test(stripped) ||
        /\blab\s*\(/.test(stripped)) {
      add('no-hardcoded-color-in-components', COMPONENTS_CSS, index + 1, line);
    }
  });
}

if (violations.length === 0) {
  console.log('lint:style — OK');
  process.exit(0);
}

const byRule = violations.reduce((acc, v) => {
  (acc[v.rule] ||= []).push(v);
  return acc;
}, {});

console.log(`lint:style — ${violations.length} violation(s)${STRICT ? '' : ' (report mode)'}`);
for (const [rule, items] of Object.entries(byRule)) {
  console.log(`\n[${rule}] ${items.length}`);
  for (const item of items.slice(0, 80)) {
    console.log(`  ${item.file}:${item.line}  ${item.snippet}`);
  }
  if (items.length > 80) console.log(`  ... ${items.length - 80} more`);
}

if (!STRICT) {
  console.log('\nRun `npm run lint:style:strict` after the legacy view sweep to fail on these.');
}

process.exit(STRICT ? 1 : 0);
