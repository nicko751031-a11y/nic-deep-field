// GLSL 著色器集合（WebGL2 / GLSL ES 3.00 由 three.js 自動轉換；此處用 GLSL1 寫法）
// 物理近似說明：
//  - 行星表面：Lambert 漫反射 + 柔和晨昏線 + 臨邊昏暗；地球另含夜間燈光、海面鏡面反射、雲層、大氣邊緣散射近似
//  - 大氣殼：沿視線穿過球殼的弦長近似光學厚度（單次散射近似，非完整 Rayleigh/Mie 積分）
//  - 星環：幾何薄盤，光學厚度貼圖；行星對環、環對行星的影子以幾何投影計算
//  - 太陽：程序雜訊米粒組織 + 臨邊昏暗（示意）

// 非有限值防護：任何 NaN／Inf 進入 Bloom 的降採樣鏈都會把大片畫面染黑（黑屏閃爍），輸出前一律歸零。
// GLSL 的 pow(x, y) 在 x < 0 時未定義：Apple GPU 回傳 NaN（桌面 GPU 多半照常算出值），NaN 經 safeColor 歸零就是整片純黑（A2 夜側全黑）。
// 平方一律用 sqr()，其他 pow 的底數一律先 max/clamp 到 ≥ 0（tools/test_shader_pow.mjs 靜態檢查）。
export const SAFE_GLSL = /* glsl */`
  vec3 safeColor(vec3 c) { return (any(isnan(c)) || any(isinf(c))) ? vec3(0.0) : max(c, vec3(0.0)); }
  vec3 safeNormalize(vec3 v) { float l2 = dot(v, v); return l2 > 1e-14 ? v * inversesqrt(l2) : vec3(0.0); }
  float sqr(float x) { return x * x; }
`;

// 等距圓柱全天圖的取樣座標與導數（天空與黑洞著色器共用）。
// 經度在 ±180° 由 u=1 跳回 u=0：RepeatWrapping 讓取樣「位置」正確，但 GPU 以相鄰像素的 uv 差選 mipmap，跨越處的差值約為 1（整張圖寬），
// 會選到最小的 mip（全天平均色），在 RA 12h 子午線畫出一條 1–2 px 的細線。這裡把導數減去最近的整數再交給 textureGrad，
// 取樣位置不變，只有接縫處的 mip 選擇被修正。導數必須在分支之外計算（分支內的 dFdx 未定義）。
export const EQUIRECT_GLSL = /* glsl */`
  const float OBL = 0.40909;  // 黃赤交角 23.4393°
  // 世界(three) 方向 → 黃道（x=x, y_ecl=-z_three, z_ecl=y_three）→ 赤道 → uv（u=0.5 為 RA 0h、v=0 為北天極）
  vec2 skyUv(vec3 d) {
    vec3 e = vec3(d.x, -d.z, d.y);
    vec3 q = vec3(e.x, cos(OBL) * e.y - sin(OBL) * e.z, sin(OBL) * e.y + cos(OBL) * e.z);
    // 正對天極時 atan(0, 0) 未定義（部分行動 GPU 回傳 NaN）
    float ra = abs(q.x) + abs(q.y) > 1e-9 ? atan(q.y, q.x) : 0.0;
    float dec = asin(clamp(q.z, -1.0, 1.0));
    return vec2(0.5 + ra / 6.2831853, 0.5 - dec / 3.1415927);
  }
  vec2 wrapGrad(vec2 g) { return vec2(g.x - floor(g.x + 0.5), g.y); }
`;

export const PLANET_VERT = /* glsl */`
  varying vec3 vWorldPos;   // 相對相機（浮動原點）
  varying vec3 vNormal;
  varying vec2 vUv;
  varying vec3 vObjPos;
  varying vec3 vTangent; varying vec3 vBitangent;
  uniform float uUOffset;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  void main() {
    vUv = vec2(uv.x + uUOffset, uv.y); // 不用 fract，交給 RepeatWrapping，避免接縫線
    vObjPos = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    // 橢球縮放（木星、土星等）：逆轉置法線矩陣，再由視圖旋轉轉回世界座標。
    vNormal = normalize(transpose(mat3(viewMatrix)) * (normalMatrix * normal));
    vec3 pn = normalize(position);
    vec3 tangentRaw = vec3(-pn.z, 0.0, pn.x);
    // 球面兩極的切線長度趨近零；避免 normalize(0) 在部分行動 GPU 產生 NaN 與三角形破圖。
    vec3 t = dot(tangentRaw, tangentRaw) > 1e-8 ? normalize(tangentRaw) : vec3(1.0, 0.0, 0.0);
    vTangent = normalize(mat3(modelMatrix) * t);
    vBitangent = normalize(mat3(modelMatrix) * cross(pn, t));
    gl_Position = projectionMatrix * viewMatrix * wp;
    #include <logdepthbuf_vertex>
  }
`;

// 共用：環影子（在行星著色器裡）
const RING_SHADOW_FN = /* glsl */`
  uniform float uHasRings;
  uniform sampler2D uRingMap;
  uniform float uRingInner, uRingOuter;
  uniform vec3 uRingNormal;   // 世界座標
  uniform vec3 uBodyCenter;   // 世界座標（相對相機）
  float ringShadow(vec3 p, vec3 sunDir) {
    if (uHasRings < 0.5) return 1.0;
    vec3 rel = p - uBodyCenter;
    float denom = dot(sunDir, uRingNormal);
    if (abs(denom) < 1e-4) return 1.0;
    float t = -dot(rel, uRingNormal) / denom;
    if (t <= 0.0) return 1.0;
    vec3 q = rel + sunDir * t;
    float r = length(q);
    if (r < uRingInner || r > uRingOuter) return 1.0;
    float a = texture2D(uRingMap, vec2((r - uRingInner) / (uRingOuter - uRingInner), 0.5)).a;
    return 1.0 - a * 0.92;
  }
`;

