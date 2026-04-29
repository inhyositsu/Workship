// Pre-dispatch sibling-repo check, driven by per-mirror declarations in the
// `mirrors.required_siblings_json` column (migration 017).
//
// Why Workship-side declaration instead of scanning build files:
//   - AI orchestrators on Mac sometimes forget to list required siblings
//     in the `resources` payload even when SKILL.md tells them to. We want
//     a hard block at dispatch, not a failure discovered after CT spin-up.
//   - Scanning CMakeLists.txt / go.mod / etc. either misses indirect refs
//     (set(...) + add_subdirectory(${VAR})) or over-catches optional tools
//     (find_path with fallbacks). Neither precision is what we need.
//   - A per-mirror manifest is deterministic, cheap, and user-maintained
//     alongside the mirror itself.
//
// The primary repo is `resolvedRepoNames[0]` by convention. Non-primary
// repos' declarations are not consulted — they can declare their own
// required siblings for when they're used as primary elsewhere.
//
// Pure function; the caller passes a `getMirror(name) -> row|null` lookup
// so this module stays decoupled from the DB layer.

'use strict';

// Parse the stored JSON array. Tolerates null / malformed (returns []).
function parseRequired(json) {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr.filter(s => typeof s === 'string' && s.length > 0);
  } catch { return []; }
}

// Check that every sibling declared by the primary mirror is present in
// `resolvedRepoNames`.
//
// Params:
//   resolvedRepoNames: string[] — resources order matters; [0] is primary.
//   getMirror        : (name) => { required_siblings_json } | null
//
// Returns:
//   { ok: true,  primary, required: [] }              — no siblings declared
//   { ok: true,  primary, required: [...] }           — all present
//   { ok: false, primary, required: [...], missing }  — some missing
//   { ok: true,  primary: null, required: [] }        — no primary / unknown
function checkRequiredSiblings({ resolvedRepoNames, getMirror }) {
  if (!Array.isArray(resolvedRepoNames) || resolvedRepoNames.length === 0) {
    return { ok: true, primary: null, required: [] };
  }
  const names = resolvedRepoNames.filter(Boolean);
  if (names.length === 0) {
    return { ok: true, primary: null, required: [] };
  }
  const primary = names[0];
  const row = typeof getMirror === 'function' ? getMirror(primary) : null;
  if (!row) {
    // Primary mirror not registered — nothing to enforce. The
    // unknown-resources path in the caller handles the "bad name" case.
    return { ok: true, primary, required: [] };
  }
  const required = parseRequired(row.required_siblings_json);
  if (required.length === 0) {
    return { ok: true, primary, required: [] };
  }
  const present = new Set(names);
  const missing = required.filter(r => !present.has(r));
  if (missing.length === 0) {
    return { ok: true, primary, required };
  }
  return { ok: false, primary, required, missing };
}

const MISSING_HINT =
  'Primary mirror 宣告了這些 required siblings,請把它們加進 resources;' +
  '若宣告本身有誤,到 /mirrors 編輯 primary 的 required siblings。';

function buildMissingResponseBody(result) {
  return {
    error: 'missing_sibling_repos',
    primary: result.primary,
    required: result.required,
    missing: result.missing,
    hint: MISSING_HINT,
  };
}

module.exports = {
  checkRequiredSiblings,
  buildMissingResponseBody,
  parseRequired,
  MISSING_HINT,
};
