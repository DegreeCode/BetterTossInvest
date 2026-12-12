function installBidAsk(moduleState) {
  if (window.top !== window.self) return;
  if (window.__tossNativeBidAsk?.installed) return;
  const MAX_CACHED_SYMBOLS = settings.bidAsk.maxCachedSymbols;
  const bookByCode = new Map();
  const frameRecords = new Map();
  const subscriptionsByModel = new WeakMap();
  const requireByChunks = new WeakMap();
  const bidAskClassByChunks = new WeakMap();
  const state = Object.assign(moduleState, { nativeSourcesInstalled: 0 });
  const BID_ASK_OVERRIDES = Object.freeze({
    "mainSeriesProperties.bidAsk.visible": true,
    "scalesProperties.showBidAskLabels": true,
  });
  function warn(...args) {
    console.warn("[Toss Native Bid/Ask]", ...args);
  }
  function asFiniteNumber(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && "" !== value.trim()) {
      const parsed = Number(value.replaceAll(",", ""));
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }
  function firstDefined(object, keys) {
    for (const key of keys) if (null != object?.[key]) return object[key];
  }
  function toArray(value) {
    return Array.isArray(value) ? value : null == value ? [] : [value];
  }
  function parseExtendedSymbol(symbol) {
    const value = String(symbol ?? "").trim();
    if (!value.startsWith("=")) return null;
    try {
      const parsed = JSON.parse(value.slice(1));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function normalizeCode(symbol) {
    const value = String(symbol ?? "").trim();
    if (!value) return "";
    // Charting Library는 통화가 붙은 심볼을 ={"currency-id":"KRW","symbol":"CODE"}
    // 형태로 quote API에 넘긴다. 실제 WS 종목 코드와 동일하게 정규화한다.
    const extended = parseExtendedSymbol(value);
    const withoutCurrencySuffix = String(extended?.symbol ?? extended?.ticker ?? extended?.proName ?? value)
      .trim()
      .split("#", 1)[0]
      .trim();
    const exchangeSeparator = withoutCurrencySuffix.lastIndexOf(":");
    const code = exchangeSeparator >= 0 ? withoutCurrencySuffix.slice(exchangeSeparator + 1).trim() : withoutCurrencySuffix;
    // 국내주식은 차트 심볼이 000660, 실시간 메시지가 A000660처럼
    // 서로 다른 형식을 사용할 수 있다. 해외 티커의 A 접두사는 건드리지 않고
    // 국내 종목 코드 형태(A + 숫자 6자리)만 같은 키로 정규화한다.
    return /^A\d{6}$/i.test(code) ? code.slice(1) : code.toUpperCase();
  }
  function priceFromLevel(level) {
    return asFiniteNumber(
      level && typeof level === "object" ? firstDefined(level, ["price", "value", "bidPrice", "askPrice", "offerPrice"]) : level,
    );
  }
  const bidKeys = ["bidPrices", "bids", "bidPrice"];
  const askKeys = ["offerPrices", "askPrices", "offers", "asks", "offerPrice", "askPrice"];
  const krwBidKeys = ["bidPricesKrw", "bidsKrw", "bidPriceKrw"];
  const krwAskKeys = ["offerPricesKrw", "askPricesKrw", "offersKrw", "asksKrw", "offerPriceKrw", "askPriceKrw"];
  function readSide(book, isBid, isKrw, exchangeRate) {
    const krwLevels = isKrw ? toArray(firstDefined(book, isBid ? krwBidKeys : krwAskKeys)) : null;
    const levels = krwLevels?.length ? krwLevels : toArray(firstDefined(book, isBid ? bidKeys : askKeys));
    const convert = isKrw && !krwLevels.length && String(book.currency ?? "").toUpperCase() !== "KRW";
    if (convert && !exchangeRate) return;
    let best;
    for (const level of levels) {
      const price = priceFromLevel(level);
      if (price == null || price <= 0) continue;
      if (best == null || (isBid ? price > best : price < best)) best = price;
    }
    if (best == null) return;
    const result = convert ? best * exchangeRate : best;
    if (Number.isFinite(result) && result > 0) return result;
  }
  function exchangeRateFrom(krwValue, nativeValue) {
    const krw = asFiniteNumber(krwValue);
    const native = asFiniteNumber(nativeValue);
    if (krw == null || krw <= 0 || native == null || native <= 0) return null;
    const rate = krw / native;
    return Number.isFinite(rate) && rate > 0 ? rate : null;
  }
  function bookExchangeRate(book) {
    const level = (keys) => priceFromLevel(toArray(firstDefined(book, keys))[0]);
    return exchangeRateFrom(level(krwBidKeys), level(bidKeys))
      ?? exchangeRateFrom(level(krwAskKeys), level(askKeys));
  }

  function touchEntry(code, { book, trade }) {
    const entry = bookByCode.get(code) ?? {};
    if (book) {
      entry.book = book;
      entry.bookRate = bookExchangeRate(book);
      entry.nativePrices = entry.krwPrices = null;
    }
    if (trade) {
      entry.tradeRate = exchangeRateFrom(trade.closeKrwDecimal ?? trade.closeKrw, trade.close)
        ?? exchangeRateFrom(trade.baseKrwDecimal ?? trade.baseKrw, trade.base);
    }
    const rate = entry.tradeRate ?? entry.bookRate ?? entry.exchangeRate;
    if (entry.exchangeRate !== rate) {
      entry.exchangeRate = rate;
      entry.krwPrices = null;
    }
    // Map의 삽입 순서를 LRU처럼 사용해 장시간 열린 탭의 메모리 사용을 제한한다.
    bookByCode.delete(code);
    bookByCode.set(code, entry);
    while (bookByCode.size > MAX_CACHED_SYMBOLS) bookByCode.delete(bookByCode.keys().next().value);
  }
  function resolveBidAskPrices(record) {
    const entry = bookByCode.get(record.code);
    if (!entry?.book) return null;
    let currency = entry.book.currency;
    try {
      currency = record.model.mainSeries().symbolInfo()?.currency_code ?? currency;
    } catch {}
    // 체결만 바뀐 경우와 같은 종목을 표시하는 여러 차트가 최우선 호가 계산을 공유한다.
    const isKrw = String(currency ?? "").toUpperCase() === "KRW";
    const key = isKrw ? "krwPrices" : "nativePrices";
    return entry[key] ??= {
      bid: readSide(entry.book, true, isKrw, entry.exchangeRate),
      ask: readSide(entry.book, false, isKrw, entry.exchangeRate),
    };
  }

  function emitNativeRecord(record) {
    const prices = resolveBidAskPrices(record);
    if (!prices || (prices.bid == null && prices.ask == null)) {
      record.lastBid = record.lastAsk = undefined;
      return;
    }
    if (prices.bid === record.lastBid && prices.ask === record.lastAsk) return;
    try {
      // KRX/NXT 통합호가가 같은 가격에 잠기면 같은 값 두 개를 그대로 전달한다.
      record.callback(record.symbol, { ...prices }, null);
      record.lastBid = prices.bid;
      record.lastAsk = prices.ask;
    } catch (error) {
      warn("매수·매도 호가선 갱신에 실패했습니다.", error);
    }
  }
  function emitNativeCode(code) {
    for (const [frame, { models }] of frameRecords) {
      if (!frame.isConnected) continue;
      for (const model of models) {
        const subscriptions = subscriptionsByModel.get(model);
        if (!subscriptions) continue;
        for (const record of [...subscriptions.values()]) {
          if (record.code === code && subscriptions.get(record.callback) === record) emitNativeRecord(record);
        }
      }
    }
  }
  function enforceChart(chart, model) {
    try {
      const visible = model?.mainSeries?.()?.properties?.()?.child?.("bidAsk")?.child?.("visible");
      const labels = model?.properties?.()?.childs?.()?.scalesProperties?.childs?.()?.showBidAskLabels;
      if (visible && visible.value?.() !== true) visible.setValue(true);
      if (labels && labels.value?.() !== true) labels.setValue(true);
      if (visible && labels) return;
    } catch {
      // 내부 속성 중 하나라도 처리하지 못하면 공개 API로 두 설정을 모두 적용한다.
    }
    try {
      chart?.applyOverrides?.(BID_ASK_OVERRIDES);
    } catch {}
  }
  async function loadBidAskClass(frameWindow) {
    // iframe이 새로 로드되어도 WindowProxy는 유지되므로 런타임의 청크 배열을 키로 쓴다.
    const chunks = frameWindow?.webpackChunktradingview;
    if (!chunks?.push) throw new Error("TradingView webpack runtime is not ready");
    const existing = bidAskClassByChunks.get(chunks);
    if (existing) return existing;
    const pending = (async () => {
      const webpackRequire = (function loadTradingViewRuntime() {
        const cached = requireByChunks.get(chunks);
        if (cached) return cached;
        let webpackRequire = null;
        const runtimeChunkId = `toss_bidask_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        chunks.push([
          [runtimeChunkId],
          {},
          (require) => {
            webpackRequire = require;
          },
        ]);
        if (typeof webpackRequire !== "function") throw new Error("TradingView webpack require capture failed");
        requireByChunks.set(chunks, webpackRequire);
        return webpackRequire;
      })();
      const findClass = () => {
        for (const [moduleId, factory] of Object.entries(webpackRequire.m ?? {})) {
          if (!/\bBidAsk\s*:/.test(readFactorySource(factory) ?? "")) continue;
          const candidate = webpackRequire(moduleId)?.BidAsk;
          if (typeof candidate === "function") return candidate;
        }
        return null;
      };
      // 청크/모듈 번호는 버전마다 바뀐다 (v27: 2650/13042, v32: 33599/235618).
      // 현재 iframe의 런타임이 가진 청크 이름과 export로 찾아 잘못된 URL 요청을 피한다.
      const mappedChunkId = readFactorySource(webpackRequire.u)?.match(
        /["']?(\d+)["']?\s*:\s*["']trading-custom-sources["']/,
      )?.[1];
      // 일부 런타임은 u를 언어 치환 함수로 감싸므로 원래 이름 맵이 보이지 않는다.
      // 지원 버전의 후보도 실제 파일 이름이 일치할 때만 로드한다.
      const chunkId = [mappedChunkId, 33599, 2650].filter((id) => id != null).map(Number).find((id) => {
        const filename = webpackRequire.u?.(id) ?? "";
        return !filename.includes("undefined") && /^trading-custom-sources\.[\w.-]+\.js$/.test(filename);
      });
      let BidAsk = findClass();
      if (!BidAsk) {
        if (chunkId == null) throw new Error("TradingView trading-custom-sources chunk was not found");
        await webpackRequire.e(chunkId);
        BidAsk = findClass();
      }
      if (!BidAsk) throw new Error("TradingView BidAsk export was not found");
      if (chunkId === 33599) {
        // v32는 Bid/Ask 라벨 번역도 분리했다. 소스만 로드하면 시세를 받은 뒤
        // 가격축 렌더링 중에 번역 모듈을 찾지 못해 차트가 멈춘다.
        const labelsFilename = webpackRequire.u(3696);
        if (labelsFilename.includes("undefined") || !/^[\w-]+\.3696\.[\w.-]+\.js$/.test(labelsFilename)) {
          throw new Error("TradingView BidAsk labels chunk was not found");
        }
        await webpackRequire.e(3696);
      }
      return BidAsk;
    })();
    bidAskClassByChunks.set(chunks, pending);
    try {
      return await pending;
    } catch (error) {
      bidAskClassByChunks.delete(chunks); // 지연 초기화/일시적인 청크 로드 실패 후 재시도한다.
      throw error;
    }
  }
  function createBidAskProvider(frame, model, records) {
    return {
      subscribeRealtime(symbol, callback) {
        const record = { model, symbol: String(symbol), code: normalizeCode(symbol), callback };
        records.set(callback, record);
        queueMicrotask(() => {
          if (!frame.isConnected || !frameRecords.get(frame)?.models.has(model)) return;
          if (subscriptionsByModel.get(model) === records && records.get(callback) === record) emitNativeRecord(record);
        });
      },
      unsubscribeRealtime(symbol, callback) {
        const record = records.get(callback);
        if (record && (symbol == null || record.symbol === String(symbol))) records.delete(callback);
      },
    };
  }

  async function installNativeSource(record, chart, model) {
    const { frame } = record;
    const BidAsk = await loadBidAskClass(frame.contentWindow);
    // 청크 로드 중 차트나 iframe이 교체된 경우 이전 모델에는 소스를 설치하지 않는다.
    if (!frame.isConnected || frameRecords.get(frame) !== record || !record.models.has(model)
      || chart?._chartWidget?.model?.()?.model?.() !== model || model.hasCustomSource?.("bidask")) return;
    const subscriptions = new Map();
    const provider = createBidAskProvider(frame, model, subscriptions);
    const series = model.mainSeries();
    const originalCurrencyCheck = series.isConvertedToOtherCurrency;
    const originalUnitCheck = series.isConvertedToOtherUnit;
    try {
      series.isConvertedToOtherCurrency = () => false;
      series.isConvertedToOtherUnit = () => false;
      model.addCustomSource("bidask", (id, chartModel) => {
        const source = new BidAsk(id, chartModel, provider, void 0);
        (function (source, model) {
          const events = model.mainSeries().dataEvents();
          events.symbolResolved().unsubscribeAll(source);
          events.symbolError().unsubscribeAll(source);
          source._createTradedSymbol = function () {
            const series = model.mainSeries();
            const symbolInfo = series.symbolInfo();
            const symbol =
              symbolInfo?.pro_name ?? symbolInfo?.full_name ?? symbolInfo?.name ?? series.proSymbol?.() ?? this._symbol ?? null;
            if (symbol !== this._symbol) {
              this._clearTradedSymbol();
              if (!(null == symbol || this._hibernated.value())) this._initTradedSymbol(symbol);
            }
          };
          events.symbolResolved().subscribe(source, source._createTradedSymbol);
          events.symbolError().subscribe(source, source._createTradedSymbol);
          source._createTradedSymbol();
        })(source, chartModel);
        return source;
      });
    } finally {
      series.isConvertedToOtherCurrency = originalCurrencyCheck;
      series.isConvertedToOtherUnit = originalUnitCheck;
    }
    subscriptionsByModel.set(model, subscriptions);
    state.nativeSourcesInstalled += 1;
    state.lastError = null;
  }
  function patchFrame(frame) {
    let record = frameRecords.get(frame);
    if (!record) {
      record = { frame, models: new Set(), pending: new WeakSet() };
      frameRecords.set(frame, record);
    }
    record.models.clear();
    let api, count;
    try {
      api = frame.contentWindow?.tradingViewApi;
      count = api?.chartsCount?.() ?? 0;
    } catch {
      return;
    }
    for (let index = 0; index < count; index += 1)
      try {
        const chart = api.chart(index);
        const model = chart?._chartWidget?.model?.()?.model?.();
        enforceChart(chart, model);
        if (!model) continue;
        record.models.add(model);
        if (record.pending.has(model) || (model.hasCustomSource?.("bidask") ?? subscriptionsByModel.has(model))) continue;
        subscriptionsByModel.delete(model);
        if (performance.now() < (record.retryAfter ?? 0)) continue;
        record.pending.add(model);
        installNativeSource(record, chart, model).catch((error) => {
          if (frameRecords.get(frame) !== record || !record.models.has(model)) return;
          record.retryAfter = performance.now() + 5_000;
          const message = String(error);
          state.lastError = message;
          if (record.lastError !== message) warn("차트에 매수·매도 호가선을 추가하지 못했습니다.", error);
          record.lastError = message;
        }).finally(() => record.pending.delete(model));
      } catch {
        // iframe가 레이아웃을 바꾸는 중이면 다음 탐색에서 다시 처리한다.
      }
  }
  function scanTradingViewTransports() {
    if (runtime.navigationWorkPaused()) return;
    const frames = new Set(document.querySelectorAll('iframe[id^="tradingview_"]'));
    for (const frame of frameRecords.keys()) if (!frames.has(frame)) frameRecords.delete(frame);
    for (const frame of frames) patchFrame(frame);
  }
  Object.defineProperty(window, "__tossNativeBidAsk", {
    configurable: true,
    value: {
      installed: true,
    },
  });
  runtime.workerHub.onMessage(function (messageData) {
    const destination = String(messageData?.data?.destination ?? messageData?.destination ?? "");
    const bookMatch = destination.match(/\/bidoffer\/([^?/#]+)/i);
    const tradeMatch = destination.match(/\/trade\/([^?/#]+)/i);
    if (!bookMatch && !tradeMatch) return;
    const body = parseWorkerBody(messageData);
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    const code = normalizeCode((bookMatch ?? tradeMatch)[1]);
    if (!code || (body.code != null && normalizeCode(body.code) !== code)) return;
    touchEntry(code, bookMatch ? { book: body } : { trade: body });
    emitNativeCode(code);
  });
  // 문서 전체의 DOM 변경을 감시하지 않고 iframe 로드와 기존 차트 전환만 확인한다.
  document.addEventListener("load", (event) => {
    if (event.target?.matches?.('iframe[id^="tradingview_"]')) scanTradingViewTransports();
  }, true);
  scanTradingViewTransports();
  setInterval(scanTradingViewTransports, 500);
}
