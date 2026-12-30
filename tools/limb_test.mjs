#!/usr/bin/env node
// 地球邊緣與低空大氣回歸：
//  1 地表網格與大氣殼之間不得有黑線（原因：大氣著色器用正球、地表是扁率 1/298 的橢球加多邊形弦高）。逐欄掃過地平線，量「凹谷」深度
//  2 鏡頭穿過大氣殼外緣（160 km）時天空亮度連續（原本低於 160 km 大氣整片消失）
// 高／中／低畫質、赤道／中緯／近極各測；在浮點暫存上量。用法：node tools/limb_test.mjs [baseURL]
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process'; import path from 'node:path';
const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/'; let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const browser = await pw.chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
for (const q of ['high', 'medium', 'low']) {
  const page = await browser.newPage({ viewport: { width: 700, height: 700 } }); const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route((u) => !u.href.startsWith(base) && /^https?:/.test(u.protocol), (r) => r.abort());
  await page.addInitScript(() => { const real = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (cb) => real((t) => { if (window.__gate) window.__held = cb; else cb(t); }); });
  await page.goto(`${base}?quality=${q}`, { waitUntil: 'load' }); await page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done') && !!window.__ndf?.controls, null, { timeout: 180000 });
  await page.evaluate(async () => {
    const THREE = await import('three'); const n = window.__ndf, e = n.engine; window.__gate = true; await new Promise((r) => setTimeout(r, 300)); n.controls.stop(); e.breath = false; e.timeRate = 0; e.simTime = Date.parse('2026-06-21T06:00:00Z');
    const W = 700, H = 700, rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType }), buf = new Float32Array(W * H * 4);
    const read = () => { const p = e.renderer.getRenderTarget(); e.renderer.setRenderTarget(rt); e.renderer.render(e.scene, e.camera); e.renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf); e.renderer.setRenderTarget(p); };
    const L = (x, y) => { const i = ((H - 1 - y) * W + x) * 4; return 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]; };
    window.__place = (lat, alt, tilt) => { e.update(0); const b = e.bodies.get('earth'), up = b.axes.yb.clone(); const sun = new THREE.Vector3(-b.pos[0], -b.pos[1], -b.pos[2]).normalize(); const eq = sun.clone().addScaledVector(up, -sun.dot(up)).normalize(); const a = lat * Math.PI / 180, t = tilt * Math.PI / 180; const dir = eq.clone().multiplyScalar(Math.cos(a)).addScaledVector(up, Math.sin(a)); const r = b.def.radius + alt; e.anchorKey = null; e.camPos = [b.pos[0] + dir.x * r, b.pos[1] + dir.y * r, b.pos[2] + dir.z * r]; const north = up.clone().addScaledVector(dir, -up.dot(dir)).normalize(); n.controls.lookAt(dir.clone().negate().multiplyScalar(Math.cos(t)).addScaledVector(north, Math.sin(t)), dir); for (let i = 0; i < 40; i++) e.update(0); for (const m of [b.mesh.material, ...[...e.earthLod.patches.values()].flat().map((p) => p.material)]) m.uniforms.uCloudOpacity.value = 0; };
    // 由天空往地面掃：進入大氣（亮度 > 0.3）後 95 px 內，找「比上下 2–4 px 都暗」的窄凹谷；比值 < 1 代表有一條暗線
    window.__dip = () => { read(); const r = []; for (let x = 60; x < W - 60; x += 8) { let y0 = 5; while (y0 < H - 110 && L(x, y0) < 0.3) y0++; if (y0 >= H - 110) continue; let lo = 9; for (let y = y0 + 4; y < y0 + 95; y++) { const up = Math.max(L(x, y - 2), L(x, y - 3), L(x, y - 4)), dn = Math.max(L(x, y + 2), L(x, y + 3), L(x, y + 4)); lo = Math.min(lo, L(x, y) / Math.min(up, dn)); } r.push(lo); } r.sort((a, b) => a - b); return { min: r[0], p50: r[r.length >> 1], n: r.length }; };
    window.__sky = () => { read(); let s = 0, c = 0; for (let y = 0; y < 330; y += 3) for (let x = 0; x < W; x += 5) { s += L(x, y); c++; } return s / c; };
  });
  for (const [zh, lat, alt, tilt] of [['赤道 900 km', 0, 900, 62], ['北緯 45° 900 km', 45, 900, 62], ['近極 70° 900 km', 70, 900, 62], ['北緯 60° 300 km', 60, 300, 73]]) { const r = await page.evaluate((a) => { window.__place(...a); return window.__dip(); }, [lat, alt, tilt]); ok(r.n > 40 && r.p50 > 0.9, `${q}｜${zh}：地平線暗線深度比（1＝沒有暗線）中位 ${r.p50?.toFixed(2)}、最低 ${r.min?.toFixed(2)}（${r.n} 欄）`); }
  const sky = []; for (const alt of [175, 163, 161, 159, 157, 130, 101]) sky.push(await page.evaluate((alt) => { window.__place(10, alt, 80); return window.__sky(); }, alt));
  // 高度每降 2 km 天空本來就會變亮約一成；看的是穿過殼緣那一步與前一步的增幅是否一致
  const g = (i) => sky[i] / sky[i - 1]; const jump = Math.max(Math.abs(g(3) / g(2) - 1), Math.abs(g(4) / g(3) - 1)); ok(jump < 0.08 && sky[6] > sky[0], `${q}｜高度 175→101 km 天空亮度 ${sky.map((v) => v.toFixed(3)).join(' ')}：穿過 160 km 的不連續 ${(jump * 100).toFixed(1)}%`);
  const se = await page.evaluate(() => window.__ndf.engine.shaderErrors.length); ok(se === 0 && !errs.length, `${q}｜shader 錯誤 ${se}、page 錯誤 ${errs.length}`); await page.close();
}
await browser.close(); console.log(fails ? `\n${fails} 項失敗` : '\n全部通過'); process.exit(fails ? 1 : 0);
