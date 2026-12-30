#!/usr/bin/env node
// 錄影模式：真實引擎設定、HDR 緩衝尺寸、地球環繞重載與可逆性。SwiftShader 不代表 iPhone 錄影效能。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process'; import path from 'node:path';
const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }
const base = process.argv[2] || 'http://127.0.0.1:8123/';
const browser = await pw.chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 430, height: 932 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const loaded = () => page.waitForFunction(() => document.getElementById('loading')?.classList.contains('done'), null, { timeout: 120000 });
  const state = () => page.evaluate(() => {
    const n=window.__ndf, e=n.engine, rt=e.composer.renderTarget1, gl=e.renderer.getContext();
    const earth=e.bodies.get('earth'), p=earth.pos, c=e.camPos;
    return { recording:e.recording, quality:e.quality, segments:e.segments, fineSegments:e.fineSegments,
      pr:e.renderer.getPixelRatio(), samples:rt.samples, w:rt.width, h:rt.height, glW:gl.drawingBufferWidth, glH:gl.drawingBufferHeight,
      bloom:!!e.bloom && e.bloom.enabled, post:e.postOn, orbit:!!n.controls.orbit, target:n.controls.target,
      radius:Math.hypot(c[0]-p[0],c[1]-p[1],c[2]-p[2]), checked:document.getElementById('s-record').checked,
      frameTiming:e.frameTiming, lost:e.contextLost, shaderErrors:e.shaderErrors.length };
  });
  const toggle = async v => {
    await page.evaluate(v=>{const el=document.getElementById('s-record'); el.checked=v; el.dispatchEvent(new Event('change',{bubbles:true}));},v);
    await page.waitForURL(u=>v ? u.searchParams.get('record')==='1' : !u.searchParams.has('record'),{timeout:30000}); await loaded();
  };
  await page.goto(new URL('?quality=high',base).href,{waitUntil:'load'}); await loaded();
  const before=await state(); assert.equal(before.recording,false); assert.equal(before.samples,4); assert.equal(before.checked,false);
  assert.equal(before.target,'earth'); assert.equal(before.orbit,true);
  await toggle(true); const after=await state(); console.log('錄影前後',JSON.stringify({before,after}));
  assert.equal(after.recording,true); assert.equal(after.checked,true); assert.equal(after.samples,0);
  assert.ok(after.pr<=1 && after.pr<before.pr); assert.ok(after.w*after.h < before.w*before.h);
  assert.ok(Math.abs(after.w-after.glW)<=2 && Math.abs(after.h-after.glH)<=2,'HDR 緩衝必須符合實際繪圖緩衝尺寸');
  assert.equal(after.quality,before.quality); assert.equal(after.segments,before.segments); assert.equal(after.fineSegments,before.fineSegments);
  assert.equal(after.bloom,before.bloom); assert.equal(after.post,before.post); assert.equal(after.orbit,true); assert.equal(after.target,'earth');
  assert.ok(Math.abs(after.radius-before.radius)<100,'保留環繞高度');
  await page.waitForFunction(()=>window.__ndf.engine.frameTiming?.frames>0,null,{timeout:30000});
  const timed=await state(); assert.ok(Number.isFinite(timed.frameTiming.maxFrameMs)); assert.equal(timed.lost,0); assert.equal(timed.shaderErrors,0);
  await toggle(false); const restored=await state(); assert.equal(restored.recording,false); assert.equal(restored.samples,4); assert.equal(restored.checked,false); assert.ok(restored.pr>after.pr);
  assert.equal(restored.orbit,true); assert.deepEqual(errors,[]); console.log('PASS 電影錄製模式：開關、像素與 MSAA、品質、環繞及 frame timing');
} finally { await browser.close(); }
