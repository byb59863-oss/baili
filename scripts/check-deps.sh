#!/usr/bin/env bash
# 白莉依赖体检 / 一键补装
#   bash scripts/check-deps.sh                只检查，不改任何东西
#   bash scripts/check-deps.sh --fix          补装缺的（必需 + 推荐）
#   bash scripts/check-deps.sh --fix --all    连可选的重型依赖也装（语义向量、安全沙箱、验证码识别、yt-dlp、APK 编译环境）
# 装完后到宝塔重启 Node 项目（或 pm2 restart）。
set -uo pipefail
FIX=0; ALL=0
for a in "$@"; do case "$a" in --fix) FIX=1;; --all) ALL=1;; -h|--help) sed -n 2,6p "$0"; exit 0;; esac; done

ROOT=""
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
for d in "$PWD" "$SELF" "$SELF/.." /www/wwwroot/baili.bond; do
  if [ -f "$d/package.json" ] && [ -f "$d/server.js" ]; then ROOT="$(cd "$d" && pwd)"; break; fi
done
[ -n "$ROOT" ] || { echo "找不到项目目录（要有 package.json 和 server.js）。先 cd /www/wwwroot/baili.bond 再运行"; exit 1; }
cd "$ROOT" || exit 1

if [ -t 1 ]; then G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; Z=$'\e[0m'; else G=; R=; Y=; Z=; fi
OKN=0; MISS_REQ=(); MISS_REC=(); MISS_OPT=(); FIXED=(); FAILED=()
have() { command -v "$1" >/dev/null 2>&1; }
SUDO=""; [ "$(id -u)" = 0 ] || { have sudo && SUDO="sudo"; }
PM=""; if have apt-get; then PM=apt; elif have dnf; then PM=dnf; elif have yum; then PM=yum; fi
pm_install() { # 参数：包名...
  case "$PM" in
    apt) $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" >/dev/null 2>&1 ;;
    dnf) $SUDO dnf install -y "$@" >/dev/null 2>&1 ;;
    yum) $SUDO yum install -y "$@" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}
APT_UPDATED=0
pm_prepare() { [ "$PM" = apt ] && [ $APT_UPDATED = 0 ] && { $SUDO apt-get update -qq >/dev/null 2>&1; APT_UPDATED=1; }; return 0; }
export PM SUDO; export -f pm_install pm_prepare have   # 让 try_fix 里的 bash -c 子进程也能用

# 级别：REQ 必需 / REC 推荐（影响功能或 3D 验收）/ OPT 可选
ok()   { OKN=$((OKN+1)); printf "  %s✔%s %s %s\n" "$G" "$Z" "$1" "${2:-}"; }
miss() { # 级别 名称 说明
  case "$1" in REQ) MISS_REQ+=("$2");; REC) MISS_REC+=("$2");; *) MISS_OPT+=("$2");; esac
  local c="$R"; [ "$1" = OPT ] && c="$Y"
  printf "  %s✘%s [%s] %s — %s\n" "$c" "$Z" "$1" "$2" "${3:-}"
}
try_fix() { # 名称 命令...
  local name="$1"; shift
  [ $FIX = 1 ] || return 1
  echo "    → 正在补装：$name"
  if "$@"; then FIXED+=("$name"); return 0; else FAILED+=("$name"); echo "    ${R}补装失败：$name（见上面的报错，可手动装）${Z}"; return 1; fi
}
npm_has() { node -e "require.resolve('$1')" >/dev/null 2>&1; }

echo "项目目录：$ROOT"
echo "系统：$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-unknown}") | 包管理器：${PM:-未识别} | 模式：$([ $FIX = 1 ] && echo 补装 || echo 只检查)$([ $ALL = 1 ] && echo ' + 可选项')"
echo

echo "【1】运行环境"
if have node; then
  NM=$(node -p "process.versions.node.split('.')[0]")
  if [ "$NM" -ge 22 ]; then ok "Node.js" "$(node -v)"; else miss REQ "Node.js>=22" "当前 $(node -v)，项目要求 22+（宝塔 Node 版本管理器里切换）"; fi
