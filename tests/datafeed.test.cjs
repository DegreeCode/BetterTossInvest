const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const files = ['core/numbers', 'local-charts/resolutions', 'local-charts/trade-store',
  'local-charts/bars', 'local-charts/datafeed'];
const source = files.map(name => fs.readFileSync(path.join(__dirname, '../src', name + '.js'), 'utf8')).join('\n');

const symbol = { ticker: 'A005930', currency_code: 'KRW' };
function setup() {
  const timers = new Map(), frames = new Map(), resets = [], native = [];
  let timerId = 0, frameId = 0;
  const context = {
    location: { pathname: '/stocks/A005930/order' },
    settings: {
      modules: { enableSec: true, enableTick: true },
      enableSec: { presets: [1], maxTicksPerSymbol: 1000 }, enableTick: { presets: [2] },
    },
    requestAnimationFrame: fn => (frames.set(++frameId, fn), frameId),
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: fn => (timers.set(++timerId, fn), timerId),
    clearTimeout: id => timers.delete(id),
  };
  const { createLocalResolutions, createTradeStore, createLocalDatafeed } = vm.runInNewContext(
    `(() => { ${source}\nreturn { createLocalResolutions, createTradeStore, createLocalDatafeed }; })()`, context);
  const resolutions = createLocalResolutions();
  const trades = createTradeStore({ maxTicksPerSymbol: 1000, maxSymbolBuckets: 2,
    currentInstrumentCode: resolutions.currentInstrumentCode, onError: assert.fail });
  const wrap = createLocalDatafeed({
    state: { datafeedsPatched: 0 }, trades, resolutions, scanLoadedTrades() {},
    scheduleTickChartReset: (...args) => resets.push(args),
  });
  const original = {
    getBars() { native.push('get'); },
    subscribeBars() { native.push('subscribe'); },
    unsubscribeBars() { native.push('unsubscribe'); },
  };
  const feed = wrap(original);
  function add(time, price, notify = true) {
    trades.addTick(symbol.ticker, { time, priceKrw: price, volume: 1, isTrade: true }, notify);
  }
  function flush(queue) {
    for (const [id, fn] of [...queue]) if (queue.delete(id)) fn();
  }
  function history(resolution, params = {}) {
    let result;
    feed.getBars(symbol, resolution, params, bars => { result = Array.from(bars); }, assert.fail);
    flush(timers);
    return result;
  }
  return { feed, original, native, wrap, resets, trades, add, history, frame: () => flush(frames), timers: () => flush(timers) };
}

test('seconds coalesce within a bar and deliver every closed bar before the latest one', () => {
  const h = setup(), received = [];
  h.add(1000, 4);
  h.feed.subscribeBars(symbol, '1S', bar => {
    received.push([bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume]);
    bar.high = 999; // A chart may mutate its own copy.
  }, 'seconds');
  h.add(1100, 5);
  h.add(2000, 7);
  h.add(2100, 6);
  h.add(3000, 9);
  h.frame();
  h.add(3100, 8);
  h.frame();
  assert.deepEqual(received, [
    [1000, 4, 5, 4, 5, 2], [2000, 7, 7, 6, 6, 2],
    [3000, 9, 9, 9, 9, 1], [3000, 9, 9, 8, 8, 2],
  ]);
});

for (const resolution of ['1S', '2T']) {
  test(`${resolution} resumes after a correction even when the chart keeps the same listener`, () => {
    const h = setup(), received = [];
    let invalidations = 0;
    h.feed.subscribeBars(symbol, resolution, bar => received.push(bar), 'live', () => invalidations++);
    h.add(1000, 1);
    h.add(3000, 3);
    h.add(2000, 2);
    h.frame();
    h.timers();
    assert.equal(invalidations, 1);
    assert.equal(h.resets.length, 1);
    assert.equal(received.length, 0);
    h.add(3200, 4);
    h.frame();
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], h.history(resolution).at(-1));
  });
}

