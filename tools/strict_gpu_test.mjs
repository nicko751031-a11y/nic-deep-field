#!/usr/bin/env node
// 嚴格 GPU 注入（AUDIT A2：iPhone 地球黑色三角形／扇形）。
// Apple GPU 對 GLSL 未定義運算（pow 負底數、sqrt／log 負值、asin／acos 超界、atan(0,0)、normalize(0)、smoothstep 邊界相等…）回傳 NaN，
// 桌面 GPU／SwiftShader 多半算出普通數值，所以桌面一直重現不了。這裡攔截 shaderSource，把這些內建函式換成「未定義 → NaN」的版本
//（涵蓋所有著色器，含 three.js 的 Bloom／色調映射），並把 safeColor 對 NaN 的歸零改成極亮洋紅，讓原本會變成黑塊的像素現形。
//  1 自我檢查：把 2026-10-27 的 sqr() 修正還原成 pow(x, 2.0)，必須看得到大片 NaN（證明注入有效，並在桌面重現黑色扇形的機制）
//  2 現行著色器：太陽系天體的遠近、日夜、晨昏線、兩極、地球 L0／L1／L2 分塊、環、黑洞、恆星、系外行星、星系 —— NaN 像素必須為 0
//  3 最終畫面（含 Bloom、色調映射、電影後製）在嚴格模式與一般模式必須一致
// 用法：node tools/strict_gpu_test.mjs [baseURL] [截圖目錄]。這是行為模擬，不等於 iPhone 真機驗收。
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process'; import path from 'node:path'; import fs from 'node:fs';
const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/'; const out = process.argv[3]; if (out) fs.mkdirSync(out, { recursive: true });
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const browser = await pw.chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const STRICT = (() => {
  const T = ['float', 'vec2', 'vec3', 'vec4']; const sw = ['x', 'y', 'z', 'w']; const f1 = (n, bad) => T.map((t, k) => k === 0 ? `float s_${n}(float x) { return (${bad}) ? sNaN() : ${n}(x); }` : `${t} s_${n}(${t} v) { return ${t}(${sw.slice(0, k + 1).map((c) => `s_${n}(v.${c})`).join(', ')}); }`).join('\n');
  return `\nfloat sNaN() { return uintBitsToFloat(0x7fc00000u); }\n${f1('sqrt', 'x < 0.0')}\n${f1('inversesqrt', 'x <= 0.0')}\n${f1('log', 'x <= 0.0')}\n${f1('log2', 'x <= 0.0')}\n${f1('asin', 'abs(x) > 1.0')}\n${f1('acos', 'abs(x) > 1.0')}\n`
    + T.map((t, k) => k === 0 ? 'float s_pow(float x, float y) { return (x < 0.0 || (x == 0.0 && y <= 0.0)) ? sNaN() : pow(x, y); }' : `${t} s_pow(${t} a, ${t} b) { return ${t}(${sw.slice(0, k + 1).map((c) => `s_pow(a.${c}, b.${c})`).join(', ')}); }`).join('\n')
    + '\nfloat s_atan(float y, float x) { return (x == 0.0 && y == 0.0) ? sNaN() : atan(y, x); }\nfloat s_atan(float x) { return atan(x); }\n'
    + ['vec2', 'vec3', 'vec4'].map((t) => `${t} s_normalize(${t} v) { return dot(v, v) == 0.0 ? ${t}(sNaN()) : normalize(v); }`).join('\n')
    + '\nfloat s_smoothstep(float a, float b, float x) { return a >= b ? sNaN() : smoothstep(a, b, x); }\n' + ['vec2', 'vec3', 'vec4'].map((t) => `${t} s_smoothstep(float a, float b, ${t} x) { return a >= b ? ${t}(sNaN()) : smoothstep(a, b, x); }\n${t} s_smoothstep(${t} a, ${t} b, ${t} x) { return smoothstep(a, b, x); }`).join('\n')
    + '\n' + ['pow', 'sqrt', 'inversesqrt', 'log', 'log2', 'asin', 'acos', 'atan', 'normalize', 'smoothstep'].map((n) => `#define ${n} s_${n}`).join('\n') + '\n';
})();
const open = async ({ strict = false, revert = false, paint = false } = {}) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 640 } }); page.errs = [];
  await page.route((u) => !u.href.startsWith(base) && /^https?:/.test(u.protocol), (r) => r.abort());
  page.on('pageerror', (e) => page.errs.push('pageerror ' + e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/TUNNEL|Failed to load resource|favicon|ERR_FAILED/.test(m.text())) page.errs.push(m.text().slice(0, 400)); });
  await page.addInitScript(({ strict, revert, paint, STRICT }) => {
    const real = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (cb) => real((t) => { if (window.__gate) window.__held = cb; else cb(t); });
    window.__patched = { shaders: 0, safe: 0, reverted: 0 };
    const P = WebGL2RenderingContext.prototype, ss = P.shaderSource;
    P.shaderSource = function (sh, src) {
      if (strict && src.includes('#version 300 es')) {
        const m = /precision highp int;[^\n]*\n/.exec(src); const at = m ? m.index + m[0].length : src.indexOf('\n') + 1;
        src = src.slice(0, at) + (m ? '' : 'precision highp float;\nprecision highp int;\n') + STRICT + src.slice(at); window.__patched.shaders++;
        if (revert) src = src.replace(/exp\(-sqr\(([^()]*)\)\)/g, (_, a) => { window.__patched.reverted++; return `exp(-pow(${a}, 2.0))`; });
        if (paint) src = src.replace(/\?\s*vec3\(0\.0\)\s*:\s*max\(c, vec3\(0\.0\)\)/, () => { window.__patched.safe++; return '? vec3(30000.0, 0.0, 30000.0) : max(c, vec3(0.0))'; });
      }
      return ss.call(this, sh, src);
    };
  }, { strict, revert, paint, STRICT });
  await page.goto(`${base}?quality=high`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done') && !!window.__ndf?.controls, null, { timeout: 180000 });
  await page.evaluate(async () => {
    const THREE = await import('three'); const n = window.__ndf, e = n.engine; window.__gate = true; await new Promise((r) => setTimeout(r, 200));
    n.controls.stop(); e.breath = false; e.setCine(true); e.cine.material.uniforms.uGrain.value = 0; e.timeRate = 0;
    const W = 640, H = 640; const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType }); const buf = new Float32Array(W * H * 4);
    window.__bad = () => { const p = e.renderer.getRenderTarget(); e.renderer.setRenderTarget(rt); e.renderer.render(e.scene, e.camera); e.renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf); e.renderer.setRenderTarget(p); let b = 0; for (let i = 0; i < buf.length; i += 4) if (!Number.isFinite(buf[i] + buf[i + 1] + buf[i + 2]) || (buf[i] > 20000 && buf[i + 2] > 20000)) b++; return b; };
    window.__time = (iso) => { e.simTime = Date.parse(iso); e._wallPrev = Date.now(); e.update(0); };
    window.__settle = () => { e.elapsed = 20; for (let i = 0; i < 80; i++) e.update(0); };
    // 站在天體上空：phase＝與太陽方向的夾角（度）、lat＝緯度、alt＝高度（半徑倍數）；鏡頭看向天體中心，tilt 往地平線抬
    window.__at = async (key, phase, lat, alt, tilt = 0) => {
      const ent = n.catalog.entries.find((x) => x.kind === 'body' && x.id === key); await n.goTo(ent, { instant: true }); n.controls.stop(); e.anchorKey = null;
      const b = e.bodies.get(key), up = b.axes ? b.axes.yb.clone() : new THREE.Vector3(0, 1, 0); const sun = new THREE.Vector3(-b.pos[0], -b.pos[1], -b.pos[2]); if (key === 'sun') sun.set(1, 0, 0); sun.normalize();
      const eq = sun.clone().addScaledVector(up, -sun.dot(up)).normalize().applyAxisAngle(up, phase * Math.PI / 180); const dir = eq.multiplyScalar(Math.cos(lat * Math.PI / 180)).addScaledVector(up, Math.sin(lat * Math.PI / 180)).normalize();
      const r = b.def.radius * (1 + alt); e.camPos = [b.pos[0] + dir.x * r, b.pos[1] + dir.y * r, b.pos[2] + dir.z * r];
      const ref = Math.abs(dir.dot(up)) > 0.95 ? new THREE.Vector3(1, 0, 0) : up; const side = new THREE.Vector3().crossVectors(ref, dir).normalize(); const look = dir.clone().negate().applyAxisAngle(side, tilt * Math.PI / 180); n.controls.lookAt(look, ref); window.__settle();
    };
    window.__png = () => { e.render(); return e.canvas.toDataURL('image/png'); };
  });
  return page;
};
const save = (name, url) => { if (out) fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(url.split(',')[1], 'base64')); };
const T0 = '2026-10-27T04:59:00Z'; // 負責人 12:59（台灣時間）真機報告的時刻