export const PLANET_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  #include <logdepthbuf_pars_fragment>
  varying vec3 vWorldPos; varying vec3 vNormal; varying vec2 vUv; varying vec3 vObjPos;
  uniform sampler2D uMap;
  uniform float uHasMap;
  uniform vec3 uColor;
  uniform vec3 uSunDir;      // 世界座標，指向太陽
  uniform float uSunIntensity;
  uniform float uLimb;       // 臨邊昏暗強度（氣態行星較明顯）
  uniform float uDetail;     // 近距離程序細節強度
  uniform vec3 uAtmoColor; uniform float uAtmoStrength;
  uniform float uDesat;      // 去飽和（NASA 720 px 全球圖色彩偏濃，土星實際為淡奶油色；只調色相濃度，不改亮度）
  ${RING_SHADOW_FN}
  float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float noise3(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z); }
  void main() {
    #include <logdepthbuf_fragment>
    vec3 n = normalize(vNormal);
    vec3 v = normalize(-vWorldPos);
    vec3 albedo = uHasMap > 0.5 ? texture2D(uMap, vUv).rgb : uColor;
    albedo = mix(albedo, vec3(dot(albedo, vec3(0.299, 0.587, 0.114))), uDesat);
    // 岩質程序細節：未解析的頻率漸退，避免運鏡時噪聲閃爍；氣態不套用岩粒。
    vec3 objN = safeNormalize(vObjPos);
    float footprint = max(length(dFdx(objN)), length(dFdy(objN)));
    float detailA = 1.0 - smoothstep(0.35, 0.85, footprint * 900.0);
    float detailB = 1.0 - smoothstep(0.35, 0.85, footprint * 3500.0);
    if (uDetail > 0.0) {
      float d = 0.0;
      if (detailA > 0.0) d += (noise3(objN * 900.0) - 0.5) * detailA * 0.5;
      if (detailB > 0.0) d += (noise3(objN * 3500.0) - 0.5) * detailB * 0.5;
      albedo *= 1.0 + d * uDetail;
    }
    float ndl = dot(n, uSunDir);
    // 夜側幾乎不補光（太空中沒有環境光；0.02 的補光會讓夜側灰掉、像遊戲）
    float diff = smoothstep(-0.03, 0.12, ndl) * max(ndl, 0.0) + 0.004 * smoothstep(-0.03, 0.12, ndl);
    float mu = clamp(dot(n, v), 0.0, 1.0);
    float limb = mix(1.0, pow(mu, 0.45), uLimb); // pow-ok：mu 已 clamp ≥ 0
    float sh = ringShadow(vWorldPos, uSunDir);
    vec3 col = albedo * diff * limb * sh * uSunIntensity;
    // 薄大氣的邊緣（火星／金星）：淡色邊緣光
    if (uAtmoStrength > 0.0) {
      float fres = pow(max(1.0 - mu, 0.0), 3.0);
      float lit = smoothstep(-0.25, 0.35, ndl);
      col += uAtmoColor * fres * lit * uAtmoStrength * 0.6 * uSunIntensity;
    }
    gl_FragColor = vec4(safeColor(col), 1.0);
  }
