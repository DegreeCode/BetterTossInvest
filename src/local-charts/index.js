function installLocalCharts(moduleState) {
  if (runtime.localCharts) {
    moduleState.sharedState = runtime.localCharts;
    return;
  }
  const resolutions = createLocalResolutions();
  const { secondsEnabled, ticksEnabled, normalizeInstrumentCode } = resolutions;
  const state = Object.assign(moduleState, {
    version: VERSION,
    active: true,
    tradingViewPatched: false,
    datafeedsPatched: 0,
    widgetsCaptured: 0,
    webpackChartModules: runtime.chartHub.state.patchedModules,
    activeResolution: null,
    historicalCandleRequestsForSeconds: 0,
    historicalCandleRequestsForTicks: 0,
    source: "existing-tick-response-table-and-websocket",
    lastError: null,
  });
  runtime.localCharts = state;
  const patchWidgetTime = createTickChartTimeCompatibility(resolutions, state);
  Object.defineProperty(window, "__TOSS_LOCAL_SECONDS__", {
    configurable: true,
    enumerable: false,
    value: state,
  });
  const trades = createTradeStore({
    maxTicksPerSymbol: settings.enableSec.maxTicksPerSymbol,
    maxSymbolBuckets: settings.enableSec.maxSymbolBuckets,
    currentInstrumentCode: resolutions.currentInstrumentCode,
    onError: (error) => { state.lastError = String(error); },
  });
  const sources = createTradeSources(trades, resolutions);
  installLegacyTickCompatibility(state, resolutions);
  const chartWidgets = new Set();
  let pendingChartResets = new Map();
  function* liveWidgets() {
    for (const reference of chartWidgets) {
      const widget = reference.deref();
      if (!widget || widget._iFrame?.isConnected === false) chartWidgets.delete(reference);
      else yield widget;
    }
  }
  function resetCharts() {
    const requests = pendingChartResets;
    pendingChartResets = new Map();
    for (const widget of liveWidgets()) {
      let count;
      try { count = widget.chartsCount(); } catch { continue; }
      for (let index = 0; index < count; index++) {
        try {
          const chart = widget.chart(index);
          const symbols = requests.get(String(chart.resolution()));
          if (symbols?.has(normalizeInstrumentCode(chart.symbol()))) chart.resetData();
        } catch {
          // 레이아웃 전환 중 제거된 차트가 있어도 나머지 차트는 계속 갱신한다.
        }
      }
    }
  }
  function scheduleTickChartReset(code, count, unit = "T") {
    if (!pendingChartResets.size) setTimeout(resetCharts, 0);
    const resolution = `${count}${unit}`;
    let symbols = pendingChartResets.get(resolution);
    if (!symbols) pendingChartResets.set(resolution, symbols = new Set());
    symbols.add(code);
  }
  const wrapDatafeed = createLocalDatafeed({
    state, trades, resolutions, scanLoadedTrades: sources.scanLoadedTrades, scheduleTickChartReset,
  });
  installLocalResolutionControls(state, resolutions);
  sources.start();
  runtime.chartHub.add({
    key: secondsEnabled ? "enableSec" : "enableTick",
    transformOptions(options) {
      const enabledFeatures = ["custom_resolutions"];
      if (secondsEnabled) enabledFeatures.push("seconds_resolution");
      if (ticksEnabled) enabledFeatures.push("tick_resolution");
      // 별도 분봉 메뉴가 없는 지수 페이지는 TradingView의 기본 주기 메뉴를 사용한다.
      if (/^\/indices\//.test(location.pathname)) enabledFeatures.push("header_widget", "header_resolutions");
      return {
        ...configureChartFeatures(options, { enable: enabledFeatures }),
        datafeed: wrapDatafeed(options.datafeed),
      };
    },
    onCreated(widget) {
      patchWidgetTime(widget);
      // Also prune dead weak references when no late updates trigger a reset.
      for (const previous of liveWidgets()) if (previous === widget) return;
      chartWidgets.add(new WeakRef(widget));
      state.tradingViewPatched = true;
      state.widgetsCaptured += 1;
      const ready = () => {
        try {
          const chart = widget.activeChart();
          const syncResolution = () => { state.activeResolution = String(chart.resolution()); };
          syncResolution();
          chart.onIntervalChanged?.()?.subscribe?.(null, syncResolution);
        } catch (error) {
          state.lastError = String(error);
        }
      };
      if (typeof widget.chartReady === "function") widget.chartReady().then(ready).catch((error) => { state.lastError = String(error); });
      else widget.onChartReady?.(ready);
    },
  });
}
