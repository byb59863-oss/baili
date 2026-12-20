'use strict';
/**
 * 聊天卡片里的网页预览：双指缩放。
 * 预览网页在沙箱 iframe 里，外层页面禁了缩放（user-scalable=no），手指捏合没有任何效果。
 * 所以在服务器返回「内联预览」的网页时，在末尾塞一小段脚本：双指捏合 → 用 CSS zoom 放大 1~4 倍，缩放中心跟着两指中点；单指滑动照常滚动。
 * 网页自己处理了双指手势（已 preventDefault，比如地图 / 3D 页面）就不抢。
 */
const SCRIPT = '<script>(function(){if(window.__pz)return;window.__pz=1;var de=document.documentElement,z=1,sd=0,sz=1,px=0,py=0;'
  + 'function d(t){var a=t[0],b=t[1];return Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)}'
  + 'function c(t){return{x:(t[0].clientX+t[1].clientX)/2,y:(t[0].clientY+t[1].clientY)/2}}'
  + 'function sx(){return window.pageXOffset||de.scrollLeft||0}function sy(){return window.pageYOffset||de.scrollTop||0}'
  + 'document.addEventListener("touchstart",function(e){if(e.touches.length===2){sd=d(e.touches);sz=z;var m=c(e.touches);px=(sx()+m.x)/z;py=(sy()+m.y)/z}},{passive:true});'
  + 'document.addEventListener("touchmove",function(e){if(e.touches.length!==2||!sd||e.defaultPrevented)return;var n=Math.min(4,Math.max(1,sz*d(e.touches)/sd)),m=c(e.touches);if(e.cancelable)e.preventDefault();z=n;de.style.zoom=n<1.02?"":String(n);if(n<1.02)z=1;window.scrollTo(px*z-m.x,py*z-m.y)},{passive:false});'
  + 'document.addEventListener("touchend",function(e){if(e.touches.length<2)sd=0},{passive:true});'
  + '})();</script>';

function injectPinch(html) {
  const s = String(html == null ? '' : html);
  if (s.indexOf('window.__pz') >= 0) return s;   // 已经塞过
  const i = s.lastIndexOf('</body>');
  return i >= 0 ? s.slice(0, i) + SCRIPT + s.slice(i) : s + SCRIPT;
}

module.exports = { injectPinch, SCRIPT };