`;

export const EARTH_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  #include <logdepthbuf_pars_fragment>
  varying vec3 vWorldPos; varying vec3 vNormal; varying vec2 vUv; varying vec3 vObjPos;
  varying vec3 vTangent; varying vec3 vBitangent;
  uniform sampler2D uDay, uNight, uBRC, uNormal;
  uniform sampler2D uTile; uniform vec2 uTileOff, uTileScale; uniform float uHasTile; // 分塊 LOD：有塊時 day 改取塊貼圖（其餘圖層仍用全球 UV）
  uniform vec3 uSunDir; uniform float uSunIntensity;
  uniform float uCloudOpacity; // 1=歷史雲層；0=地表檢視（非即時晴空）
  uniform float uCloudShift;   // 雲層相對地表的經度位移（弧度換算到 uv）
  uniform float uDetail;
  uniform float uNightBoost;
  uniform float uNormalStrength;
  uniform vec3 uAtmoColor;
  uniform float uHasRings; // 不用，保持介面一致
  // 近即時紅外線雲圖（NASA GIBS Himawari Band 13，區域）：uWxBox = (u0, v0, u1, v1) 全球 UV 範圍；uWxOn=0 時完全不取樣
  uniform sampler2D uWx; uniform vec4 uWxBox; uniform float uWxOn; uniform float uUOffset;
  uniform float uDebugFlat; // 診斷：>0.5 時輸出純白，供「球面覆蓋自檢」量測地球盤面是否有缺塊（不是正常渲染）
  float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float noise3(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z); }
  void main() {
    #include <logdepthbuf_fragment>
    if (uDebugFlat > 0.5) { gl_FragColor = vec4(1.0); return; }
    vec3 n = normalize(vNormal);
    vec3 v = normalize(-vWorldPos);
    // 法線貼圖（切線框架由球面參數推得）
    vec3 pn = normalize(vObjPos);
    vec3 nm = texture2D(uNormal, vUv).xyz * 2.0 - 1.0;
    vec3 nWorld = normalize(n + (safeNormalize(vTangent) * nm.x + safeNormalize(vBitangent) * nm.y) * uNormalStrength);
    vec3 day = uHasTile > 0.5 ? texture2D(uTile, (vUv - uTileOff) * uTileScale).rgb : texture2D(uDay, vUv).rgb;
    vec3 brc = texture2D(uBRC, vUv).rgb;         // R 高度、G 粗糙度、B 雲
    vec3 night = texture2D(uNight, vUv).rgb;
    vec2 cuv = vec2(vUv.x + uCloudShift, vUv.y); // 交由 RepeatWrapping 處理接縫，避免 fract 導數不連續
    float clouds = texture2D(uBRC, cuv).b * uCloudOpacity;
    float ocean = 1.0 - smoothstep(0.35, 0.7, brc.g); // 低粗糙度 = 水面
    if (uDetail > 0.0) {
      float d = noise3(pn * 1200.0) * 0.5 + noise3(pn * 5000.0) * 0.5;
      day *= 1.0 + (d - 0.5) * uDetail * (1.0 - ocean * 0.7);
    }
    float ndl = dot(nWorld, uSunDir);
    float ndl0 = dot(n, uSunDir);
    float dayF = smoothstep(-0.08, 0.18, ndl0);
    float diff = max(ndl, 0.0) * 0.98 + 0.02 * dayF; // 補光壓到 0.02：夜側真的黑，城市燈光才顯得像照片
    // 海面鏡面反射
    vec3 h = normalize(uSunDir + v);
    float spec = pow(max(dot(nWorld, h), 0.0), 140.0) * ocean * 0.45 * smoothstep(0.0, 0.1, ndl0);
    vec3 sunCol = vec3(1.0, 0.98, 0.95);
    // 雲影（沿太陽方向在 uv 上偏移取樣）
    vec2 shadowUv = cuv + vec2(-uSunDir.x, uSunDir.y) * 0.0025;
    float cloudShadow = 1.0 - 0.45 * texture2D(uBRC, shadowUv).b * uCloudOpacity;
    vec3 surf = day * diff * cloudShadow + sunCol * spec;
    // 雲層：有厚度感的 Lambert，晨昏線附近偏橘
    float cloudLit = max(ndl0, 0.0) * 0.95 + 0.05 * dayF;
    vec3 twilight = vec3(1.0, 0.55, 0.25);
    float tw = exp(-sqr(ndl0 / 0.10)) * 0.6; // 夜側 ndl0 < 0：不可用 pow(負數, 2.0)（Apple GPU → NaN → 整個夜側純黑，A2）
    vec3 cloudCol = mix(vec3(0.93), twilight, tw) * cloudLit; // 雲反照率 0.93：日照 1.4 下只有最厚的雲頂進 Bloom，不會整片泛白（GPT 審查）
    vec3 col = mix(surf, cloudCol, clamp(clouds * 1.15, 0.0, 1.0));
    // 近即時紅外線（10.3 µm）：GIBS 影像冷雲頂亮、地表暗；只在影像涵蓋範圍內疊加，透明＝缺測。
    // 顯示為灰白雲層亮度（非真彩色、非雲高），夜側也可見（紅外線不靠日照）
    float wx = 0.0;
    if (uWxOn > 0.5) {
      vec2 w = vec2((vUv.x - uUOffset - uWxBox.x) / (uWxBox.z - uWxBox.x), (vUv.y - uWxBox.y) / (uWxBox.w - uWxBox.y));
      if (w.x >= 0.0 && w.x <= 1.0 && w.y >= 0.0 && w.y <= 1.0) {
        vec4 ir = texture2D(uWx, w);
        wx = clamp(ir.a * smoothstep(0.25, 0.85, dot(ir.rgb, vec3(0.333))), 0.0, 1.0);
        vec3 irCol = mix(vec3(0.55, 0.6, 0.68), vec3(1.0), cloudLit) * (0.25 + 0.75 * max(cloudLit, 0.2)); // 夜側仍可辨識（紅外線不靠日照），但壓暗避免像白天
        col = mix(col, irCol, wx * 0.9);
      }
    }
    // 夜間燈光（雲下減弱），晨昏線以外才顯現
    float nightF = 1.0 - smoothstep(-0.18, 0.0, ndl0);
    vec3 lights = night * nightF * uNightBoost * (1.0 - max(clouds, wx) * 0.75);
    col += lights;
    // 大氣：邊緣散射（藍）與晨昏線附近的橘紅
    float mu = clamp(dot(n, v), 0.0, 1.0);
    float fres = pow(max(1.0 - mu, 0.0), 2.5);
    float lit = smoothstep(-0.3, 0.3, ndl0);
    col += uAtmoColor * fres * lit * 0.45; // 邊緣散射與 Bloom 分開調：0.45 讓藍邊是漸層而不是白描邊（GPT 審查）
    col += twilight * exp(-sqr(ndl0 / 0.14)) * fres * 0.5;
    // 整體薄霧（高空看地面偏藍）
    col = mix(col, uAtmoColor * lit * 0.9, (1.0 - mu) * 0.08 * lit);
    gl_FragColor = vec4(safeColor(col * uSunIntensity), 1.0);
  }
`;

