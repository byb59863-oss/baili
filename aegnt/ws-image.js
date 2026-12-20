/* 编程工作区 Docker 镜像（baili-ws:1）自动补建。
 * 服务启动时调用 ensureImage()：有 docker、没有镜像、有 Dockerfile 才会后台构建；已有镜像则直接跳过（毫秒级）。
 * 镜像存在 Docker 自己的目录里，删除/覆盖 src 不影响它；只有换服务器或手动 rmi 后才会重新构建。
 * 环境变量：AEGNT_WS_IMAGE（镜像名，默认 baili-ws:1）、AEGNT_WS_AUTOBUILD=0（关闭自动构建）。 */
'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const image = () => process.env.AEGNT_WS_IMAGE || 'baili-ws:1';
let building = false;

function ensureImage(log) {
  const say = typeof log === 'function' ? log : (m) => console.log(m);
  if (process.env.AEGNT_WS_AUTOBUILD === '0' || process.env.AEGNT_WS_DRIVER === 'bwrap' || building) return;
  const dockerfile = path.join(__dirname, '..', 'docker', 'workspace.Dockerfile');
  if (!fs.existsSync(dockerfile)) return;
  cp.execFile('docker', ['image', 'inspect', image()], { timeout: 20000 }, (err) => {
    if (!err) return; // 镜像已存在
    if (err.code === 'ENOENT') return say('[ws-image] 没装 docker，工作区将使用 bwrap（装 docker 后重启即可自动构建镜像）');
    // 其余错误：多半是镜像不存在；若是权限问题，build 也会失败并在下面给出提示
    building = true;
    say('[ws-image] 未发现镜像 ' + image() + '，开始后台构建（需要联网，约几分钟）…');
    const dir = path.dirname(dockerfile);
    const p = cp.spawn('docker', ['build', '-t', image(), '-f', dockerfile, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    p.stderr.on('data', (d) => { tail = (tail + d).slice(-600); });
    p.on('error', (e) => { building = false; say('[ws-image] 构建无法启动：' + e.message); });
    p.on('close', (code) => {
      building = false;
      say(code === 0 ? '[ws-image] 镜像构建完成：' + image() : '[ws-image] 构建失败（退出码 ' + code + '，若提示 permission denied 请确认运行用户在 docker 组并重启服务）：' + tail.replace(/\s+/g, ' ').slice(-300));
    });
  });
}

module.exports = { ensureImage };
