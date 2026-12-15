import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync('src/stems-worker.js', 'utf8');
const code = source.slice(source.indexOf('const CPU_THREADS'), source.indexOf('async function getSession'));
for (const [platform, arch, gb, expected] of [['win32','arm64',16,true], ['win32','arm64',8,false], ['linux','arm64',16,false], ['win32','x64',16,false]]) {
  const options = vm.runInNewContext(code + '\nCPU_OPTIONS', { process: { platform, arch }, require: () => ({ totalmem: () => gb * 1024 ** 3, availableParallelism: () => 8 }) });
  assert.equal(options.enableCpuMemArena, expected);
  assert.equal(options.enableMemPattern, false);
  assert.equal(options.intraOpNumThreads, 4);
}
console.log('PASS ARM memory optimization preserves low-memory and Linux settings');
