const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['core/numbers', 'core/messages', 'features/mid-quote']
  .map((file) => fs.readFileSync(path.join(__dirname, '../src', file + '.js'), 'utf8')).join('\n');

class Element {
  constructor(tag, text = '') {
    this.tag = tag;
    this.attributes = new Map();
    this.childNodes = [];
    this.dataset = {};
    this.style = {
      getPropertyValue(k) { return this[k] ?? ''; },
      setProperty(k, v) { this[k] = v; },
      removeProperty(k) { delete this[k]; },
    };
    if (text) this.textContent = text;
  }
  get children() { return this.childNodes.filter((node) => node instanceof Element); }
  get firstElementChild() { return this.children[0]; }
  get nextElementSibling() { return this.parentElement.children[this.parentElement.children.indexOf(this) + 1]; }
  get previousElementSibling() { return this.parentElement.children[this.parentElement.children.indexOf(this) - 1]; }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(text) { this.childNodes = [{ nodeType: 3, textContent: text, parentElement: this }]; }
  setAttribute(k, v) { this.attributes.set(k, v); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  appendChild(node) { this.childNodes.push(node); node.parentElement = this; }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
  remove() { this.parentElement.childNodes = this.parentElement.childNodes.filter((node) => node !== this); }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  cloneNode() {
    const clone = new Element(this.tag);
    clone.attributes = new Map(this.attributes);
    this.childNodes.forEach((node) => clone.appendChild(node instanceof Element ? node.cloneNode() : { ...node }));
    return clone;
  }
  matches(selector) {
    return selector.split(',').some((part) => {
      const [, tag, key, value] = part.trim().match(/^(\w+|\*)?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/);
      return (!tag || tag === '*' || this.tag === tag) && (!key || this.hasAttribute(key)) &&
        (!value || this.getAttribute(key) === value);
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  querySelectorAll(selector) {
    if (selector.startsWith(':scope > ')) return this.children.filter((child) => child.matches(selector.slice(9)));
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function list(name) {
  const node = new Element('ul');
  node.setAttribute('data-list-name', name);
  return node;
}

function setup(options = {}) {
  const location = { pathname: '/stocks/A005930/order' };
  const root = new Element('html');
  const side = list('QuotesInfoKr');
  root.appendChild(side);
  const frames = [];
  const observed = new Map();
  let handleMutation, receive, scans = 0;
  const context = {
    settings: { midQuote: { showVolume: true, ...options } },
    runtime: { workerHub: { onMessage(handler) { receive = handler; } }, navigationWorkPaused: () => false },
    Element, HTMLElement: Element, location,
    requestAnimationFrame: (fn) => frames.push(fn),
    onDocumentReady: (fn) => fn(),
    MutationObserver: class {
      constructor(handler) { handleMutation = handler; }
      observe(node, options) { observed.set(node, options); }
    },
    document: {
      documentElement: root,
      createElement: (tag) => new Element(tag),
      getElementById: (id) => root.children.find((node) => node.id === id),
      querySelectorAll(selector) { scans++; return root.querySelectorAll(selector); },
      querySelector(selector) { scans++; return root.querySelector(selector); },
    },
  };
  context.window = context;
  vm.runInNewContext(source + '\ninstallMidQuote();', context);
  return {
    root, side, location, frames, observed, scans: () => scans,
    flush() { for (const frame of frames.splice(0)) frame(); },
    send(body, kind = 'bidoffer') { receive({ destination: '/' + kind + '/A005930', message: { body } }); },
    mutate(target, addedNodes = [], removedNodes = []) {
      handleMutation([{ target, addedNodes, removedNodes, type: target instanceof Element ? 'childList' : 'characterData' }]);
    },
    row(price, wrapped = false) {
      const row = new Element('li');
      const value = new Element('span', price);
      const group = wrapped ? new Element('div') : row;
      group.append(new Element('span', '중간호가'), value);
      if (wrapped) row.append(group);
      side.append(row);
      return { row, value, volume: () => row.querySelector('[data-bti-mid-volume]') };
    },
  };
}

const book = { midPrices: [1000, 1010], midBidVolumes: [0, 2450], midOfferVolumes: [0, 5] };

test('a KRX row without volume cannot take the NXT quantity, including during a native price update', () => {
  const h = setup();
  const krx = h.row('1,000');
  const nxt = h.row('1,010원');
  h.send(book);
  h.flush();
  assert.equal(krx.volume(), null);
  assert.equal(nxt.volume().textContent, '2,450');
  assert.equal(nxt.volume().getAttribute('aria-label'), '매수 2,450주');
  assert.ok(!h.observed.get(h.root).characterData);
  assert.equal(h.observed.get(h.side).characterData, true);
  const price = nxt.value.childNodes[0];
  price.textContent = '1,020';
  h.mutate(price);
  h.flush();
  assert.equal(nxt.volume(), null);
});

test('a grouped label and price keep the same volume element over repeated updates', () => {
  const h = setup();
  const nxt = h.row('1,010', true);
  h.send(book);
  h.flush();
  const volume = nxt.volume();
  assert.ok(volume);
  h.send({ ...book, midBidVolumes: [0, 40] });
  h.flush();
  assert.equal(nxt.volume(), volume);
  assert.equal(volume.textContent, '40');
});

test('equal prices use the side hint and each quantity is displayed once', () => {
  const h = setup();
  const sell = h.row('1,000');
  const buy = h.row('1,000');
  const extra = h.row('1,000');
  sell.value.setAttribute('style', 'color: var(--blue)');
  h.send({ midPrices: [1000, 1000], midBidVolumes: [30, 0], midOfferVolumes: [0, 10] });
  h.flush();
  assert.equal(sell.volume().title, '매도 10주');
  assert.equal(buy.volume().title, '매수 30주');
  assert.equal(extra.volume(), null);
});

test('hiding the side row also hides its separator and restores them when the row is reused', () => {
  const h = setup({ hideSideInfo: true });
  const separator = new Element('hr');
  h.side.append(separator);
  const { row } = h.row('1,000');
  h.flush();
  assert.ok(row.hasAttribute('data-bti-mid-info-hidden'));
  assert.ok(separator.hasAttribute('data-bti-mid-info-hidden'));
  const text = row.firstElementChild.childNodes[0];
  text.textContent = '기준가';
  h.mutate(text);
  h.flush();
  assert.ok(!row.hasAttribute('data-bti-mid-info-hidden'));
  assert.ok(!separator.hasAttribute('data-bti-mid-info-hidden'));
});

test('side information ignores trades and unrelated mutations but restores a replaced native row', () => {
  const h = setup();
  const old = h.row('1,010');
  h.send(book);
  h.flush();
  h.send({ close: 1010 }, 'trade');
  assert.equal(h.frames.length, 0);
  h.mutate(h.root, [new Element('p', 'news')]);
  assert.equal(h.frames.length, 0);
  old.row.remove();
  const next = h.row('1,010');
  h.mutate(h.side, [next.row], [old.row]);
  h.flush();
  assert.equal(next.volume().textContent, '2,450');
});

test('a malformed route clears the previous symbol and unrelated pages do not scan the document', () => {
  const h = setup();
  const nxt = h.row('1,010');
  h.send(book);
  h.flush();
  assert.ok(nxt.volume());
  h.location.pathname = '/stocks/A%bad/order';
  h.mutate(h.root, [new Element('p')]);
  h.flush();
  assert.equal(nxt.volume(), null);
  h.location.pathname = '/home';
  const scans = h.scans();
  h.mutate(h.root, [new Element('p')]);
  assert.equal(h.scans(), scans);
  assert.equal(h.frames.length, 0);
});

test('the inserted quote follows trades and clears its host and grid on SPA navigation', () => {
  const h = setup({ showVolume: false, insertIntoOrderBook: true, compactRows: true });
  const grid = new Element('section');
  const center = new Element('div');
  grid.append(list('SellOrderBookKrComp'), center, list('BuyOrderBookKrComp'));
  h.root.append(grid);
  h.send(book);
  h.flush();
  const quote = center.querySelector('[data-bti-mid-order-row]');
  assert.equal(quote.dataset.side, 'bid');
  assert.equal(quote.dataset.current, 'false');
  assert.equal(grid.style['--bti-mid-order-height'], '32px');
  h.send({ close: 1010, base: 1000 }, 'trade');
  h.flush();
  assert.equal(quote.dataset.current, 'true');
  assert.equal(quote.querySelector('small').textContent, '+1.00%');
  h.location.pathname = '/stocks/A000660/order';
  h.mutate(h.root, [new Element('div')]);
  h.flush();
  assert.equal(center.children.length, 0);
  assert.equal(grid.hasAttribute('data-bti-mid-order-grid'), false);
  assert.equal(grid.style['--bti-mid-order-height'], undefined);
});

test('a different symbol in the body cannot overwrite the current domestic book', () => {
  const h = setup();
  const row = h.row('1,010');
  h.send({ ...book, code: '005930' });
  h.flush();
  assert.equal(row.volume().textContent, '2,450');
  h.send({ ...book, code: 'A000660', midBidVolumes: [0, 45] });
  h.flush();
  assert.equal(row.volume().textContent, '2,450');
});
