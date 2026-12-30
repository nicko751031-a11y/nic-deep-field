#!/usr/bin/env node
// 回歸測試共用入口：本機、CI（.github/workflows/arc-qa.yml）與發布閘門（tools/release_gate.mjs）使用同一份清單。
// 用法：node tools/regress.mjs [unit|p0|general|all] [--base http://…] [--out 目錄] [--only 名稱,名稱] [--shard 1/3]
//   未指定 --base 時自動以 server.js 啟動本機靜態站。結果寫到 <out>/summary.json（含 commit SHA），任一失敗則以 1 結束。
// 環境為 Chromium SwiftShader（軟體繪圖）；全部通過不代表 iPhone Safari 真機已驗收。
import { spawn, execSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url'; import os from 'node:os';
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const argv = process.argv.slice(2); const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const group = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'all'; const out = path.resolve(opt('out', path.join(os.tmpdir(), 'arc-regress'))); const only = opt('only', '').split(',').filter(Boolean); const [shard, shards] = opt('shard', '1/1').split('/').map(Number);
export const TESTS = [
  ...['test_audio', 'test_earthlayers', 'test_earthlod_budget', 'test_earthlod_index', 'test_earthterrain', 'test_modulepreload', 'test_shader_pow', 'test_release_gate', 'test_surfaceflight', 'weather_frame_test'].map((n) => ({ n, g: 'unit' })),
  // P0：發布阻斷項目
  { n: 'seam_test', g: 'p0' }, { n: 'keyboard_test', g: 'p0' }, { n: 'strict_gpu_test', g: 'p0' }, { n: 'gpu_fault_test', g: 'p0' }, { n: 'limb_test', g: 'p0' },
  { n: 'lod_probe_exception_test', g: 'p0' }, { n: 'lod_black_tile_test', g: 'p0' }, { n: 'lod_retry_test', g: 'p0' }, { n: 'nan_sweep', g: 'p0' },
  ...['audio_ui_test', 'autoplay_test', 'boost_test', 'dest_scroll_test', 'earth_coverage_test', 'lod_stress', 'observe_race_test', 'realtime_clock_test', 'reload_test', 'report_button_test', 'recording_mode_test', 'search_aria_test', 'settings_resume_test', 'sky_test', 'wx_layer_test'].map((n) => ({ n, g: 'general' })),
  ...['planet_visual_test', 'look_test', 'mobile_layout_test', 'earth_layers_browser_test', 'earth_terrain_browser_test', 'browser_test'].map((n) => ({ n, g: 'general', shots: true })),
];
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const list = TESTS.filter((t) => (group === 'all' || t.g === group) && (!only.length || only.includes(t.n))).filter((_, i) => i % shards === shard - 1);
  if (!list.length) { console.error(`沒有符合的測試：${group} ${only}`); process.exit(2); }
  fs.mkdirSync(path.join(out, 'logs'), { recursive: true });
  let base = opt('base'), server = null;
  if (!base && list.some((t) => t.g !== 'unit')) {
    const port = 20000 + Math.floor(Math.random() * 20000); base = `http://127.0.0.1:${port}/`; server = spawn('node', [path.join(root, 'server.js')], { env: { ...process.env, PORT: String(port), SITE_USER: '', SITE_PASSWORD: '' }, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) { try { if ((await fetch(base)).ok) break; } catch { /* 等待啟動 */ } await new Promise((r) => setTimeout(r, 200)); }
  }
  const git = (c) => { try { return execSync(`git ${c}`, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };
  const summary = { sha: git('rev-parse HEAD'), dirty: !!git('status --porcelain -- .'), group, started: new Date().toISOString(), environment: `Node ${process.version}；Chromium SwiftShader；${os.platform()} ${os.cpus().length} 核；非真機`, results: [] };
  for (const t of list) {
    const file = path.join(here, `${t.n}.mjs`); const t0 = Date.now(); const shots = path.join(out, t.n); if (t.shots) fs.mkdirSync(shots, { recursive: true });
    const args = t.g === 'unit' ? (/\bnode:test\b/.test(fs.readFileSync(file, 'utf8')) ? ['--test', file] : [file]) : [file, base, ...(t.shots ? [shots] : [])];
    const r = await new Promise((res) => { const log = fs.openSync(path.join(out, 'logs', `${t.n}.log`), 'w'); const p = spawn('node', args, { cwd: root, stdio: ['ignore', log, log] }); const k = setTimeout(() => { p.kill('SIGKILL'); }, 20 * 60000); p.on('close', (code, sig) => { clearTimeout(k); fs.closeSync(log); res(sig ? `逾時或中止（${sig}）` : code); }); });
    const ok = r === 0; const text = fs.readFileSync(path.join(out, 'logs', `${t.n}.log`), 'utf8'); summary.results.push({ name: t.n, group: t.g, ok, exit: r, seconds: Math.round((Date.now() - t0) / 1000), failed: ok ? [] : text.split('\n').filter((l) => /FAIL|not ok|Error/.test(l)).slice(0, 8).map((l) => l.slice(0, 240)) });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${t.g.padEnd(8)} ${t.n.padEnd(28)} ${Math.round((Date.now() - t0) / 1000)}s`); if (!ok) { console.log(text.split('\n').slice(-60).map((l) => '        | ' + l.slice(0, 400)).join('\n')); }
    summary.finished = new Date().toISOString(); fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  }
  server?.kill(); const bad = summary.results.filter((r) => !r.ok); console.log(`\n${summary.results.length - bad.length}/${summary.results.length} 通過${bad.length ? `，失敗：${bad.map((r) => r.name).join('、')}` : ''}（${summary.sha.slice(0, 7)}${summary.dirty ? '＋未提交變更' : ''}）`);
  process.exit(bad.length ? 1 : 0);
}
