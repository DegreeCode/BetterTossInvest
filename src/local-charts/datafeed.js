function createLocalDatafeed({ state, trades, resolutions, scanLoadedTrades, scheduleTickChartReset }) {
  const { secondsEnabled, ticksEnabled, SECOND_MULTIPLIERS, MAX_TICKS_PER_SYMBOL,
    isSecondsResolution, isTickResolution, supportsTickBars, symbolCode, patchResolutionList } = resolutions;
  const { getBucket } = trades;
  const wrappedDatafeeds = new WeakMap();

  function localResolution(symbolInfo, resolution) {
    if (secondsEnabled && /^\d+S$/.test(resolution))
      return { unit: "S", size: isSecondsResolution(resolution) };
    if (ticksEnabled && /^\d+T$/.test(resolution))
      return { unit: "T", size: supportsTickBars(symbolInfo) ? isTickResolution(resolution) : null };
    return null;
  }

  function firstBarAtOrAfter(bars, time) {
    let low = 0, high = bars.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (bars[middle].time < time) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  function subscribeLocalBars(symbolInfo, { unit, size }, onRealtime, onResetCache) {
    const code = symbolCode(symbolInfo);
    const useKrw = wantsKrw(symbolInfo);
    const interval = 1000 * size;
    const useFrame = typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
    let bucketRef, version, lastBar, ordinal;
    let deliveryFrame = null;
    let resetTimer = null;
    let disposed = false;
    let pendingBars = [];

    function readSnapshot(bucket) {
      bucketRef = new WeakRef(bucket);
      version = bucket.version;
      if (unit === "T") {
        const snapshot = cachedAggregateTickBars(bucket, symbolInfo, size);
        ordinal = snapshot.ordinal;
        lastBar = snapshot.bars.at(-1);
      } else {
        lastBar = cachedAggregateSeconds(bucket, symbolInfo, size).at(-1);
      }
      // Only the subscription owns this copy. History and chart callbacks get separate copies.
      if (lastBar) lastBar = { ...lastBar };
    }
    readSnapshot(getBucket(code));

    function reset() {
      pendingBars.length = 0;
      scheduleTickChartReset(code, size, unit);
      // A chart can reload history without replacing this subscription. Merge all
      // mutations in this batch and restart from the corrected grouping once.
      resetTimer = setTimeout(() => {
        resetTimer = null;
        if (!disposed && trades.hasBucket(code)) readSnapshot(getBucket(code));
      }, 0);
      onResetCache?.();
    }

    function deliver() {
      deliveryFrame = null;
      const bars = pendingBars;
      pendingBars = [];
      for (const bar of bars) {
        if (disposed || resetTimer != null) break;
        onRealtime({ ...bar });
      }
    }

    function listener(incomingCode, tick) {
      if (incomingCode !== code || disposed || resetTimer != null) return;
      const bucket = getBucket(code);
      const sameBucket = bucket === bucketRef.deref();
      if (sameBucket && version === bucket.version) return; // Already included in a new subscriber's snapshot.
      // Promoting the last zero-volume quote at identical time and prices adds
      // exactly one execution. Other corrections require a fresh snapshot.
      const incremental = bucket.lastMutation === "append" || bucket.lastMutation === "promote";
      if (!sameBucket || bucket.version !== version + 1 || !incremental) {
        reset();
        return;
      }
      version = bucket.version;
      if (unit === "T" && !isCountedTrade(tick)) return;
      const price = tickPrice(tick, useKrw);
      if (price == null) return;
      if (unit === "T") {
        const group = Math.floor(ordinal / size);
        const position = ordinal % size;
        ordinal += 1;
        if (position === 0) lastBar = createBar(tickBarTime(bucket, size, group, tick.time), price, tick.volume);
        else if (lastBar) updateBar(lastBar, price, tick.volume);
        else return; // The beginning of this group has already been evicted.
      } else {
        const time = Math.floor(tick.time / interval) * interval;
        if (!lastBar || time > lastBar.time) lastBar = createBar(time, price, tick.volume);
        else updateBar(lastBar, price, tick.volume);
      }
      // Coalesce changes within a bar, never across bar boundaries in the same frame.
      if (pendingBars.at(-1) !== lastBar) pendingBars.push(lastBar);
      if (pendingBars.length > MAX_TICKS_PER_SYMBOL) {
        reset();
        return;
      }
      if (deliveryFrame == null) deliveryFrame = useFrame ? requestAnimationFrame(deliver) : setTimeout(deliver, 16);
    }

    const stopListening = trades.onTick(listener, code);
    return () => {
      disposed = true;
      stopListening();
      pendingBars.length = 0;
      if (resetTimer != null) clearTimeout(resetTimer);
      if (deliveryFrame != null) {
        if (useFrame) cancelAnimationFrame(deliveryFrame);
        else clearTimeout(deliveryFrame);
      }
    };
  }

  function wrapDatafeed(datafeed) {
    if (!datafeed || typeof datafeed !== "object") return datafeed;
    const existing = wrappedDatafeeds.get(datafeed);
    if (existing) return existing;
    const overrides = Object.create(null);
    const originalOnReady = datafeed.onReady?.bind(datafeed);
    const originalResolveSymbol = datafeed.resolveSymbol?.bind(datafeed);
    const originalGetBars = datafeed.getBars?.bind(datafeed);
    const originalSubscribeBars = datafeed.subscribeBars?.bind(datafeed);
    const originalUnsubscribeBars = datafeed.unsubscribeBars?.bind(datafeed);
    if (originalOnReady)
      overrides.onReady = (callback) =>
        originalOnReady((configuration) => {
          callback({
            ...configuration,
            supported_resolutions: patchResolutionList(configuration?.supported_resolutions),
          });
        });
    if (originalResolveSymbol)
      overrides.resolveSymbol = (name, onResolved, onError, extension) =>
        originalResolveSymbol(
          name,
          (info) => onResolved({
            ...info,
            has_seconds: secondsEnabled || !!info?.has_seconds,
            has_ticks: supportsTickBars(info) || !!info?.has_ticks,
            __btiLocalTickBars: supportsTickBars(info),
            build_seconds_from_ticks: false,
            seconds_multipliers: secondsEnabled ? [...SECOND_MULTIPLIERS] : info?.seconds_multipliers,
            supported_resolutions: patchResolutionList(info?.supported_resolutions, info),
          }),
          onError,
          extension,
        );
    if (originalGetBars)
      overrides.getBars = (symbolInfo, resolution, periodParams, onResult, onError) => {
        const local = localResolution(symbolInfo, resolution);
        if (!local) return originalGetBars(symbolInfo, resolution, periodParams, onResult, onError);
        const { unit, size } = local;
        if (size == null) {
          setTimeout(() => onError?.(unit === "T" ? "지원하지 않는 틱봉 주기입니다." : "지원하지 않는 초봉 주기입니다."), 0);
          return;
        }
        const code = symbolCode(symbolInfo);
        const from = finiteNumber(periodParams?.from);
        const to = finiteNumber(periodParams?.to);
        const countBack = Math.floor(finiteNumber(periodParams?.countBack) ?? 0);
        if (code === resolutions.currentInstrumentCode()) scanLoadedTrades();
        // Register secondary symbols for worker updates, without evicting an
        // existing chart's data for an empty historical lookup.
        getBucket(code, true);
        // Take the snapshot at delivery time so trades received while this callback
        // was pending do not fall between history and subscribeBars.
        setTimeout(() => {
          if (!trades.hasBucket(code)) return onResult([], { noData: true });
          const bucket = getBucket(code);
          const bars = unit === "T"
            ? cachedAggregateTickBars(bucket, symbolInfo, size).bars
            : cachedAggregateSeconds(bucket, symbolInfo, size);
          const end = to == null ? bars.length : firstBarAtOrAfter(bars, 1000 * to);
          const start = countBack > 0 ? Math.max(0, end - countBack) : from == null ? 0 : firstBarAtOrAfter(bars, 1000 * from);
          const result = [];
          for (let index = start; index < end; index++) result.push({ ...bars[index] });
          onResult(result, { noData: result.length === 0 });
        }, 0);
      };

    const subscriptions = new Map();
    overrides.unsubscribeBars = (listenerGuid) => {
      const unsubscribe = subscriptions.get(listenerGuid);
      subscriptions.delete(listenerGuid);
      return unsubscribe ? unsubscribe() : originalUnsubscribeBars?.(listenerGuid);
    };
    if (originalSubscribeBars)
      overrides.subscribeBars = (symbolInfo, resolution, onRealtime, listenerGuid, onResetCache) => {
        if (subscriptions.has(listenerGuid)) overrides.unsubscribeBars(listenerGuid);
        const local = localResolution(symbolInfo, resolution);
        if (!local) {
          const result = originalSubscribeBars(symbolInfo, resolution, onRealtime, listenerGuid, onResetCache);
          subscriptions.set(listenerGuid, () => originalUnsubscribeBars?.(listenerGuid));
          return result;
        }
        const unsubscribe = local.size == null ? () => {} : subscribeLocalBars(symbolInfo, local, onRealtime, onResetCache);
        subscriptions.set(listenerGuid, unsubscribe);
      };

    // Proxy invariants forbid replacing non-configurable read-only methods.
    // Only those feeds need a separate target. Never modify their descriptors.
    const descriptors = Object.getOwnPropertyDescriptors(datafeed);
    let locked = false;
    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = descriptors[key];
      if (!descriptor.configurable && !descriptor.writable) {
        descriptor.configurable = true;
        locked = true;
      }
    }
    const target = locked ? Object.create(Object.getPrototypeOf(datafeed), descriptors) : datafeed;
    const proxy = new Proxy(target, {
      get(_, property) {
        if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property];
        const value = Reflect.get(datafeed, property, datafeed);
        return typeof value === "function" ? value.bind(datafeed) : value;
      },
      set: (_, property, value) => Reflect.set(datafeed, property, value, datafeed),
    });
    wrappedDatafeeds.set(datafeed, proxy);
    wrappedDatafeeds.set(proxy, proxy);
    state.datafeedsPatched += 1;
    return proxy;
  }

  return wrapDatafeed;
}
