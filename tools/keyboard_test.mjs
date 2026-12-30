#!/usr/bin/env node
// 鍵盤飛行回歸（負責人 2026-12-25 回報：WASD 無法移動；Issue #8 留言 8049992697）
// 用真實的鍵盤／滑鼠事件逐情境量位移（相機座標、以到目標表面的距離為單位），不直接呼叫 controls：
//  1 六個方向與正負號、Shift、Space   2 搜尋（打字時不移動；滑鼠點選／Enter／Esc 後恢復）   3 設定面板的滑桿／核取方塊／下拉選單有焦點時
//  4 關閉設定、關閉真實觀測後   5 觸控板輕滑不會把速度掉到 10 m/s；滑鼠滾輪一格一檔；換目的地回到自動速度；手動過慢有提示
//  6 太陽系、黑洞、星系、星雲、恆星、系外行星場景都看得出移動   7 躍遷途中丟例外後恢復操作   8 失焦清鍵、無 e.code 的鍵盤事件
// 用法：node tools/keyboard_test.mjs [baseURL]（Chromium SwiftShader，不代表真機）
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process'; import path from 'node:path';
const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/';
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const browser = await pw.chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
await page.route((u) => !u.href.startsWith(base) && /^https?:/.test(u.protocol), (r) => r.abort()); // 外部觀測來源與本測試無關
const errs = []; page.on('pageerror', (e) => errs.push('pageerror ' + e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/TUNNEL|Failed to load resource|favicon|ERR_FAILED|TEST_JUMP/.test(m.text())) errs.push(m.text().slice(0, 160)); });
await page.goto(`${base}?quality=low`, { waitUntil: 'load' });
await page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done') && !!window.__ndf?.controls, null, { timeout: 120000 });
await page.waitForTimeout(600);
const state = () => page.evaluate(() => {
  const n = window.__ndf, e = n.engine, c = n.controls; const t = e.frame.type === 'solar' ? e.bodies.get(c.target) : e.extraBodies.find((x) => x.key === c.target);
  const q = e.camQuat.clone().invert(); const rel = e.camPos.map((v, i) => v - (t ? t.pos[i] : 0)); const R = t ? (t.def?.radius ?? t.radius) : 1;
  const a = document.activeElement; return { elapsed: e.elapsed, enabled: c.enabled, rel, q: [q.x, q.y, q.z, q.w], R, auto: c.autoSpeed, manual: c.manualSpeed, level: c.speedLevel, cur: c.currentSpeed, v: c.velocity.length(), boost: c.boost, keys: [...c.keys], focus: `${a?.tagName || ''}#${a?.id || ''}`, text: document.getElementById('q').value, toast: document.getElementById('toast').textContent };
});
const rot = ([x, y, z], [qx, qy, qz, qw]) => { const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x); return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx]; };
const stop = () => page.evaluate(() => { const c = window.__ndf.controls; c.stop(); });
// 按住 key，回傳相機座標位移（單位：到目標表面的距離）。主迴圈每幀最多推進 0.1 秒，軟體繪圖的 CI 機器每秒只有一兩幀，
// 固定按 0.9 秒走的距離取決於機器快慢；所以至少按 ms，再按到位移超過 4%，或引擎已推進 3 秒（engine.elapsed，每幀的 dt 累加，與機器快慢無關）為止。
// 不用牆鐘當上限：從黑洞切到 M31 時，CI 的軟體繪圖還在消化前一個場景的排隊，15 秒內可能只畫出一幀（位移 1.4%，PR #68 的取樣紀錄）。
// 真的失效時，引擎推進 3 秒後位移仍是 0 → 失敗；整個畫面停住超過 120 秒也算失敗。
// still：預期不會移動的情況，按住直到又畫了 4 幀以上
const frameNo = () => page.evaluate(() => window.__ndf.engine.renderer.info.render.frame);
const press = async (key, ms = 900, { still = false } = {}) => {
  await stop(); const a = await state(); const dist = Math.max(Math.hypot(...a.rel) - a.R, a.R * 0.01); const f0 = await frameNo(); const t0 = Date.now(); let b, d;
  await page.keyboard.down(key);
  const trace = [];
  do { await page.waitForTimeout(b ? 150 : ms); b = await state(); d = rot(b.rel.map((v, i) => (v - a.rel[i]) / dist), a.q); trace.push(`${Date.now() - t0}ms/引擎${(b.elapsed - a.elapsed).toFixed(1)}s/${(Math.hypot(...d) * 100).toFixed(1)}%${b.enabled ? '' : '/停用'}`); } while (Date.now() - t0 < 120000 && (still ? (await frameNo()) - f0 < 40 && Date.now() - t0 < 6000 : Math.hypot(...d) < 0.04 && b.elapsed - a.elapsed < 3));
  if (!still && Math.hypot(...d) <= 0.03) console.log(`     取樣 ${trace.slice(0, 4).join('、')} … ${trace.slice(-3).join('、')}`);
  await page.keyboard.up(key); await stop(); return { d, len: Math.hypot(...d), s: b };
};
const moved = (r) => r.len > 0.03; const pct = (r) => `位移 ${(r.len * 100).toPrecision(2)}%、焦點 ${r.s.focus}`;
const ready = async () => { await page.waitForTimeout(250); await page.waitForFunction(() => window.__ndf.controls.enabled, null, { timeout: 60000 }).catch(() => {}); await page.waitForTimeout(250); };
const wake = () => page.mouse.move(590 + Math.random() * 20, 300);
const dest = async (key) => { await wake(); await page.locator(`#dest-list button[data-key="${key}"]`).click(); await ready(); };

