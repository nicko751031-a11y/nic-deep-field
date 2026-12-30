#!/usr/bin/env node
// 接縫回歸（負責人 2026-12-25 回報：人馬座 A* 左側分割線；Issue #8 留言 8050059978）
//  A. 吸積盤：從盤面正上方看（透鏡效應軸對稱，螢幕角度＝方位角 φ），量 φ = ±π 兩側的亮度跳變，與其他方位角的同距離亮度差比較。
//     一次涵蓋整圈 360°，與相機繞行角度無關；多個時間點（flow-map 相位）都要過。
//  B. 天空：沿 RA 12h 子午線（經度 ±180°，貼圖 u = 0／1）量 1 px 內的中位亮度與兩側 4–8 px 的比值；太陽系星空與黑洞著色器各測。
//  C. 繞行 360°（12 個角度）＋低／中／高步數：非有限值像素 0、shader 錯誤 0。
//  D. 光子環與盤面雜點（負責人 2026-12-31 回報「仍有分割線」）：陰影內緣的斷續白虛線、盤面上看穿的小黑點。
//     關掉星空、4 倍 MSAA（與正式渲染相同），把畫面二值化後數 ≤ 12 px 且與周圍亮度差 > 0.03 的孤立亮塊與暗塊，兩者都必須是 0。
// 全部在浮點暫存上量（不經 Bloom、色調映射、顆粒）。Chromium SwiftShader，不代表真機。
// 用法：node tools/seam_test.mjs [baseURL] [截圖輸出目錄]
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process'; import path from 'node:path'; import fs from 'node:fs';
const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/'; const out = process.argv[3];
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const browser = await pw.chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
const errs = []; page.on('pageerror', (e) => errs.push('pageerror ' + e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/TUNNEL|Failed to load resource|favicon/.test(m.text())) errs.push(m.text().slice(0, 200)); });
// 主迴圈可凍結：只渲染要量的幀
await page.addInitScript(() => { const real = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (cb) => real((t) => { if (window.__gate) window.__held = cb; else cb(t); }); });
await page.goto(`${base}?quality=medium`, { waitUntil: 'load' });
await page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done') && !!window.__ndf?.controls, null, { timeout: 180000 });
await page.evaluate(async () => {
  const THREE = await import('three'); const n = window.__ndf, e = n.engine; window.__gate = true;
  await new Promise((r) => setTimeout(r, 300)); e.breath = false; n.controls.stop();
  const W = 800, H = 800; const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType }); const buf = new Float32Array(W * H * 4);
  window.__read = () => { const p = e.renderer.getRenderTarget(); e.renderer.setRenderTarget(rt); e.renderer.render(e.scene, e.camera); e.renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf); e.renderer.setRenderTarget(p); let bad = 0; for (let i = 0; i < buf.length; i++) if (!Number.isFinite(buf[i])) bad++; return bad; };
  const lum = (i) => 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2];
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
  window.__look = (pos, dir, up) => { e.camPos = pos.slice(); n.controls.lookAt(new THREE.Vector3(...dir), new THREE.Vector3(...up)); };
  // A：盤面正上方。回傳 φ=±π 的跳變與其他角度跳變的統計
  window.__disk = (time) => {
    const rs = e.rsKm; window.__look([0, 40 * rs, 0], [0, -1, 0], [0, 0, -1]); e.elapsed = time; e.update(0); e.bhMat.uniforms.uSkyIntensity.value = 0;
    const bad = window.__read(); const at = (rad, ph) => { const x = W / 2 + rad * Math.cos(ph) - 0.5, y = H / 2 - rad * Math.sin(ph) - 0.5; const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0; const g = (a, b) => lum((b * W + a) * 4); return (g(x0, y0) * (1 - fx) + g(x0 + 1, y0) * fx) * (1 - fy) + (g(x0, y0 + 1) * (1 - fx) + g(x0 + 1, y0 + 1) * fx) * fy; };
    const jumps = []; const N = 360;
    for (let k = 0; k < N; k++) { const ph = Math.PI + k * 2 * Math.PI / N; let s = 0, m = 0; for (let rad = 110; rad <= 250; rad += 2) { const d = 2 / rad; const a = at(rad, ph - d), b = at(rad, ph + d); s += Math.abs(a - b); m += (a + b) / 2; } jumps.push(m > 0 ? s / m : 0); }
    const others = jumps.slice(3, N - 2).sort((a, b) => a - b); return { bad, seam: jumps[0], p50: others[others.length >> 1], max: others[others.length - 1] };
  };
  // B：目前畫面中 RA 12h 子午線上的像素 vs 兩側
  window.__skySeam = () => {
    const bad = window.__read(); const inv = e.camera.projectionMatrixInverse, mw = e.camera.matrixWorld, OBL = 0.40909; const v = new THREE.Vector3(); const on = [], near = [];
    const ra = (x, y) => { v.set((x + 0.5) / W * 2 - 1, (y + 0.5) / H * 2 - 1, 0.5).applyMatrix4(inv).transformDirection(mw); return Math.atan2(Math.cos(OBL) * -v.z - Math.sin(OBL) * v.y, v.x); };
    for (let y = 100; y < H - 100; y++) for (let x = 20; x < W - 20; x++) if (Math.abs(ra(x, y) - ra(x + 1, y)) > Math.PI) { on.push(Math.max(lum((y * W + x) * 4), lum((y * W + x + 1) * 4))); for (const d of [-8, -7, -6, -5, 5, 6, 7, 8]) near.push(Math.max(lum((y * W + x + d) * 4), lum((y * W + x + d + 1) * 4))); }
    return { bad, rows: on.length, on: med(on), near: med(near) };
  };
});
const goBH = () => page.evaluate(async () => { const n = window.__ndf; await n.goTo(n.catalog.entries.find((x) => x.kind === 'bh' && x.id === 'sgra'), { instant: true }); n.controls.stop(); });