else miss REQ "Node.js" "没装（宝塔软件商店装 Node 版本管理器，选 22）"; fi
have npm && ok "npm" "$(npm -v)" || miss REQ "npm" "没装"
FREE=$(df -Pk "$ROOT" 2>/dev/null | awk 'NR==2{printf "%.1f", $4/1048576}')
[ -n "${FREE:-}" ] && { awk "BEGIN{exit !($FREE>=2)}" && ok "磁盘剩余" "${FREE}GB" || miss REC "磁盘空间" "只剩 ${FREE}GB，装 Chrome 至少要 1GB"; }
MEM=$(awk '/MemAvailable/{printf "%.1f", $2/1048576}' /proc/meminfo 2>/dev/null); [ -n "${MEM:-}" ] && ok "可用内存" "${MEM}GB（Chrome 验收时约占 0.3~0.8GB）"
echo

echo "【2】npm 依赖（package.json）"
NEED_NPM=0
for m in axios mysql2 ws; do npm_has "$m" && ok "$m" "$(node -p "require('$m/package.json').version" 2>/dev/null)" || { miss REQ "npm:$m" "node_modules 里没有"; NEED_NPM=1; }; done
if [ $NEED_NPM = 1 ]; then try_fix "npm install" bash -c 'npm install --omit=dev --no-audit --no-fund 2>&1 | tail -3'; fi
echo

echo "【3】数据库连接（.env 里的 DB_HOST / DB_PORT，不会显示密码）"
DBH=$(grep -E '^DB_HOST=' .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r"'"'"' '); DBP=$(grep -E '^DB_PORT=' .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r"'"'"' ')
if [ -f .env ]; then
  if [ -n "$DBH" ]; then
    if timeout 3 bash -c "</dev/tcp/$DBH/${DBP:-3306}" 2>/dev/null; then ok "MySQL 端口" "$DBH:${DBP:-3306} 可连"; else miss REQ "MySQL" "$DBH:${DBP:-3306} 连不上（宝塔里确认 MySQL 已启动）"; fi
  else miss REQ ".env DB_HOST" "没配"; fi
else miss REQ ".env" "项目目录下没有 .env"; fi
echo

echo "【4】无头浏览器（3D 页面真实渲染验收 / 抓报错 / 截图，缺它整套验收是摆设）"
PPTR=""; for n in puppeteer puppeteer-core; do npm_has "$n" && { PPTR="$n"; break; }; done
chrome_path() { node -e "
const fs=require('fs');let p='';
const env=process.env.AEGNT_CHROME_PATH||process.env.CHROME_PATH||process.env.PUPPETEER_EXECUTABLE_PATH; if(env&&fs.existsSync(env)) p=env;
if(!p) for(const f of ['/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/opt/google/chrome/chrome','/usr/bin/chromium','/usr/bin/chromium-browser']) if(fs.existsSync(f)){p=f;break}
if(!p) try{const q=require('$PPTR');const e=q.executablePath();if(e&&fs.existsSync(e))p=e}catch(e){}
if(!p){const os=require('os'),path=require('path');for(const h of [os.homedir(),'/root','/www/server/nodejs',process.cwd()])for(const sub of ['.cache/puppeteer/chrome','.cache/puppeteer/chrome-headless-shell']){let v;try{v=fs.readdirSync(path.join(h,sub)).sort().reverse()}catch(e){continue}for(const x of v)for(const rel of ['chrome-linux64/chrome','chrome-headless-shell-linux64/chrome-headless-shell']){const c=path.join(h,sub,x,rel);if(fs.existsSync(c)&&!p)p=c}}}
console.log(p)" 2>/dev/null; }
install_chrome_libs() {
  pm_prepare
  case "$PM" in
    apt) pm_install libnss3 libatk1.0-0 libatk-bridge2.0-0 libgbm1 libxkbcommon0 libgtk-3-0 libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libcups2 libpango-1.0-0 libcairo2 libdrm2 libx11-6 libxext6 && { pm_install libasound2 || pm_install libasound2t64; } ;;
    dnf|yum) pm_install nss atk at-spi2-atk libXcomposite libXdamage libXrandr mesa-libgbm alsa-lib cups-libs pango gtk3 libxkbcommon ;;
    *) return 1 ;;
  esac
}
if [ -z "$PPTR" ]; then
  miss REC "puppeteer" "没装 → 没有 browser 工具，3D 验收直接跳过"
  if try_fix "puppeteer" bash -c 'PUPPETEER_DOWNLOAD_BASE_URL=https://registry.npmmirror.com/-/binary/chrome-for-testing npm i puppeteer --no-audit --no-fund 2>&1 | tail -3'; then PPTR=puppeteer; fi