// 1 自我檢查
{
  const p = await open({ strict: true, revert: true, paint: true });
  const r = await p.evaluate(async (t) => { window.__time(t); await window.__at('earth', 100, 15, 2.2); return { bad: window.__bad(), ...window.__patched }; }, T0);
  ok(r.reverted >= 3 && r.bad > 5000, `自我檢查：還原 10-27 的 sqr() 修正後，嚴格模式出現 ${r.bad} 個 NaN 像素（改寫 ${r.reverted} 處）——桌面可重現夜側純黑的機制`);
  await p.close();
  if (out) { const q = await open({ strict: true, revert: true }); save('A2_reverted_strict', await q.evaluate(async (t) => { window.__time(t); await window.__at('earth', 100, 15, 2.2); return window.__png(); }, T0)); await q.close(); }
}
// 2 現行著色器
const S = await open({ strict: true, paint: true }); const inj = await S.evaluate(() => window.__patched); ok(inj.shaders > 10 && inj.safe > 5, `注入 ${inj.shaders} 個著色器、safeColor 標記 ${inj.safe} 處`);
await S.evaluate((t) => window.__time(t), T0);
const cases = [];
for (const key of ['earth', 'moon', 'mars', 'venus', 'mercury', 'jupiter', 'saturn', 'uranus', 'neptune', 'pluto', 'sun']) for (const [ph, lat, alt, tilt] of [[0, 0, 2.5, 0], [90, 10, 2.5, 0], [170, -10, 2.5, 0], [180, 0, 1.2, 0], [95, 0, 0.12, 55], [20, 89.99, 0.4, 0], [120, -89.99, 0.4, 0]]) cases.push([key, ph, lat, alt, tilt]);
const per = {}; let worst = null;
for (const c of cases) { const b = await S.evaluate(async (c) => { await window.__at(...c); return window.__bad(); }, c); (per[c[0]] ||= []).push(b); if (b && (!worst || b > worst.b)) worst = { c, b }; }
for (const [k, a] of Object.entries(per)) ok(a.every((x) => x === 0), `${k}：7 個視角（日面／晨昏／夜側／貼近地平線／兩極）NaN 像素 [${a.join(', ')}]`);
if (worst) console.log('     最嚴重', JSON.stringify(worst));
// 地球分塊 L1／L2：等塊載入
for (const [name, alt, lv] of [['L1', 0.7, 1], ['L2', 0.09, 2]]) for (const ph of [30, 95, 160]) {
  const r = await S.evaluate(async ({ alt, ph, lv }) => { const e = window.__ndf.engine; await window.__at('earth', ph, 20, alt, 20); for (let i = 0; i < 400; i++) { e.update(0); const s = e.earthLod.status(); if (s.level === lv && s.loaded > 0 && s.loading === 0 && i > 20) break; await new Promise((r) => setTimeout(r, 25)); } const s = e.earthLod.status(); return { bad: window.__bad(), level: s.level, loaded: s.loaded, up: s.badUploads }; }, { alt, ph, lv });
  ok(r.bad === 0 && r.level === lv && r.loaded > 0 && r.up === 0, `地球分塊 ${name}（與太陽夾角 ${ph}°）：NaN 像素 ${r.bad}、L${r.level}、已載入 ${r.loaded} 塊、上傳無效 ${r.up}`);
}
for (const [kind, id, zh] of [['bh', 'sgra', '人馬座 A*'], ['dso', 'dso:NGC0224', 'M31'], ['dso', 'dso:NGC1976', 'M42'], ['exo', 'exo:TRAPPIST-1 e', 'TRAPPIST-1 e'], ['star', null, '比鄰星']]) {
  const b = await S.evaluate(async ({ kind, id }) => { const n = window.__ndf; const ent = id ? n.catalog.entries.find((x) => x.kind === kind && x.id === id) : n.catalog.entries.find((x) => x.kind === 'star' && x.data.n === 'Proxima Centauri'); await n.goTo(ent, { instant: true }); n.controls.stop(); window.__settle(); return window.__bad(); }, { kind, id });
  ok(b === 0, `${zh}：NaN 像素 ${b}`);
}
ok(S.errs.length === 0, `嚴格模式 shader／page 錯誤 ${S.errs.length}${S.errs.length ? '：' + S.errs.slice(0, 3).join(' | ') : ''}`); await S.close();
// 3 最終畫面一致
const A = await open({ strict: false }), B = await open({ strict: true });
for (const [name, c] of [['地球晨昏線', ['earth', 100, 15, 2.2, 0]], ['地球夜側貼近地平線', ['earth', 150, 10, 0.15, 55]], ['土星與環', ['saturn', 60, 20, 4, 0]], ['火星', ['mars', 80, 0, 2, 0]], ['太陽', ['sun', 0, 0, 3, 0]]]) {
  const [a, b] = await Promise.all([A, B].map((p) => p.evaluate(async ({ c, t }) => { window.__time(t); await window.__at(...c); return window.__png(); }, { c, t: T0 })));
  const d = await A.evaluate(async ([a, b]) => { const g = async (u) => { const im = new Image(); im.src = u; await im.decode(); const cv = document.createElement('canvas'); cv.width = im.width; cv.height = im.height; const x = cv.getContext('2d'); x.drawImage(im, 0, 0); return x.getImageData(0, 0, im.width, im.height).data; }; const p = await g(a), q = await g(b); let n = 0, s = 0; for (let i = 0; i < p.length; i += 4) { const m = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2])); if (m > 6) n++; s += p[i] + p[i + 1] + p[i + 2]; } return { n, mean: s / (p.length / 4) / 3 }; }, [a, b]);
  ok(d.n === 0 && d.mean > 1, `最終畫面 嚴格＝一般（${name}）：差異 > 6/255 的像素 ${d.n}、平均亮度 ${d.mean.toFixed(1)}`); if (name === '地球晨昏線') save('A2_current_strict', b);
}
await browser.close();
console.log(fails ? `\n${fails} 項失敗` : '\n全部通過（行為模擬，iPhone 真機仍未驗收）'); process.exit(fails ? 1 : 0);
