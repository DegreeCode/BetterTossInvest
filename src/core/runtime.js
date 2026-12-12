function createWorkerHub() {
  const handlers = new Set();
  const patchedPorts = new WeakSet();
  let snapshot;
  let started = false;

  function observe(worker, args) {
    const port = worker.port;
    if (!port || patchedPorts.has(port)) return;
    let url = String(args[0] ?? "");
    try { url = new URL(url, location.href).href; } catch {}
    const metadata = { url, options: args[1] ?? null, createdAt: new Date().toISOString() };
    port.addEventListener("message", (event) => {
      // A handler can unsubscribe and resubscribe while dispatching.
      for (const handler of snapshot ??= [...handlers]) {
        try { handler(event.data, metadata); }
        catch (error) { console.error("[BetterTossInvest] SharedWorker handler failed", error); }
      }
    }, true);
    patchedPorts.add(port);
  }

  function start() {
    started = true;
    try {
      const NativeSharedWorker = window.SharedWorker;
      if (typeof NativeSharedWorker !== "function") return;
      window.SharedWorker = new Proxy(NativeSharedWorker, {
        construct(target, args, newTarget) {
          const worker = Reflect.construct(target, args, newTarget);
          try { observe(worker, args); }
          catch (error) { console.warn("[BetterTossInvest] SharedWorker port unavailable", error); }
          return worker;
        },
      });
    } catch (error) {
      console.warn("[BetterTossInvest] SharedWorker unavailable", error);
    }
  }

  return {
    onMessage(handler) {
      if (!started) start();
      handlers.add(handler);
      snapshot = null;
      return () => {
        snapshot = null;
        return handlers.delete(handler);
      };
    },
  };
}

// Both the page and legacy chart frames replace array.push when webpack starts.
// Each replacement can retain its predecessor, so dispatch only at the newest
// layer. A different chunk pushed synchronously by the runtime still runs.
function watchWebpackChunks(target, key, dispatch) {
  const installed = new WeakSet();
  const warn = (error) => console.warn(`[BetterTossInvest] ${key}`, error);
  function processChunk(payload) {
    try { dispatch(payload); } catch (error) { warn(error); }
  }
  function install(chunks) {
    if (!Array.isArray(chunks) || installed.has(chunks)) return chunks;
    installed.add(chunks);
    for (const payload of chunks) processChunk(payload);
    const descriptor = Object.getOwnPropertyDescriptor(chunks, "push");
    if (descriptor?.get || descriptor?.set || descriptor?.writable === false) return chunks;
    let current;
    function wrap(push) {
      return function wrappedPush(...payloads) {
        if (current === wrappedPush) for (const payload of payloads) processChunk(payload);
        return push.apply(chunks, payloads);
      };
    }
    current = wrap(chunks.push);
    if (descriptor && !descriptor.configurable) chunks.push = current;
    else if (descriptor || Object.isExtensible(chunks)) {
      Object.defineProperty(chunks, "push", {
        configurable: true,
        enumerable: descriptor?.enumerable ?? false,
        get: () => current,
        set(next) {
          if (typeof next === "function" && next !== current) current = wrap(next);
        },
      });
    }
    return chunks;
  }

  let chunks;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    chunks = install(target[key] ?? []);
    if (!descriptor || (descriptor.configurable && descriptor.writable)) {
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable: descriptor?.enumerable ?? true,
        get: () => chunks,
        set(value) {
          chunks = value;
          try { install(value); } catch (error) { warn(error); }
        },
      });
    }
  } catch (error) { warn(error); }
  return () => Array.isArray(chunks) ? chunks : [];
}

function createWebpackHub() {
  const handlers = new Set();
  const transforms = [];
  const transformed = new WeakMap();
  let getChunks;

  function invoke(handler, chunk) {
    try { handler(chunk); }
    catch (error) { console.error("[BetterTossInvest] webpack handler failed", error); }
  }
  function add(handler) {
    if (handlers.has(handler)) return;
    handlers.add(handler);
    if (!getChunks) {
      getChunks = watchWebpackChunks(window, "webpackChunk_N_E", (chunk) => {
        for (const listener of handlers) invoke(listener, chunk);
      });
    } else {
      for (const chunk of getChunks()) invoke(handler, chunk);
    }
  }

  // Walk a chunk once for all features. Replaying an already modified chunk
  // must not inject another subscription or another set of resolution controls.
  function rewriteModules(chunk, first = 0) {
    const modules = chunk?.[1];
    if (!modules || typeof modules !== "object") return;
    for (const id of Object.keys(modules)) {
      // Skip site-owned accessors and immutable exports before features record a patch.
      const descriptor = Object.getOwnPropertyDescriptor(modules, id);
      if (!descriptor?.writable || typeof descriptor.value !== "function") continue;
      const original = descriptor.value;
      let factory = original;
      for (let i = Math.max(first, transformed.get(original) ?? 0); i < transforms.length; i++) {
        try {
          const replacement = transforms[i](factory, id);
          if (typeof replacement === "function") factory = replacement;
        } catch (error) {
          console.error(`[BetterTossInvest] 모듈 ${id} 변환 실패`, error);
        }
      }
      if (factory !== original && Reflect.set(modules, id, factory)) transformed.set(factory, transforms.length);
    }
  }
  return {
    add,
    transformFactories(transform) {
      const first = transforms.length;
      transforms.push(transform);
      if (!first) add(rewriteModules);
      else for (const chunk of getChunks()) rewriteModules(chunk, first);
    },
  };
}

const runtime = {
  edition: "release",
  version: VERSION,
  settings,
  modules: {},
  workerHub: createWorkerHub(),
  webpackHub: createWebpackHub(),
  chartHub: null,
  localCharts: null,
  navigationWorkPaused,
  openSettings: null,
};

Object.defineProperty(window, "__TOSS_INTEGRATED__", {
  configurable: false,
  enumerable: false,
  value: runtime,
});