else ok "$PPTR" "$(node -p "require('$PPTR/package.json').version" 2>/dev/null)"; fi
CHROME=""; [ -n "$PPTR" ] && CHROME=$(chrome_path)
if [ -n "$CHROME" ]; then
  ok "Chrome 可执行文件" "$CHROME"
  LDDMISS=$(ldd "$CHROME" 2>/dev/null | grep -c "not found")
  if [ "${LDDMISS:-0}" -gt 0 ]; then
    miss REC "Chrome 系统库" "缺 $LDDMISS 个动态库：$(ldd "$CHROME" 2>/dev/null | grep 'not found' | awk '{print $1}' | tr '\n' ' ')"
    try_fix "Chrome 系统库" install_chrome_libs && { LDDMISS=$(ldd "$CHROME" 2>/dev/null | grep -c "not found"); [ "$LDDMISS" = 0 ] && ok "Chrome 系统库" "已补齐" || miss REC "Chrome 系统库" "仍缺 $LDDMISS 个，手动处理"; }
  else ok "Chrome 系统库" "齐全"; fi
elif [ -n "$PPTR" ]; then
  miss REC "Chrome 本体" "puppeteer 在，但没找到 Chrome（下载被拦？可手动 apt install chromium 后设 AEGNT_CHROME_PATH）"
  try_fix "Chrome 本体(chromium)" bash -c 'pm_prepare; case "$PM" in apt) pm_install chromium || pm_install chromium-browser;; *) pm_install chromium;; esac' 2>/dev/null
fi
if have fc-list && [ -n "$(fc-list :lang=zh 2>/dev/null | head -1)" ]; then ok "中文字体" "有"; else
  miss REC "中文字体" "截图里的中文会变方块"
  try_fix "中文字体" bash -c 'pm_prepare; case "$PM" in apt) pm_install fonts-noto-cjk;; *) pm_install google-noto-sans-cjk-ttc-fonts;; esac' 2>/dev/null
