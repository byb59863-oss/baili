/* Baili Aegnt — HTML 运行时验收沙箱
 *
 * 修复：之前的实现在宿主侧创建 document / Proxy 桩，再把它们注入 vm 上下文。
 * 页面脚本可以从这些宿主函数的 .constructor 拿到宿主 Function，进而逃逸到 process。
 *
 * 现在：所有桩对象（document、Proxy 万能桩、元素、事件、rAF）都在沙箱 realm 内部创建。
 * 宿主只做三件事：把 id 列表和页面脚本以字符串形式送进去、调用无参入口函数、读回 JSON 字符串。
 * 沙箱上下文是 Object.create(null)，且禁止字符串代码生成。
 */
'use strict';
const vm = require('vm');

const BOOT = `
var __idSet = {};
var __ids = /*__IDS__*/[];
for (var __i = 0; __i < __ids.length; __i++) __idSet[__ids[__i]] = true;
var __errs = [], __evErr = [], __missing = {}, __rafQ = [], __els = {}, __bases = [];
function __errText(e) { return String((e && e.name ? e.name + ': ' : '') + ((e && e.message) || e)).slice(0, 200); }

function __anyStub() {
  var p = new Proxy(function () {}, {
    get: function (t, k) {
      if (k === 'then') return undefined;
      if (k === Symbol.toPrimitive) return function (hint) { return hint === 'number' ? 0 : ''; };
      if (k === Symbol.iterator) return function () { return [][Symbol.iterator](); };
      return typeof k === 'symbol' ? undefined : p;
    },
    apply: function () { return p; },
    construct: function () { return p; },
    set: function () { return true; },
  });
  return p;
}
var anyStub = __anyStub();

function __mkStyle() {
  var st = {};
  var m = {
    setProperty: function (k, v) { st[k] = String(v); },
    getPropertyValue: function (k) { return (k in st) ? String(st[k]) : ''; },
    removeProperty: function (k) { var o = st[k]; delete st[k]; return o === undefined ? '' : String(o); },
  };
  return new Proxy(st, {
    get: function (t, k) { if (k in m) return m[k]; if (k in t) return t[k]; return typeof k === 'symbol' ? undefined : ''; },
    set: function (t, k, v) { t[k] = v; return true; },
  });
}
function __mkClassList() {
  var arr = [];
  var cl = {
    add: function () { for (var i = 0; i < arguments.length; i++) if (arr.indexOf(arguments[i]) < 0) arr.push(arguments[i]); },
    remove: function () { for (var i = 0; i < arguments.length; i++) { var j = arr.indexOf(arguments[i]); if (j >= 0) arr.splice(j, 1); } },
    toggle: function (c, force) { var has = arr.indexOf(c) >= 0, want = (force === undefined) ? !has : !!force; if (want && !has) arr.push(c); if (!want && has) arr.splice(arr.indexOf(c), 1); return want; },
    contains: function (c) { return arr.indexOf(c) >= 0; },
    replace: function (a, b) { var j = arr.indexOf(a); if (j < 0) return false; arr[j] = b; return true; },
    item: function (i) { return arr[i] === undefined ? null : arr[i]; },
    forEach: function (f) { arr.slice().forEach(f); },
    toString: function () { return arr.join(' '); },
  };
  return new Proxy(cl, { get: function (t, k) { if (k === 'length') return arr.length; if (k in t) return t[k]; return typeof k === 'symbol' ? undefined : anyStub; } });
}

function __mkEl(name) {
  var base = {
    style: __mkStyle(), dataset: {}, children: [], innerHTML: '', textContent: '', value: '', id: name,
    width: 300, height: 150, clientWidth: 300, clientHeight: 150, offsetWidth: 300, offsetHeight: 150,
  };
  __bases.push(base);
  base.getContext = function () {
    return new Proxy({}, {
      get: function (t, p) {
        if (p === 'canvas') return el;
        if (p === 'measureText') return function () { return { width: 10 }; };
        if (p === 'createLinearGradient' || p === 'createRadialGradient') return function () { return { addColorStop: function () {} }; };
        return function () {};
      },
      set: function () { return true; },
    });
  };
  base.addEventListener = function (ev, fn) { base.__listeners = base.__listeners || {}; (base.__listeners[ev] = base.__listeners[ev] || []).push(fn); };
  // 子节点要真的增删：页面常写 while (box.firstChild) box.removeChild(box.firstChild)，桩若永远有子节点就会死循环被判超时
  base.appendChild = function (c) { base.children.push(c); return c; };
  base.append = function () { for (var i = 0; i < arguments.length; i++) base.children.push(arguments[i]); };
  base.prepend = function () { for (var i = arguments.length - 1; i >= 0; i--) base.children.unshift(arguments[i]); };
  base.insertBefore = function (c) { base.children.push(c); return c; };
  base.removeChild = function (c) { var j = base.children.indexOf(c); if (j >= 0) base.children.splice(j, 1); return c; };
  base.replaceChildren = function () { base.children.length = 0; for (var i = 0; i < arguments.length; i++) base.children.push(arguments[i]); };
  base.remove = function () {};
  Object.defineProperty(base, 'firstChild', { get: function () { return base.children.length ? base.children[0] : null; } });
  Object.defineProperty(base, 'firstElementChild', { get: function () { return base.children.length ? base.children[0] : null; } });
  Object.defineProperty(base, 'lastChild', { get: function () { return base.children.length ? base.children[base.children.length - 1] : null; } });
  Object.defineProperty(base, 'lastElementChild', { get: function () { return base.children.length ? base.children[base.children.length - 1] : null; } });
  Object.defineProperty(base, 'childElementCount', { get: function () { return base.children.length; } });
  base.getBoundingClientRect = function () { return { width: 300, height: 150, left: 0, top: 0, right: 300, bottom: 150, x: 0, y: 0 }; };
  base.classList = __mkClassList();
  base.querySelector = function () { return __mkEl('q'); };
  base.querySelectorAll = function () { return []; };
  var el = new Proxy(base, {
    get: function (t, p) { return (p in t) ? t[p] : (typeof p === 'symbol' ? undefined : anyStub); },
    set: function (t, p, v) { t[p] = v; return true; },
  });
  return el;
}

var __docBase = {
  getElementById: function (id) {
    if (!__idSet[id]) { __missing[id] = true; return null; }
    return (__els[id] = __els[id] || __mkEl(id));
  },
  querySelector: function (sel) {
    var m = String(sel || '').match(/^#([\\w-]+)$/);
    if (m && !__idSet[m[1]]) { __missing[m[1]] = true; return null; }
    return __mkEl('q');
  },
  querySelectorAll: function () { return []; },
  getElementsByClassName: function () { return []; },
  getElementsByTagName: function () { return []; },
  createElement: function () { return __mkEl('c'); },
  createElementNS: function () { return __mkEl('c'); },
  createDocumentFragment: function () { return __mkEl('f'); },
  createTextNode: function () { return __mkEl('t'); },
  body: __mkEl('body'), documentElement: __mkEl('html'), head: __mkEl('head'),
  readyState: 'complete', hidden: false, title: '', cookie: '',
  fonts: { ready: Promise.resolve(), load: function () { return Promise.resolve([]); }, check: function () { return true; } },
  addEventListener: function () {}, removeEventListener: function () {},
};
var document = new Proxy(__docBase, {
  get: function (t, k) { return (k in t) ? t[k] : (typeof k === 'symbol' ? undefined : anyStub); },
  set: function (t, k, v) { t[k] = v; return true; },
});

function __store() {
  var s = {};
  return {
    getItem: function (k) { return (k in s) ? s[k] : null; },
    setItem: function (k, v) { s[k] = String(v); },
    removeItem: function (k) { delete s[k]; },
  };
}
var window = this, self = this;
var navigator = new Proxy({ userAgent: 'aegnt-verify', maxTouchPoints: 0, vibrate: function () {}, language: 'zh-CN', languages: ['zh-CN'], platform: 'Linux', onLine: true }, { get: function (t, k) { return (k in t) ? t[k] : (typeof k === 'symbol' ? undefined : anyStub); } });
var location = { href: 'about:blank', search: '', hash: '' };
var localStorage = __store(), sessionStorage = __store();
function requestAnimationFrame(fn) { __rafQ.push(fn); return __rafQ.length; }
function cancelAnimationFrame() {}
function setInterval() { return 0; }
function clearInterval() {}
function setTimeout() { return 0; }
function clearTimeout() {}
function alert() {}
function prompt() { return ''; }
function confirm() { return true; }
function fetch() { return Promise.resolve(anyStub); }
var console = { log: function () {}, warn: function () {}, error: function () {}, info: function () {}, debug: function () {} };
var performance = { now: function () { return 0; } };
var innerWidth = 390, innerHeight = 844, devicePixelRatio = 1, screen = { width: 390, height: 844 };
var Image = anyStub, Audio = anyStub, AudioContext = anyStub, webkitAudioContext = anyStub, Event = anyStub, CustomEvent = anyStub;
var KeyboardEvent = anyStub, MouseEvent = anyStub, TouchEvent = anyStub, ResizeObserver = anyStub, IntersectionObserver = anyStub;
var MutationObserver = anyStub, Blob = anyStub, FileReader = anyStub, history = anyStub, XMLHttpRequest = anyStub;
var WebSocket = anyStub, Worker = anyStub, OffscreenCanvas = anyStub, Path2D = anyStub;
/*__EXTRA__*/
function getComputedStyle() { return anyStub; }
function matchMedia() { return { matches: false, addEventListener: function () {} }; }
function btoa(x) { return String(x); }
function atob(x) { return String(x); }
function structuredClone(x) { return x; }
function addEventListener() {}
function removeEventListener() {}

var __fakeEvent = new Proxy({
  preventDefault: function () {}, stopPropagation: function () {},
  clientX: 10, clientY: 10, key: 'ArrowRight',
  touches: [{ clientX: 10, clientY: 10 }], changedTouches: [{ clientX: 10, clientY: 10 }],
}, { get: function (t, p) { return (p in t) ? t[p] : anyStub; } });

function __fireEvents() {
  for (var i = 0; i < __bases.length; i++) {
    var ls = __bases[i].__listeners;
    if (!ls) continue;
    for (var k in ls) {
      var fns = ls[k];
      for (var j = 0; j < fns.length; j++) {
        try { fns[j](__fakeEvent); } catch (e) { __evErr.push('事件处理：' + __errText(e)); }
      }
    }
  }
}
function __runFrames() {
  var q = __rafQ.slice(0, 3);
  for (var i = 0; i < q.length; i++) {
    try { q[i](16); } catch (e) { __errs.push('动画帧：' + __errText(e)); }
  }
}
function __report() {
  return JSON.stringify({ errs: __errs, ev: __evErr, missing: Object.keys(__missing) });
}
`;

