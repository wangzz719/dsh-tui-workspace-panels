/** Pure async admission gate; cancellation clears pending even when old work settles later. */
export function createRequestLane() {
  let serial = 0;
  let active = null;
  return Object.freeze({
    begin(scope) { active = Object.freeze({ serial: ++serial, scope }); return active; },
    accepts(token, scope) { return active === token && token.scope === scope; },
    finish(token, scope) { if (active !== token || token.scope !== scope) return false; active = null; return true; },
    cancel() { serial += 1; active = null; },
    pending() { return active !== null; },
  });
}
export function listNotice(value, english = false) {
  return [value.truncated ? (english ? 'Truncated' : '截断') : '', value.blocked ? (english ? `Hidden ${value.blocked}` : `隐藏${value.blocked}`) : ''].filter(Boolean).join(' · ');
}
