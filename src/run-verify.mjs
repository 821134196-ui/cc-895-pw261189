#!/usr/bin/env node
import { runVerification } from './verify.mjs';

const args = process.argv.slice(2);
const iterations = Number(args.find((a) => a.startsWith('--iterations='))?.split('=')[1]) || 500;
const seed = Number(args.find((a) => a.startsWith('--seed='))?.split('=')[1]) || 895;
const json = args.includes('--json');

const report = runVerification({ iterations, seed });

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('\n=== 带边版本图存储 · 一致性验证 ===\n');
  for (const s of report.suites) {
    console.log(`${s.pass ? '✅ PASS' : '❌ FAIL'}  ${s.name}`);
    for (const [k, v] of Object.entries(s)) {
      if (['name', 'pass', 'violations'].includes(k)) continue;
      if (typeof v === 'object') continue;
      console.log(`       ${k}: ${v}`);
    }
    if (!s.pass) console.log('       violations:', JSON.stringify(s.violations, null, 2));
  }
  const t = report.tradeoff;
  console.log(`${t.ok ? '✅ PASS' : '❌ FAIL'}  两种策略对照实验`);
  console.table(t.rows.map((r) => ({
    strategy: r.strategy,
    exact: r.deterministicAcrossRebuild,
    missed: r.missedNeighbors,
    dup: r.duplicateDeliveries,
    expired: r.expirySignals,
    restarts: r.clientRestarts,
    peakRetained: r.peakRetainedVersionsWhilePinned,
    afterGc: r.retainedVersionsAfterCloseAndGc,
    staleGap: r.staleReadSeqGap,
  })));
  console.log(`\n${report.ok ? '✅' : '❌'} ${report.headline}`);
  console.log(`耗时 ${report.elapsedMs}ms\n`);
}
process.exit(report.ok ? 0 : 1);