test('batched history does not count the previous latest tick twice', () => {
  const h = setup(), received = [];
  h.add(1300, 13);
  h.feed.subscribeBars(symbol, '1S', bar => received.push(bar), 'live');
  h.add(1100, 11, false);
  h.add(1200, 12, false);
  h.trades.notifyTick(symbol.ticker, h.trades.getBucket(symbol.ticker).ticks.at(-1));
  h.timers();
  h.add(1400, 14);
  h.frame();
  assert.deepEqual(received.at(-1), h.history('1S').at(-1));
});

test('listener ids are scoped to a datafeed and native subscriptions are released on replacement', () => {
  const h = setup(), received = [];
  const secondFeed = h.wrap({ ...h.original });
  h.feed.subscribeBars(symbol, '1', assert.fail, 'same');
  h.feed.subscribeBars(symbol, '1S', () => received.push('first'), 'same');
  secondFeed.subscribeBars(symbol, '1T', () => received.push('second'), 'same');
  h.add(1000, 1);
  h.frame();
  h.feed.unsubscribeBars('same');
  h.add(2000, 2);
  h.frame();
  assert.deepEqual(received, ['first', 'second', 'second']);
  assert.deepEqual(h.native, ['subscribe', 'unsubscribe']);
});

test('cancelling a pending frame leaves history callbacks with the same timer id intact', () => {
  const h = setup();
  h.feed.subscribeBars(symbol, '1S', assert.fail, 'cancel');
  h.add(1000, 1);
  let results = 0;
  h.feed.getBars(symbol, '1S', {}, () => results++, assert.fail);
  h.feed.unsubscribeBars('cancel');
  h.frame();
  h.timers();
  assert.equal(results, 1);
});

test('invalid local resolutions and unsupported index ticks never open native requests', () => {
  const h = setup(), errors = [];
  for (const [info, resolution] of [[symbol, '0S'], [symbol, '61S'], [{ ticker: 'KOSPI', type: 'index' }, '2T']]) {
    h.feed.getBars(info, resolution, {}, assert.fail, error => errors.push(error));
    h.feed.subscribeBars(info, resolution, assert.fail, 'unsupported');
    h.feed.unsubscribeBars('unsupported');
  }
  h.timers();
  assert.equal(errors.length, 3);
  assert.deepEqual(h.native, []);
});

test('a frozen native feed keeps method receivers and repeated wrapping is idempotent', () => {
  const h = setup();
  const original = Object.freeze({ ...h.original, receiver() { return this; } });
  const wrapped = h.wrap(original);
  wrapped.getBars(symbol, '5', {}, assert.fail, assert.fail);
  assert.equal(wrapped.receiver(), original);
  assert.equal(h.wrap(wrapped), wrapped);
  assert.deepEqual(h.native, ['get']);
});

test('history uses half-open ranges and countBack takes priority, including between tick timestamps', () => {
  const h = setup();
  for (const time of [1000, 1001, 2000, 3000, 4000]) h.add(time, time);
  const times = params => h.history('1T', params).map(bar => bar.time);
  assert.deepEqual(times({ from: 1, to: 3 }), [1000, 1001, 2000]);
  assert.deepEqual(times({ from: 3, to: 4, countBack: 3 }), [1001, 2000, 3000]);
  assert.deepEqual(times({ from: 1, to: 4, countBack: 1 }), [3000]);
  assert.deepEqual(times({ from: 5, to: 3 }), []);
  assert.deepEqual(times({ from: 3, countBack: 0.5 }), [3000, 4000]);
});

for (const resolution of ['1S', '2T']) {
  test(`${resolution} history includes bars completed before the callback attaches its live listener`, () => {
    const h = setup(), closes = [];
    h.add(1000, 1);
    h.add(1100, 2);
    h.feed.getBars(symbol, resolution, { firstDataRequest: true }, bars => {
      closes.push(...bars.map(bar => bar.close));
      h.feed.subscribeBars(symbol, resolution, bar => closes.push(bar.close), 'live');
    }, assert.fail);
    h.add(2000, 3);
    h.add(2100, 4);
    h.timers();
    h.add(3000, 5);
    h.add(3100, 6);
    h.frame();
    assert.deepEqual(closes, [2, 4, 6]);
  });
}

