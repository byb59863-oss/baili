/* 工作台页：现在只剩顶部「工作台」三个字和底部导航，功能和后端已全部删除。
 * 页面骨架和「任务」「控制台」页一致：挂在 footer 前，靠 body.tab-bench 隐藏聊天区，对外只有 window.BenchUI = { open, close }。 */
(() => {
  'use strict';

  const CSS = `
  #benchPage{position:relative;flex:1 1 0;min-height:0;display:flex;flex-direction:column;background:#fff;color:#111;font:14px/1.55 "Source Han Sans SC","Noto Sans CJK SC","Noto Sans SC","PingFang SC","Microsoft YaHei",Roboto,sans-serif}
  #benchPage[hidden]{display:none}
  #benchPage .bn-top{flex:none;display:flex;align-items:center;justify-content:center;height:44px;margin-top:calc(20px + env(safe-area-inset-top))}
  #benchPage .bn-top h1{margin:0;font-size:19px;font-weight:700}
  #benchPage .bn-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:0 32px 12vh;color:#8a8a90;text-align:center}
  #benchPage .bn-empty svg{width:54px;height:54px;fill:none;stroke:#d8d8de;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
  #benchPage .bn-empty p{margin:0;font-size:14.5px;line-height:1.6}
  body.tab-bench #log,body.tab-bench #pageTitle,body.tab-bench #newChat,body.tab-bench #v2Pc,body.tab-bench #v2More,body.tab-bench footer>:not(#tabbar){display:none !important}
  body.tab-bench footer #tabbar{display:block !important}
  body.tab-bench #museStrip{display:none !important}
  `;

  let root = null;
  const isOpen = () => !!root && !root.hidden;
  function open() {
    if (!document.getElementById('benchCss')) {
      const s = document.createElement('style'); s.id = 'benchCss'; s.textContent = CSS; document.head.appendChild(s);
    }
    if (!root) {
      root = document.createElement('section'); root.id = 'benchPage'; root.setAttribute('aria-label', '工作台'); root.hidden = true;
      root.innerHTML = '<div class="bn-top"><h1>工作台</h1></div><div class="bn-empty"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M9 21h6M12 17v4"/></svg><p>工作台暂时还没有内容<br>之后的功能会放在这里</p></div>';
      document.body.insertBefore(root, document.querySelector('footer'));
    }
    if (isOpen()) return;
    const foot = document.querySelector('footer'); if (foot) foot.classList.remove('open');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    root.hidden = false; document.body.classList.add('tab-bench');
    if (window.setTab) window.setTab('bench');
    if (typeof layout === 'function') layout();
  }
  function close() {
    if (!isOpen()) return;
    root.hidden = true; document.body.classList.remove('tab-bench');
    if (typeof layout === 'function') layout();
  }
  window.BenchUI = { open, close };
  // 别处切走标签（文件页、返回键、点历史对话等）时一起收起
  const bar = document.getElementById('tabbar');
  if (bar) new MutationObserver(() => { const cur = document.querySelector('#tabbar button[aria-current]'); if (cur && cur.dataset.tab !== 'bench') close(); })
    .observe(bar, { subtree: true, attributes: true, attributeFilter: ['aria-current'] });
})();