// 1 方向
for (const [k, ax, sg, zh] of [['KeyW', 2, -1, 'W 前進'], ['KeyS', 2, 1, 'S 後退'], ['KeyA', 0, -1, 'A 左移'], ['KeyD', 0, 1, 'D 右移'], ['KeyR', 1, 1, 'R 上升'], ['KeyF', 1, -1, 'F 下降']]) {
  const r = await press(k); const main = r.d[ax] * sg; ok(moved(r) && main > 0.95 * r.len, `${zh}：${pct(r)}，主軸占比 ${(main / r.len).toFixed(3)}`);
}
await stop(); await page.keyboard.down('KeyW'); await page.keyboard.down('ShiftLeft'); await page.waitForFunction(() => window.__ndf.controls.currentSpeed >= 299792.458, null, { timeout: 15000 }).catch(() => {}); let s = await state(); await page.keyboard.up('ShiftLeft'); ok(s.boost && s.cur >= 299792.458, `Shift＋W：目標速度 ${(s.cur / 299792.458).toFixed(2)} c`);
await page.keyboard.up('KeyW'); await page.keyboard.press('Space'); s = await state(); ok(s.v === 0, `Space：速度歸零（${s.v}）`);
await dest('earth');
// 2 搜尋
const search = async (t) => { await wake(); await page.click('#q'); await page.fill('#q', ''); await page.keyboard.type(t); await page.waitForSelector('#results.open .r', { timeout: 10000 }); };
await page.click('#q'); { const r = await press('KeyW', 900, { still: true }); ok(r.len < 1e-3 && /w/.test(r.s.text), `搜尋欄打字時不移動，字母進搜尋欄（「${r.s.text}」、位移 ${(r.len * 100).toPrecision(2)}%）`); }
await search('Jupiter'); await page.locator('#results .r').first().click(); await ready(); { const r = await press('KeyW'); ok(moved(r) && r.s.text === 'Jupiter', `搜尋 → 滑鼠點結果：${pct(r)}、搜尋欄「${r.s.text}」`); }
await search('Saturn'); await page.keyboard.press('Enter'); await ready(); { const r = await press('KeyW'); ok(moved(r), `搜尋 → Enter：${pct(r)}`); }
await search('Mars'); await page.keyboard.press('Escape'); await page.waitForTimeout(80); { const r = await press('KeyW'); ok(moved(r), `搜尋 → Esc：${pct(r)}`); }
await search('Mars'); await page.mouse.click(600, 420); await page.waitForTimeout(80); { const r = await press('KeyW'); ok(moved(r), `搜尋 → 點畫布：${pct(r)}`); }
// 3、4 設定與觀測面板
await dest('earth'); await wake(); await page.click('#btn-settings'); await page.waitForTimeout(150);
await page.locator('#s-fov').focus(); const fov0 = await page.inputValue('#s-fov'); await page.keyboard.press('ArrowRight'); const fov1 = await page.inputValue('#s-fov');
{ const r = await press('KeyW'); ok(moved(r) && +fov1 === +fov0 + 1, `焦點在 FOV 滑桿：${pct(r)}；方向鍵仍調整滑桿（${fov0} → ${fov1}）`); }
await page.click('#s-labels'); { const r = await press('KeyD'); ok(moved(r), `剛勾選核取方塊：${pct(r)}`); }
{ const c0 = await page.isChecked('#s-labels'); await page.keyboard.press('Space'); const c1 = await page.isChecked('#s-labels'); ok(c0 !== c1, '核取方塊有焦點時空白鍵仍切換核取方塊（鍵盤無障礙）'); if (!c1) await page.click('#s-labels'); }
await page.locator('#s-audio').focus(); { const v0 = await page.inputValue('#s-audio'); const r = await press('KeyA'); const v1 = await page.inputValue('#s-audio'); ok(moved(r) && v0 === v1, `焦點在「聲音」下拉選單按 A：${pct(r)}；選項不變（${v0} → ${v1}）`); }
await page.click('#btn-settings'); await page.waitForTimeout(100); { const r = await press('KeyW'); ok(moved(r), `關閉設定後：${pct(r)}`); }
await wake(); await page.click('#tab-obs'); await page.waitForTimeout(400); await page.click('#obs-close'); await page.waitForTimeout(200); { const r = await press('KeyW'); ok(moved(r) && r.s.focus.startsWith('BODY'), `關閉真實觀測後：${pct(r)}`); }
// 5 滾輪
await dest('earth'); await page.mouse.move(600, 420);
for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 6); // 觸控板輕滑：短時間內 20 個小位移事件，共 120 px
await page.waitForTimeout(200); s = await state(); { const r = await press('KeyW'); ok(moved(r) || !s.auto && s.manual >= 100, `觸控板輕滑（20 個事件）後仍能移動：${pct(r)}、${s.auto ? '自動' : `手動 ${s.manual} km/s`}`); }
await dest('earth'); await page.mouse.move(600, 420); await wake(); await page.evaluate(() => { const c = document.getElementById('gl'); const ev = () => { const e = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }); Object.defineProperty(e, 'wheelDeltaY', { value: -120 }); c.dispatchEvent(e); }; ev(); ev(); ev(); });
s = await state(); const lv3 = s.level; await page.evaluate(() => { const e = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }); Object.defineProperty(e, 'wheelDeltaY', { value: -120 }); document.getElementById('gl').dispatchEvent(e); });
s = await state(); ok(!s.auto && s.level === lv3 - 1, `滑鼠滾輪：一格一檔（等級 ${lv3} → ${s.level}）`);
await page.evaluate(() => { const c = window.__ndf.controls; c.autoSpeed = false; c.speedLevel = 0; c.manualSpeed = 0.01; c.onSpeedChange?.(); }); await page.keyboard.down('KeyW'); await page.waitForFunction(() => /手動速度/.test(document.getElementById('toast').textContent), null, { timeout: 20000 }).catch(() => {}); await page.keyboard.up('KeyW'); await stop(); s = await state(); ok(/手動速度/.test(s.toast), `手動速度過慢時提示：「${s.toast}」`);
await dest('jupiter'); s = await state(); { const r = await press('KeyW'); ok(s.auto && moved(r), `換目的地回到自動速度：${pct(r)}`); }
// 6 各類場景
for (const [k, zh] of [['sun', '太陽'], ['moon', '月球'], ['bh:sgra', '人馬座 A*'], ['dso:dso:NGC0224', 'M31'], ['dso:dso:NGC1976', 'M42'], ['star:Proxima Centauri', '比鄰星'], ['exo:exo:TRAPPIST-1 e', 'TRAPPIST-1 e']]) { await dest(k); const r = await press('KeyW'); ok(moved(r), `場景 ${zh}：${pct(r)}、自動速度 ${r.s.cur.toPrecision(2)} km/s`); }
// 7 躍遷途中例外
await page.evaluate(() => { const c = window.__ndf.catalog, o = c.info; c.info = () => { c.info = o; throw new Error('TEST_JUMP'); }; }); await wake(); await page.locator('#dest-list button[data-key="earth"]').click(); await page.waitForTimeout(1500); await page.waitForFunction(() => window.__ndf.controls.enabled, null, { timeout: 20000 }).catch(() => {});
{ const en = await page.evaluate(() => window.__ndf.controls.enabled); const r = await press('KeyW'); ok(en && moved(r), `躍遷途中丟例外後恢復操作：enabled=${en}、${pct(r)}`); }
await dest('earth'); { const r = await press('KeyW'); ok(moved(r), `例外之後仍可再次躍遷：${pct(r)}`); }
// 8 失焦清鍵、無 e.code
await page.keyboard.down('KeyD'); await page.waitForTimeout(100); await page.evaluate(() => window.dispatchEvent(new Event('blur'))); s = await state(); ok(s.keys.length === 0, '視窗失焦：清除按住的鍵'); await page.keyboard.up('KeyD');
await page.evaluate(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: '', bubbles: true })); }); s = await state(); await page.evaluate(() => { document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'w', code: '', bubbles: true })); }); const s2 = await state(); ok(s.keys.includes('KeyW') && s2.keys.length === 0, '鍵盤事件沒有 code 時以 key 判斷，放開後清除');
ok(errs.length === 0, `console／page 錯誤 0${errs.length ? '：' + errs.join(' | ') : ''}`);
await browser.close();
console.log(fails ? `\n${fails} 項失敗` : '\n全部通過'); process.exit(fails ? 1 : 0);