// 大氣殼：以弦長近似的單次散射（預乘混合：加上散射光、減去被吸收的背景光）。鏡頭在殼外畫正面、在殼內（低空）畫背面，由 engine._updateSolar 切換
export const ATMO_VERT = /* glsl */`
  varying vec3 vWorldPos;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
    #include <logdepthbuf_vertex>
  }
`;
export const ATMO_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  #include <logdepthbuf_pars_fragment>
  varying vec3 vWorldPos;
  uniform vec3 uCenter;        // 相對相機
  uniform float uRp, uR, uRa;  // 地表網格內接半徑、標稱半徑、大氣外緣半徑（渲染單位）
  uniform vec3 uSunDir; uniform vec3 uColor; uniform float uDensity; uniform float uSunIntensity;
  uniform vec3 uAxis; uniform float uStretch; // 自轉軸與 1/(1−扁率)：沿軸拉伸後橢球變正球，下面的交點公式才對得上地表網格
  vec3 toSphere(vec3 p) { return p + uAxis * (dot(p, uAxis) * (uStretch - 1.0)); }
  void main() {
    #include <logdepthbuf_fragment>
    vec3 ro = vec3(0.0);
    vec3 rd = normalize(toSphere(normalize(vWorldPos)));
    vec3 center = toSphere(uCenter);
    vec3 oc = ro - center;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - uRa * uRa;
    float disc = b * b - c;
    if (disc < 0.0) discard;
    float sq = sqrt(disc);
    float t0 = -b - sq, t1 = -b + sq;
    t0 = max(t0, 0.0);
    // 被行星本體遮住的部分。視線最近點半徑 p：p < uRp 打到地面，只留前半段；p > uR 完全通過；
    // 中間是「多邊形網格可能有、可能沒有蓋到」的窄帶（遠看不到半個像素），由前半段平滑過渡到全段，地平線才不會出現亮點或黑點連成的線
    float p = sqrt(max(dot(oc, oc) - b * b, 0.0));
    if (b < 0.0 && p < uR) {
      float tp = -b - sqrt(max(uRp * uRp - p * p, 0.0));
      t1 = mix(min(t1, max(tp, 0.0)), t1, smoothstep(uRp, uR, p));
    }
    float chord = max(t1 - t0, 0.0);
    // 沿線取中點估計光照與高度
    vec3 mid = ro + rd * (0.5 * (t0 + t1));
    vec3 rel = mid - center;
    float h = (length(rel) - uRp) / (uRa - uRp);
    vec3 nrm = normalize(rel);
    float lit = smoothstep(-0.35, 0.25, dot(nrm, uSunDir));
    float H = uRa - uRp;
    float dens = exp(-clamp(h, 0.0, 1.0) * 4.0) * uDensity;
    float od = 1.0 - exp(-chord / H * dens * 0.35);
    // 前向散射讓靠近太陽方向的邊緣更亮
    float fwd = pow(max(dot(rd, uSunDir), 0.0), 8.0) * 0.6;
    vec3 col = uColor * od * lit * (1.0 + fwd) * uSunIntensity;
    // 晨昏線附近偏紅（短波被散射掉）
    float ndl = dot(nrm, uSunDir);
    col = mix(col, col * vec3(1.6, 0.8, 0.45), exp(-sqr(ndl / 0.18)) * 0.7); // 夜側 ndl < 0：同 EARTH_FRAG，不可用 pow(負數, 2.0)
    // 消光：大氣很厚的地方（地平線）背後的光大半到不了鏡頭。只加不減時，地表最外緣一列像素會比兩側都亮，連成一條虛線；
    // 只在 od > 0.5 且受光處生效，盤面中央（od 約 0.05）與夜側維持原樣
    gl_FragColor = vec4(safeColor(col), od * smoothstep(0.5, 0.95, od) * lit);
  }
`;

export const RING_VERT = /* glsl */`
  varying vec3 vWorldPos; varying vec3 vLocal;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  void main() {
    vLocal = position; vec4 wp = modelMatrix * vec4(position, 1.0); vWorldPos = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp;
    #include <logdepthbuf_vertex>
  }
`;
export const RING_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  #include <logdepthbuf_pars_fragment>
  varying vec3 vWorldPos; varying vec3 vLocal;
  uniform sampler2D uRingMap; uniform float uInner, uOuter, uRp;
  uniform vec3 uSunDir; uniform vec3 uCenter; uniform vec3 uNormal; uniform float uSunIntensity; uniform float uFaint;
  void main() {
    #include <logdepthbuf_fragment>
    float r = length(vLocal.xy);
    float t = (r - uInner) / (uOuter - uInner);
    if (t < 0.0 || t > 1.0) discard;
    vec4 ring = texture2D(uRingMap, vec2(t, 0.5));
    if (ring.a < 0.003) discard;
    vec3 rel = vWorldPos - uCenter;
    // 行星對環的影子：環上點沿太陽方向的射線是否穿過行星
    float along = dot(rel, uSunDir);
    vec3 perp = rel - uSunDir * along;
    float shadow = 1.0;
    if (along < 0.0) { float d = length(perp); shadow = smoothstep(uRp * 0.985, uRp * 1.015, d); }
    float ndl = dot(uNormal, uSunDir);
    vec3 v = normalize(-vWorldPos);
    float sameSide = sign(dot(uNormal, v)) == sign(ndl) ? 1.0 : 0.0;
    // 受光面：反射；背光面：透射（薄環有一定透光，光學厚度高處較暗）
    float lit = abs(ndl);
    float bright = mix(lit * 0.5 * (1.0 - ring.a * 0.8) + 0.03, lit * 1.3, sameSide); // 受光面 1.3：環粒子冰反照率高，照片中環比本體亮
    // 反向散射增亮（相位角小時環更亮）
    float phase = pow(max(dot(v, uSunDir), 0.0), 2.0) * 0.25 + 1.0;
    vec3 col = ring.rgb * bright * shadow * phase * uSunIntensity;
    float alpha = ring.a * mix(1.0, 0.35, uFaint);
    gl_FragColor = vec4(safeColor(col), clamp(alpha, 0.0, 1.0));
  }
`;

