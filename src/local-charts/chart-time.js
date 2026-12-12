function createTickChartTimeCompatibility({ ticksEnabled, isTickResolution }, state) {
  const charts = new WeakSet();
  const converters = new WeakSet();
  const scales = new WeakSet();
  const timezoneFormatters = new Map();
  state.tickTimeConvertersPatched = 0;
  state.tickTimeScalesPatched = 0;

  function userTime(time, timezone) {
    const milliseconds = Math.round(time * 1_000);
    if (timezone === "Etc/UTC" || timezone === "UTC") return milliseconds;
    let entry = timezoneFormatters.get(timezone);
    if (!entry) {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone, calendar: "gregory", numberingSystem: "latn",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      });
      entry = { formatter };
      timezoneFormatters.set(timezone, entry);
    }
    // Reuse only the last UTC second per timezone. Adjacent seconds can
    // have different offsets at a daylight-saving transition.
    const second = Math.floor(milliseconds / 1_000) * 1_000;
    if (entry.second !== second) {
      const parts = {};
      for (const { type, value } of entry.formatter.formatToParts(second)) {
        if (type !== "literal") parts[type] = Number(value);
      }
      entry.offset = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - second;
      entry.second = second;
    }
    return milliseconds + entry.offset;
  }

  // Private properties can be read-only or disappear between layout updates.
  // Keep native calls outside this guard so their own errors still propagate.
  function tryPatch(install, target, context) {
    try {
      install(target, context);
    } catch {
      // Leave the original API available and retry on the next access.
    }
  }

  function patchScale(chart, widget) {
    const scale = chart.getTimeScale?.()?._timeScale;
    if (!scale || scales.has(scale) || typeof scale.indexToUserTime !== "function" ||
        typeof scale.indexToTimePoint !== "function") return;
    const DateConstructor = widget._iFrame?.contentWindow?.Date ?? Date;
    const indexToUserTime = scale.indexToUserTime;
    function tickUserTime(index, ...args) {
      try {
        if (isTickResolution(chart.resolution()) != null) {
          const time = this.indexToTimePoint(index);
          const selectedTimezone = chart.getTimezoneApi?.()?.getTimezone?.();
          let timezone = typeof selectedTimezone === "string" ? selectedTimezone : selectedTimezone?.id;
          if (!timezone || timezone === "exchange") {
            timezone = chart._chartWidget?.model?.()?.model?.()?.mainSeries?.()?.symbolInfo?.()?.timezone;
          }
          // Tick marks may be absent or second-rounded inside a burst.
          if (Number.isFinite(time) && timezone) return new DateConstructor(userTime(time, timezone));
        }
      } catch {
        // Unknown timezones and a detached scale keep the library's conversion.
      }
      return indexToUserTime.call(this, index, ...args);
    }
    if (!Reflect.set(scale, "indexToUserTime", tickUserTime)) return;
    scales.add(scale);
    state.tickTimeScalesPatched += 1;
  }

  function patchConverter(converter, chart) {
    if (!converter || converters.has(converter) ||
        typeof converter.convertTimePointIndexToPublicTime !== "function" ||
        typeof converter.convertTimePointIndexToInternalTime !== "function") return;
    const convertPublicTime = converter.convertTimePointIndexToPublicTime;
    function tickPublicTime(index, ...args) {
      try {
        if (isTickResolution(chart.resolution()) != null) {
          // end_of_period_timescale_marks drops milliseconds in the axis label.
          // Tick bars already have unique UTC timestamps.
          const time = this.convertTimePointIndexToInternalTime(index);
          if (Number.isFinite(time)) return time;
        }
      } catch {
        // The chart or its series may have been removed since installation.
      }
      return convertPublicTime.call(this, index, ...args);
    }
    if (!Reflect.set(converter, "convertTimePointIndexToPublicTime", tickPublicTime)) return;
    converters.add(converter);
    state.tickTimeConvertersPatched += 1;
  }

  function patchChart(chart, widget) {
    if (!chart || charts.has(chart) || typeof chart._getTimeConverter !== "function") return;
    const getTimeConverter = chart._getTimeConverter;
    function timeConverter(...args) {
      tryPatch(patchScale, chart, widget);
      const converter = getTimeConverter.apply(this, args);
      tryPatch(patchConverter, converter, chart);
      return converter;
    }
    if (Reflect.set(chart, "_getTimeConverter", timeConverter)) charts.add(chart);
  }

  function patchWidgetMethod(widget, method) {
    const original = widget[method];
    if (typeof original !== "function") return;
    Reflect.set(widget, method, function (...args) {
      const chart = original.apply(this, args);
      tryPatch(patchChart, chart, widget);
      return chart;
    });
  }

  return function patchWidget(widget) {
    if (!ticksEnabled) return;
    // Install before the site subscribes to crossHairMoved/getEntityValues,
    // including charts added later when switching to a multi-chart layout.
    for (const method of ["chart", "activeChart"]) tryPatch(patchWidgetMethod, widget, method);
  };
}
