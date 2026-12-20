'use strict';

// Trusted server-side path to a saved set's frames.txt. Nothing in this
// process reads the manual count, videos or the collection metadata.
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {decode} = require('./wrist_eval');
const Motion = require('../web/motion');
const {gravity} = require('../web/solver').params;

const supported = new Set(['哑铃侧平举', '引体向上', '卧推', '器械推胸', '俯身划船', '哑铃推肩', '二头弯举']);
const script = path.join(__dirname, 'motion_candidates', 'set_analysis.py');

function solve(payload) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.LAB_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      ['-B', '-X', 'utf8', script], {
        timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8'
      }, (error, stdout, stderr) => {
        if (error) {
          if (error.code === 'ENOENT' || stderr.includes('No module named')) {
            reject(Error('离线轨迹需要 Python 3 和 NumPy，请检查 LAB_PYTHON 环境。'));
          } else if (error.killed) {
            reject(Error('本组分析超时，请检查记录时长。'));
          } else {
            reject(Error('本组未能解算，请检查原始帧与采样时间。'));
          }
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(Error('无法读取离线分析结果。'));
        }
      });
    // An unavailable Python executable or missing dependency may close
    // stdin early. The callback above supplies the actionable error.
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(Error('无法传入本组记录。'));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

module.exports = async function analyze(file, exercise) {
  if (!supported.has(exercise)) throw Error('这个动作暂不支持离线轨迹。');
  const text = (await fs.readFile(file, 'utf8')).trim();
  if (!text) throw Error('空记录');
  const lines = text.split(/\r?\n/);
  if (lines.some(line => !line.startsWith('M2 '))) throw Error('需要 M2 原始帧记录。');
  const {frames, missing} = decode(lines);
  // Match wrist_cycles.analyze: the accelerometer triad sometimes arrives
  // all zero despite a valid packet CRC. Retain the original capture clock.
  const rows = [];
  for (const f of frames) {
    if (f.a.every(v => v === 0)) continue;
    const linear = Motion.rotate(f.q, f.a).map((v, i) => (v - (i === 2 ? 1 : 0)) * gravity);
    rows.push([(f.us - frames[0].us) / 1e6, ...f.a, ...f.g, ...f.q, ...linear]);
  }
  const warnings = [];
  if (missing) warnings.push('缺少 ' + missing + ' 帧，短缺口按采样时间估算。');
  if (rows.length < frames.length) warnings.push('已排除 ' + (frames.length - rows.length) + ' 帧全零加速度。');
  return solve({exercise, rows, warnings});
};
