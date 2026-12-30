#!/usr/bin/env node
// ARC P0 WebGL 探針異常注入：故意令 readRenderTargetPixels 拋錯，檢查渲染狀態完全恢復。
// 以 Chromium SwiftShader 測試程式碼行為；不等同 iPhone Safari 真機驗收。
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import path from 'node:path';
const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); }
catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/';
const browser = await pw.chromium.launch({ args: ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1000, height: 700 } })).newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(base + '?quality=high', { waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done'), null, { timeout: 120000 });
  await page.evaluate(async () => {
    const n = window.__ndf;
    n.controls.stop(); n.engine.breath = false;
    n.engine.timeRate = 0; n.engine.update(0);
    await n.testPlaceOver(23.7, 134.8, 600);
  });
  await page.waitForFunction(() => {
    const l = window.__ndf?.engine?.earthLod;
    return l?.level === 2 && [...l.tiles.values()].some(t => t.state === 'ok' && t.tex) && !!l._probe;
  }, null, { timeout: 90000 });
  const result = await page.evaluate(() => {
    const e = window.__ndf.engine, l = e.earthLod, r = e.renderer;
    const tile = [...l.tiles.values()].find(t => t.state === 'ok' && t.tex);
    if (!tile) throw new Error('未能取得已載入圖塊');
    const oldRead = r.readRenderTargetPixels;
    const previousTarget = r.getRenderTarget(), previousClear = r.autoClear;
    let why;
    try {
      r.readRenderTargetPixels = () => { throw new Error('ARC_TEST_READBACK_FAILURE'); };
      why = l._verifyTile(tile.tex);
    } finally { r.readRenderTargetPixels = oldRead; }
    const result = {
      caught: typeof why === 'string' && why.includes('ARC_TEST_READBACK_FAILURE'),
      targetRestored: r.getRenderTarget() === previousTarget,
      autoClearRestored: r.autoClear === previousClear,
      probeMapCleared: l._probe.mat.map == null,
      shaderErrors: e.shaderErrors.length,
      lodLevel: l.level
    };
    e.render();
    result.renderTargetAfterFrame = r.getRenderTarget() === previousTarget;
    return result;
  });
  console.log(JSON.stringify(result, null, 2));
  if (errors.length || !result.caught || !result.targetRestored ||
      !result.autoClearRestored || !result.probeMapCleared ||
      !result.renderTargetAfterFrame || result.shaderErrors !== 0) {
    throw new Error('P0 GPU 異常注入驗收失敗: '+errors.join(' | '));
  }
  console.log('PASS: 例外後 WebGL 狀態完整還原（Chromium SwiftShader，非 iPhone）');
} finally { await browser.close(); }
