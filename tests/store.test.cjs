const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['core/numbers', 'local-charts/trade-store', 'local-charts/bars']
  .map(file => fs.readFileSync(path.join(__dirname, '../src', file + '.js'), 'utf8')).join('\n');
const { createTradeStore, cachedAggregateSeconds, cachedAggregateTickBars, tickBarTime } =
  vm.runInNewContext(`(() => { ${source}
    return { createTradeStore, cachedAggregateSeconds, cachedAggregateTickBars, tickBarTime };
  })()`);

function fixture(maxTicksPerSymbol = 1000) {
  const store = createTradeStore({
    maxTicksPerSymbol, maxSymbolBuckets: 2, currentInstrumentCode: () => 'A', onError: assert.fail,
  });
  const bucket = store.getBucket('A');
  const add = (tick) => store.addTick('A', { time: 1000, isTrade: true, priceUsd: 10, volume: 1, ...tick });
  const ticks = (count, info) => cachedAggregateTickBars(bucket, info, count).bars;
  const seconds = info => cachedAggregateSeconds(bucket, info, 1);
  return { add, bucket, ticks, seconds };
}

test('executions win over quote and zero-volume placeholders in either arrival order', () => {
  const trade = { cumulativeVolume: 9, priceUsd: 20, volume: 3 };
  for (const placeholder of [{ volume: 0 }, { isTrade: false, volume: 3 }]) {
    const quote = { ...placeholder, cumulativeVolume: 9, priceUsd: 17 };
    for (const events of [[quote, trade], [trade, quote]]) {
      const { add, ticks, seconds, bucket } = fixture();
      add(events[0]);
      ticks(1);
      seconds();
      add(events[1]);
      assert.equal(add(trade), false);
      assert.equal(bucket.ticks.length, 1);
      assert.deepEqual(Array.from(ticks(1), b => [b.open, b.volume]), [[20, 3]]);
      assert.deepEqual(Array.from(seconds(), b => [b.open, b.volume]), [[20, 3]]);
      if (events[0] === quote) assert.equal(bucket.lastMutation, 'insert');
    }
  }
});

test('network and table executions merge complementary currencies, using precise timestamps', () => {
  const table = { cumulativeVolume: 50, priceUsd: 100, source: 'loaded-trades-table' };
  const network = { cumulativeVolume: 50, time: 1850, priceUsd: null, priceKrw: 140000, source: 'existing-websocket' };
  const krw = { currency_code: 'KRW' };
  for (const events of [[table, network], [network, table]]) {
    const { add, ticks, seconds, bucket } = fixture();
    add(events[0]);
    add({ cumulativeVolume: 49, time: 1500, priceUsd: 99, priceKrw: 139000 });
    const before = ticks(1);
    assert.equal(add(events[1]), true);
    assert.equal(bucket.lastMutation, 'insert');
    assert.equal(add(events[0]), false);
    assert.equal(add(events[1]), false);
    assert.notEqual(ticks(1), before);
    assert.deepEqual(Array.from(ticks(1), b => [b.time, b.close]), [[1500, 99], [1850, 100]]);
    assert.equal(ticks(1, krw)[1].close, 140000);
    assert.equal(seconds(krw)[0].volume, 2);
    assert.equal(seconds()[0].close, 100);
  }
});

test('missing cumulative values do not collapse executions or scramble ordered trades', () => {
  const { add, ticks } = fixture();
  for (const cumulativeVolume of [0, -1, NaN, Infinity]) {
    const time = 1000 + ticks(1).length;
    add({ cumulativeVolume, time, priceUsd: 21 });
    assert.equal(add({ cumulativeVolume, time, priceUsd: 22 }), true);
    assert.equal(add({ cumulativeVolume, time, priceUsd: 22 }), false);
  }
  add({ time: 2000, cumulativeVolume: 6, priceUsd: 6 });
  add({ time: 2000, priceUsd: 40 });
  add({ time: 2000, cumulativeVolume: 5, priceUsd: 5 });
  assert.deepEqual(Array.from(ticks(1), b => b.close).filter(p => p < 10), [5, 6]);
});

