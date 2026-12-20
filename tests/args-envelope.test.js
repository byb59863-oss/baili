// 参数被多包一层 {"arguments":"{...}"} 时要能拆开（曾有工具参数因此丢失 files / stage_only，反复报 bg_field 缺失）
const assert = require('assert');
const Module = require('module');
const orig = Module._load;
Module._load = function (req) { try { return orig.apply(this, arguments); } catch (e) { if (e.code === 'MODULE_NOT_FOUND' && !req.startsWith('.')) return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) }); throw e; } };
const { parseToolArgs } = require('../aegnt/aegnt-agent.js');
const f = { files: [{ name: 'bg_field.xml', content: '<a/>' }], stage_only: true };
assert.deepStrictEqual(parseToolArgs(JSON.stringify(f)).args, f);
assert.deepStrictEqual(parseToolArgs(JSON.stringify({ arguments: JSON.stringify(f) })).args, f);
assert.deepStrictEqual(parseToolArgs(JSON.stringify({ arguments: { arguments: JSON.stringify(f) } })).args, f);
assert.deepStrictEqual(parseToolArgs(JSON.stringify({ arguments: 'oops', x: 1 })).args, { arguments: 'oops', x: 1 });
console.log('args-envelope ok');
