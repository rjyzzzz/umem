import { verifyEvidence } from './evidence.js';

const cases = [
  { raw: '甲：你 这\n人就是太较真了', ev: '你 这人就是太较真了', desc: '空格+换行混合' },
  { raw: '甲：你这人就是太较真了', ev: '你这人就是太较真', desc: '少末尾字' },
];

for (const c of cases) {
  const r = verifyEvidence(c.ev, c.raw);
  console.log(`[${c.desc}]`);
  console.log(`  raw = ${JSON.stringify(c.raw)}`);
  console.log(`  ev  = ${JSON.stringify(c.ev)}`);
  console.log(`  结果 = ${JSON.stringify(r)}`);
  if (r.ok) {
    console.log(`  是子串 = ${c.raw.includes(r.evidence)}`);
  }
  console.log();
}
