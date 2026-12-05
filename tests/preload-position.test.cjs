const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const preload = fs.readFileSync(path.join(__dirname, '../src/electron/preload.cjs'), 'utf8');

function positionHarness() {
  const calls = [];
  const listeners = new Map();
  const scheduled = new Map();
  let api;
  vm.runInNewContext(preload, {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
        ipcRenderer: {
          on: (channel, listener) => listeners.set(channel, listener),
          async invoke(channel, data) { calls.push([channel, data]); return { value: [] }; },
        },
      };
    },
    setTimeout(callback, delay) {
      const timer = Symbol('timer');
      assert.equal(delay, 300);
      scheduled.set(timer, callback);
      return timer;
    },
    clearTimeout: (timer) => scheduled.delete(timer),
  });
  return { api, calls, listeners, scheduled };
}

test('rapid position changes coalesce and flush before a view or folder switch', async () => {
  const { api, calls, scheduled } = positionHarness();
  const first = { path: 'source', pair: { relativeName: '1.jpg' } };
  const second = { path: 'source', pair: { relativeName: '2.jpg' } };
  const view = { stage: 'second' };
  const superseded = api.rememberPosition(first);
  const saved = api.rememberPosition(second);
  assert.equal(await superseded, undefined);
  assert.equal(scheduled.size, 1);
  assert.deepEqual(calls, []);
  await api.setView(view);
  await saved;
  assert.deepEqual(calls, [['photos:remember-position', second], ['photos:set-view', view]]);
  const pending = api.rememberPosition(first);
  await api.openRecentFolder('another source');
  await pending;
  assert.deepEqual(calls.slice(2), [['photos:remember-position', first], ['photos:open-recent-folder', 'another source']]);
  assert.equal(scheduled.size, 0);
});

test('closing within the debounce window hands the unsent anchor to the main process', async () => {
  const { api, calls, listeners, scheduled } = positionHarness();
  const last = { path: 'source', pair: { relativeName: '2.jpg' } };
  const pending = api.rememberPosition(last);
  const replies = [];
  listeners.get('photos:closing-position')({ ports: [{ postMessage: (value) => replies.push(value), close() {} }] });
  assert.equal(await pending, undefined);
  assert.deepEqual(replies, [last]);
  assert.deepEqual(calls, []);
  assert.equal(scheduled.size, 0);
});