export const SUN_VERT = /* glsl */`
  varying vec3 vObj; varying vec3 vNormal; varying vec3 vWorldPos;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  void main() {
    vObj = position; vec4 wp = modelMatrix * vec4(position, 1.0); vWorldPos = wp.xyz; vNormal = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * wp;
    #include <logdepthbuf_vertex>
  }
`;
export const SUN_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  #include <logdepthbuf_pars_fragment>
  varying vec3 vObj; varying vec3 vNormal; varying vec3 vWorldPos;
  uniform float uTime; uniform float uIntensity;
  float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float noise3(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z); }
  float fbm(vec3 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * noise3(p); p = p * 2.03 + 11.0; a *= 0.5; } return s; }
  void main() {
    #include <logdepthbuf_fragment>
    vec3 p = normalize(vObj);
    float g = fbm(p * 60.0 + uTime * 0.02) * 0.6 + fbm(p * 220.0 - uTime * 0.05) * 0.4;   // 米粒組織
    float spots = smoothstep(0.62, 0.72, fbm(p * 6.0 + 3.0)) * smoothstep(0.3, 0.9, fbm(p * 25.0 + 7.0)); // 偶發黑子（示意）
    float mu = max(dot(normalize(vNormal), normalize(-vWorldPos)), 0.0);
    float limb = 0.35 + 0.65 * pow(mu, 0.6); // 臨邊昏暗（可見光約 u≈0.6）// pow-ok：mu = max(…, 0)
    // 相機對太陽永遠過曝：本體接近白、米粒對比壓低（過曝後只看得到臨邊與黑子），刺眼感交給 Bloom 與眩光
    vec3 base = vec3(1.0, 0.94, 0.84);
    vec3 col = base * (0.92 + 0.16 * g) * limb;
    col = mix(col, col * 0.3, spots * 0.9);
    gl_FragColor = vec4(safeColor(col * uIntensity), 1.0);
  }
`;

// 星點：依視星等決定大小與亮度，B−V 決定顏色
export const STAR_VERT = /* glsl */`
  attribute float aMag; attribute float aCi;
  varying float vAlpha; varying vec3 vColor;
  uniform float uPixelRatio; uniform float uExposure; uniform float uSizeScale;
  vec3 bvToRgb(float bv) {
    // Ballesteros 近似：B−V → 色溫，再近似黑體顏色
    float T = 4600.0 * (1.0 / (0.92 * bv + 1.7) + 1.0 / (0.92 * bv + 0.62));
    T = clamp(T, 2000.0, 30000.0);
    float t = T / 100.0;
    float r = t <= 66.0 ? 1.0 : clamp(1.2929 * pow(max(t - 60.0, 1e-3), -0.1332), 0.0, 1.0);
    float g = t <= 66.0 ? clamp(0.3900 * log(max(t, 1e-3)) - 0.6318, 0.0, 1.0) : clamp(1.1298 * pow(max(t - 60.0, 1e-3), -0.0755), 0.0, 1.0);
    float b = t >= 66.0 ? 1.0 : (t <= 19.0 ? 0.0 : clamp(0.5432 * log(t - 10.0) - 1.1963, 0.0, 1.0));
    return vec3(r, g, b);
  }
  void main() {
    float flux = pow(10.0, -0.4 * (aMag - 1.0)) * uExposure;  // 1 等星 = 1
    // 真實觀感：亮星看起來更大（光暈），暗星只剩 1 像素
    float size = clamp(1.05 + 1.35 * log2(1.0 + flux * 2.0), 1.0, 8.0) * uSizeScale; // 控制亮星視角尺寸，避免塑膠感的大光球
    // 亮度用感知曲線（通量^0.45）：線性通量會讓 6 等星 alpha≈0.01、8 等星被捨棄，4 萬顆星只剩幾百顆看得見；
    // 感知曲線下 8 等星是極暗的一點、6 等星明顯可見、1 等以上飽和（接近長曝光照片／暗適應的眼睛）
    vAlpha = clamp(pow(max(flux, 0.0), 0.45), 0.0, 1.0);
    vAlpha *= smoothstep(0.0, 0.0006, flux);
    // 暗星幾乎無色（暗視覺），亮星才看得出 B−V 的顏色
    vColor = mix(vec3(1.0), bvToRgb(aCi), clamp(0.3 + 0.7 * sqrt(clamp(flux, 0.0, 1.0)), 0.0, 1.0));
    gl_PointSize = size * uPixelRatio;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    // 強制投影到遠平面附近（方向性天體，不參與深度）
    gl_Position.z = gl_Position.w * 0.999999;
  }
`;
export const STAR_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  varying float vAlpha; varying vec3 vColor;
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    float r = length(d) * 2.0;
    float core = exp(-r * r * 9.0);
    float halo = exp(-r * 4.2) * 0.13; // 保留亮星的柔和擴散，但不把每顆星畫成發光貼紙
    float a = (core + halo) * vAlpha;
    if (a < 0.004) discard;
    gl_FragColor = vec4(safeColor(mix(vColor, vec3(1.0), core * 0.28) * a), clamp(a, 0.0, 1.0)); // 保留恆星色溫，不讓星點全部白化
  }
`;

// 全天背景（Tycho 星圖，赤道座標等距圓柱投影；RA 在 u=0.5 為 0h、向右增加）
export const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  uniform mat4 uInvProj; uniform mat4 uInvView;
  void main() {
    // 取 NDC 深度 0.5 的點（不能用 1.0：遠平面 1e19 時反投影的 w 會變成 0，方向成為 NaN）
    vec4 clip = vec4(position.xy, 0.5, 1.0);
    vec4 view = uInvProj * clip;
    vDir = (uInvView * vec4(view.xyz / max(view.w, 1e-20), 0.0)).xyz;
    gl_Position = vec4(position.xy, 0.999999, 1.0);
  }
`;
export const SKY_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  varying vec3 vDir;
  uniform sampler2D uSky; uniform float uIntensity;
  // 瀰漫銀河層：由 Tycho 全天圖中值濾波取出的星點密度帶（tools/build_milkyway.py，增益 ×6 已烘入貼圖，這裡除回）
  uniform sampler2D uMilky; uniform float uMilkyIntensity;
  ${EQUIRECT_GLSL}
  const float MILKY_GAIN = 6.0;
  void main() {
    vec2 uv = skyUv(normalize(vDir));
    vec2 gx = wrapGrad(dFdx(uv)), gy = wrapGrad(dFdy(uv)); // 經度 ±180° 接縫：見 EQUIRECT_GLSL
    vec3 col = textureGrad(uSky, uv, gx, gy).rgb * uIntensity;
    col += textureGrad(uMilky, uv, gx, gy).rgb * (uMilkyIntensity / MILKY_GAIN);
    gl_FragColor = vec4(safeColor(col), 1.0);
  }
`;

