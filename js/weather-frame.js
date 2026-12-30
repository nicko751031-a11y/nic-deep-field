// ARC 近即時氣象資料可信度閘門（純 ES Module；不自動請求、不修改現有 3D 畫面）
// 僅接受來源提供的觀測時間；本機時間不能冒充觀測時間。
// 這是資料模型與安全檢查基礎，實際影像來源及投影仍須另行整合。
export const WEATHER_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const WEATHER_ALLOWED_HOSTS = Object.freeze([
  'gibs.earthdata.nasa.gov',
  'himawari8.nict.go.jp',
  'himawari9.nict.go.jp',
]);

export function parseObservationTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : null;
}

export function validateWeatherFrame(frame, nowMs = Date.now()) {
  const fail = (reason) => ({ ok: false, reason, observedAt: null, delayMinutes: null, imageUrl: null });
  if (!frame || typeof frame !== 'object') return fail('無資料');
  if (!Number.isFinite(nowMs)) return fail('時鐘無效');
  const observedMs = parseObservationTime(frame.observedAt);
  if (observedMs === null) return fail('缺少來源觀測 UTC 時間');
  const age = nowMs - observedMs;
  if (age < -60_000) return fail('來源時間晚於目前時間');
  if (age > WEATHER_MAX_AGE_MS) return fail('觀測資料過期');
  if (typeof frame.imageUrl !== 'string') return fail('缺少影像網址');
  let url;
  try { url = new URL(frame.imageUrl); } catch { return fail('影像網址無效'); }
  if (url.protocol !== 'https:' || !WEATHER_ALLOWED_HOSTS.includes(url.hostname) || url.username || url.password) return fail('非允許的官方影像來源');
  if (frame.provider !== 'NASA GIBS' && frame.provider !== 'NICT Himawari') return fail('未標明官方資料來源');
  if (typeof frame.layer !== 'string' || !frame.layer.trim()) return fail('缺少影像圖層');
  return { ok: true, reason: null, observedAt: new Date(observedMs).toISOString(), delayMinutes: Math.round(age / 60000), imageUrl: url.href, provider: frame.provider, layer: frame.layer };
}

export function weatherDisplayState(frame, nowMs = Date.now()) {
  const result = validateWeatherFrame(frame, nowMs);
  if (!result.ok) return { status: '失敗', time: '—', delay: '—', imageUrl: null, detail: result.reason };
  return { status: '近即時衛星觀測', time: result.observedAt, delay: result.delayMinutes + ' 分鐘', imageUrl: result.imageUrl, detail: result.provider + ' · ' + result.layer };
}
