#!/usr/bin/env node
// 全太陽系視覺巡檢：固定日側約 30° 相位、遠景及近景，截圖與材質記錄；非真實 iPhone GPU 驗收。
import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path';
import { createRequire } from 'node:module'; import { execSync } from 'node:child_process';
const require=createRequire(import.meta.url); let pw; try { pw=require('playwright'); } catch { pw=require(path.join(execSync('npm root -g').toString().trim(),'playwright')); }
const base=process.argv[2]||'http://127.0.0.1:8123/'; const out=process.argv[3]||'docs/screens/planet-audit'; fs.mkdirSync(out,{recursive:true});
const browser=await pw.chromium.launch({args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
const keys=['sun','mercury','venus','earth','moon','mars','jupiter','saturn','uranus','neptune','pluto']; const rows=[], errors=[];
const boot=async page=>{page.on('pageerror',e=>errors.push(e.message)); await page.waitForFunction(()=>document.getElementById('loading')?.classList.contains('done')&&window.__ndf?.engine,null,{timeout:180000});};
const scene=async (page,key,scale)=> {
  await page.evaluate(async ({key,scale})=>{
    const n=window.__ndf,e=n.engine,c=n.controls,entry=n.catalog.entries.find(x=>x.kind==='body'&&x.id===key);
    if(!entry)throw Error('missing '+key); await n.goTo(entry,{instant:true}); c.stop(); e.breath=false;
    e.update(0); const body=e.bodies.get(key), p=body.pos, sun=e.bodies.get('sun').pos;
    const V=c.velocity.constructor; const lit=key==='sun'?new V(1,0,0):new V(sun[0]-p[0],sun[1]-p[1],sun[2]-p[2]).normalize();
    const axis=new V(0,1,0); if(Math.abs(axis.dot(lit))>.9)axis.set(0,0,1);
    const side=new V().crossVectors(lit,axis).normalize(); const dir=lit.clone().multiplyScalar(Math.sqrt(3)/2).addScaledVector(side,.5);
    const r=body.def.radius*scale; e.camPos=[p[0]+r*dir.x,p[1]+r*dir.y,p[2]+r*dir.z]; c.lookAt(dir.clone().negate()); c.target=key;
    e.showLabels=false; for(const id of ['hud','labels','loading']) {const el=document.getElementById(id);if(el)el.style.visibility='hidden';}
  },{key,scale});
  const f=await page.evaluate(()=>window.__ndf.engine.renderer.info.render.frame);
  await page.waitForFunction(f=>window.__ndf.engine.renderer.info.render.frame>=f+3,f,{timeout:180000});
};
const metrics=async (page,key,variant)=>page.evaluate(({key,variant})=>{
  const e=window.__ndf.engine,b=e.bodies.get(key),u=b.mesh.material.uniforms,tex=u.uMap?.value??u.uDay?.value;
  return {key,variant,kind:b.def.textures.kind,classification:b.def.textures.src,width:tex?.image?.width??null,height:tex?.image?.height??null,
    segments:b.mesh.geometry.parameters.widthSegments,detail:u.uDetail?.value??null,visible:b.group.visible,contextLost:e.contextLost,shaderErrors:e.shaderErrors.slice(),ratio:e.renderer.getPixelRatio(),fine:e.fineSegments};
},{key,variant});
try {
  const p=await browser.newPage({viewport:{width:1280,height:720}}); await p.goto(new URL('?quality=high',base).href);await boot(p);
  // 等待開場淡入結束，避免將黑色轉場誤判為無材質。
  await p.waitForTimeout(4000);
  for(const key of keys)for(const [variant,r] of [['orbit',3.2],['near',1.8]]) {
    await scene(p,key,r);const result=await metrics(p,key,variant); rows.push(result);
    await p.screenshot({path:path.join(out,key+'-'+variant+'.jpg'),type:'jpeg',quality:88,timeout:180000});
    fs.writeFileSync(path.join(out,'planet-audit.json'),JSON.stringify(rows,null,2));
    assert.equal(result.visible,true,key+' 未顯示');assert.equal(result.contextLost,0,key+' context lost');assert.deepEqual(result.shaderErrors,[],key+' shader error');
    if(variant==='near')assert.equal(result.segments,result.fine,key+' 近景多邊形輪廓');
    if(result.kind==='gas'||result.kind==='venus')assert.equal(result.detail,0,key+' 不可使用岩粒紋理');
    if(key==='moon')assert.equal(result.width,4096,'桌面應載入真實 4K 月圖');
    console.log(JSON.stringify(result));
  }
  await p.close();
  const mob=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true});await mob.goto(new URL('?quality=medium',base).href);await boot(mob);await scene(mob,'moon',3.2);const m=await metrics(mob,'moon','mobile');rows.push(m);assert.equal(m.width,2048,'手機中畫質應載入 2K 月圖');await mob.screenshot({path:path.join(out,'moon-mobile.jpg'),type:'jpeg',quality:88,timeout:180000});fs.writeFileSync(path.join(out,'planet-audit.json'),JSON.stringify(rows,null,2));assert.deepEqual(errors,[]);
  console.log('PASS 11 天體 22 景 + 手機月球；仍須人工看圖及真機測試');
} finally {await browser.close();}
