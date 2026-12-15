import assert from 'node:assert/strict';
import { createRequestLane, listNotice } from './request-state.mjs';

const list = createRequestLane();
const preview = createRequestLane();
const history = createRequestLane();
const rootA = 'root-a|working';
const rootB = 'root-b|commit';
const a = list.begin(rootA);
assert(list.pending());
assert(list.accepts(a, rootA));
assert(!list.accepts(a, rootB));
const b = list.begin(rootB);
assert(!list.accepts(a, rootA));
assert(!list.finish(a, rootA));
assert(list.pending());
assert(list.finish(b, rootB));
assert(!list.pending());

const p = preview.begin(rootA);
preview.cancel();
assert(!preview.pending());
assert(!preview.finish(p, rootA));
assert(!preview.accepts(p, rootA));

const h = history.begin(rootA);
const delayed = Promise.resolve().then(() => history.accepts(h, rootB));
history.cancel();
assert.equal(await delayed, false);
assert(!history.pending());
const h2 = history.begin(rootB);
assert(!history.accepts(h, rootB));
assert(history.finish(h2, rootB));

assert.equal(listNotice({ truncated: true, blocked: 7 }), '截断 · 隐藏7');
assert.equal(listNotice({ truncated: false, blocked: 0 }), '');
assert.equal(listNotice({ truncated: true, blocked: 3 }, true), 'Truncated · Hidden 3');
console.log('PASS: 6 request/feedback groups — scope changes, replacement, cancel/pending, late history, independent lanes, simultaneous coverage flags. Pure state tests, not rendered UI.');