fi
# WebGL 实测：3D 页面验收的前提
if [ -n "$CHROME" ] && [ -n "$PPTR" ]; then
  WGL=$(timeout 60 node -e "
(async()=>{try{const q=require('$PPTR');const b=await q.launch({executablePath:'$CHROME',headless:true,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
const pg=await b.newPage();await pg.setContent('<canvas id=c></canvas>');
const r=await pg.evaluate(()=>{const g=document.getElementById('c').getContext('webgl')||document.getElementById('c').getContext('experimental-webgl');return g?(g.getParameter(g.RENDERER)||'ok'):'NO'});
await b.close();console.log('WEBGL:'+r)}catch(e){console.log('ERR:'+String(e.message||e).split('\n')[0].slice(0,160))}})()" 2>&1 | tail -1)
  case "$WGL" in WEBGL:NO|ERR:*|"") miss REC "WebGL 实测" "${WGL:-超时}（Chrome 起不来或没有 WebGL，3D 验收仍会跳过）";; *) ok "WebGL 实测" "${WGL#WEBGL:}";; esac
fi
echo

echo "【5】系统工具"
have ffmpeg && have ffprobe && ok "ffmpeg / ffprobe" || { miss REC "ffmpeg" "视频转码 / 抖音下载要用"; try_fix "ffmpeg" bash -c 'pm_prepare; pm_install ffmpeg'; }
if have yt-dlp || [ -n "${AEGNT_YTDLP_PATH:-}" ]; then ok "yt-dlp"; else
  miss OPT "yt-dlp" "抖音 / 视频下载兜底"
  [ $ALL = 1 ] && try_fix "yt-dlp" bash -c '$SUDO curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && $SUDO chmod a+rx /usr/local/bin/yt-dlp'
fi
if have python3; then
  ok "python3" "$(python3 -V 2>&1)"
  if python3 -c "import ddddocr" >/dev/null 2>&1; then ok "ddddocr" "验证码识别"; else
    miss OPT "ddddocr" "文字验证码自动识别（只有登录验证码场景用）"
    [ $ALL = 1 ] && try_fix "ddddocr" bash -c 'pip3 install ddddocr --break-system-packages -q 2>&1 | tail -2 || pip3 install ddddocr -q 2>&1 | tail -2'
  fi
else miss OPT "python3" "没装（验证码识别要用）"; fi
echo

echo "【6】可选 npm 依赖（缺了会自动降级，不影响主流程）"
npm_has sharp && ok "sharp" "文件缩略图" || { miss REC "npm:sharp" "没有缩略图，文件页会回退成加载原图"; try_fix "sharp" bash -c 'npm i sharp --no-audit --no-fund 2>&1 | tail -2'; }
npm_has isolated-vm && ok "isolated-vm" "V8 沙箱" || { miss OPT "npm:isolated-vm" "没有则回退到加固 vm 沙箱（需要编译环境）"; [ $ALL = 1 ] && try_fix "isolated-vm" bash -c 'npm i isolated-vm --no-audit --no-fund 2>&1 | tail -2'; }
npm_has @xenova/transformers && ok "@xenova/transformers" "语义向量" || { miss OPT "npm:@xenova/transformers" "语义检索；很重（几百 MB 模型），没有就降级"; [ $ALL = 1 ] && try_fix "@xenova/transformers" bash -c 'npm i @xenova/transformers --no-audit --no-fund 2>&1 | tail -2'; }
echo

echo "【6.5】编程工作区沙箱（Docker 镜像 baili-ws:1；没有则回退 bwrap，都没有则工作区不执行命令）"
if have docker; then
  WSI="${AEGNT_WS_IMAGE:-baili-ws:1}"
  if docker image inspect "$WSI" >/dev/null 2>&1; then ok "工作区镜像" "$WSI"; else
    miss REC "docker 镜像 $WSI" "没有则工作区回退 bwrap；服务启动时也会自动后台构建"
    try_fix "工作区镜像" bash -c 'docker build -t "$0" -f docker/workspace.Dockerfile docker 2>&1 | tail -3' "$WSI"
  fi
else miss OPT "docker" "没装则工作区用 bwrap（apt install docker.io，并把运行用户加进 docker 组）"; fi
echo

echo

echo "================ 汇总 ================"
echo "正常 $OKN 项 | 缺必需 ${#MISS_REQ[@]} | 缺推荐 ${#MISS_REC[@]} | 缺可选 ${#MISS_OPT[@]}"
[ ${#FIXED[@]} -gt 0 ] && echo "${G}已补装：${FIXED[*]}${Z}"
[ ${#FAILED[@]} -gt 0 ] && echo "${R}补装失败：${FAILED[*]}${Z}"
if [ $FIX = 0 ] && [ $(( ${#MISS_REQ[@]} + ${#MISS_REC[@]} )) -gt 0 ]; then echo "→ 补装缺的必需 / 推荐项：bash scripts/check-deps.sh --fix"; fi
if [ $FIX = 0 ] && [ ${#MISS_OPT[@]} -gt 0 ]; then echo "→ 连可选项一起装：bash scripts/check-deps.sh --fix --all"; fi
[ $FIX = 1 ] && [ ${#FIXED[@]} -gt 0 ] && echo "→ 装完请在宝塔里重启 Node 项目（或 pm2 restart），再重跑一次本脚本确认"
exit $(( ${#MISS_REQ[@]} > 0 ? 2 : 0 ))