function hostErrText(e) {
  return String((e && e.name ? e.name + ': ' : '') + ((e && e.message) || e)).slice(0, 200);
}

// 浏览器里有、沙箱里没有的全局名：页面用到时当成万能桩，不算页面的错
const KNOWN_BROWSER_GLOBALS = new Set(('requestIdleCallback cancelIdleCallback queueMicrotask URL URLSearchParams TextEncoder TextDecoder DOMParser XMLSerializer CSS crypto '
  + 'speechSynthesis SpeechSynthesisUtterance Notification HTMLElement Element Node NodeList DocumentFragment AbortController DOMRect DOMMatrix DOMException getSelection '
  + 'scrollTo scrollBy scroll open close print focus blur visualViewport outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset screenX screenY isSecureContext '
  + 'indexedDB caches MessageChannel BroadcastChannel Option parent top frames opener postMessage customElements Response Request Headers FormData EventSource Storage '
  + 'Selection Range File FileList DataTransfer ClipboardItem PerformanceObserver ImageData ImageBitmap createImageBitmap CanvasRenderingContext2D SVGElement HTMLCanvasElement '
  + 'HTMLInputElement HTMLDivElement PointerEvent WheelEvent InputEvent FocusEvent DragEvent ClipboardEvent AnimationEvent UIEvent Touch WebGLRenderingContext WebGL2RenderingContext '
  + 'OscillatorNode GainNode AnalyserNode SpeechRecognition webkitSpeechRecognition DeviceOrientationEvent DeviceMotionEvent Gamepad getGamepads onerror onload '
  + 'requestFullscreen exitFullscreen Intl').split(/\s+/));

