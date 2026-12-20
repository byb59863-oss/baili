/* Baili 3D Kit — three.js r187（自建 IIFE 全局包 + 旧写法兼容层）。由服务器自动内联进 3D 网页，模型直接调用 window.KIT，不要重写这些。 */
(function () {
  'use strict';
  var KIT = window.KIT = {};

  /* ---------- 颜色类属性垫片：颜色类属性写成数字/字符串/数组时自动转成 THREE.Color ----------
   * 典型翻车：material.emissive = 0x331100、MeshPhongMaterial({ specular: 0x333333 })，
   * 数字会被原样塞进着色器 uniform，渲染时抛 "Failed to execute 'uniform3fv' ... callable @@iterator property"，整页黑屏。
   * r187 的 MeshPhysicalMaterial.sheen 是数字（颜色是 sheenColor），所以新版本不再接管 sheen；老版本（sheen 是 Color）才接管。 */
  (function colorCompat() {
    var T = window.THREE;
    if (!T || !T.Color || !T.Material || !T.Material.prototype || T.Material.prototype.__bailiColorCompat) return;
    function coerce(prop, v) {
      if (v == null || (typeof v === 'object' && (v.isColor || (typeof v.r === 'number' && typeof v.g === 'number' && typeof v.b === 'number')))) return v;
      var c = new T.Color();
      try {
        if (typeof v === 'number') {
          if (!isFinite(v)) return prop === 'sheen' ? null : undefined;
          if (prop === 'sheen') {
            if (v <= 0) return null;                           // sheen: 0 = 不要光泽层
            if (v <= 1) return c.setRGB(v, v, v);             // 0~1 当强度
            return c.setHex(v);                                // 大数当十六进制颜色
          }
          return c.setHex(v);
        }
        if (typeof v === 'string') return c.set(v);
        if (Array.isArray(v) || (v && typeof v.length === 'number' && typeof v !== 'function')) return c.fromArray(Array.prototype.slice.call(v, 0, 3));
      } catch (e) { /* 转不了就用默认 */ }
      return prop === 'sheen' ? null : undefined;
    }
    var physProto = T.MeshPhysicalMaterial && T.MeshPhysicalMaterial.prototype;
    var sheenIsNumber = !!(physProto && Object.getOwnPropertyDescriptor(physProto, 'sheen'));   // 新版：sheen 是 MeshPhysicalMaterial 自己的数字访问器
    ['color', 'emissive', 'specular'].concat(sheenIsNumber ? [] : ['sheen']).forEach(function (prop) {
      var key = '__c_' + prop;
      Object.defineProperty(T.Material.prototype, prop, {
        configurable: true, enumerable: true,
        get: function () { return this[key]; },
        set: function (v) {
          var c = coerce(prop, v);
          if (c === undefined && v != null && this[key] !== undefined) return;   // 无法转换：保留原值，别写入垃圾
          this[key] = c;
        },
      });
    });
    Object.defineProperty(T.Material.prototype, '__bailiColorCompat', { value: true });
  })();

  /* ---------- three r155+ 兼容层：让按旧版（r128）写法写出来的页面，在 r187 下画面与以前一致 ----------
   * 1) 色彩：r187 默认开色彩管理（new Color(0xRRGGBB) 已自动 sRGB→线性），所以 KIT.col 不能再手动转一次（会发暗）；
   *    旧的 color.convertSRGBToLinear() 在色彩管理下变成空操作，避免模型照旧写法时二次转换。
   * 2) 灯光：r155 起灯光强度不再隐式 ×π（物理单位）。旧页面的 intensity 数值按旧语义写，这里在每次渲染前把
   *    Ambient/Hemisphere/Directional/Point/Spot 的 intensity 临时 ×π、渲染后还原（模型读写 light.intensity 看到的始终是旧语义的数）；
   *    点光/聚光默认 decay 由 2 改回「不衰减」（旧版 distance=0 时不衰减），显式设过非 2 的 decay 不动。
   * 3) 旧名字：encoding / sRGBEncoding / outputEncoding、*BufferGeometry 别名（r144 起被删）。 */
  (function modernCompat() {
    var T = window.THREE;
    if (!T || !T.Color || T.__bailiModernCompat) return;
    var CM = !!(T.ColorManagement && T.ColorManagement.enabled);
    KIT.colorManaged = CM;
    if (!CM) return;                                        // 老版本（r128）什么都不用做
    try { Object.defineProperty(T, '__bailiModernCompat', { value: true }); } catch (e) { /* 命名空间不可扩展时跳过标记 */ }
    function def(obj, name, desc) { try { Object.defineProperty(obj, name, desc); } catch (e) { /* 该属性不可改：跳过 */ } }
    function put(name, v) { if (T[name] === undefined) { try { T[name] = v; } catch (e) { /* 命名空间不可扩展：跳过 */ } } }
    put('sRGBEncoding', 3001); put('LinearEncoding', 3000);
    ['Box', 'Sphere', 'Cylinder', 'Cone', 'Plane', 'Circle', 'Ring', 'Torus', 'TorusKnot', 'Lathe', 'Extrude', 'Shape', 'Tube',
      'Icosahedron', 'Octahedron', 'Tetrahedron', 'Dodecahedron', 'Polyhedron', 'Capsule'].forEach(function (n) { if (T[n + 'Geometry']) put(n + 'BufferGeometry', T[n + 'Geometry']); });
    if (T.Texture) def(T.Texture.prototype, 'encoding', {
      configurable: true,
      get: function () { return this.colorSpace === T.SRGBColorSpace ? 3001 : 3000; },
      set: function (v) { this.colorSpace = (v === 3001) ? T.SRGBColorSpace : (T.NoColorSpace === undefined ? '' : T.NoColorSpace); }
    });
    if (T.WebGLRenderer) def(T.WebGLRenderer.prototype, 'outputEncoding', {
      configurable: true,
      get: function () { return this.outputColorSpace === T.SRGBColorSpace ? 3001 : 3000; },
      set: function (v) { this.outputColorSpace = (v === 3001) ? T.SRGBColorSpace : T.LinearSRGBColorSpace; }
    });
    T.Color.prototype.convertSRGBToLinear = function () { return this; };
    T.Color.prototype.convertLinearToSRGB = function () { return this; };
    var PI = Math.PI;
    function legacyLight(o) { return o.isAmbientLight || o.isHemisphereLight || o.isDirectionalLight || o.isPointLight || o.isSpotLight; }
    if (T.Scene) {
      T.Scene.prototype.onBeforeRender = function () {       // renderer.render 在收集灯光之前调用
        this.traverse(function (o) {
          if (!o.isLight || o.__kitLS || !legacyLight(o)) return;
          o.__kitLS = { i: o.intensity, d: o.decay };
          o.intensity = o.intensity * PI;
          if ((o.isPointLight || o.isSpotLight) && o.decay === 2) o.decay = 0;
        });
      };
      T.Scene.prototype.onAfterRender = function () {
        this.traverse(function (o) {
          var st = o.__kitLS; if (!st) return;
          o.intensity = st.i; if (st.d !== undefined) o.decay = st.d; o.__kitLS = null;
        });
      };
    }
  })();

  /* ---------- 随机与噪声 ---------- */
  KIT.rng = function (seed) {
    var a = (seed == null ? 1 : seed) >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  var G3 = [1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1];
  var PM = new Uint8Array(512), PG = new Uint8Array(512);
  KIT.seed = function (seed) {
    var p = new Uint8Array(256), i, r = KIT.rng(seed == null ? 1 : seed);
    for (i = 0; i < 256; i++) p[i] = i;
    for (i = 255; i > 0; i--) { var j = Math.floor(r() * (i + 1)), t = p[i]; p[i] = p[j]; p[j] = t; }
    for (i = 0; i < 512; i++) { PM[i] = p[i & 255]; PG[i] = (PM[i] % 12) * 3; }
  };
  KIT.seed(1);

  /** 3D 单形噪声，输出约 [-1,1] */
  KIT.noise3 = function (x, y, z) {
    var F3 = 1 / 3, G = 1 / 6;
    var s = (x + y + z) * F3, i = Math.floor(x + s), j = Math.floor(y + s), k = Math.floor(z + s);
    var t = (i + j + k) * G, x0 = x - (i - t), y0 = y - (j - t), z0 = z - (k - t);
    var i1, j1, k1, i2, j2, k2;
    if (x0 >= y0) {
      if (y0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
      else if (x0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 0; k2 = 1; }
      else { i1 = 0; j1 = 0; k1 = 1; i2 = 1; j2 = 0; k2 = 1; }
    } else {
      if (y0 < z0) { i1 = 0; j1 = 0; k1 = 1; i2 = 0; j2 = 1; k2 = 1; }
      else if (x0 < z0) { i1 = 0; j1 = 1; k1 = 0; i2 = 0; j2 = 1; k2 = 1; }
      else { i1 = 0; j1 = 1; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
    }
    var x1 = x0 - i1 + G, y1 = y0 - j1 + G, z1 = z0 - k1 + G;
    var x2 = x0 - i2 + 2 * G, y2 = y0 - j2 + 2 * G, z2 = z0 - k2 + 2 * G;
    var x3 = x0 - 1 + 3 * G, y3 = y0 - 1 + 3 * G, z3 = z0 - 1 + 3 * G;
    var ii = i & 255, jj = j & 255, kk = k & 255, n = 0, gi, tt;
    tt = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    if (tt > 0) { gi = PG[ii + PM[jj + PM[kk]]]; tt *= tt; n += tt * tt * (G3[gi] * x0 + G3[gi + 1] * y0 + G3[gi + 2] * z0); }
    tt = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    if (tt > 0) { gi = PG[ii + i1 + PM[jj + j1 + PM[kk + k1]]]; tt *= tt; n += tt * tt * (G3[gi] * x1 + G3[gi + 1] * y1 + G3[gi + 2] * z1); }
    tt = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    if (tt > 0) { gi = PG[ii + i2 + PM[jj + j2 + PM[kk + k2]]]; tt *= tt; n += tt * tt * (G3[gi] * x2 + G3[gi + 1] * y2 + G3[gi + 2] * z2); }
    tt = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    if (tt > 0) { gi = PG[ii + 1 + PM[jj + 1 + PM[kk + 1]]]; tt *= tt; n += tt * tt * (G3[gi] * x3 + G3[gi + 1] * y3 + G3[gi + 2] * z3); }
    return 32 * n;
  };
  /** 分形噪声 fBm，输出约 [-1,1]。oct 默认 5 */
  KIT.fbm = function (x, y, z, oct, lac, gain) {
    oct = oct || 5; lac = lac || 2; gain = gain || 0.5;
    var a = 1, f = 1, sum = 0, norm = 0;
    for (var i = 0; i < oct; i++) { sum += a * KIT.noise3(x * f, y * f, z * f); norm += a; a *= gain; f *= lac; }
    return sum / norm;
  };
  /** 脊状噪声，输出约 [0,1]，适合褶皱、岩石棱线、树皮 */
  KIT.ridged = function (x, y, z, oct, lac, gain) {
    oct = oct || 5; lac = lac || 2; gain = gain || 0.5;
    var a = 1, f = 1, sum = 0, norm = 0;
    for (var i = 0; i < oct; i++) { sum += a * (1 - Math.abs(KIT.noise3(x * f, y * f, z * f))); norm += a; a *= gain; f *= lac; }
    return sum / norm;
  };
  function hash3(i, j, k, n) {
    var h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(k, 1274126177) ^ Math.imul(n, 2246822519);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  /** Worley 细胞噪声：返回最近特征点距离 F1（约 0~1），适合毛孔、斑点、鹅卵石、鳞片 */
  KIT.cell = function (x, y, z) {
    var xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), best = 9;
    for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) for (var dz = -1; dz <= 1; dz++) {
      var cx = xi + dx, cy = yi + dy, cz = zi + dz;
      var px = cx + hash3(cx, cy, cz, 1), py = cy + hash3(cx, cy, cz, 2), pz = cz + hash3(cx, cy, cz, 3);
      var d = (px - x) * (px - x) + (py - y) * (py - y) + (pz - z) * (pz - z);
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  };
  KIT.clamp = function (v, a, b) { return v < a ? a : v > b ? b : v; };
  KIT.mix = function (a, b, t) { return a + (b - a) * t; };
  KIT.smooth = function (a, b, v) { var t = KIT.clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

  /* ---------- 颜色（材质 color / emissive / 灯光色统一走 KIT.col / KIT.rgb）---------- */
  /** sRGB 十六进制 -> 线性 Color。r187 开了色彩管理：new Color(hex) 已自动转线性，所以这里不再手动转（手动转会二次转换发暗）；老版本才手动转 */
  KIT.col = function (hex) { var c = new THREE.Color(hex); return KIT.colorManaged ? c : c.convertSRGBToLinear(); };
  /** sRGB 0~255 -> 线性 Color（r187：setRGB 明确指定 sRGB 输入色彩空间） */
  KIT.rgb = function (r, g, b) {
    var c = new THREE.Color();
    if (KIT.colorManaged) return c.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
    return c.setRGB(r / 255, g / 255, b / 255).convertSRGBToLinear();
  };

  /* ---------- PBR 程序贴图 ---------- */
  var _aniso = 8;
  /** 手机/平板（或窄屏）：默认走更省的画质档——像素比上限 1.5、阴影图 1024、各向异性 4。 */
  KIT.isMobile = function () {
    try {
      var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
      var w = Math.min(window.innerWidth || 1024, window.innerHeight || 1024);
      return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || w < 700;
    } catch (e) { return false; }
  };
  /**
   * 一次生成 颜色/凹凸/粗糙度 三张可无缝平铺的贴图。
   * fn(u,v,x,y,z) -> {c:[r,g,b] 0~1(sRGB), h:0~1 高度, r:0~1 粗糙度}；(x,y,z) 是无缝采样坐标，噪声请用它（频率自己乘）。
   * 返回 {map, bumpMap, roughnessMap}。用法：new THREE.MeshStandardMaterial({map:t.map,bumpMap:t.bumpMap,bumpScale:0.03~0.2,roughnessMap:t.roughnessMap,roughness:1})
   * 性能：size ≤ 1024，fn 里噪声调用 ≤ 10 次。
   */
  KIT.PBR_MAX = 512;   // [P2] 单张贴图边长硬上限：CPU 逐像素生成，实测 768² 要 2.4 秒、1024² 要 3.8 秒（一个部件，桌面 CPU）。桌面放宽到 512（约 1 秒/张，细节明显比 256 细），手机仍封顶 256（pbr 内按 isMobile 取 cap）
  KIT.pbr = function (w, h, fn, opt) {
    opt = opt || {};
    var cap = KIT.isMobile() ? 256 : KIT.PBR_MAX;
    w = Math.max(8, Math.min(w | 0 || 64, cap)); h = Math.max(8, Math.min(h | 0 || 64, cap));
    var cc = document.createElement('canvas'), cb = document.createElement('canvas'), cr = document.createElement('canvas'), cn = document.createElement('canvas');
    cc.width = cb.width = cr.width = cn.width = w; cc.height = cb.height = cr.height = cn.height = h;
    var xc = cc.getContext('2d'), xb = cb.getContext('2d'), xr = cr.getContext('2d'), xn = cn.getContext('2d');
    var ic = xc.createImageData(w, h), ib = xb.createImageData(w, h), ir = xr.createImageData(w, h), inn = xn.createImageData(w, h);
    var R = 1, r = 0.5, TAU = Math.PI * 2;
    var H = new Float32Array(w * h), RG = new Float32Array(w * h);
    for (var j = 0; j < h; j++) {
      var v = (j + 0.5) / h, cv = Math.cos(TAU * v), sv = Math.sin(TAU * v);
      for (var i = 0; i < w; i++) {
        var u = (i + 0.5) / w, ring = R + r * cv;
        var o = fn(u, v, ring * Math.cos(TAU * u), ring * Math.sin(TAU * u), r * sv) || {};
        var p = (j * w + i) * 4, c = o.c || [0.5, 0.5, 0.5];
        ic.data[p] = KIT.clamp(c[0], 0, 1) * 255; ic.data[p + 1] = KIT.clamp(c[1], 0, 1) * 255; ic.data[p + 2] = KIT.clamp(c[2], 0, 1) * 255; ic.data[p + 3] = 255;
        H[j * w + i] = KIT.clamp(o.h == null ? 0.5 : o.h, 0, 1);
        RG[j * w + i] = KIT.clamp(o.r == null ? 0.8 : o.r, 0, 1);
      }
    }
    /* 高频噪点是「手机上表面闪成颗粒」的根源：r128 的 bumpMap 用屏幕空间导数，噪声贴图被放大/缩小时会量化成一格一格的亮暗块。
       解决：高度图先轻微模糊（去掉像素级白噪声），再烘成法线图（不依赖屏幕导数）；粗糙度图也轻微模糊，避免高光闪烁。 */
    var blurR = opt.blur == null ? (w >= 768 ? 2 : 1) : opt.blur;   // 大图像素级白噪声更多，多糊一点点再烘法线
    var Hb = blurWrap(H, w, h, blurR), Rb = blurWrap(RG, w, h, Math.max(0, blurR - 0.0));
    var S = (opt.normalStrength == null ? 1.35 : opt.normalStrength) * Math.pow(Math.max(1, w / 256), 0.7);   // 原来按 w/256 线性放大：1024 图法线过强，高光闪成颗粒   // 贴图越大，相邻像素高度差越小，强度按分辨率补偿
    for (var jj = 0; jj < h; jj++) {
      var ju = (jj - 1 + h) % h, jd = (jj + 1) % h;
      for (var ii = 0; ii < w; ii++) {
        var il = (ii - 1 + w) % w, ir2 = (ii + 1) % w, q = (jj * w + ii) * 4;
        var hv = Hb[jj * w + ii] * 255, rv = Rb[jj * w + ii] * 255;
        ib.data[q] = ib.data[q + 1] = ib.data[q + 2] = hv; ib.data[q + 3] = 255;
        ir.data[q] = ir.data[q + 1] = ir.data[q + 2] = rv; ir.data[q + 3] = 255;
        var nx = (Hb[jj * w + il] - Hb[jj * w + ir2]) * S, ny = (Hb[jd * w + ii] - Hb[ju * w + ii]) * S, nz = 1, nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
        inn.data[q] = (nx / nl * 0.5 + 0.5) * 255; inn.data[q + 1] = (ny / nl * 0.5 + 0.5) * 255; inn.data[q + 2] = (nz / nl * 0.5 + 0.5) * 255; inn.data[q + 3] = 255;
      }
    }
    xc.putImageData(ic, 0, 0); xb.putImageData(ib, 0, 0); xr.putImageData(ir, 0, 0); xn.putImageData(inn, 0, 0);
    function mk(cv2, srgb) {
      var t = new THREE.CanvasTexture(cv2);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      if (opt.repeat) t.repeat.set(opt.repeat[0], opt.repeat[1]);
      t.anisotropy = _aniso;
      t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
      // [P5] r187 用 colorSpace，r128 用 encoding；兼容两者
      if (srgb) { if (t.colorSpace !== undefined) t.colorSpace = THREE.SRGBColorSpace; else t.encoding = THREE.sRGBEncoding; }
      t.needsUpdate = true;
      return t;
    }
    var nTex = mk(cn, false), bTex = mk(cb, false);
    bTex.userData = bTex.userData || {}; bTex.userData.kitNormal = nTex;   // KIT.fixBump 靠它把 bumpMap 换成法线图
    return { map: mk(cc, true), bumpMap: bTex, roughnessMap: mk(cr, false), normalMap: nTex };
  };

  /** 可无缝（环绕）的盒式模糊，半径 rad（像素，可取小数）；rad<=0 原样返回。 */
  function blurWrap(src, w, h, rad) {
    if (!(rad > 0)) return src;
    var n = Math.max(1, Math.round(rad)), out = new Float32Array(src.length), tmp = new Float32Array(src.length), k = 2 * n + 1, i, j, d, s;
    for (j = 0; j < h; j++) for (i = 0; i < w; i++) { s = 0; for (d = -n; d <= n; d++) s += src[j * w + (i + d + w) % w]; tmp[j * w + i] = s / k; }
    for (j = 0; j < h; j++) for (i = 0; i < w; i++) { s = 0; for (d = -n; d <= n; d++) s += tmp[((j + d + h) % h) * w + i]; out[j * w + i] = s / k; }
    return out;
  }

  /**
   * 把场景里「用 KIT.pbr 的 bumpMap」的材质换成法线图（不依赖屏幕导数，不闪噪点）。
   * 模型写的 bumpMap:T.bumpMap / bumpScale 不用改；KIT.run 首帧和之后几帧会自动调用，部件异步建好的也能兜住。
   * 强度换算：normalScale = clamp(bumpScale×8, 0.08, 1)——bumpScale 0.05 → 0.4（轻微），0.12 以上封顶 1。
   */
  KIT.fixBump = function (scene) {
    var n = 0;
    if (!scene || !scene.traverse) return 0;
    scene.traverse(function (o) {
      var ms = o && o.material; if (!ms) return;
      (Array.isArray(ms) ? ms : [ms]).forEach(function (m) {
        if (m && m.isMeshStandardMaterial) {   // 画质补强（只做一次）：抖动去色带 + 所有贴图开各向异性过滤（模型自己 new 的 CanvasTexture 也算）
          if (!m.dithering) { m.dithering = true; m.needsUpdate = true; }
          ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap'].forEach(function (key) {
            var t = m[key];
            if (t && t.isTexture && t.anisotropy < _aniso && t.image && (t.image.width || 0) >= 64) { t.anisotropy = _aniso; t.needsUpdate = true; }
          });
        }
        var b = m && m.bumpMap, nt = b && b.userData && b.userData.kitNormal;
        if (!nt || m.normalMap) return;
        var k = KIT.clamp((m.bumpScale == null ? 1 : m.bumpScale) * 8, 0.08, 1);
        m.normalMap = nt; m.normalScale = new THREE.Vector2(k, k); m.bumpMap = null; m.needsUpdate = true; n++;
      });
    });
    return n;
  };

  /* ---------- 几何工具 ---------- */
  /** [fix] 模型常写 K.mergeGeos([...])（日志里 petalsouter 因此整件丢失）。这里提供一个容错版：
   *  接受几何体 / Mesh 数组，忽略空值，统一索引与属性后调用 THREE.mergeGeometries，返回合并后的 BufferGeometry。 */
  KIT.mergeGeos = KIT.mergeGeometries = function (list, useGroups) {
    var arr = (Array.isArray(list) ? list : [list]).map(function (g) { return g && g.isMesh ? g.geometry : g; })
      .filter(function (g) { return g && g.isBufferGeometry && g.attributes && g.attributes.position && g.attributes.position.count > 0; });
    if (!arr.length) return new THREE.BufferGeometry();
    if (arr.length === 1) return arr[0];
    var withIdx = arr.filter(function (g) { return !!g.index; }).length;
    if (withIdx && withIdx !== arr.length) arr = arr.map(function (g) { return g.index ? g.toNonIndexed() : g; });
    var common = Object.keys(arr[0].attributes).filter(function (k) { return arr.every(function (g) { return g.attributes[k]; }); });
    arr = arr.map(function (g) {
      var keys = Object.keys(g.attributes);
      if (keys.length === common.length) return g;
      var c = g.clone(); keys.forEach(function (k) { if (common.indexOf(k) < 0) c.deleteAttribute(k); }); return c;
    });
    var fn = THREE.mergeGeometries || (THREE.BufferGeometryUtils && THREE.BufferGeometryUtils.mergeGeometries);
    var out = fn ? fn(arr, !!useGroups) : null;
    return out || arr[0];
  };


  /** 合并同位置顶点的法线，消除接缝 / 平直面（IcosahedronGeometry 是非索引几何，位移后必须用它） */
  KIT.smoothNormals = function (geo) {
    // [P5-fix] 部件代码常把 Mesh / Group / 数组 / undefined 误传进来（日志里 crossmembers 就因此报 geo.computeVertexNormals is not a function，整个部件丢失）：
    // 传 Mesh 取它的 geometry，传 Group / 数组逐个处理，不是几何体的原样返回，不再抛错。
    if (!geo) return geo;
    if (Array.isArray(geo)) { geo.forEach(function (g) { KIT.smoothNormals(g); }); return geo; }
    if (geo.isMesh || geo.isLine || geo.isPoints) { if (geo.geometry) KIT.smoothNormals(geo.geometry); return geo; }
    if (geo.isObject3D) { geo.traverse(function (o) { if (o !== geo && o.geometry) KIT.smoothNormals(o.geometry); }); return geo; }
    if (typeof geo.computeVertexNormals !== 'function' || !geo.attributes || !geo.attributes.position) return geo;
    geo.computeVertexNormals();
    var P = geo.attributes.position, N = geo.attributes.normal, a = P.array, b = N.array, cnt = P.count, q = 1e4, i, k, m;
    var keys = new Array(cnt), map = Object.create(null);
    var mn = Infinity, mx = -Infinity;   // 小模型（尺寸 < 1）按尺寸放大量化精度：原来固定 1e4，0.05 大的零件会把整片顶点并成一个点 → 法线 NaN / 表面一团糟
    for (i = 0; i < a.length; i++) { var av = a[i]; if (av < mn) mn = av; if (av > mx) mx = av; }
    var span = mx - mn; if (span > 0 && span < 1) q = 1e4 / span;
    for (i = 0; i < cnt; i++) {
      k = Math.round(a[i * 3] * q) + '_' + Math.round(a[i * 3 + 1] * q) + '_' + Math.round(a[i * 3 + 2] * q);
      keys[i] = k; m = map[k] || (map[k] = [0, 0, 0]);
      m[0] += b[i * 3]; m[1] += b[i * 3 + 1]; m[2] += b[i * 3 + 2];
    }
    for (i = 0; i < cnt; i++) {
      m = map[keys[i]]; var l = Math.sqrt(m[0] * m[0] + m[1] * m[1] + m[2] * m[2]) || 1;
      b[i * 3] = m[0] / l; b[i * 3 + 1] = m[1] / l; b[i * 3 + 2] = m[2] / l;
    }
    N.needsUpdate = true;
    return geo;
  };
  /**
   * 位移顶点。fn(x,y,z,i) 返回 数字 = 沿原法线推出去的距离；或 [x,y,z] = 新位置。
   * 同一位置必须返回同一结果（别用 Math.random）；之后自动平滑法线。几何分段要够（球 ≥ 128x96）。
   */
  KIT.displace = function (geo, fn) {
    var P = geo.attributes.position, a = P.array, N = geo.attributes.normal, n = N ? N.array : null, cnt = P.count;
    for (var i = 0; i < cnt; i++) {
      var x = a[i * 3], y = a[i * 3 + 1], z = a[i * 3 + 2], r = fn(x, y, z, i);
      if (typeof r === 'number') {
        var nx, ny, nz;
        if (n) { nx = n[i * 3]; ny = n[i * 3 + 1]; nz = n[i * 3 + 2]; }
        else { var l = Math.sqrt(x * x + y * y + z * z) || 1; nx = x / l; ny = y / l; nz = z / l; }
        a[i * 3] = x + nx * r; a[i * 3 + 1] = y + ny * r; a[i * 3 + 2] = z + nz * r;
      } else if (r) { a[i * 3] = r[0]; a[i * 3 + 1] = r[1]; a[i * 3 + 2] = r[2]; }
    }
    P.needsUpdate = true;
    KIT.smoothNormals(geo);
    geo.computeBoundingSphere(); geo.computeBoundingBox();
    return geo;
  };
  /** 顶点色。fn(x,y,z)->[r,g,b] 0~1(sRGB)。材质要加 vertexColors:true。不依赖 UV，没有接缝 */
  KIT.vertexColor = function (geo, fn) {
    var P = geo.attributes.position, cnt = P.count, arr = new Float32Array(cnt * 3);
    for (var i = 0; i < cnt; i++) {
      var c = fn(P.getX(i), P.getY(i), P.getZ(i), i);
      arr[i * 3] = Math.pow(KIT.clamp(c[0], 0, 1), 2.2); arr[i * 3 + 1] = Math.pow(KIT.clamp(c[1], 0, 1), 2.2); arr[i * 3 + 2] = Math.pow(KIT.clamp(c[2], 0, 1), 2.2);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    return geo;
  };
  /** 圆角盒（硬表面外壳用）：宽 w 高 h 深 d，圆角半径 r */
  KIT.roundedBox = function (w, h, d, r, seg) {
    seg = seg || 6;
    var b = Math.max(0.0005, Math.min(r, d * 0.45, w * 0.45, h * 0.45)), W = w - 2 * b, H = h - 2 * b, rr = Math.max(0.0005, Math.min(r, W / 2, H / 2));
    var x = -W / 2, y = -H / 2, s = new THREE.Shape();
    s.moveTo(x + rr, y); s.lineTo(x + W - rr, y); s.quadraticCurveTo(x + W, y, x + W, y + rr);
    s.lineTo(x + W, y + H - rr); s.quadraticCurveTo(x + W, y + H, x + W - rr, y + H);
    s.lineTo(x + rr, y + H); s.quadraticCurveTo(x, y + H, x, y + H - rr);
    s.lineTo(x, y + rr); s.quadraticCurveTo(x, y, x + rr, y);
    var g = new THREE.ExtrudeGeometry(s, { depth: d - 2 * b, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: seg, curveSegments: seg * 2 });
    g.translate(0, 0, -(d - 2 * b) / 2);
    return g;
  };
  /** 旋转体：pts = [[半径, 高度], ...] 剖面（从下到上），seg 圆周段数（默认 96），法线已平滑 */
  KIT.lathe = function (pts, seg) {
    var v = pts.map(function (p) { return new THREE.Vector2(p[0], p[1]); });
    return KIT.smoothNormals(new THREE.LatheGeometry(v, seg || 96));
  };
  /**
   * 在 src 网格表面散布小物体（颗粒、土块、毛刺、石子、霜）。作为 src 的子物体，随它一起动。
   * fn(i, rng, pos, normal) 可返回 {s:大小, sx,sy,sz:各轴缩放, lift:沿法线抬起量, color:[r,g,b](sRGB 0~1)}。返回 InstancedMesh。
   */
  KIT.scatterOn = function (src, geo, mat, count, fn, seed) {
    var P = src.geometry.attributes.position, N = src.geometry.attributes.normal, rng = KIT.rng(seed || 7);
    var im = new THREE.InstancedMesh(geo, mat, count), d = new THREE.Object3D(), c = new THREE.Color();
    var up = new THREE.Vector3(0, 1, 0), pos = new THREE.Vector3(), nv = new THREE.Vector3();
    for (var i = 0; i < count; i++) {
      var j = Math.floor(rng() * P.count);
      pos.set(P.getX(j), P.getY(j), P.getZ(j)); nv.set(N.getX(j), N.getY(j), N.getZ(j)).normalize();
      var o = (fn && fn(i, rng, pos, nv)) || {}, s = o.s || (0.02 + rng() * 0.04);
      d.position.copy(pos).addScaledVector(nv, o.lift == null ? -s * 0.3 : o.lift);
      d.quaternion.setFromUnitVectors(up, nv); d.rotateY(rng() * 6.2832);
      d.scale.set(s * (o.sx || 1), s * (o.sy || 1), s * (o.sz || 1));
      d.updateMatrix(); im.setMatrixAt(i, d.matrix);
      if (o.color) c.setRGB(Math.pow(o.color[0], 2.2), Math.pow(o.color[1], 2.2), Math.pow(o.color[2], 2.2)); else c.setRGB(1, 1, 1);
      im.setColorAt(i, c);
    }
    im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.castShadow = true; im.receiveShadow = true;
    src.add(im);
    return im;
  };

  /**
   * KIT.extrudeProfile(points, depth, { bevel })
   * 通用挤出轮廓：points=[[x,y],...] 闭合截面，depth=挤出深度，bevel=倒角大小（默认 depth*0.03）。
   * 返回 ExtrudeGeometry（已平滑法线）。不调用 K.pbr。
   */
  KIT.extrudeProfile = function (points, depth, opt) {
    opt = opt || {};
    if (!Array.isArray(points) || points.length < 3) return new THREE.BoxGeometry(0.1, 0.1, 0.1);
    var d = Math.max(0.001, Number(depth) || 0.1);
    var bev = opt.bevel == null ? d * 0.03 : Math.max(0, Number(opt.bevel));
    var s = new THREE.Shape();
    s.moveTo(points[0][0], points[0][1]);
    for (var i = 1; i < points.length; i++) s.lineTo(points[i][0], points[i][1]);
    s.lineTo(points[0][0], points[0][1]);
    var geo = new THREE.ExtrudeGeometry(s, {
      depth: d,
      bevelEnabled: bev > 0,
      bevelThickness: bev,
      bevelSize: bev,
      bevelSegments: bev > 0 ? 3 : 0,
      curveSegments: 24
    });
    geo.translate(0, 0, -d / 2);
    return KIT.smoothNormals(geo);
  };

  /* ---------- 量测与落地（治部件错乱/漂浮：先量再摆，不靠眼估）---------- */
  /** 量一个物体的世界包围盒：返回 {box, size:[w,h,d], center:[x,y,z], min:[x,y,z], max:[x,y,z]}。缩放/位移后要重测。 */
  KIT.measure = function (obj) {
    if (!obj) return null;
    if (obj.updateWorldMatrix) obj.updateWorldMatrix(true, true);
    var box = new THREE.Box3().setFromObject(obj);
    if (!isFinite(box.min.x)) return null;
    var size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
    return {
      box: box,
      size: [size.x, size.y, size.z],
      center: [center.x, center.y, center.z],
      min: [box.min.x, box.min.y, box.min.z],
      max: [box.max.x, box.max.y, box.max.z],
    };
  };
  /**
   * 把物体落到地面：最低点对齐到 y（默认 0），可选 XZ 居中到原点。返回量测结果（落之前的）。
   * 用法：建完一个部件先 KIT.ground(part) 再摆位置，避免漂浮/陷地/叠错层。
   */
  KIT.ground = function (obj, y, centerXZ) {
    var m = KIT.measure(obj);
    if (!m || !obj.position) return m;
    obj.position.y -= (m.min[1] - (y || 0));
    if (centerXZ) { obj.position.x -= m.center[0]; obj.position.z -= m.center[2]; }
    if (obj.updateWorldMatrix) obj.updateWorldMatrix(true, true);
    return m;
  };

  /* ---------- 环境光（质感的关键）---------- */
  /** 程序化摄影棚环境贴图：深色穹顶 + 大柔光箱，金属/塑料/湿润表面都靠它出高光反射 */
  KIT.studioEnv = function (renderer, o) {
    o = o || {};
    var s = new THREE.Scene(), warm = o.warm == null ? 0.5 : o.warm;
    var dome = new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), new THREE.MeshBasicMaterial({ color: KIT.col(o.dome == null ? 0x2a2d33 : o.dome), side: THREE.BackSide }));
    s.add(dome);
    function box(w, h, px, py, pz, r, g, b, k) {
      var m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(r * k, g * k, b * k), side: THREE.DoubleSide }));
      m.position.set(px, py, pz); m.lookAt(0, 0, 0); s.add(m);
    }
    var kk = o.intensity || 6;
    box(26, 18, 22, 26, 18, 1, 0.93 - 0.08 * warm, 0.82 - 0.2 * warm, kk);   // 主光（偏暖，右前上）
    box(20, 14, -28, 10, 12, 0.7, 0.82, 1, kk * 0.45);                      // 补光（偏冷，左）
    box(30, 6, 0, 30, -22, 1, 1, 1, kk * 0.8);                              // 顶后条形光（勾边）
    box(14, 14, 0, -12, 28, 0.9, 0.9, 1, kk * 0.18);                        // 下前弱反光
    var pm = new THREE.PMREMGenerator(renderer), tex = pm.fromScene(s, 0.03).texture;
    pm.dispose();
    return tex;
  };

  /* ---------- 电影感后期（自带实现：内置 three 包没有 EffectComposer，这里用一条全屏通道替代）----------
   * 原理：场景先渲进带 4x MSAA 的 HalfFloat 渲染目标（顺带解决「后期链吃掉画布抗锯齿」的经典坑），
   * 再用一个全屏三角形做：ACES 近似色调映射 + sRGB 编码 + 暗角 + 胶片颗粒 + 轻微饱和/对比分级。
   * 注意：渲进渲染目标时 three 不做色调映射/色彩空间转换（只在直渲到屏幕时做），所以这两步必须在这里手动做，
   * 且启用后期时场景那遍不能再被二次映射——KIT.cinema 接管后 runLoop 只调 fx.render()，不会双重处理。
   * 截图模式（__BAILI_SHOT）下颗粒时间冻结，保证同一模型每次截图一致；性能降档（governor lite）时自动旁路回直渲。 */
  KIT.cinema = function (ctx, o) {
    o = o || {};
    var renderer = ctx.renderer, scene = ctx.scene, camera = ctx.camera;
    var dpr = renderer.getPixelRatio ? renderer.getPixelRatio() : 1;
    var rt = new THREE.WebGLRenderTarget(Math.max(2, Math.floor(window.innerWidth * dpr)), Math.max(2, Math.floor(window.innerHeight * dpr)), { samples: 4, type: THREE.HalfFloatType });
    var mat = new THREE.ShaderMaterial({
      uniforms: {
        tD: { value: rt.texture },
        uTime: { value: 0 },
        uVig: { value: o.vignette == null ? 0.32 : o.vignette },
        uGrain: { value: o.grain == null ? 0.045 : o.grain },
        uSat: { value: o.saturation == null ? 1.06 : o.saturation },
        uCon: { value: o.contrast == null ? 1.03 : o.contrast },
      },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: [
        'uniform sampler2D tD; uniform float uTime, uVig, uGrain, uSat, uCon; varying vec2 vUv;',
        'vec3 aces(vec3 x){ return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }',
        'vec3 toSRGB(vec3 c){ return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, step(c, vec3(0.0031308))); }',
        'float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7)) + uTime * 13.7) * 43758.5453); }',
        'void main(){',
        '  vec3 c = texture2D(tD, vUv).rgb;',
        '  c = aces(c);',
        '  float l = dot(c, vec3(0.299, 0.587, 0.114));',
        '  c = mix(vec3(l), c, uSat);',
        '  c = (c - 0.5) * uCon + 0.5;',
        '  float d = distance(vUv, vec2(0.5));',
        '  c *= 1.0 - uVig * smoothstep(0.42, 0.98, d);',
        '  c += (hash(vUv * vec2(1831.0, 1013.0)) - 0.5) * uGrain;',
        '  gl_FragColor = vec4(toSRGB(clamp(c, 0.0, 1.0)), 1.0);',
        '}',
      ].join('\n'),
      depthTest: false, depthWrite: false,
    });
    var fsScene = new THREE.Scene();
    fsScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
    var fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    var lastDpr = dpr;
    var fx = {
      target: rt, material: mat, enabled: true,
      setSize: function () {
        var d2 = renderer.getPixelRatio ? renderer.getPixelRatio() : 1;
        lastDpr = d2;
        rt.setSize(Math.max(2, Math.floor(window.innerWidth * d2)), Math.max(2, Math.floor(window.innerHeight * d2)));
      },
      render: function () {
        if (!fx.enabled) { renderer.render(scene, camera); return; }
        var d2 = renderer.getPixelRatio ? renderer.getPixelRatio() : 1;
        if (d2 !== lastDpr) fx.setSize();   // governor 改像素比没有 resize 事件，这里跟上
        mat.uniforms.uTime.value = (typeof window !== 'undefined' && window.__BAILI_SHOT) ? 0.37 : (performance.now() / 1000) % 97;
        renderer.setRenderTarget(rt);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        renderer.render(fsScene, fsCam);
      },
      dispose: function () { try { rt.dispose(); mat.dispose(); } catch (e) { /* 忽略 */ } },
    };
    if (window.addEventListener) window.addEventListener('resize', fx.setSize);
    return fx;
  };

  /* ---------- 一键场景：渲染器 + 环境 + 灯 + 阴影地面 + 相机 + 控制 ---------- */
  /**
   * KIT.setup({bg:[顶色,底色] sRGB 十六进制, exposure:1, fov:35, camPos:[x,y,z], target:[x,y,z],
   *            ground:true, groundY:0, shadowSize:4, minDist, maxDist, autoRotate:0.4, env:{warm,intensity,dome}})
   * 返回 {renderer, scene, camera, controls, key, fill, rim, envTex}
   */
  KIT.setup = function (o) {
    o = o || {};
    var W = window.innerWidth, H = window.innerHeight;
    var renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    var mob = KIT.isMobile(), baseDpr = Math.min(window.devicePixelRatio || 1, o.maxDpr || (mob ? 2 : 2.5));   // 手机原来封顶 1.5：3x 屏会糊；提到 2（governor 兜底，掉帧才降）
    renderer.setPixelRatio(baseDpr);
    renderer.setSize(W, H);
    // r187 用 outputColorSpace（默认就是 sRGB，这里写明）；老版本用 outputEncoding
    if (renderer.outputColorSpace !== undefined) renderer.outputColorSpace = THREE.SRGBColorSpace; else renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = o.exposure == null ? 1.0 : o.exposure;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = KIT.colorManaged ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;   // r187 删除了 PCFSoftShadowMap（PCFShadowMap 本身就是软阴影，用旧名字每次会打警告）；手机也用软阴影
    var el = renderer.domElement; el.style.cssText = 'display:block;position:fixed;inset:0;width:100%;height:100%;touch-action:none;outline:none';
    document.body.style.cssText += ';margin:0;overflow:hidden;background:#111';
    document.body.appendChild(el);
    _aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());   // 斜视角贴图不糊

    var scene = new THREE.Scene();
    var bg = o.bg || [0x2b2724, 0x0d0c0b], gc = document.createElement('canvas'); gc.width = 2; gc.height = 256;
    var gx = gc.getContext('2d'), gr = gx.createLinearGradient(0, 0, 0, 256);
    gr.addColorStop(0, '#' + ('000000' + bg[0].toString(16)).slice(-6)); gr.addColorStop(1, '#' + ('000000' + bg[1].toString(16)).slice(-6));
    gx.fillStyle = gr; gx.fillRect(0, 0, 2, 256);
    try {   // 暗色渐变在 8 位下会出现一条条色带：加 ±1 级抖动打散
      var gi = gx.getImageData(0, 0, 2, 256), gd = gi.data;
      for (var gk = 0; gk < gd.length; gk += 4) { var nz = (Math.random() - 0.5) * 2.2; gd[gk] = KIT.clamp(gd[gk] + nz, 0, 255); gd[gk + 1] = KIT.clamp(gd[gk + 1] + nz, 0, 255); gd[gk + 2] = KIT.clamp(gd[gk + 2] + nz, 0, 255); }
      gx.putImageData(gi, 0, 0);
    } catch (e) { /* 不影响渲染 */ }
    var bgTex = new THREE.CanvasTexture(gc); if (bgTex.colorSpace !== undefined) bgTex.colorSpace = THREE.SRGBColorSpace; else bgTex.encoding = THREE.sRGBEncoding; scene.background = bgTex;

    var envTex = KIT.studioEnv(renderer, o.env); scene.environment = envTex;
    if (o.envIntensity != null && 'environmentIntensity' in scene) scene.environmentIntensity = o.envIntensity;   // 环境反射强度（r163+）：金属太亮/塑料发灰时调它
    if (o.fog) scene.fog = new THREE.FogExp2(KIT.col(bg[1]), o.fog);   // 雾色取背景底色，远景自然融进背景（密度经验值 0.01~0.03）

    var camera = new THREE.PerspectiveCamera(o.fov || 35, W / H, 0.05, 300);
    var cp = o.camPos || [3.2, 1.8, 4.2], tg = o.target || [0, 0.3, 0];
    camera.position.set(cp[0], cp[1], cp[2]);

    var ss = o.shadowSize || 4;
    var key = new THREE.DirectionalLight(KIT.col(0xfff0dc), 2.4); key.position.set(4, 7, 5); key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048); key.shadow.camera.near = 0.5; key.shadow.camera.far = 30;
    key.shadow.camera.left = -ss; key.shadow.camera.right = ss; key.shadow.camera.top = ss; key.shadow.camera.bottom = -ss;
    key.shadow.bias = -0.0004; key.shadow.normalBias = 0.02;
    var fill = new THREE.DirectionalLight(KIT.col(0xaec8ff), 0.5); fill.position.set(-5, 3, 2);
    var rim = new THREE.DirectionalLight(KIT.col(0xffffff), 1.1); rim.position.set(-2, 4, -6);
    scene.add(key, fill, rim);

    if (o.ground !== false) {
      var gy = o.groundY || 0;
      var sh = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: 0.5 }));
      sh.rotation.x = -Math.PI / 2; sh.position.y = gy + 0.0005; sh.receiveShadow = true; scene.add(sh);
      var cc = document.createElement('canvas'); cc.width = cc.height = 256; var cx = cc.getContext('2d');
      var rg = cx.createRadialGradient(128, 128, 0, 128, 128, 128); rg.addColorStop(0, 'rgba(0,0,0,0.65)'); rg.addColorStop(0.5, 'rgba(0,0,0,0.25)'); rg.addColorStop(1, 'rgba(0,0,0,0)');
      cx.fillStyle = rg; cx.fillRect(0, 0, 256, 256);
      var ao = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(cc), transparent: true, depthWrite: false }));
      ao.rotation.x = -Math.PI / 2; ao.position.y = gy + 0.001; ao.scale.set(o.aoSize || 3, o.aoSize || 3, 1); scene.add(ao);   // 接触阴影：物体贴地的关键
    }

    var controls = KIT.orbit(camera, el, new THREE.Vector3(tg[0], tg[1], tg[2]), o);
    var api = { renderer: renderer, scene: scene, camera: camera, controls: controls, key: key, fill: fill, rim: rim, envTex: envTex, lights: [key, fill, rim], baseDpr: baseDpr, mobile: mob, adaptive: o.adaptive !== false };   // lights：模型常按数组写 S.lights[0]，这里给出
    KIT._ctx = api;
    // 电影感后期：默认桌面开、手机关（显式 cinema:true/false 优先；传对象则当参数）。失败只是少一层质感，不能拖垮渲染。
    if (o.cinema === true || (o.cinema == null && !mob)) { try { api.cinemaFx = KIT.cinema(api, (o.cinema && typeof o.cinema === 'object') ? o.cinema : {}); } catch (e) { /* 直渲兜底 */ } }
    window.addEventListener('resize', function () {
      var w = window.innerWidth, h = window.innerHeight;
      camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.setSize(w, h);
    });
    return api;
  };


  /**
   * 自动降档（防卡顿）：每 40 帧看一次平均帧时间，低于约 36 帧/秒就一档一档降——
   * 先降像素比（0.82 倍一档，最低 0.7），还卡就关阴影、去掉 clearcoat 二次渲染；稳定在 55 帧/秒以上才慢慢升回来（最多升 2 次，防来回抖）。
   * 返回 step(dt)：每帧调用。state 对象可读（step/dpr/lite）。
   */
  KIT.governor = function (ctx) {
    var st = { step: 0, dpr: ctx.baseDpr || 1, lite: false, ups: 0 }, steps = [], d = ctx.baseDpr || 1;
    while (d > 0.9) { steps.push(d); d *= 0.86; }   // 像素比最低 ~0.9：再低就明显发糊，宁可先关阴影/clearcoat
    if (!steps.length) steps.push(d);
    var n = 0, sum = 0, good = 0, warm = 0, saved = null;
    function apply() {
      var lite = st.step >= steps.length;   // 超过最后一档像素比 = 精简材质/阴影
      st.dpr = steps[Math.min(st.step, steps.length - 1)];
      ctx.renderer.setPixelRatio(st.dpr);
      if (lite !== st.lite) { st.lite = lite; setLite(lite); }
    }
    function setLite(on) {
      var r = ctx.renderer;
      if (on) {
        saved = []; r.shadowMap.enabled = false;
        if (ctx.key) ctx.key.castShadow = false;
        ctx.scene.traverse(function (o) {
          var ms = o && o.material; if (!ms) return;
          (Array.isArray(ms) ? ms : [ms]).forEach(function (m) {
            if (m && m.clearcoat > 0) { saved.push([m, m.clearcoat]); m.clearcoat = 0; m.needsUpdate = true; }
            else if (m) m.needsUpdate = true;
          });
        });
      } else {
        r.shadowMap.enabled = true; if (ctx.key) ctx.key.castShadow = true;
        (saved || []).forEach(function (e) { e[0].clearcoat = e[1]; });
        ctx.scene.traverse(function (o) { var ms = o && o.material; if (ms) (Array.isArray(ms) ? ms : [ms]).forEach(function (m) { if (m) m.needsUpdate = true; }); });
        saved = null;
      }
    }
    var fn = function (dt) {
      if (!(dt > 0) || dt > 0.5) return st;       // 切后台/卡死帧不计入
      if (warm < 20) { warm++; return st; }       // 前 20 帧在编译着色器，不计入
      n++; sum += dt;
      if (n < 40) return st;
      var avg = sum / n; n = 0; sum = 0;
      if (avg > 0.034 && st.step < steps.length) { st.step++; good = 0; apply(); }
      else if (avg < 0.0185 && st.step > 0 && st.ups < 2) { if (++good >= 5) { good = 0; st.ups++; st.step--; apply(); } }
      else good = 0;
      return st;
    };
    fn.state = st;
    return fn;
  };

  /** 手写轨道控制：单指/左键旋转、双指捏合/滚轮缩放、惯性、自转（操作后暂停 3 秒再恢复）、双击复位 */
  KIT.orbit = function (camera, dom, target, o) {
    o = o || {};
    var C = { target: target.clone(), autoRotate: o.autoRotate == null ? 0.4 : o.autoRotate, enabled: true };
    var off = camera.position.clone().sub(C.target), radius = off.length();
    var theta = Math.atan2(off.x, off.z), phi = Math.acos(KIT.clamp(off.y / radius, -1, 1));
    var minD = o.minDist || radius * 0.35, maxD = o.maxDist || radius * 3;
    var vt = 0, vp = 0, tr = radius, pointers = {}, lastPinch = 0, idle = 0;
    var home = { theta: theta, phi: phi, r: radius };
    function apply() {
      var sp = Math.sin(phi);
      camera.position.set(C.target.x + radius * sp * Math.sin(theta), C.target.y + radius * Math.cos(phi), C.target.z + radius * sp * Math.cos(theta));
      camera.lookAt(C.target);
    }
    dom.addEventListener('pointerdown', function (e) { pointers[e.pointerId] = { x: e.clientX, y: e.clientY }; try { dom.setPointerCapture(e.pointerId); } catch (_) { /* 部分浏览器不支持 */ } idle = 0; lastPinch = 0; });
    dom.addEventListener('pointermove', function (e) {
      var p = pointers[e.pointerId]; if (!p || !C.enabled) return;
      var ids = Object.keys(pointers);
      if (ids.length >= 2) {
        var a = pointers[ids[0]], b = pointers[ids[1]];
        if (e.pointerId == ids[0]) { a = { x: e.clientX, y: e.clientY }; } else if (e.pointerId == ids[1]) { b = { x: e.clientX, y: e.clientY }; }
        var d = Math.hypot(a.x - b.x, a.y - b.y);
        if (lastPinch) tr = KIT.clamp(tr * (lastPinch / d), minD, maxD);
        lastPinch = d;
      } else {
        var dx = e.clientX - p.x, dy = e.clientY - p.y, k = 2 * Math.PI / Math.max(dom.clientHeight, 300);
        vt = -dx * k; vp = -dy * k; theta += vt; phi = KIT.clamp(phi + vp, 0.08, Math.PI - 0.08);
      }
      p.x = e.clientX; p.y = e.clientY; idle = 0;
    });
    function up(e) { delete pointers[e.pointerId]; lastPinch = 0; }
    dom.addEventListener('pointerup', up); dom.addEventListener('pointercancel', up);
    dom.addEventListener('wheel', function (e) { e.preventDefault(); tr = KIT.clamp(tr * Math.exp(e.deltaY * 0.0012), minD, maxD); idle = 0; }, { passive: false });
    dom.addEventListener('dblclick', function () { C.reset(); });
    C.reset = function () { theta = home.theta; phi = home.phi; tr = home.r; vt = vp = 0; };
    // 视图（只给截图验收用）：角度相对注视点，半径取当前距离
    var VIEWS = { front: [0, Math.PI / 2], side: [Math.PI / 2, Math.PI / 2], oblique: [Math.PI / 4, 1.0], top: [0, 0.2] };
    // 自动取景：对准模型中心、按模型大小定距离（模型生成脚本调用）
    C.frame = function (center, dist) {
      C.target.set(center[0], center[1], center[2]);
      radius = dist; tr = dist; home.r = dist;
      minD = dist * 0.35; maxD = dist * 3;
      apply();
    };
    C.update = function (dt) {
      if (typeof window !== 'undefined' && window.__BAILI_SHOT) {   // 截图模式：固定视角，不自转、不惯性，同一模型每次截的是同一角度
        var vn = window.__BAILI_VIEW;
        // 近景视角 'focus:<部件id>'：相机推到该部件的包围盒（读探针写的 window.__PART_BOXES__，合批之后也有效），验收时看放大后的细节
        if (typeof vn === 'string' && vn.indexOf('focus:') === 0) {
          var pbx = window.__PART_BOXES__ && window.__PART_BOXES__[vn.slice(6)];
          if (pbx && pbx.box) {
            var bx = pbx.box, ext = Math.max(bx[3] - bx[0], bx[4] - bx[1], bx[5] - bx[2], 1e-3), fv = (camera.fov || 45) * Math.PI / 180;
            C.target.set((bx[0] + bx[3]) / 2, (bx[1] + bx[4]) / 2, (bx[2] + bx[5]) / 2);
            radius = tr = Math.max(ext * 0.5 / Math.tan(fv / 2) * 1.35, 1e-3); theta = Math.PI / 4; phi = 1.05;
            if (C._focusNear !== vn) { C._focusNear = vn; if (camera.near > radius / 8) { camera.near = radius / 20; if (camera.updateProjectionMatrix) camera.updateProjectionMatrix(); } }
            apply(); return;
          }
        }
        if (C._focusNear) { C._focusNear = null; radius = tr = home.r; }   // 从近景切回全景：半径恢复
        var V = vn && VIEWS[vn];
        if (V) { theta = V[0]; phi = V[1]; }
        apply(); return;
      }
      dt = Math.min(dt || 0.016, 0.05); idle += dt;
      var dragging = Object.keys(pointers).length > 0;
      if (!dragging) {
        theta += vt; phi = KIT.clamp(phi + vp, 0.08, Math.PI - 0.08);
        var damp = Math.pow(0.0008, dt); vt *= damp; vp *= damp;
        if (C.autoRotate && idle > 3) theta += C.autoRotate * dt;
      }
      radius += (tr - radius) * Math.min(1, dt * 10);
      apply();
    };
    apply();
    return C;
  };

  /* ---------- 自动合批：几千个部件也跑得动 ---------- */
  /**
   * KIT.mergeStatic(roots, {dynamic:{部件id:1}, asm:{部件id:总成id}, minMeshes:400})
   * 把「不会动」的部件里材质相同的网格烘进同一个大网格（世界矩阵直接烘进顶点），绘制调用从几千降到几十。
   *  · 只在网格总数 ≥ minMeshes 时才动手：小模型原样不动（保留每个部件的独立对象，方便交互 / 剖切 / 高亮）；
   *  · 以总成为单位分桶（不是整个模型一个桶）：合出来的大网格仍然有意义的包围球，视锥剔除继续生效；
   *  · dynamic 里的部件（轮子转、门开合）、InstancedMesh、SkinnedMesh、多材质网格、带 userData.keep 的网格一律不碰；
   *  · 镜像（负缩放）的网格会翻转三角形绕序，法线用法线矩阵变换，高光和背面剔除不会反；
   *  · 单个大网格顶点超过 150 万就另开一个，索引自动用 Uint32。
   * 返回 {merged, before, after}。
   */
  KIT.mergeStatic = function (roots, o) {
    o = o || {};
    var dyn = o.dynamic || {}, asm = o.asm || {}, minMeshes = o.minMeshes || 400, VCAP = 1500000;
    var ids = Object.keys(roots || {}), all = 0, buckets = {}, order = [];
    ids.forEach(function (id) { roots[id].traverse(function (m) { if (m.isMesh) all++; }); });
    if (all < minMeshes) return { merged: 0, before: all, after: all, skipped: true };
    function sig(geo) { var a = geo.attributes; return (a.normal ? 'n' : '-') + (a.uv ? 'u' : '-') + (a.color ? 'c' : '-') + (geo.index ? 'i' : '-'); }
    // 材质签名：每个部件各自 new 一份材质，uuid 全不相同；按「外观完全一致」归桶，才能跨部件合批。自定义着色器 / onBeforeCompile 的材质不合并（唯一键）。
    var texNames = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'bumpMap', 'aoMap', 'emissiveMap', 'alphaMap', 'envMap', 'clearcoatMap', 'clearcoatNormalMap', 'transmissionMap'];
    function matKey(m) {
      if (m.isShaderMaterial || m.isRawShaderMaterial || (THREE.Material && m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile)) return 'u:' + m.uuid;
      var k = [m.type, m.color && m.color.getHexString(), m.emissive && m.emissive.getHexString(), m.roughness, m.metalness, m.opacity, m.transparent ? 1 : 0, m.side, m.flatShading ? 1 : 0, m.vertexColors ? 1 : 0, m.envMapIntensity, m.emissiveIntensity, m.clearcoat, m.clearcoatRoughness, m.transmission, m.ior, m.sheen, m.wireframe ? 1 : 0, m.depthWrite === false ? 0 : 1, m.depthTest === false ? 0 : 1, m.alphaTest, m.reflectivity, m.thickness];
      for (var i = 0; i < texNames.length; i++) k.push(m[texNames[i]] ? m[texNames[i]].uuid : '');
      if (m.normalScale) k.push(m.normalScale.x, m.normalScale.y);
      if (m.bumpScale != null) k.push(m.bumpScale);
      return k.join('|');
    }
    ids.forEach(function (id) {
      if (dyn[id]) return;
      var g = roots[id]; g.updateMatrixWorld(true);
      g.traverse(function (m) {
        if (!m.isMesh || m.isInstancedMesh || m.isSkinnedMesh || (m.userData && m.userData.keep)) return;
        var geo = m.geometry, mat = m.material;
        if (!geo || !geo.isBufferGeometry || !geo.attributes || !geo.attributes.position || !mat || Array.isArray(mat)) return;
        if (geo.morphAttributes && Object.keys(geo.morphAttributes).length) return;
        // 注意：BoxGeometry / CylinderGeometry 自带多个 groups（给多材质用），单材质网格照常合；多材质（material 是数组）上面已经排除
        var key = (asm[id] || id) + '|' + matKey(mat) + '|' + sig(geo) + '|' + (m.castShadow ? 1 : 0) + (m.receiveShadow ? 1 : 0) + '|' + m.renderOrder;
        if (!buckets[key]) { buckets[key] = { list: [], mat: mat, shadow: [m.castShadow, m.receiveShadow], ro: m.renderOrder, parent: g.parent || null, sig: sig(geo) }; order.push(key); }
        buckets[key].list.push(m);
      });
    });
    var made = 0, removed = 0, nm = new THREE.Matrix3(), v = new THREE.Vector3();
    order.forEach(function (key) {
      var B = buckets[key], list = B.list; if (list.length < 2 || !B.parent) return;
      var chunk = [], verts = 0;
      function flush() {
        if (chunk.length < 2) { chunk = []; verts = 0; return; }
        var hasN = B.sig.charAt(0) === 'n', hasU = B.sig.charAt(1) === 'u', hasC = B.sig.charAt(2) === 'c';
        var nv = 0, ni = 0; chunk.forEach(function (m) { var g = m.geometry; nv += g.attributes.position.count; ni += g.index ? g.index.count : g.attributes.position.count; });
        var P = new Float32Array(nv * 3), N = hasN ? new Float32Array(nv * 3) : null, U = hasU ? new Float32Array(nv * 2) : null, C = hasC ? new Float32Array(nv * 3) : null;
        var IX = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni), vo = 0, io = 0;
        chunk.forEach(function (m) {
          var g = m.geometry, pa = g.attributes.position, me = m.matrixWorld, i, flip = me.determinant() < 0;
          if (hasN) nm.getNormalMatrix(me);
          for (i = 0; i < pa.count; i++) {
            v.fromBufferAttribute(pa, i).applyMatrix4(me); P[(vo + i) * 3] = v.x; P[(vo + i) * 3 + 1] = v.y; P[(vo + i) * 3 + 2] = v.z;
            if (hasN) { v.fromBufferAttribute(g.attributes.normal, i).applyMatrix3(nm).normalize(); N[(vo + i) * 3] = v.x; N[(vo + i) * 3 + 1] = v.y; N[(vo + i) * 3 + 2] = v.z; }
            if (hasU) { U[(vo + i) * 2] = g.attributes.uv.getX(i); U[(vo + i) * 2 + 1] = g.attributes.uv.getY(i); }
            if (hasC) { C[(vo + i) * 3] = g.attributes.color.getX(i); C[(vo + i) * 3 + 1] = g.attributes.color.getY(i); C[(vo + i) * 3 + 2] = g.attributes.color.getZ(i); }
          }
          var cnt = g.index ? g.index.count : pa.count, k;
          for (k = 0; k < cnt; k += 3) {
            var a = g.index ? g.index.getX(k) : k, b = g.index ? g.index.getX(k + 1) : k + 1, c = g.index ? g.index.getX(k + 2) : k + 2;
            IX[io + k] = vo + a; IX[io + k + 1] = vo + (flip ? c : b); IX[io + k + 2] = vo + (flip ? b : c);
          }
          vo += pa.count; io += cnt;
        });
        var geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(P, 3));
        if (N) geo.setAttribute('normal', new THREE.BufferAttribute(N, 3));
        if (U) geo.setAttribute('uv', new THREE.BufferAttribute(U, 2));
        if (C) geo.setAttribute('color', new THREE.BufferAttribute(C, 3));
        geo.setIndex(new THREE.BufferAttribute(IX, 1));
        if (!N) geo.computeVertexNormals();
        geo.computeBoundingSphere(); geo.computeBoundingBox();
        var mesh = new THREE.Mesh(geo, B.mat); mesh.name = 'merged:' + key.split('|')[0]; mesh.castShadow = !!B.shadow[0]; mesh.receiveShadow = !!B.shadow[1]; mesh.renderOrder = B.ro;
        B.parent.add(mesh); made++;
        chunk.forEach(function (m) { if (m.parent) m.parent.remove(m); if (m.geometry && m.geometry.dispose) m.geometry.dispose(); removed++; });
        chunk = []; verts = 0;
      }
      list.forEach(function (m) {
        var c = m.geometry.attributes.position.count;
        if (verts + c > VCAP) flush();
        chunk.push(m); verts += c;
      });
      flush();
    });
    return { merged: made, before: all, after: all - removed + made };
  };

  /* ---------- 页面外壳 ---------- */
  var _ov = null;
  function overlay(text, err) {
    if (!_ov) {
      _ov = document.createElement('div');
      _ov.style.cssText = 'position:fixed;left:0;right:0;top:0;bottom:0;display:flex;align-items:center;justify-content:center;color:#d8d2c8;font:14px/1.6 system-ui,sans-serif;background:rgba(10,9,8,.72);z-index:20;text-align:center;padding:24px;transition:opacity .4s';
      document.body.appendChild(_ov);
    }
    _ov.style.display = 'flex'; _ov.style.opacity = 1; _ov.style.pointerEvents = 'auto'; _ov.style.color = err ? '#ff9a8a' : '#d8d2c8'; _ov.textContent = text;
  }
  function hideOverlay() {
    if (!_ov) return;
    _ov.style.opacity = 0; _ov.style.pointerEvents = 'none';
    // 文字必须清掉：opacity:0 的元素 innerText 里仍然有，验收按页面文字判断「停在加载提示」会把已经画出来的页面误判成没渲染
    _ov.textContent = '';
  }
  /** 先显示「加载中」，等浏览器画出第一帧再跑重活（生成贴图/几何）；出错会显示在页面上并写 console.error */
  // 返回 Promise：模型常写 KIT.boot(...).catch(...) / .then(...)，之前返回 undefined 会直接报 "reading 'catch'"
  KIT.boot = function (fn, msg) {
    overlay(msg || '正在生成模型…');
    return new Promise(function (resolve) {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          // fn 可以是 async：外壳在部件之间 await KIT.progress 让出主线程，手机上不会因为一口气同步建几百个部件而卡死 / 被系统判无响应。
          // 启动期间渲染循环空转（KIT._booting），建完再开始画，保证验收读到的是完整模型。
          var fail = function (e) { KIT._booting = false; console.error(e); overlay('模型生成出错：' + (e && e.message || e), true); resolve(false); };
          var r;
          KIT._booting = true;
          try { r = fn(); } catch (e) { fail(e); return; }
          if (r && typeof r.then === 'function') { r.then(function () { KIT._booting = false; hideOverlay(); resolve(true); }, fail); return; }
          KIT._booting = false;
          hideOverlay();
          resolve(true);
        });
      });
    });
  };
  /** 启动期间让出主线程并更新加载提示：await KIT.progress('正在生成模型 3/154')；距上次让出不足 60ms 时不让出，避免拖慢。 */
  var _pLast = 0;
  KIT.progress = function (text) {
    var now = performance.now();
    if (now - _pLast < 60) return undefined;
    _pLast = now;
    if (text) overlay(text);
    return new Promise(function (res) { var d = false; function f() { if (!d) { d = true; res(); } } requestAnimationFrame(f); setTimeout(f, 50); });
  };
  /** 标题 + 操作提示 + 「暂停/开始自转」按钮 */
  KIT.ui = function (title, hint) {   // 返回 Promise（同 boot，便于链式调用）
    var d = document.createElement('div');
    d.style.cssText = 'position:fixed;left:16px;top:14px;color:#efe9df;font:600 15px system-ui,sans-serif;letter-spacing:.04em;text-shadow:0 1px 8px rgba(0,0,0,.6);pointer-events:none;z-index:10';
    d.innerHTML = '';
    var t = document.createElement('div'); t.textContent = title || ''; d.appendChild(t);
    var h = document.createElement('div'); h.textContent = hint || '拖拽旋转 · 滚轮/双指缩放 · 双击复位'; h.style.cssText = 'font:400 11px system-ui,sans-serif;opacity:.6;margin-top:3px;letter-spacing:.06em'; d.appendChild(h);
    document.body.appendChild(d);
    var b = document.createElement('button'); b.textContent = '暂停自转';
    b.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:10;border:0;border-radius:14px;padding:7px 12px;font:12px system-ui,sans-serif;color:#efe9df;background:rgba(0,0,0,.45);backdrop-filter:blur(6px)';
    b.onclick = function () { var c = KIT._ctx && KIT._ctx.controls; if (!c) return; if (c.autoRotate) { c._ar = c.autoRotate; c.autoRotate = 0; b.textContent = '开始自转'; } else { c.autoRotate = c._ar || 0.4; b.textContent = '暂停自转'; } };
    document.body.appendChild(b);
    return Promise.resolve(d);
  };
  /**
   * 主循环：update(dt, t) 可选；自动调用 controls.update 并渲染；首帧后给 body 打 data-ready。
   * 可以在 KIT.boot 之前或之后调用：场景还没建好（KIT.setup 没跑完）时只空转等待，不会报错。
   * update 里抛错只打印一次，不会让整个循环停掉。
   */
  KIT.run = function (update) {   // 返回 Promise（立即 resolve），便于 KIT.run(...).catch(...) 不报错
    return Promise.resolve(runLoop(update));
  };
  function runLoop(update) {
    var last = performance.now(), t0 = last, first = true, warned = false, nf = 0, gov = null;
    function frame(now) {
      requestAnimationFrame(frame);
      var ctx = KIT._ctx;
      if (!ctx || KIT._booting) { last = now; return; }   // 还在 KIT.boot 里生成模型
      if (typeof window !== 'undefined' && window.__BAILI_PAUSE) { last = now; return; }   // 服务器截图期间，实时窗口里的页面暂停渲染（软件渲染很吃 CPU，会拖慢截图）；截完恢复
      var dt = (now - last) / 1000; last = now;
      if (update) { try { update(dt, (now - t0) / 1000); } catch (e) { if (!warned) { warned = true; console.error(e); } } }
      if (nf < 4 || nf === 30 || nf === 120) { try { KIT.fixBump(ctx.scene); } catch (e) { /* 不影响渲染 */ } }   // 前几帧把 bumpMap 换成法线图
      nf++;
      if (ctx.adaptive) { if (!gov) gov = KIT.governor(ctx); ctx.perf = gov(dt); }   // 自动降档
      ctx.controls.update(dt);
      // 截图模式（__BAILI_SHOT）：前 8 帧之后每 10 帧才画一次，切视角（__BAILI_REPAINT>0）时每帧都画。
      // 这样晚加载的贴图仍会被画出来，但服务器软件渲染的开销降到约 1/10。普通浏览不受影响。
      var rp = typeof window !== 'undefined' && window.__BAILI_REPAINT > 0;
      if (rp) window.__BAILI_REPAINT--;
      if (!(typeof window !== 'undefined' && window.__BAILI_SHOT) || nf <= 8 || rp || nf % 10 === 0) {
        if (ctx.cinemaFx && !(ctx.perf && ctx.perf.lite)) ctx.cinemaFx.render();   // 降档 lite 时旁路后期保帧率
        else ctx.renderer.render(ctx.scene, ctx.camera);
      }
      if (first) { first = false; document.body.setAttribute('data-ready', '1'); }
    }
    requestAnimationFrame(frame);
  };
})();
