/* live2d-ui.js —— 白莉「人物」：Live2D 互动角色（练习模型：桃濑日和 hiyori_pro）
 *
 * 行为：
 *   空对话     → 居中全身大图，眼睛跟着手指/鼠标，点身体有动作
 *   开始聊天后 → 隐藏（不再显示左上角小窗），并停止渲染省电；回到空对话 / 语音模式时恢复大图
 *   「人物」开关关闭（body.noavatar）→ 隐藏并停止渲染，省电
 *   加载失败（CDN 打不开 / 缺文件）→ 自动保留原来的 avatar.jpg 立绘，不影响聊天
 *
 * 对外接口（index.html 里调用）：
 *   Live2DChar.react(emotion)      收到回复时调用：平静/开心/撒娇/害羞/温柔/生气/难过/惊讶
 *   Live2DChar.setSpeaking(bool)   语音开始/结束，控制嘴巴张合
 *   Live2DChar.motion(group, idx)  手动播放动作
 *
 * 想微调位置/大小/表情：只改下面 TUNE 和 EXPR 两块。
 */
(function () {
  'use strict';

  const MODEL_URL = '/live2d/hiyori/hiyori_pro_t11.model3.json';
  // 脚本依赖（按顺序加载）。Cubism Core 必须来自 Live2D 官方；PixiJS 必须是 v6（插件不支持 v7）
  const LIBS = [
    'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js',
    'https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js',
    'https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js',
  ];

  // ---- 构图微调：focus = 画面里显示模型从头顶往下多少比例（越小越"特写"）；top = 顶部留白比例；x = 水平偏移比例
  const TUNE = {
    big:   { focus: 1.0,  top: 0.00, x: 0.0 },
    small: { focus: 0.30, top: 0.02, x: 0.0 },
  };

  // ---- 表情（模型自带没有 exp3.json，这里直接改参数；数值都在 -1~1 或 0~1）
  // mouth：说话之外额外张嘴程度；motion：触发的动作组（模型自带 Idle/Flick/FlickDown/FlickUp/Tap/Tap@Body/Flick@Body）
  const EXPR = {
    平静: { smile: 0,   cheek: 0,   browY: 0,    browAngle: 0,  browForm: 0,    mouthForm: 0 },
    开心: { smile: 0.8, cheek: 0.3, browY: 0.3,  browAngle: 0,  browForm: 0,    mouthForm: 1,    motion: 'Tap' },
    撒娇: { smile: 0.5, cheek: 1,   browY: 0.2,  browAngle: 0.3, browForm: 0.3,  mouthForm: 0.6,  motion: 'Tap' },
    害羞: { smile: 0.3, cheek: 1,   browY: -0.1, browAngle: 0.4, browForm: 0,    mouthForm: 0.2,  motion: 'FlickDown' },
    温柔: { smile: 0.4, cheek: 0.2, browY: 0.1,  browAngle: 0.1, browForm: 0.1,  mouthForm: 0.5 },
    生气: { smile: 0,   cheek: 0,   browY: -0.3, browAngle: -1, browForm: -0.5, mouthForm: -0.8, motion: 'Flick' },
    难过: { smile: 0,   cheek: 0,   browY: -0.2, browAngle: 1,  browForm: -0.4, mouthForm: -0.7, motion: 'FlickDown' },
    惊讶: { smile: 0,   cheek: 0,   browY: 1,    browAngle: 0,  browForm: 0,    mouthForm: 0,    mouth: 0.55, motion: 'Tap' },
  };

  const state = {
    ready: false, failed: false,
    app: null, model: null, box: null, canvas: null,
    emotion: '平静', cur: {}, tgt: EXPR.平静,
    speaking: false, mouth: 0, extraMouth: 0, t: 0,
    mode: 'big', running: false,
  };
  const pending = { emotion: null, speaking: null };

  // ---------- 样式 + 容器 ----------
  const css = document.createElement('style');
  css.textContent = `
    #l2d { position:absolute; z-index:3; display:none; pointer-events:none;
           -webkit-mask-image:linear-gradient(#000 82%, transparent); mask-image:linear-gradient(#000 82%, transparent); }
    #l2d canvas { display:block; width:100%; height:100%; touch-action:none; }
    body.l2d-on:not(.noavatar) #l2d { display:block; }
    body.l2d-on .hero { display:none !important; }
    body.empty-state #l2d, body.voicemode #l2d { left:50%; transform:translateX(-50%); top:25svh; height:57svh;
                            aspect-ratio:0.7; max-width:62vw; pointer-events:auto; }
    /* 开始聊天后（有对话内容）：左上角小窗不再显示 */
    body:not(.empty-state):not(.voicemode) #l2d { display:none !important; }
  `;
  document.head.appendChild(css);

  const box = document.createElement('div');
  box.id = 'l2d';
  const canvas = document.createElement('canvas');
  box.appendChild(canvas);
  document.body.appendChild(box);
  state.box = box; state.canvas = canvas;

  // ---------- 加载依赖 ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = false;
      s.onload = resolve; s.onerror = () => reject(new Error('脚本加载失败：' + src));
      document.head.appendChild(s);
    });
  }

  async function init() {
    try {
      for (const src of LIBS) await loadScript(src);
      const PIXI = window.PIXI;
      if (!PIXI || !PIXI.live2d) throw new Error('PIXI.live2d 不存在');
      try { PIXI.live2d.Live2DModel.registerTicker(PIXI.Ticker); } catch (e) {}

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const app = new PIXI.Application({
        view: canvas, backgroundAlpha: 0, antialias: true,
        resolution: dpr, autoDensity: true,
        width: Math.max(1, box.clientWidth || 300), height: Math.max(1, box.clientHeight || 245),
      });
      const model = await PIXI.live2d.Live2DModel.from(MODEL_URL, { autoInteract: false });
      app.stage.addChild(model);
      state.app = app; state.model = model;

      // 每帧在动作更新之后改表情参数（覆盖动作里的同名参数）
      model.internalModel.on('beforeModelUpdate', applyExpression);

      bindInteraction();
      new ResizeObserver(fit).observe(box);
      fit();

      state.ready = true;
      document.body.classList.add('l2d-on'); // 此时才隐藏旧立绘
      syncRunning();
      if (pending.emotion) react(pending.emotion);
      if (pending.speaking !== null) setSpeaking(pending.speaking);
      if (typeof window.layout === 'function') window.layout();
    } catch (e) {
      state.failed = true;
      document.body.classList.add('l2d-failed');
      console.warn('[live2d] 加载失败，继续使用原立绘：', e);
      box.remove();
    }
  }

  // ---------- 构图 ----------
  function fit() {
    const { app, model } = state;
    if (!app || !model) return;
    const w = box.clientWidth, h = box.clientHeight;
    if (w < 2 || h < 2) return;
    state.mode = (document.body.classList.contains('empty-state') || document.body.classList.contains('voicemode')) ? 'big' : 'small';
    const T = TUNE[state.mode];
    app.renderer.resize(w, h);
    model.scale.set(1);
    const mw = model.width, mh = model.height;
    // 大图：整个人完整放进框里；小窗：只按高度取头肩（左右裁掉多余部分），和第一版一样
    const s = state.mode === 'big' ? Math.min(h / (mh * T.focus), w / mw) : h / (mh * T.focus);
    model.scale.set(s);
    model.x = w / 2 - (mw * s) / 2 + w * T.x;
    model.y = -mh * s * T.top;
    if (typeof window.layout === 'function') window.layout();
  }
  new MutationObserver(() => { fit(); syncRunning(); })
    .observe(document.body, { attributes: true, attributeFilter: ['class'] });

  // 隐藏时停止渲染
  function syncRunning() {
    if (!state.app) return;
    // 只有空对话 / 语音模式（大图）才渲染；有对话后小窗已隐藏，停止渲染省电
    const cl = document.body.classList;
    const show = !cl.contains('noavatar') && (cl.contains('empty-state') || cl.contains('voicemode'));
    if (show && !state.running) { state.app.ticker.start(); state.running = true; fit(); }
    else if (!show && state.running) { state.app.ticker.stop(); state.running = false; }
  }

  // ---------- 表情 / 嘴 ----------
  const lerp = (a, b, k) => a + (b - a) * k;
  function applyExpression() {
    const m = state.model && state.model.internalModel;
    if (!m) return;
    const core = m.coreModel;
    const dt = Math.min(0.1, (state.app.ticker.deltaMS || 16) / 1000);
    state.t += dt;
    const k = 1 - Math.exp(-dt * 7);
    const g = state.tgt, c = state.cur;
    for (const key of ['smile', 'cheek', 'browY', 'browAngle', 'browForm', 'mouthForm']) {
      c[key] = lerp(c[key] || 0, g[key] || 0, k);
    }
    const set = (id, v) => { try { core.setParameterValueById(id, v); } catch (e) {} };
    set('ParamEyeLSmile', c.smile); set('ParamEyeRSmile', c.smile);
    set('ParamCheek', c.cheek);
    set('ParamBrowLY', c.browY); set('ParamBrowRY', c.browY);
    set('ParamBrowLAngle', c.browAngle); set('ParamBrowRAngle', c.browAngle);
    set('ParamBrowLForm', c.browForm); set('ParamBrowRForm', c.browForm);
    set('ParamMouthForm', c.mouthForm);

    // 嘴：说话时用几个不同频率的正弦叠出像说话的开合；惊讶会额外张一会儿
    let target = 0;
    if (state.speaking) {
      const t = state.t;
      target = Math.max(0, 0.25 + 0.35 * Math.sin(t * 11) + 0.2 * Math.sin(t * 7.3 + 1.3) + 0.15 * Math.sin(t * 17.1 + 0.4));
    }
    target = Math.max(target, state.extraMouth);
    state.mouth = lerp(state.mouth, Math.min(1, target), 1 - Math.exp(-dt * 18));
    if (state.mouth > 0.01) set('ParamMouthOpenY', state.mouth);
  }

  function react(emotion) {
    if (!state.ready) { pending.emotion = emotion; return; }
    const e = EXPR[emotion] || EXPR.平静;
    state.emotion = emotion; state.tgt = e;
    if (e.mouth) { state.extraMouth = e.mouth; setTimeout(() => { state.extraMouth = 0; }, 900); }
    if (e.motion) motion(e.motion);
  }

  // 说完话后表情回到平静（不然会一直停在上一句的生气/难过脸上）
  let calmTimer = 0;
  function setSpeaking(v) {
    if (!state.ready) { pending.speaking = !!v; return; }
    state.speaking = !!v;
    clearTimeout(calmTimer);
    if (!v) calmTimer = setTimeout(() => { state.emotion = '平静'; state.tgt = EXPR.平静; }, 1800);
  }

  function motion(group, idx) {
    try { if (state.model) state.model.motion(group, idx, 2); } catch (e) {} // 2 = NORMAL，不打断更高优先级的动作
  }

  // ---------- 交互：眼睛跟随 + 点击 ----------
  function bindInteraction() {
    const look = (cx, cy) => {
      if (!state.model || !state.running) return;
      const r = canvas.getBoundingClientRect();
      state.model.focus(cx - r.left, cy - r.top);
    };
    window.addEventListener('pointermove', (e) => look(e.clientX, e.clientY), { passive: true });
    window.addEventListener('pointerdown', (e) => look(e.clientX, e.clientY), { passive: true });
    canvas.addEventListener('pointerdown', (e) => {
      if (!state.model || state.mode !== 'big') return;
      const r = canvas.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      let hit = [];
      try { hit = state.model.hitTest(x, y) || []; } catch (err) {}
      motion(hit.length ? 'Tap@Body' : 'Tap');
    });
  }

  window.Live2DChar = { react, setSpeaking, motion, state };
  init();
})();
