function isCountedTrade(tick) {
  return tick.isTrade === true && tick.volume > 0;
}

function createTradeStore({ maxTicksPerSymbol, maxSymbolBuckets, currentInstrumentCode, onError }) {
  const tickBuckets = new Map();
  const tickListeners = new Map();
  let listenerSnapshot = null;

  function getBucket(code, protectActive = false) {
    let bucket = tickBuckets.get(code);
    if (!bucket) {
      if (tickBuckets.size >= maxSymbolBuckets) {
        const currentCode = currentInstrumentCode();
        const subscribed = new Set(tickListeners.values());
        // Prefer idle histories, then other charts, then the current page.
        const codes = [...tickBuckets.keys()].filter(candidate => candidate !== currentCode);
        const idle = codes.find(candidate => !subscribed.has(candidate));
        if (protectActive && idle == null) return null;
        tickBuckets.delete(idle ?? codes[0] ?? currentCode);
      }
      bucket = {
        ticks: [],
        seen: new Map(),
        version: 0,
        aggregateCache: new Map(),
        tradeOffset: 0,
        tickTimeAnchors: new Map(),
        discardedThrough: null,
        lastMutation: "append",
      };
      tickBuckets.set(code, bucket);
    }
    return bucket;
  }
  function hasCumulativeVolume(tick) {
    return Number.isFinite(tick.cumulativeVolume) && tick.cumulativeVolume > 0;
  }
  function tickIdentity(tick) {
    return hasCumulativeVolume(tick)
      ? `${Math.floor(tick.time / 86_400_000)}|cum:${tick.cumulativeVolume}`
      : [tick.time, tick.priceUsd ?? "", tick.priceKrw ?? "", tick.volume].join("|");
  }
  function mergeExecution(previous, incoming) {
    if (!isCountedTrade(incoming)) return null;
    if (!isCountedTrade(previous)) return incoming;
    // The DOM can arrive first with only one currency and whole seconds.
    const upgrade = previous.source === "loaded-trades-table" && incoming.source !== previous.source;
    const addsPrice = (!Number.isFinite(previous.priceUsd) && Number.isFinite(incoming.priceUsd)) ||
      (!Number.isFinite(previous.priceKrw) && Number.isFinite(incoming.priceKrw));
    if (!upgrade && !addsPrice) return null;
    const primary = upgrade ? incoming : previous;
    const other = upgrade ? previous : incoming;
    const priceUsd = Number.isFinite(primary.priceUsd) ? primary.priceUsd : other.priceUsd;
    const priceKrw = Number.isFinite(primary.priceKrw) ? primary.priceKrw : other.priceKrw;
    return { ...primary, priceUsd, priceKrw };
  }
  function notifyTick(code, tick) {
    // A synchronous chart reset may replace a subscription mid-dispatch.
    // Only rebuild the array when the subscriber list changes.
    const listeners = listenerSnapshot ??= [...tickListeners];
    for (const [listener, symbol] of listeners) {
      if (symbol != null && symbol !== code) continue;
      if (listenerSnapshot !== listeners && !tickListeners.has(listener)) continue;
      try {
        listener(code, tick);
      } catch (error) {
        onError(error);
      }
    }
  }
  function compareTicks(left, right) {
    if (left.time !== right.time) return left.time - right.time;
    // Give unsequenced updates a stable position after sequenced trades.
    if (!hasCumulativeVolume(left)) return hasCumulativeVolume(right) ? 1 : 0;
    return hasCumulativeVolume(right) ? left.cumulativeVolume - right.cumulativeVolume : -1;
  }
  function insertionIndex(ticks, tick) {
    let low = 0;
    let high = ticks.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareTicks(ticks[middle], tick) <= 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  function insertTick(bucket, tick, previous) {
    const ticks = bucket.ticks;
    const last = ticks.at(-1);
    if (!previous && (!last || compareTicks(last, tick) <= 0)) {
      bucket.lastMutation = "append";
      ticks.push(tick);
      return;
    }
    // Only the execution count and volume change in this common live case.
    if (previous && previous === last && previous.volume === 0 && previous.time === tick.time &&
        previous.priceUsd === tick.priceUsd && previous.priceKrw === tick.priceKrw) {
      bucket.lastMutation = "promote";
      ticks[ticks.length - 1] = tick;
      return;
    }
    bucket.lastMutation = "insert";
    if (previous) {
      const index = hasCumulativeVolume(previous) ? insertionIndex(ticks, previous) - 1 : ticks.lastIndexOf(previous);
      if (previous.time === tick.time) {
        ticks[index] = tick;
        return;
      }
      ticks.splice(index, 1);
    }
    ticks.splice(insertionIndex(ticks, tick), 0, tick);
  }

  function trimBucket(bucket) {
    if (bucket.ticks.length <= maxTicksPerSymbol) return;
    const removeCount = Math.max(Math.min(5_000, Math.floor(maxTicksPerSymbol / 10)), bucket.ticks.length - maxTicksPerSymbol);
    const removed = bucket.ticks.splice(0, removeCount);
    for (const oldTick of removed) bucket.seen.delete(tickIdentity(oldTick));
    const executions = removed.filter(isCountedTrade);
    // Carry forward the adjusted time of the last group whose open was
    // evicted. History can now replay from that boundary even after inserts.
    for (const [count, anchors] of bucket.tickTimeAnchors) {
      const first = (count - bucket.tradeOffset % count) % count;
      for (let index = first; index < executions.length; index += count)
        anchors.before = Math.max(executions[index].time, anchors.before + 1);
    }
    bucket.tradeOffset += executions.length;
    bucket.discardedThrough = removed.at(-1);
  }

  function addTick(code, tick, notify = true) {
    if (!code || !tick || !Number.isFinite(tick.time)) return false;
    if (!Number.isFinite(tick.volume) || tick.volume < 0) return false;
    if (!Number.isFinite(tick.priceUsd) && !Number.isFinite(tick.priceKrw)) return false;
    const bucket = getBucket(code);
    const identity = tickIdentity(tick);
    const previous = bucket.seen.get(identity);
    if (previous) {
      tick = mergeExecution(previous, tick);
      if (!tick) return false;
    }
    if (bucket.discardedThrough && compareTicks(tick, bucket.discardedThrough) <= 0) return false;
    bucket.seen.set(identity, tick);
    insertTick(bucket, tick, previous);
    trimBucket(bucket);
    bucket.version += 1;
    bucket.aggregateCache.clear();
    if (notify) notifyTick(code, tick);
    return true;
  }

  return {
    getBucket, addTick, notifyTick,
    hasBucket: (code) => tickBuckets.has(code),
    onTick(listener, code) {
      tickListeners.set(listener, code);
      listenerSnapshot = null;
      return () => {
        listenerSnapshot = null;
        return tickListeners.delete(listener);
      };
    },
  };
}
