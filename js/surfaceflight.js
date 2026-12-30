// P2-L1：著陸視角運動學原型（非物理再入、非地形渲染、尚未接主站）。
// 使用 ARC 本體座標：x 本初子午線、y 北極、-z 東經 90°；距離 km。
// 高程必須由呼叫端提供、轉為橢球高程；缺資料時拒絕規劃，不隱含海平面。
import { BODY_BY_KEY } from './bodies.js';

const SUPPORTED = new Set(['earth', 'moon', 'mars']);
const D2R = Math.PI / 180;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const scale = (a,s) => a.map(v=>v*s);
const add = (a,b) => a.map((v,i)=>v+b[i]);
const norm = (a) => scale(a,1/Math.hypot(...a));
const clamp01 = (t) => Math.max(0,Math.min(1,t));
const smooth = (t) => t*t*(3-2*t);
const validVec = (v) => Array.isArray(v) && v.length===3 && v.every(finite);

export function makeSurfaceFrame(bodyKey, latDeg, lonDeg, heightKm) {
  if (!SUPPORTED.has(bodyKey)) throw new RangeError('此天體尚不支援固態地表模式');
  if (!finite(latDeg)||Math.abs(latDeg)>90||!finite(lonDeg)||!finite(heightKm)) throw new RangeError('地理座標或橢球高程無效');
  const b=BODY_BY_KEY[bodyKey], lat=latDeg*D2R, lon=(((lonDeg%360)+540)%360-180)*D2R;
  const c=Math.cos(lat), s=Math.sin(lat), cl=Math.cos(lon), sl=Math.sin(lon);
  const e2=b.flattening*(2-b.flattening), n=b.radius/Math.sqrt(1-e2*s*s);
  if (heightKm<=-b.radius*(1-b.flattening)) throw new RangeError('高程低於天體中心');
  const up=[c*cl,s,-c*sl], east=[-sl,0,-cl], north=[-s*cl,c,s*sl];
  const pos=[(n+heightKm)*c*cl,(n*(1-e2)+heightKm)*s,-(n+heightKm)*c*sl];
  return {pos,up,east,north};
}

export function createDescentPlan({bodyKey,latDeg,lonDeg,terrainHeightKm,startHeightKm,durationSeconds=24,clearanceKm=0.0017,headingDeg=0,direction='down'}={}) {
  if (!finite(terrainHeightKm)) throw new RangeError('缺少有效的地形橢球高程；禁止假設地面高度');
  if (!finite(startHeightKm)||!finite(clearanceKm)||clearanceKm<0.001||!finite(durationSeconds)||durationSeconds<=0||!finite(headingDeg)||!['down','up'].includes(direction)) throw new RangeError('下降參數無效');
  makeSurfaceFrame(bodyKey,latDeg,lonDeg,terrainHeightKm);
  const endHeightKm=terrainHeightKm+clearanceKm;
  if (startHeightKm<=endHeightKm) throw new RangeError('起始高度必須大於地表安全高度');
  return Object.freeze({bodyKey,latDeg,lonDeg,terrainHeightKm,startHeightKm,endHeightKm,clearanceKm,durationSeconds,headingDeg,direction});
}

// 下降以高度的對數型路徑和平滑端點，近地速度漸低；返回為反向攝影路徑。
// 高度採指定點的橢球高程，並不模擬沿途實際大氣阻力或重力。
// 未驗證地形/海面前不可在主站取消現有 minAltitude。
export function sampleDescent(plan,elapsedSeconds) {
  if (!finite(elapsedSeconds)) throw new RangeError('時間無效');
  const progress=clamp01(elapsedSeconds/plan.durationSeconds);
  const u=plan.direction==='up'?1-progress:progress;
  const span=plan.startHeightKm-plan.endHeightKm;
  const heightKm=u===0?plan.startHeightKm:u===1?plan.endHeightKm:plan.endHeightKm+Math.expm1(Math.log1p(span)*(1-smooth(u)));
  const f=makeSurfaceFrame(plan.bodyKey,plan.latDeg,plan.lonDeg,heightKm);
  const aglKm=Math.max(plan.clearanceKm,heightKm-plan.terrainHeightKm);
  const b=BODY_BY_KEY[plan.bodyKey];
  const lowFlightKm=Math.min(10,b.minAltitude*0.2);
  const phase=u===1?'surface':aglKm>=b.minAltitude?'orbit':aglKm>=lowFlightKm?'descent':'low-flight';
  const az=(plan.headingDeg%360)*D2R;
  const horizontal=add(scale(f.north,Math.cos(az)),scale(f.east,Math.sin(az)));
  // 由高空俯視轉到地平線，避免 lookAt 朝向與 cameraUp 共線。
  const tilt=(Math.PI/2)*smooth(clamp01((aglKm-plan.clearanceKm)/lowFlightKm));
  const forward=norm(add(scale(horizontal,Math.cos(tilt)),scale(f.up,-Math.sin(tilt))));
  const cameraUp=norm(add(scale(f.up,Math.cos(tilt)),scale(horizontal,Math.sin(tilt))));
  return {...f,heightKm,aglKm,phase,progress,forward,cameraUp};
}

// axes 必須為 astro.bodyAxes() 的原始陣列（engine e.axes.raw）。
// 保留相對本體的 double 座標；大世界座標僅供相機位置，不直接交給 GPU。
export function toWorldPose(pose,bodyCenterKm,axes) {
  const x=axes?.xb,y=axes?.yb,z=axes?.zb;
  if (![bodyCenterKm,x,y,z,pose?.pos,pose?.forward,pose?.cameraUp].every(validVec)) throw new RangeError('世界座標或本體姿態無效');
  if ([x,y,z].some(a=>Math.abs(dot(a,a)-1)>1e-6)||Math.max(Math.abs(dot(x,y)),Math.abs(dot(y,z)),Math.abs(dot(z,x)))>1e-6) throw new RangeError('本體姿態軸必須為正交單位向量');
  const world=(v)=>add(add(scale(x,v[0]),scale(y,v[1])),scale(z,v[2]));
  const relativePositionKm=world(pose.pos);
  return {relativePositionKm,positionKm:add(bodyCenterKm,relativePositionKm),forward:world(pose.forward),cameraUp:world(pose.cameraUp)};
}