// 史瓦西黑洞：全螢幕光線追蹤（Binet 方程 u'' = -u + 1.5 u²，rs = 1）
export const BH_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  varying vec3 vDir;
  uniform vec3 uCamPos;        // 單位：rs
  uniform sampler2D uSky; uniform float uSkyIntensity;
  uniform float uDiskInner, uDiskOuter; uniform float uTime; uniform float uSteps; uniform float uDiskOn;
  uniform vec3 uDiskNormal;    // 吸積盤法線（世界座標）
  ${EQUIRECT_GLSL}
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  // x 方向以 per（整數）為週期的值雜訊：方位角繞一圈 x 剛好增加 per，格點取同餘後首尾相接。
  // 格點先加 0.5 再除，避免行動 GPU 的除法誤差讓 per 的整數倍落到錯的一側。
  float noise2(vec2 x, float per) {
    vec2 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
    float x0 = i.x - per * floor((i.x + 0.5) / per), x1 = i.x + 1.0 - per * floor((i.x + 1.5) / per);
    return mix(mix(hash(vec2(x0, i.y)), hash(vec2(x1, i.y)), f.x), mix(hash(vec2(x0, i.y + 1.0)), hash(vec2(x1, i.y + 1.0)), f.x), f.y);
  }
  const float DISK_T = 12.0;   // flow-map 相位重置週期（秒）
  // 方位角頻率必須讓一圈剛好是整數格（9／25／57 格）。原本用 ang×1.5／4／9（一圈 9.42／25.13／56.55 格）不是週期函數，
  // atan 在 φ = ±π 跳變時兩側取到不同的格點，盤面左側（預設視角的 −X 方向）出現一條徑向硬切線（負責人 2026-12-25 回報）。
  float diskNoise(float phi, float r, float t) {
    float turn = (phi - t * 0.6 * pow(max(r, 1e-3), -1.5) * 8.0) / 6.2831853; // 圈數
    return noise2(vec2(turn * 9.0, r * 1.6), 9.0) * 0.55 + noise2(vec2(turn * 25.0, r * 4.0), 25.0) * 0.3 + noise2(vec2(turn * 57.0, r * 9.0), 57.0) * 0.15;
  }
  // 吸積盤顏色（藝術化：溫度隨半徑下降，內緣偏白藍、外緣偏橘紅）＋ 近似都卜勒射束與重力紅移
  vec4 diskSample(vec3 p, vec3 rayDir) {
    float r = length(p);
    if (r < uDiskInner || r > uDiskOuter) return vec4(0.0);
    float phi = atan(p.z, p.x);
    float t = (r - uDiskInner) / (uDiskOuter - uDiskInner);
    // 盤面紋理：克卜勒角速度 ∝ r^-1.5 的差速旋轉把雜訊沿方位角拉成絲狀。
    // 兩個修正（GPT 第四輪：等距細環、唱片紋）：
    // (1) 差速旋轉若無限累積，相鄰半徑的相位差隨時間線性增大，幾十秒後就把紋理纏成等距細環（徑向週期 ∝ 1/t）；
    //     改用 flow-map 交叉淡入：兩層各自以週期 T 重置相位、三角權重交替，剪切量上限 T/2 × Δω，紋理不會纏繞。
    // (2) 雜訊的徑向頻率（原 r×14、r×36 → 週期 0.03 rs ≈ 1 px）低於取樣極限，本身就是摩爾紋；降到 r×1.6／4／9（最細週期 0.11 rs）。
    float n = mix(diskNoise(phi + 2.1, r, mod(uTime + 0.5 * DISK_T, DISK_T)), diskNoise(phi, r, mod(uTime, DISK_T)), 1.0 - abs(2.0 * mod(uTime, DISK_T) / DISK_T - 1.0));
    float emis = pow(max(1.0 - t, 0.0), 1.3) * (0.6 + 0.55 * n);
    // 配色：內緣白熱、中段淡金、外緣暖橘（藝術化；實際盤溫度決定光譜，此處僅示意）；整體偏白，色彩由 Doppler 與色調映射帶出
    vec3 hot = vec3(1.0, 0.98, 0.95), gold = vec3(1.0, 0.90, 0.72), warm = vec3(0.98, 0.68, 0.40);
    vec3 col = t < 0.45 ? mix(hot, gold, t / 0.45) : mix(gold, warm, (t - 0.45) / 0.55);
    // 都卜勒射束：盤面速度 β = sqrt(rs/(2 r))（圓軌道，rs=1 → β = sqrt(0.5/r)），觀察者方向為 -rayDir
    float beta = sqrt(0.5 / r);
    vec3 vel = normalize(cross(uDiskNormal, p)) * beta;
    float gamma = 1.0 / sqrt(max(1.0 - beta * beta, 1e-4));
    float gDop = 1.0 / (gamma * (1.0 - dot(vel, -rayDir)));
    float gGrav = sqrt(max(1.0 - 1.0 / r, 0.0));
    float g = gDop * gGrav;
    float boost = pow(max(g, 0.0), 2.5);                         // 亮度不對稱（接近側亮）
    col = mix(col, vec3(0.8, 0.88, 1.0), clamp((g - 1.0) * 0.8, 0.0, 0.25));
    col = mix(col, vec3(1.0, 0.45, 0.2), clamp((1.0 - g) * 0.8, 0.0, 0.3));
    float alpha = clamp(emis * 1.5, 0.0, 1.0) * smoothstep(0.0, 0.1, t) * smoothstep(0.0, 0.25, 1.0 - t); // 內緣淡入 0.05→0.1：光子環是內緣的高階像，邊緣越硬環越像鋸齒細線
    // 發光量進高動態範圍（×3.2）：接近側的 Doppler 增亮會超過 1 進 Bloom，色調映射把它滾降成白熱；遠離側暗紅
    return vec4(col * emis * min(boost, 3.0) * 1.3, alpha); // 1.3：接近側白熱但不整片過曝；事件視界的黑由 Bloom 強度（engine 0.4）保護
  }
  const int MAX_ORDER = 2;   // 直接影像與繞過黑洞的第二階影像（上下拱起的盤面與主光環）
  // 追一條光線：回傳盤面累積的光、剩餘穿透率（被捕獲或沒逃出來＝0）與逃逸方向（未正規化）
  vec3 trace(vec3 ro, vec3 rd, out float skyTrans, out vec3 lastDir) {
    // 軌道平面基底
    vec3 er = normalize(ro);
    float r0 = length(ro);
    vec3 ephi = normalize(rd - er * dot(rd, er));
    if (length(rd - er * dot(rd, er)) < 1e-5) ephi = normalize(cross(er, vec3(0.0, 1.0, 0.0)));
    float u = 1.0 / r0;
    // du/dφ 初值：dr/dφ = -u'/u² ；由 rd 分量決定
    float cosA = dot(rd, er);            // 徑向分量
    float sinA = dot(rd, ephi);          // 橫向分量
    // 對於以 φ 為參數的軌道，r dφ/ds = sinA, dr/ds = cosA → dr/dφ = r cosA / sinA → u' = -cosA/(r sinA) * ...
    float du = -cosA / max(sinA, 1e-4) * u;
    vec3 col = vec3(0.0); float trans = 1.0;
    vec3 prevP = ro; int order = 0;
    bool captured = false;
    int STEPS = int(uSteps);
    // 逃逸方向用軌道切線 dp/dφ = r'·(er cosφ + ephi sinφ) + r·(−er sinφ + ephi cosφ)，r' = −u'/u²（每步更新，取最後一個有效值）。
    // 之前用「最後兩點差」且固定 0.05 的 φ 偏移，與實際步長不一致，遠處星點被沿徑向拉成細線（GPT 審查 PR #48 提到的拉絲）。
    lastDir = rd;
    bool escaped = false;
    // cos φ／sin φ 用旋轉遞推（每步 φ += h，h ≤ 0.07 用小角近似，再正規化），不每步呼叫三角函數；逃逸方向只在迴圈外正規化一次
    float cphi = 1.0, sphi = 0.0;
    for (int i = 0; i < 1200; i++) {
      if (i >= STEPS) break;
      // 步長：遠處大步、近處小步；光子球（u≈2/3）附近的軌道不穩定，再縮到 0.6 倍，否則相鄰像素的光線命中／錯過盤面交替出現，
      // 光子環在螢幕上變成點狀斷線（GPT 第四輪）。
      float h = clamp(0.06 / max(u * 1.5, 0.25), 0.01, 0.1) * mix(0.6, 1.0, smoothstep(0.08, 0.3, abs(u - 0.6667)));   // RK4 容許比 RK2 大 1.5 倍的步長（遠處 0.1、光子球附近 0.036 rad），步數少三分之一
      // RK4 積分 u'' = -u + 1.5 u²（右式極便宜，RK4 比 RK2 多的兩次求值幾乎免費，但在不穩定軌道附近誤差小得多）
      float k1u = du,                 k1du = -u + 1.5 * u * u;
      float u2 = u + 0.5 * h * k1u,   d2 = du + 0.5 * h * k1du;
      float k2u = d2,                 k2du = -u2 + 1.5 * u2 * u2;
      float u3 = u + 0.5 * h * k2u,   d3 = du + 0.5 * h * k2du;
      float k3u = d3,                 k3du = -u3 + 1.5 * u3 * u3;
      float u4 = u + h * k3u,         d4 = du + h * k3du;
      float k4u = d4,                 k4du = -u4 + 1.5 * u4 * u4;
      u += h * (k1u + 2.0 * k2u + 2.0 * k3u + k4u) / 6.0; du += h * (k1du + 2.0 * k2du + 2.0 * k3du + k4du) / 6.0;
      { float ch = 1.0 - 0.5 * h * h, sh = h * (1.0 - h * h / 6.0); float c2 = cphi * ch - sphi * sh, s2 = sphi * ch + cphi * sh; float nrm = inversesqrt(c2 * c2 + s2 * s2); cphi = c2 * nrm; sphi = s2 * nrm; }
      bool fell = u > 1.0;                              // 掉入事件視界；先算完這一步有沒有穿過盤面再結束（正對中心的光線一步就到視界，否則會漏掉前方的盤面）
      if (u <= 1e-6) { escaped = true; break; }         // 到達無窮遠：方向取上一步的切線
      float r = 1.0 / u;
      vec3 radial = er * cphi + ephi * sphi, tang = -er * sphi + ephi * cphi;
      lastDir = (-du / (u * u)) * radial + r * tang;    // 軌道切線（未正規化）
      vec3 p = radial * r;
      // 吸積盤：穿越盤面（法線方向符號改變）
      if (uDiskOn > 0.5) {
        float s0 = dot(prevP, uDiskNormal), s1 = dot(p, uDiskNormal);
        // 以正負號比較，不用 s0·s1 < 0：某一步剛好落在盤面上（s1 = 0）時乘積為 0，前後兩步都不算穿越，盤面上會出現看穿的小黑點
        if ((s0 > 0.0) != (s1 > 0.0)) {
          order++;
          float f = s0 / (s0 - s1);
          vec3 hit = mix(prevP, p, f);
          vec4 ds = diskSample(hit, normalize(p - prevP));
          if (order <= MAX_ORDER) col += ds.rgb * ds.a * trans;   // 更高階的影像只遮光、不發光
          trans *= (1.0 - ds.a);
          if (trans < 0.02) break;
        }
      }
      if (fell) { captured = true; break; }
      prevP = p;
      if ((r > 80.0 || u < 0.0) && du < 0.0) { escaped = true; break; }   // 已遠離（或 u 穿越 0 = 到達無窮遠）且正在往外走
    }
    // 步數用完仍未逃逸也未被捕獲 = 卡在光子球附近繞圈的光線；之前直接拿當下切線取樣星空，
    // 在陰影邊緣形成一圈隨機星點（「細亮白、點狀斷線」）。這些光線實際上近乎一半落入視界，改視為被捕獲（只保留已累積的盤面光）。
    skyTrans = (!captured && escaped && trans > 0.02) ? trans : 0.0;
    return col;
  }
  // 光子環（撞擊參數 b ≈ b_c = 3√3/2 rs 的光線會繞黑洞半圈以上）在螢幕上的寬度每多繞半圈就縮成約 1/23，很快小於 1 px。
  // 每像素只追一條光線時，相鄰像素輪流命中與錯過，陰影內緣出現斷續的白色虛線（負責人 2026-12-31 回報「分割線仍在」；12-25 的 iPhone 截圖也有）。
  // 兩個處理：(1) 第三階以上的影像（寬度遠小於 1 px，只會變成雜點或一條多餘的細弧）不發光；
  // (2) 在這一圈沿 b 的螢幕梯度方向追 RING_N 條子光線取平均，讓主光環的邊緣連續。其餘像素仍是一條光線。
  const float B_CRIT = 2.5980762; const int RING_N = 8;
  void main() {
    vec3 ro = uCamPos; float r0 = length(ro);
    vec3 dir = vDir, ddx = dFdx(vDir), ddy = dFdy(vDir);           // 導數在分支外計算
    vec3 c0 = cross(ro / max(r0, 1e-6), normalize(dir));
    float b = r0 * length(c0) / sqrt(max(1.0 - 1.0 / max(r0, 1e-6), 1e-3));
    vec2 gb = vec2(dFdx(b), dFdy(b)); float px = max(length(gb), 1e-9); // 一個像素對應多少 b
    vec2 gdir = gb / px;
    bool ring = uDiskOn > 0.5 && r0 > 1.5 && b > B_CRIT - 1.5 * px && b < B_CRIT + max(0.10, 2.5 * px);
    int n = ring ? RING_N : 1;
    vec3 col = vec3(0.0), lastDir = dir; float skyT = 0.0;
    for (int k = 0; k < RING_N; k++) {
      if (k >= n) break;
      float o = ring ? (float(k) + 0.5) / float(RING_N) - 0.5 : 0.0; float st; vec3 ld;
      col += trace(ro, normalize(dir + (ddx * gdir.x + ddy * gdir.y) * o), st, ld); skyT += st;
      if (k <= n / 2) lastDir = ld;                                  // 星空方向取最靠近像素中心的那條
    }
    col /= float(n); skyT /= float(n);
    vec2 suv = skyUv(safeNormalize(lastDir));                       // 逃逸方向：軌道切線（見上）
    vec2 gx = wrapGrad(dFdx(suv)), gy = wrapGrad(dFdy(suv));        // 導數在分支外計算，並修正經度 ±180° 接縫
    if (skyT > 0.0) col += textureGrad(uSky, suv, gx, gy).rgb * uSkyIntensity * skyT;
    gl_FragColor = vec4(safeColor(col), 1.0);
  }
