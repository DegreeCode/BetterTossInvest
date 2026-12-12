const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['settings', 'ui/settings'].map((name) =>
  fs.readFileSync(path.join(__dirname, '../src', name + '.js'), 'utf8')).join('\n');
function load(stored, globals = {}) {
  return vm.runInNewContext(`(() => { ${source}\nreturn { settings, mountSettings }; })()`, {
    window: {}, structuredClone, localStorage: { getItem: () => JSON.stringify(stored) }, ...globals,
  });
}

test('malformed numeric settings do not change unrelated options or fabricate new presets', () => {
  const { settings } = load({
    modules: { enableSec: true },
    enableSec: { presets: [null, ' ', 5, 5.5, -1, 61, true, [3], '20'], maxSymbolBuckets: null },
    enableTick: { presets: [false, true, [7], '30', { toString: 100 }] },
    noWait: { intervalMs: '' },
    bidAsk: { maxCachedSymbols: false },
  });
  assert.equal(settings.modules.enableSec, true);
  assert.deepEqual([...settings.enableSec.presets], [5, 20]);
  assert.deepEqual([...settings.enableTick.presets], [30]);
  assert.equal(settings.enableSec.maxSymbolBuckets, 6);
  assert.equal(settings.noWait.intervalMs, 16);
  assert.equal(settings.bidAsk.maxCachedSymbols, 1000);
});

