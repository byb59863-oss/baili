const test = require('node:test');
const assert = require('node:assert/strict');
// aegnt-agent.js 顶层依赖 axios 等第三方包：这里只抽出纯函数来测，测试不依赖 node_modules
const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../aegnt/aegnt-agent.js'), 'utf8');
const m = src.match(/function findRepeatLoop\(text\) \{[\s\S]*?\n\}\n/);
assert.ok(m, '找不到 findRepeatLoop');
const findRepeatLoop = new Function(m[0] + '; return findRepeatLoop;')();

const LINE = '我来做一个真能玩的第一人称射击小关卡，用 WebGL 实时渲染，把光影、材质、反射和粒子效果尽量做满。先开始生成，完成后我会实际在浏览器里打开验证。';

test('同一段话连续复读 4 次以上 → 判定为循环', () => {
  const r = findRepeatLoop('前面正常内容。' + LINE.repeat(5));
  assert.ok(r && r.period === LINE.length);
});
test('只重复 3 次不误判', () => assert.equal(findRepeatLoop(LINE.repeat(3)), null));
test('正常长文不误判', () => {
  let t = ''; for (let i = 0; i < 80; i++) t += '第' + i + '段：' + 'abcdefghij'.split('').reverse().join('') + i * 7 + '，内容各不相同 ' + Math.sin(i) + '。\n';
  assert.equal(findRepeatLoop(t), null);
});
test('大段空白 / 分隔线重复不算复读', () => {
  assert.equal(findRepeatLoop(' '.repeat(3000)), null);
  assert.equal(findRepeatLoop('='.repeat(3000)), null);
  assert.equal(findRepeatLoop('-- ** -- ** '.repeat(300)), null);
});
test('复读发生在末尾才判定（前面再长也行）', () => {
  assert.ok(findRepeatLoop('x'.repeat(5000).split('').map((c, i) => String.fromCharCode(0x4e00 + (i * 31) % 2000)).join('') + LINE.repeat(4)));
});
