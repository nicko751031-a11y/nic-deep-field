#!/usr/bin/env node
// GPU 故障注入（iPhone 地球黑三角／黑屏的防護）：模擬 iOS 記憶體不足時「貼圖上傳靜默失敗」與「顯示晶片重置」
//  1 高品質底圖 L0.jpg 上傳失敗、分塊也載不到 → 保留內建 4K 底圖，地面不是黑的，狀態記錄原因
//  2 內建 4K 底圖也失敗（所有 4096×2048 上傳都失敗）→ 自動縮小為 2048 重新上傳，地面不是黑的
//  3 context lost／restored 兩次 → 畫面與重置前一致、分塊重新載入並驗證、預算減半、第二次起上限 L1、之後可正常操作
// 用法：node tools/gpu_fault_test.mjs [baseURL] [截圖目錄]（Chromium SwiftShader 注入，不等於 iPhone 真機驗收）
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process'; import path from 'node:path'; import fs from 'node:fs';
const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/'; const out = process.argv[3]; if (out) fs.mkdirSync(out, { recursive: true });
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const browser = await pw.chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const open = async (skip, blockTiles) => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } }); page.errs = [];
  page.on('pageerror', (e) => page.errs.push('pageerror ' + e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/TUNNEL|Failed to load resource|favicon|ERR_FAILED/.test(m.text())) page.errs.push(m.text().slice(0, 200)); });
  await page.route((u) => !u.href.startsWith(base) && /^https?:/.test(u.protocol), (r) => r.abort());
  if (blockTiles) await page.route(/earth_tiles\/L[12]_/, (r) => r.abort());
  await page.addInitScript((skip) => {
    window.__skipped = []; if (!skip) return; const P = WebGL2RenderingContext.prototype;
    for (const k of ['texSubImage2D', 'texImage2D']) { const f = P[k]; P[k] = function (...a) { const im = a[a.length - 1]; const src = im?.src || ''; if (src && ((skip === 'L0' && /earth_tiles\/L0\.jpg/.test(src)) || (skip === 'day4k' && /(earth_tiles\/L0|earth_day_4096)\.jpg/.test(src)))) { window.__skipped.push(src.split('/').pop()); return undefined; } return f.apply(this, a); }; }
  }, skip);
  await page.goto(`${base}?quality=high`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done') && !!window.__ndf?.controls && window.__ndf.engine.earthLod?.state === 'ready', null, { timeout: 180000 });
  await page.waitForTimeout(2000); return page;
};
const place = async (page, alt) => { await page.evaluate(async (alt) => { const n = window.__ndf, e = n.engine; n.controls.stop(); e.breath = false; e.setCine(false); e.timeRate = 0; e.simTime = Date.parse('2026-10-27T04:00:00Z'); e.update(0); await n.testPlaceOver(-24, 134, alt); }, alt); await page.waitForTimeout(1200); };
// 地面亮度：關掉雲與大氣，只看地表貼圖本身（澳洲沙漠上空正午，正常約 0.2 以上）
const ground = (page) => page.evaluate(() => { const e = window.__ndf.engine, m = e.bodies.get('earth'); const mats = [m.mesh.material]; for (const a of e.earthLod.patches.values()) for (const p of a) mats.push(p.material); e.update(0); const v = m.atmo.visible; m.atmo.visible = false; const c = m.mesh.material.uniforms.uCloudOpacity.value; for (const x of mats) x.uniforms.uCloudOpacity.value = 0; const s = e.scanNonFinite(0.3); m.atmo.visible = v; for (const x of mats) x.uniforms.uCloudOpacity.value = c; return { luma: +s.meanLuma.toFixed(4), bad: s.bad, st: e.earthLod.status(), skipped: window.__skipped }; });
const shot = async (page, n) => { if (out) await page.screenshot({ path: path.join(out, n + '.png') }); };

const ref = await open(null, true); await place(ref, 5000); const r0 = await ground(ref); await shot(ref, 'fault_0_normal'); await ref.close();
ok(r0.luma > 0.05, `對照組：地表亮度 ${r0.luma}`);
{ const p = await open('L0', true); await place(p, 5000); const r = await ground(p); await shot(p, 'fault_1_L0'); ok(r.skipped.length > 0 && r.luma > r0.luma * 0.7 && !r.st.baseSwapped && !!r.st.baseWhy, `L0 底圖上傳失敗：地表亮度 ${r.luma}（對照 ${r0.luma}）、保留內建底圖、原因「${r.st.baseWhy}」`); ok(p.errs.length === 0, `page 錯誤 ${p.errs.join(' | ') || 0}`); await p.close(); }
{ const p = await open('day4k', true); await place(p, 5000); const r = await ground(p); await shot(p, 'fault_2_all4k'); ok(r.skipped.length > 1 && r.luma > r0.luma * 0.7 && r.st.baseScaled === 2048, `兩張 4K 底圖都失敗：自動縮小為 ${r.st.baseScaled}px、地表亮度 ${r.luma}`); ok(p.errs.length === 0, `page 錯誤 ${p.errs.join(' | ') || 0}`); await p.close(); }
{
  const p = await open(null, false); await place(p, 700); const idle = (lv) => p.waitForFunction((lv) => { const s = window.__ndf.engine.earthLod.status(); return s.level >= lv && s.loaded > 0 && s.loading === 0; }, lv, { timeout: 90000 }).catch(() => {});
  await idle(2); const a = await ground(p); await shot(p, 'fault_3_before');
  for (let k = 1; k <= 2; k++) {
    await p.evaluate(async () => { const x = window.__ndf.engine.renderer.getContext().getExtension('WEBGL_lose_context'); x.loseContext(); await new Promise((r) => setTimeout(r, 600)); x.restoreContext(); }); await p.waitForTimeout(1500); await idle(1); await p.waitForTimeout(500);
    const r = await ground(p); await shot(p, `fault_3_after${k}`);
    ok(Math.abs(r.luma - a.luma) < a.luma * 0.12 && r.bad === 0 && r.st.loaded > 0, `第 ${k} 次重置後：地表亮度 ${r.luma}（重置前 ${a.luma}）、重新載入並驗證 ${r.st.loaded} 塊、非有限值 ${r.bad}`);
    ok(r.st.budgetMB < a.st.budgetMB * 0.55 ** k + 25 && (k < 2 || r.st.maxLevel === 1), `第 ${k} 次重置後：分塊預算 ${a.st.budgetMB} → ${r.st.budgetMB} MB、最高 L${r.st.maxLevel}`);
  }
  await p.evaluate(() => { window.__p0 = window.__ndf.engine.camPos.slice(); }); await p.keyboard.down('KeyS'); await p.waitForTimeout(700); await p.keyboard.up('KeyS'); const mv = await p.evaluate(() => Math.hypot(...window.__ndf.engine.camPos.map((v, i) => v - window.__p0[i]))); ok(mv > 1, `重置後仍可操作（後退 ${mv.toFixed(0)} km）`);
  ok(p.errs.filter((e) => !/context|CONTEXT_LOST/i.test(e)).length === 0, `page 錯誤 ${p.errs.filter((e) => !/context|CONTEXT_LOST/i.test(e)).join(' | ') || 0}`); await p.close();
}
await browser.close(); console.log(fails ? `\n${fails} 項失敗` : '\n全部通過（故障注入，iPhone 真機仍未驗收）'); process.exit(fails ? 1 : 0);