await goBH();
for (const [q, steps] of [['低', 380], ['高', 900]]) for (const t of [0, 3, 7.5, 20, 300]) {
  const r = await page.evaluate(({ t, steps }) => { window.__ndf.engine.bhMat.uniforms.uSteps.value = steps; return window.__disk(t); }, { t, steps });
  ok(r.bad === 0 && r.seam <= r.max * 1.05 && r.seam > 0, `吸積盤 φ=±π（步數${q}、t=${t}s）：跳變 ${(r.seam * 100).toFixed(2)}%，其他方位角中位 ${(r.p50 * 100).toFixed(2)}%／最大 ${(r.max * 100).toFixed(2)}%`);
}
// 黑洞著色器的天空：遠離黑洞（2000 rs）背向黑洞看 RA 12h
for (const [name, dir] of [['赤緯 0°', [-1, 0, 0]], ['北半球', [-1, 0.6, 0.2]], ['南半球', [-1, -0.6, -0.2]]]) {
  const r = await page.evaluate((d) => { const e = window.__ndf.engine; window.__look([-2000 * e.rsKm, 0, 0], d, [0, 1, 0]); e.starExposure = 1; e.update(0); e.bhMat.uniforms.uDiskOn.value = 0; const r = window.__skySeam(); e.bhMat.uniforms.uDiskOn.value = 1; return r; }, dir);
  ok(r.bad === 0 && r.rows > 200 && r.on <= r.near * 1.5 + 2e-5, `黑洞星空 RA 12h 子午線（${name}，${r.rows} 列）：線上 ${r.on.toExponential(2)}、兩側 ${r.near.toExponential(2)}`);
}
// D：光子環與盤面雜點
await page.evaluate(async () => {
  const THREE = await import('three'); const e = window.__ndf.engine, W = 800, H = 800; const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, samples: 4 }); const buf = new Float32Array(W * H * 4);
  const mid = (a) => a.sort((x, y) => x - y)[a.length >> 1];
  window.__specks = (el, az, steps) => {
    const rs = e.rsKm, d = 22, p = [d * Math.cos(el) * Math.sin(az) * rs, d * Math.sin(el) * rs, d * Math.cos(el) * Math.cos(az) * rs]; window.__look(p, p.map((v) => -v), [0, 1, 0]); e.elapsed = 20; e.update(0); e.bhMat.uniforms.uSteps.value = steps; e.bhMat.uniforms.uSkyIntensity.value = 0;
    const prev = e.renderer.getRenderTarget(); e.renderer.setRenderTarget(rt); e.renderer.render(e.scene, e.camera); e.renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf); e.renderer.setRenderTarget(prev);
    const L = new Float32Array(W * H); for (let i = 0; i < W * H; i++) L[i] = 0.2126 * buf[i * 4] + 0.7152 * buf[i * 4 + 1] + 0.0722 * buf[i * 4 + 2];
    const count = (on) => { const seen = new Uint8Array(W * H); let n = 0; for (let i = 0; i < W * H; i++) { if (seen[i] || !on(L[i])) continue; const st = [i]; seen[i] = 1; let size = 0; while (st.length) { const j = st.pop(); size++; const x = j % W, y = (j / W) | 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) { size += 99; continue; } const k = Y * W + X; if (!seen[k] && on(L[k])) { seen[k] = 1; st.push(k); } } } if (size <= 12) { const x = i % W, y = (i / W) | 0; const m = mid([[5, 0], [-5, 0], [0, 5], [0, -5], [4, 4], [-4, 4], [4, -4], [-4, -4]].map(([a, b]) => L[Math.min(H - 1, Math.max(0, y + b)) * W + Math.min(W - 1, Math.max(0, x + a))])); if (Math.abs(L[i] - m) > 0.03) n++; } } return n; };
    return { bright: count((v) => v > 0.05), dark: count((v) => v < 0.02) };
  };
});
for (const [el, az] of [[0.2, 0], [0.02, 0], [0.7, 0], [0.7, 0.3], [0.7, 1.2], [0.8, 0], [-0.3, 2.5]]) for (const steps of [380]) { const r = await page.evaluate(([a, b, c]) => window.__specks(a, b, c), [el, az, steps]); ok(r.bright === 0 && r.dark === 0, `光子環／盤面雜點（仰角 ${el}、方位 ${az}、步數 ${steps}）：孤立亮塊 ${r.bright}、暗塊 ${r.dark}`); }
// 繞行 360°
let badTotal = 0; const shots = [];
for (let k = 0; k < 12; k++) {
  const r = await page.evaluate(({ k, shot }) => { const e = window.__ndf.engine, rs = e.rsKm, a = k * Math.PI / 6, d = 22; const p = [d * Math.sin(a) * rs, 4.4 * rs, d * Math.cos(a) * rs]; window.__look(p, p.map((v) => -v), [0, 1, 0]); e.elapsed = 20; e.bhMat.uniforms.uSteps.value = 600; e.update(0); const bad = window.__read(); let url = null; if (shot) { e.render(); url = e.canvas.toDataURL('image/jpeg', 0.9); } return { bad, url }; }, { k, shot: !!out });
  badTotal += r.bad; if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, `orbit_${String(k * 30).padStart(3, '0')}.jpg`), Buffer.from(r.url.split(',')[1], 'base64')); }
}
ok(badTotal === 0, `繞行 360°（每 30°）：非有限值像素 ${badTotal}`);
// 太陽系星空（SKY_FRAG：Tycho 全天圖＋銀河層）
await page.evaluate(async () => { const n = window.__ndf, e = n.engine; await n.goTo(n.catalog.entries.find((x) => x.kind === 'body' && x.id === 'neptune'), { instant: true }); n.controls.stop(); e.anchorKey = null; e.stars.visible = false; e.bodyPoints.visible = false; });
for (const [name, dir] of [['赤緯 0°', [-1, 0, 0]], ['北半球', [-1, 0.6, 0.2]], ['南半球', [-1, -0.6, -0.2]]]) {
  const r = await page.evaluate((d) => { const e = window.__ndf.engine; window.__look([2e10, 9e9, 1e10], d, [0, 1, 0]); e.starExposure = 1; e.update(0); return window.__skySeam(); }, dir);
  ok(r.bad === 0 && r.rows > 200 && r.on <= r.near * 1.5 + 2e-5, `太陽系星空 RA 12h 子午線（${name}，${r.rows} 列）：線上 ${r.on.toExponential(2)}、兩側 ${r.near.toExponential(2)}`);
}
const se = await page.evaluate(() => window.__ndf.engine.shaderErrors.length);
ok(se === 0 && errs.length === 0, `shader 錯誤 ${se}、console／page 錯誤 ${errs.length}${errs.length ? '：' + errs.join(' | ') : ''}`);
await browser.close();
console.log(fails ? `\n${fails} 項失敗` : '\n全部通過'); process.exit(fails ? 1 : 0);