`;

// 電影式後處理（在色調映射之後、顯示空間）：徑向色差、輕微調色、暗角、動態底片顆粒
export const CINE_VERT = /* glsl */`
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;
export const CINE_FRAG = /* glsl */`
  precision highp float;
  ${SAFE_GLSL}
  varying vec2 vUv;
  uniform sampler2D tDiffuse;
  uniform float uTime, uGrain, uVignette, uAberration, uGrade;
  uniform vec2 uRes;
  float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  void main() {
    vec2 uv = vUv; vec2 c = uv - 0.5; float r2 = dot(c, c);
    vec2 off = c * r2 * uAberration;
    vec3 col;
    col.r = texture2D(tDiffuse, uv + off).r;
    col.g = texture2D(tDiffuse, uv).g;
    col.b = texture2D(tDiffuse, uv - off).b;
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    // 調色：略去飽和、柔和 S 曲線、暗部偏冷亮部偏暖
    col = mix(col, vec3(l), 0.10 * uGrade);
    col = mix(col, col * col * (3.0 - 2.0 * col), 0.30 * uGrade);
    vec3 tint = mix(vec3(0.94, 0.97, 1.06), vec3(1.04, 1.0, 0.95), smoothstep(0.0, 0.75, l));
    col *= mix(vec3(1.0), tint, uGrade);
    // 暗角
    col *= 1.0 - uVignette * smoothstep(0.12, 0.55, r2);
    // 顆粒（暗部較明顯）
    vec2 gp = mod(floor(gl_FragCoord.xy) + floor(fract(uTime * 7.31) * 977.0) * vec2(13.0, 7.0), 2048.0);
    float g = hash(gp) - 0.5;
    col += g * uGrain * (1.0 - l * 0.75);
    gl_FragColor = vec4(clamp(safeColor(col), 0.0, 1.0), 1.0);
  }
`;
