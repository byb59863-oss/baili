---
name: 3d-base
description: 3D 页面的技术骨架与 KIT 工具库用法（不含任何具体物体的写法；形状、比例、颜色由模型自己判断）
scope: always
---
【3D 页面技术约定】
1. 页面骨架：先原样使用 <script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r187/three.min.js"></script>，紧跟一段兜底脚本（window.THREE 未定义时 document.write 加载 https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.min.js；这两个只是占位，服务器会把 three 本体内联进页面，原样照抄即可），再紧跟 <!--KIT-->，然后写自己的 <script>：KIT.boot(()=>{ const S=KIT.setup({...}); /* 建模 */ KIT.ui(...); }); KIT.run(动画回调)。不要自己写渲染器、灯光、地面、轨道控制。
2. three.js 用 r187，全局 window.THREE，不要 import。贴图色彩用 t.colorSpace = THREE.SRGBColorSpace（不要写 encoding / sRGBEncoding）；渲染器只用 WebGLRenderer；材质只用 MeshStandardMaterial / MeshPhysicalMaterial。THREE.OrbitControls、CapsuleGeometry、RoundedBoxGeometry、mergeGeometries、GLTFExporter 已内置可直接用；没有 RoomEnvironment、GLTFLoader、EffectComposer、UnrealBloomPass。
3. KIT 工具库（已自动内联，直接用 window.KIT，不要重写这些功能）：
· 场景一键：const S = KIT.setup({bg:[顶色,底色],exposure,fov,camPos:[x,y,z],target:[x,y,z],groundY,shadowSize,aoSize,autoRotate,fog,envIntensity,cinema}) → {renderer,scene,camera,controls,key,fill,rim}。已含：ACES 色调、sRGB、软阴影、环境反射、主/补/轮廓三灯、阴影地面与接触阴影、轨道控制（拖拽/捏合/滚轮/惯性/自转/双击复位）、resize。cinema 是电影感后期（暗角+胶片颗粒+轻微分级，带 MSAA 渲染目标）：桌面默认开、手机默认关，cinema:false 关、cinema:{vignette,grain,saturation,contrast} 调参；fog 传 FogExp2 密度（0.01~0.03，远景融进背景）；envIntensity 调环境反射强度。
· KIT.boot(()=>{ ... }) 包住所有重活（先显示加载提示，出错显示在页面上）；页面已有标题或 HUD 时不要再调 KIT.ui；否则 KIT.ui(标题, 提示) 加标题和暂停自转按钮；KIT.run((dt,t)=>{...}) 启动主循环（动画可选）。
· 颜色：KIT.col(0xRRGGBB) 或 KIT.rgb(r,g,b)，已做色彩管理；直接 new THREE.Color(0xRRGGBB) 效果相同。
· 噪声：KIT.noise3(x,y,z) 约 [-1,1]；KIT.fbm(x,y,z,倍频数) 约 [-1,1]；KIT.ridged(...) 约 [0,1]；KIT.cell(x,y,z) Worley 距离；KIT.seed(n)；KIT.rng(seed) 可复现随机；KIT.clamp / mix / smooth。
· 程序贴图：const T = KIT.pbr(w,h,(u,v,x,y,z)=>({c:[r,g,b] 0~1 sRGB, h:0~1 高度, r:0~1 粗糙度}),{repeat:[1,1]}) → {map,bumpMap,roughnessMap,normalMap}。无缝，高度图会被烘成法线图；w、h 不超过 512（手机自动封顶 256），细节件优先给足 512。
· 几何：KIT.displace(geo,(x,y,z)=>位移数字 或 [x,y,z]) 沿法线位移并平滑法线（同一位置必须得到同一结果，不要用 Math.random）；KIT.smoothNormals(geo)；KIT.vertexColor(geo,(x,y,z)=>[r,g,b]) 无 UV 接缝的顶点色（材质加 vertexColors:true）；KIT.roundedBox(w,h,d,圆角r,段数)；KIT.lathe([[半径,高度],…],段数) 旋转体；KIT.extrudeProfile([[x,y],…],depth,{bevel}) 挤出截面，返回 ExtrudeGeometry。
· 量测落地：KIT.measure(obj) → {size:[宽,高,深],center,min,max}（世界包围盒）；KIT.ground(obj, y=0, centerXZ) 把部件最低点落到 y、可选 XZ 居中。每个部件建完先 measure/ground 再摆位，不要靠眼估坐标——部件错乱、漂浮、陷地多半是没量。
· 散布：KIT.scatterOn(网格, 小几何, 材质, 数量, (i,rng,pos,normal)=>({s,sx,sy,sz,lift,color:[r,g,b]}), seed) 在表面撒颗粒、小块等子物体。
4. 通用要求：物体要接地（最低点贴在 y=0 附近）；相机取景要让整个物体落在画面内；同类部件共用材质对象；大量重复的小件用 THREE.InstancedMesh 一次绘制；位移、贴图回调必须确定性；KIT 已按设备自动选择渲染档位，不要自己设置 setPixelRatio、阴影图大小或抗锯齿。
5. 形状、比例、颜色、零件构成由你根据对象本身判断。若任务给出了视觉参考资料，以参考为准；参考没写到的细节不要编造，做成简化版并在回复里说明。
6. 交付回复只描述页面里真实存在的东西；没有经过视觉验收通过，不要声称「完整」或「1:1 还原」。