// Supply a modal with a native tab and content column. Exercise the same handlers
// used by the installed script when the modal opens, updates and closes.
function harness() {
  const frames = [], timers = [], fields = new Map(), ids = new Map(), runtime = {}, writes = [];
  let mutation, reloads = 0, blocked = false;
  class Element {
    style = { setProperty(name, value) { this[name] = value; } };
    dataset = {};
    attributes = new Map();
    children = [];
    handlers = {};
    isConnected = true;
    nodeType = 1;
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    hasAttribute(key) { return this.attributes.has(key); }
    removeAttribute(key) {
      if (key === 'style') this.style = {};
      this.attributes.delete(key);
    }
    getBoundingClientRect() { return { left: 200, top: 0, width: 500, height: 500 }; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    appendChild(node) {
      if (typeof node === 'string') { this.textContent = node; return; }
      if (node.parentElement) node.parentElement.children = node.parentElement.children.filter((child) => child !== node);
      this.children.push(node);
      node.parentElement = this;
      if (node.dataset.path) fields.set(node.dataset.path, node);
    }
    attachShadow() { shadow.host = this; return shadow; }
    set innerHTML(html) {
      for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) ids.set(id, Object.assign(new Element(), { id }));
    }
    getElementById(id) { return ids.get(id); }
    focus() {
      shadow.activeElement = ids.has(this.id) ? this : null;
      document.activeElement = shadow.activeElement ? shadow.host : this;
    }
    addEventListener(event, handler) { this.handlers[event] = handler; }
    click() { this.handlers.click({ preventDefault() {}, stopPropagation() {}, target: this }); }
    setCustomValidity(message) { this.validationMessage = message; }
    reportValidity() { return !this.validationMessage; }
    cloneNode() { return new Element(); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    matches() { return false; }
  }
  const shadow = new Element(), root = new Element(), modal = new Element(), aside = new Element();
  const native = new Element(), column = new Element(), title = new Element();
  title.textContent = native.textContent = '일반';
  native.setAttribute('data-state', 'on');
  title.getBoundingClientRect = () => ({ left: 200, top: 10, width: 80, height: 20 });
  column.querySelectorAll = () => [title];
  column.style.position = 'static';
  modal.append(aside, column);
  modal.querySelector = () => aside;
  aside.append(native);
  aside.querySelector = () => aside.children[1];
  aside.querySelectorAll = () => aside.children;
  const document = {
    documentElement: root, body: root, createElement: () => new Element(), getElementById: () => null,
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelector: () => modal.isConnected ? modal : null,
  };
  function write(value) {
    if (blocked) throw Error('Storage disabled');
    writes.push(value);
  }
  const { mountSettings } = load(null, {
    window: new Element(), runtime, document, NodeFilter: {}, Element,
    localStorage: { getItem: () => null, setItem: (key, value) => write(JSON.parse(value)), removeItem: () => write(null) },
    location: { reload() { reloads++; } },
    getComputedStyle: (node) => node.style,
    requestAnimationFrame: (fn) => frames.push(fn),
    setTimeout: (fn) => timers.push(fn),
    MutationObserver: class { constructor(fn) { mutation = fn; } observe() {} },
  });
  mountSettings();
  frames.shift()();
  const tab = aside.children[1];
  tab.click();
  return {
    tab, native, title, column, root, shadow, fields, ids, frames, writes, mutation, modal, document, runtime, timers,
    reloads: () => reloads, block: () => { blocked = true; },
  };
}

test('Cancel and Escape discard drafts and restore native selection, title and clickable content', () => {
  const h = harness();
  for (const dismiss of [
    () => h.ids.get('cancel').click(),
    () => h.shadow.handlers.keydown({ key: 'Escape', stopPropagation() {} }),
  ]) {
    assert.equal(h.title.textContent, 'BetterTossInvest');
    assert.equal(h.native.getAttribute('data-state'), 'off');
    assert.equal(h.shadow.activeElement, h.ids.get('panel'));
    const input = h.fields.get('modules.enableTick');
    assert.equal(input.checked, false);
    input.checked = true;
    dismiss();
    assert.equal(input.checked, false);
    assert.equal(h.document.activeElement, h.tab);
    assert.equal(h.title.textContent, '일반');
    assert.equal(h.native.getAttribute('data-state'), 'on');
    assert.equal(h.column.style.position, 'static');
    assert.equal(h.shadow.host.parentElement, h.root);
    assert.equal(h.shadow.host.style.width, undefined);
    h.tab.click();
  }
  assert.equal(h.fields.get('modules.enableTick').checked, false);
  assert.deepEqual(h.writes, []);
});

test('unrelated mutations do not schedule settings layout work and modal removal closes the panel', () => {
  const h = harness();
  const unrelated = { target: h.root, addedNodes: [h.document.createElement('div')] };
  h.mutation([unrelated]);
  assert.equal(h.frames.length, 0);
  h.modal.isConnected = false;
  h.mutation([{ target: h.root, addedNodes: [] }]);
  h.frames.shift()();
  assert.equal(h.ids.get('backdrop').hidden, true);
  assert.equal(h.shadow.host.parentElement, h.root);
  h.mutation([unrelated]);
  assert.equal(h.frames.length, 0);
  h.modal.isConnected = true;
  h.modal.matches = () => true;
  h.mutation([{ target: h.root, addedNodes: [h.modal] }]);
  assert.equal(h.frames.length, 1);
  h.frames.shift()();
  h.tab.click();
  assert.equal(h.ids.get('backdrop').hidden, false);
});

test('opening settings waits for the sidebar when its modal mounts first', async () => {
  const h = harness();
  h.ids.get('cancel').click();
  const findAside = h.modal.querySelector;
  h.modal.querySelector = () => null;
  const opening = h.runtime.openSettings();
  h.modal.querySelector = findAside;
  assert.equal(h.timers.length, 1);
  h.timers.shift()();
  assert.equal(await opening, true);
  assert.equal(h.ids.get('backdrop').hidden, false);
});

test('the form blocks invalid tick counts until the configured history limit allows them', () => {
  const h = harness();
  h.fields.get('enableSec.maxTicksPerSymbol').value = '1500';
  const ticks = h.fields.get('enableTick.presets');
  ticks.value = '100,2000';
  h.ids.get('save').click();
  assert.equal(h.reloads(), 0);
  assert.equal(h.writes.length, 0);
  assert.ok(ticks.validationMessage);
  h.fields.get('enableSec.maxTicksPerSymbol').value = '2000';
  h.ids.get('save').click();
  assert.deepEqual(h.writes[0].enableTick.presets, [100, 2000]);
  assert.equal(h.writes[0].enableSec.maxTicksPerSymbol, 2000);
});

test('saving ignores empty comma tokens, and failed writes keep the draft open without reloading', () => {
  const h = harness();
  h.fields.get('enableSec.presets').value = '5, , 30, ';
  h.ids.get('save').click();
  assert.deepEqual(h.writes[0].enableSec.presets, [5, 30]);
  assert.equal(h.reloads(), 1);
  h.block();
  for (const id of ['save', 'reset']) {
    h.ids.get(id).click();
    assert.equal(h.reloads(), 1);
    assert.equal(h.ids.get('backdrop').hidden, false);
    assert.ok(h.ids.get('storage-error').textContent);
  }
});