function undefNames(texts) {
  const out = [];
  texts.forEach((t) => { const m = /ReferenceError: ([A-Za-z_$][\w$]*) is not defined/.exec(String(t)); if (m) out.push(m[1]); });
  return out;
}
// 页面自己没声明、又像浏览器 API（已知名 / 大驼峰构造器 / webkit 前缀）→ 补桩重跑；其余 ReferenceError 才是页面真错
function isBrowserLike(name, html) {
  if (new RegExp('\\b(?:var|let|const|function|class)\\s+' + name + '\\b').test(html)) return false;
  return KNOWN_BROWSER_GLOBALS.has(name) || /^[A-Z][A-Za-z0-9]*$/.test(name) || /^(webkit|moz|ms)[A-Z]/.test(name);
}

function runOnce(html, scripts, ids, extra) {
  let bootSrc = BOOT.split('/*__IDS__*/[]').join(JSON.stringify(ids));
  bootSrc = bootSrc.split('/*__EXTRA__*/').join(extra.length ? 'var ' + extra.map((n) => n + ' = anyStub').join(', ') + ';' : '');
  const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(bootSrc, ctx, { timeout: 2000, filename: 'aegnt-dom-stub.js' });
  const errors = [];
  (scripts || []).forEach((s, i) => {
    try { vm.runInContext(String(s), ctx, { timeout: 3000, filename: 'inline-' + i + '.js' }); }
    catch (e) { errors.push('初始化执行（第' + (i + 1) + '段）：' + hostErrText(e)); }
  });
  vm.runInContext('__fireEvents(); __runFrames();', ctx, { timeout: 3000 });
  const rep = JSON.parse(vm.runInContext('__report()', ctx, { timeout: 1000 }));
  return { errors: errors.concat(rep.errs), evErrors: rep.ev, missing: rep.missing };
}

/**
 * 在无宿主对象的沙箱里实跑页面脚本，返回致命错误、事件警告和缺失 id。
 * 遇到「浏览器 API 沙箱里没有」的 ReferenceError 时自动补桩重跑（最多 10 次），避免把好页面判成失败。
 * @param {string} html   页面原文（只用于提取 id）
 * @param {string[]} scripts 内联脚本源码
 * @returns {{errors: string[], evErrors: string[], missing: string[]}}
 */
function runtimeCheck(html, scripts) {
  const ids = [];
  String(html || '').replace(/\bid\s*=\s*["']([^"']+)["']/gi, (_, id) => { ids.push(id); return ''; });
  const extra = [];
  let res = runOnce(html, scripts, ids, extra);
  for (let n = 0; n < 10; n++) {
    const add = undefNames([].concat(res.errors, res.evErrors)).filter((x) => !extra.includes(x) && isBrowserLike(x, String(html || '') + (scripts || []).join('\n')));
    if (!add.length) break;
    extra.push(...add);
    res = runOnce(html, scripts, ids, extra);
  }
  return res;
}

module.exports = { runtimeCheck };