test('a history lookup for a missing symbol cannot evict a subscribed symbol at capacity', () => {
  const h = setup();
  const other = { ticker: 'A000660' };
  h.feed.subscribeBars(symbol, '1S', assert.fail, 'main');
  h.feed.subscribeBars(other, '1S', assert.fail, 'other');
  h.feed.getBars({ ticker: 'A000000' }, '1S', {}, bars => assert.equal(bars.length, 0), assert.fail);
  h.timers();
  assert.equal(h.trades.hasBucket(symbol.ticker), true);
  assert.equal(h.trades.hasBucket(other.ticker), true);
});

test('a non-configurable feed method can be wrapped without changing enumerable keys or native state', () => {
  const h = setup();
  const original = { ...h.original, value: 1 };
  Object.defineProperty(original, 'getBars', { writable: false, configurable: false });
  const wrapped = h.wrap(original);
  assert.deepEqual(Object.keys(wrapped), Object.keys(original));
  wrapped.value = 2;
  assert.equal(original.value, 2);
  let local;
  wrapped.getBars(symbol, '2T', {}, bars => { local = bars; });
  h.timers();
  assert.equal(local.length, 0);
  assert.deepEqual(h.native, []);
});

test('a matching trade after each zero-volume quote streams once without resetting either chart', () => {
  const h = setup(), seconds = [], ticks = [];
  h.feed.subscribeBars(symbol, '1S', bar => seconds.push(bar), 'seconds');
  h.feed.subscribeBars(symbol, '1T', bar => ticks.push(bar), 'ticks');
  for (let i = 0; i < 8; i++) {
    const quote = { time: 1000 + i * 125, priceKrw: 100 + i, cumulativeVolume: i + 1 };
    h.trades.addTick(symbol.ticker, { ...quote, volume: 0, isTrade: false });
    h.trades.addTick(symbol.ticker, { ...quote, volume: 1, isTrade: true });
    h.timers();
    h.frame();
  }
  assert.equal(h.resets.length, 0);
  assert.deepEqual(seconds.map(bar => bar.volume), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(seconds.at(-1), h.history('1S').at(-1));
  assert.equal(ticks.length, 8);
  assert.deepEqual(ticks, h.history('1T'));
});

test('a changed execution price still requires correcting the earlier quote', () => {
  const h = setup();
  h.feed.subscribeBars(symbol, '1S', assert.fail, 'seconds');
  const event = { time: 1000, cumulativeVolume: 1 };
  h.trades.addTick(symbol.ticker, { ...event, priceKrw: 98, volume: 0, isTrade: false });
  h.trades.addTick(symbol.ticker, { ...event, priceKrw: 99, volume: 1, isTrade: true });
  h.timers();
  h.frame();
  assert.equal(h.resets.length, 1);
  const [bar] = h.history('1S');
  assert.equal(bar.low, 99);
  assert.equal(bar.volume, 1);
});

test('a history lookup registers the new symbol for incoming trades by recycling an idle bucket', () => {
  const h = setup(), latest = { ticker: 'A000003' };
  h.feed.subscribeBars(symbol, '1S', assert.fail, 'main');
  h.trades.getBucket('A000002');
  let bars;
  h.feed.getBars(latest, '1T', {}, value => { bars = value; }, assert.fail);
  // The worker hub only forwards off-page trades for registered symbols.
  if (h.trades.hasBucket(latest.ticker))
    h.trades.addTick(latest.ticker, { time: 1000, priceKrw: 7, volume: 1, isTrade: true });
  h.timers();
  assert.equal(h.trades.hasBucket(symbol.ticker), true);
  assert.equal(h.trades.hasBucket('A000002'), false);
  assert.equal(bars[0].close, 7);
});
