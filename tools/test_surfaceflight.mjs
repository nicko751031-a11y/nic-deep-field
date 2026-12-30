// P2-L1：只驗證運動學，非 WebGL、真機或地形資料驗收。
import test from 'node:test';
import assert from 'node:assert/strict';
import {makeSurfaceFrame,createDescentPlan,sampleDescent,toWorldPose} from '../js/surfaceflight.js';
import {BODY_BY_KEY} from '../js/bodies.js';
const close=(a,b,e=1e-8)=>assert.ok(Math.abs(a-b)<e,`${a} != ${b}`);
const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
const vec=(a,b,e)=>a.forEach((v,i)=>close(v,b[i],e));
const input={bodyKey:'earth',latDeg:23.5,lonDeg:121,terrainHeightKm:0.1,startHeightKm:600};
const axes={xb:[0,0,1],yb:[0,1,0],zb:[-1,0,0]};

test('沿 ARC 經度方向：赤道、東經 90°、北極及橢球半徑',()=>{
  const b=BODY_BY_KEY.earth;
  vec(makeSurfaceFrame('earth',0,0,0).pos,[b.radius,0,0]);
  vec(makeSurfaceFrame('earth',0,90,0).pos,[0,0,-b.radius]);
  vec(makeSurfaceFrame('earth',90,121,0).pos,[0,b.radius*(1-b.flattening),0]);
});
test('反子午線連續，極點局部基底有限且正交',()=>{
  vec(makeSurfaceFrame('earth',20,180,0).pos,makeSurfaceFrame('earth',20,-180,0).pos);
  for(const lat of [-90,-30,0,23.5,90]){
    const {up,east,north}=makeSurfaceFrame('earth',lat,121,0);
    for(const v of [up,east,north])close(Math.hypot(...v),1);
    close(dot(up,east),0);close(dot(up,north),0);close(dot(east,north),0);
  }
});
test('地球/月球/火星都能安全單調下降，端點保留 1.7 m，無地面穿越',()=>{
  for(const bodyKey of ['earth','moon','mars']){
    const p=createDescentPlan({...input,bodyKey});
    let last=Infinity;const phases=new Set();
    for(let i=0;i<=240;i++){
      const s=sampleDescent(p,i/10);
      assert.ok(s.heightKm<=last+1e-10);
      assert.ok(s.aglKm>=p.clearanceKm);
      close(Math.hypot(...s.forward),1);close(Math.hypot(...s.cameraUp),1);close(dot(s.forward,s.cameraUp),0);
      last=s.heightKm;phases.add(s.phase);
    }
    assert.deepEqual([...phases],['orbit','descent','low-flight','surface']);
    const end=sampleDescent(p,24);assert.equal(end.phase,'surface');close(end.aglKm,0.0017);
  }
});
test('返回路徑可逆，時間夾限，攝影姿態不翻轉',()=>{
  const a=createDescentPlan(input),b=createDescentPlan({...input,direction:'up'});
  for(let t=0;t<=24;t++)vec(sampleDescent(a,t).pos,sampleDescent(b,24-t).pos);
  vec(sampleDescent(a,-1).pos,sampleDescent(a,0).pos);
  vec(sampleDescent(a,99).pos,sampleDescent(a,24).pos);
});
test('缺地形資料、氣態天體、無效值、起始點低於地面一律拒絕',()=>{
  for(const q of [{terrainHeightKm:null},{terrainHeightKm:NaN},{bodyKey:'jupiter'},{bodyKey:'sun'},{latDeg:91},{lonDeg:Infinity},{durationSeconds:0},{clearanceKm:0},{startHeightKm:0.05},{direction:'typo'}])assert.throws(()=>createDescentPlan({...input,...q}));
});
test('世界座標保留 body-relative double，旋轉後相機姿態仍正交',()=>{
  const p=sampleDescent(createDescentPlan(input),12), center=[1.5e8,2e7,3e7], w=toWorldPose(p,center,axes);
  vec(w.relativePositionKm,[-p.pos[2],p.pos[1],p.pos[0]]);
  vec(w.positionKm.map((v,i)=>v-center[i]),w.relativePositionKm,1e-7);
  close(dot(w.forward,w.cameraUp),0);
  assert.throws(()=>toWorldPose(p,center,{...axes,xb:[0,0,0]}));
});
