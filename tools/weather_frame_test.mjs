// 執行：node tools/weather_frame_test.mjs
import assert from 'node:assert/strict';
import { validateWeatherFrame, weatherDisplayState } from '../js/weather-frame.js';
const now = Date.parse('2026-10-27T02:00:00Z');
const good = { provider: 'NASA GIBS', layer: '測試圖層', observedAt: '2026-10-27T01:40:00Z', imageUrl: 'https://gibs.earthdata.nasa.gov/example.png' };
assert.equal(validateWeatherFrame(good, now).ok, true);
assert.equal(validateWeatherFrame(good, now).delayMinutes, 20);
for (const [change, expected] of [
  [{ observedAt: undefined }, '缺少來源觀測 UTC 時間'],
  [{ observedAt: '2026-10-27T01:40:00+00:00' }, '缺少來源觀測 UTC 時間'],
  [{ observedAt: '2026-10-26T00:00:00Z' }, '觀測資料過期'],
  [{ observedAt: '2026-10-27T02:30:00Z' }, '來源時間晚於目前時間'],
  [{ imageUrl: 'http://gibs.earthdata.nasa.gov/example.png' }, '非允許的官方影像來源'],
  [{ imageUrl: 'https://example.org/example.png' }, '非允許的官方影像來源'],
  [{ provider: '未核對' }, '未標明官方資料來源'],
]) {
  const result = validateWeatherFrame({ ...good, ...change }, now);
  assert.equal(result.ok, false);
  assert.equal(result.reason, expected);
  assert.equal(weatherDisplayState({ ...good, ...change }, now).imageUrl, null);
  assert.equal(weatherDisplayState({ ...good, ...change }, now).time, '—');
}
console.log('氣象資料驗證：全部通過（純邏輯測試，非真實 API／iPhone 測試）');
