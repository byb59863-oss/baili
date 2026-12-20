/*
 * 「这个地址是不是内网 / 本机 / 元数据」的唯一实现（审计 ARCH-04 / SEC-06）。
 * 以前 aegnt-helpers、aegnt-live、aegnt-video、aegnt-browser 各写一份，规则互相不一致，
 * 改一处漏三处。现在都调用这里。
 *
 *   isDisallowedIp(ip)    IP 字面量：只放行全球单播（IPv4-mapped / 6to4 / NAT64 一并按内嵌地址或整段拦截）
 *   isPrivateHost(host)   主机名或 IP：localhost / .local / .internal / 私网 IP
 *   PRIVATE_HOST          上一个函数的正则版（浏览器页面里要用 source 字符串，所以保留）
 *   BLOCK_HOSTS           云元数据地址，任何人都不许访问
 */
'use strict';
const net = require('net');

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V6_BLOCKED = [
  ['::', 128], ['::1', 128], ['100::', 64], ['2001:db8::', 32], ['2002::', 16], ['64:ff9b::', 96],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b:1::', 48], ['2001::', 32], ['2001:2::', 48], ['2001:20::', 28], ['5f00::', 16], ['fec0::', 10],
];
const blocklist = new net.BlockList();
for (const [a, p] of V4_BLOCKED) blocklist.addSubnet(a, p, 'ipv4');
for (const [a, p] of V6_BLOCKED) blocklist.addSubnet(a, p, 'ipv6');

/** ::ffff:7f00:1 / ::ffff:127.0.0.1 → '127.0.0.1'；不是映射地址返回 null */
function unmapV4(low) {
  const m = /^(?:0{0,4}:){2,5}ffff:(.+)$/.exec(low) || /^::ffff:(.+)$/.exec(low);
  if (!m) return null;
  const rest = m[1];
  if (net.isIPv4(rest)) return rest;
  const h = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!h) return null;
  const hi = parseInt(h[1], 16), lo = parseInt(h[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

function isDisallowedIp(ip) {
  const s = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0];
  const type = net.isIP(s);
  if (!type) return true;                       // 不是合法 IP 一律拒绝
  if (type === 4) return blocklist.check(s, 'ipv4');
  const low = s.toLowerCase();
  const v4 = unmapV4(low);
  if (v4) return blocklist.check(v4, 'ipv4');
  return blocklist.check(low, 'ipv6');
}

// 正则版：浏览器页面里需要 .source。覆盖面与上面一致（私网 / 本机 / CGNAT / 基准测试 / 多播 / 6to4 / NAT64 / 映射地址）
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.\d+\.\d+\.\d+|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|192\.0\.0\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|198\.1[89]\.\d+\.\d+|(22[4-9]|23\d|24\d|25[0-5])\.\d+\.\d+\.\d+|\[?(::1?|f[cd][0-9a-f]{2}:.*|fe[89ab][0-9a-f]:.*|ff[0-9a-f]{2}:.*|2002:.*|64:ff9b:.*|::ffff:.*)\]?)$/i;

function isPrivateHost(h) {
  const host = String(h || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;   // 空 host 按私网处理，调用方不必再单独拒空
  if (PRIVATE_HOST.test(host) || PRIVATE_HOST.test('[' + host + ']')) return true;
  if (net.isIP(host)) return isDisallowedIp(host);
  return false;
}

// 云服务器元数据地址：任何人都不许访问（阿里 100.100.100.200、腾讯 100.88.222.5、AWS/GCP 169.254.169.254 等）
const BLOCK_HOSTS = /^(169\.254\.\d+\.\d+|100\.100\.100\.200|100\.88\.222\.5|metadata\.google\.internal|metadata\.tencentyun\.com|\[?fd00:ec2::254\]?)$/i;

module.exports = { isDisallowedIp, isPrivateHost, PRIVATE_HOST, BLOCK_HOSTS };