test('replaying a trimmed burst preserves timestamps after late trades and repeated trims', () => {
  const { add, ticks, bucket } = fixture(20);
  const counts = [1, 2, 3, 7];
  for (let i = 1; i <= 20; i++) add({ cumulativeVolume: 2 * i, priceUsd: i });
  for (const count of counts) ticks(count);
  add({ cumulativeVolume: 42, priceUsd: 21 });
  const before = ticks(1)[0];
  assert.equal(before.time, 1002);
  add({ cumulativeVolume: 41, priceUsd: 20.5 });
  assert.equal(ticks(1)[0].time, before.time);
  for (let i = 22; i < 71; i++) {
    add({ cumulativeVolume: 2 * i, priceUsd: i });
    // Compare full histories in both currencies against the untrimmed timeline.
    for (const count of counts) {
      const start = Math.ceil(bucket.tradeOffset / count);
      for (const info of [{}, { currency_code: 'KRW' }]) {
        const bars = ticks(count, info);
        assert.equal(bars.length, Math.ceil((i + 1) / count) - start);
        bars.forEach((bar, index) => assert.equal(bar.time, 1000 + start + index));
      }
      const last = ticks(count).at(-1);
      if ((i + 1) % count === 1 && last) {
        const group = Math.floor(i / count);
        assert.equal(tickBarTime(bucket, count, group, 1000), last.time);
      }
    }
  }
});

test('an invalid preferred currency uses the available numeric price in both histories', () => {
  const { add, ticks, seconds } = fixture();
  add({ priceUsd: NaN, priceKrw: 145000 });
  assert.equal(ticks(1)[0].open, 145000);
  assert.equal(seconds()[0].close, 145000);
});

test('eviction protects subscribed symbols until the last subscriber leaves', () => {
  const store = createTradeStore({
    maxTicksPerSymbol: 1000, maxSymbolBuckets: 3, currentInstrumentCode: () => 'A', onError: assert.fail,
  });
  for (const code of ['A', 'B', 'C']) store.getBucket(code);
  const first = store.onTick(() => {}, 'B');
  const second = store.onTick(() => {}, 'B');
  first();
  assert.ok(store.getBucket('D', true));
  assert.equal(store.hasBucket('B'), true);
  assert.equal(store.hasBucket('C'), false);
  store.onTick(() => {}, 'D');
  assert.equal(store.getBucket('E', true), null);
  second();
  assert.ok(store.getBucket('E', true));
  assert.equal(store.hasBucket('B'), false);
  assert.equal(store.hasBucket('A'), true);
});

test('a subscriber added during delivery starts with the next tick', () => {
  const store = createTradeStore({
    maxTicksPerSymbol: 1000, maxSymbolBuckets: 3, currentInstrumentCode: () => 'A', onError: assert.fail,
  });
  const seen = [];
  const replace = store.onTick(() => {
    replace();
    store.onTick((code, tick) => seen.push(tick.volume), 'A');
  }, 'A');
  for (const volume of [1, 2]) store.addTick('A', { time: 1000, priceUsd: 20, volume });
  assert.deepEqual(seen, [2]);
});

test('switching intervals on an idle symbol bounds cached histories without losing executions', () => {
  const { bucket, add, ticks, seconds } = fixture();
  const krw = { currency_code: 'KRW' };
  for (let i = 1; i <= 100; i++) add({ time: 1000 * i, priceUsd: i, priceKrw: 1400 * i });
  const snapshot = ticks(1);
  for (let count = 2; count <= 100; count++) {
    ticks(count);
    ticks(count, krw);
    seconds();
  }
  const cachedBars = [...bucket.aggregateCache.values()].reduce((sum, item) => sum + item.bars.length, 0);
  assert.ok(cachedBars <= 2 * bucket.ticks.length);
  assert.equal(bucket.ticks.length, 100);
  assert.deepEqual(ticks(1), snapshot);
  add({ time: 101000, priceUsd: 101, priceKrw: 141400 });
  assert.equal(ticks(1, krw).at(-1).close, 141400);
  assert.equal(ticks(1).length, 101);

  const empty = fixture();
  for (let count = 1; count <= 1000; count++) empty.ticks(count);
  assert.equal(empty.bucket.aggregateCache.size, 0);
});

test('only an unchanged latest zero-volume quote can be promoted as a live execution', () => {
  const trade = { cumulativeVolume: 8, priceUsd: 20, priceKrw: 28000, volume: 4 };
  for (const [changes, expected] of [
    [{}, 'promote'],
    [{ time: 900 }, 'insert'],
    [{ priceKrw: 27999 }, 'insert'],
    [{ priceUsd: 21 }, 'insert'],
    [{ volume: 4 }, 'insert'],
  ]) {
    const { add, bucket, ticks, seconds } = fixture();
    add({ ...trade, volume: 0, isTrade: false, ...changes });
    add(trade);
    assert.equal(bucket.lastMutation, expected);
    assert.equal(ticks(1)[0].volume, 4);
    assert.equal(seconds()[0].volume, 4);
  }
  const { add, bucket } = fixture();
  add({ ...trade, volume: 0, isTrade: false });
  add({ cumulativeVolume: 9 });
  add(trade);
  assert.equal(bucket.lastMutation, 'insert');
});
