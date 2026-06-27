// Accuracy harness. The sample claims carry an expected outcome in their notes
// ("Expected: APPROVE" / "Expected: DENY"). This runs the full pipeline and
// scores it: the deterministic engine, the LLM adjudicator, and how often the
// two agree. Measuring your own system is the difference between a demo and an
// engineering artifact.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { adjudicate } from './engine.js';
import { validateClaim } from './validate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function expectedDecision(claim) {
  const m = (claim.notes || '').match(/Expected:\s*(APPROVE|DENY)/i);
  return m ? m[1].toUpperCase() : null;
}

// includeLlm=false scores only the deterministic engine (fast, free, offline).
export async function runEval({ includeLlm = true } = {}) {
  const rules = JSON.parse(fs.readFileSync(path.join(root, 'data/extracted_rules.json'), 'utf8'));
  const claims = JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8'));

  const results = [];
  let engineCorrect = 0;
  let llmCorrect = 0;
  let agree = 0;
  let scored = 0;

  for (const claim of claims) {
    const expected = expectedDecision(claim);
    const engine = adjudicate(rules, claim);
    let llm = null;
    if (includeLlm) {
      try {
        llm = await validateClaim(rules, claim);
      } catch (err) {
        llm = { decision: 'ERROR', reason: err.message };
      }
    }

    const engineOk = expected ? engine.decision === expected : null;
    const llmOk = expected && llm ? llm.decision === expected : null;
    const agreement = llm ? engine.decision === llm.decision : null;

    if (expected) {
      scored += 1;
      if (engineOk) engineCorrect += 1;
      if (llmOk) llmCorrect += 1;
    }
    if (agreement) agree += 1;

    results.push({
      claim_id: claim.claim_id,
      expected,
      engine: engine.decision,
      llm: llm ? llm.decision : null,
      engine_correct: engineOk,
      llm_correct: llmOk,
      agree: agreement,
    });
  }

  const total = claims.length;
  return {
    summary: {
      total,
      scored,
      engine_accuracy: scored ? engineCorrect / scored : null,
      llm_accuracy: includeLlm && scored ? llmCorrect / scored : null,
      agreement_rate: includeLlm ? agree / total : null,
    },
    results,
  };
}

// CLI
if (process.argv[1] && process.argv[1].endsWith('eval.js')) {
  const includeLlm = !process.argv.includes('--engine-only');
  const report = await runEval({ includeLlm });
  const pct = (x) => (x == null ? '  n/a' : `${(x * 100).toFixed(0)}%`);

  console.log('\nClaim     Expected  Engine    LLM       Agree');
  console.log('-------------------------------------------------');
  for (const r of report.results) {
    console.log(
      `${r.claim_id}   ${(r.expected || '-').padEnd(9)} ${r.engine.padEnd(9)} ${(r.llm || '-').padEnd(9)} ${r.agree == null ? '-' : r.agree ? 'yes' : 'NO'}`
    );
  }
  const s = report.summary;
  console.log('-------------------------------------------------');
  console.log(`Engine accuracy:  ${pct(s.engine_accuracy)}   (${s.scored} scored claims)`);
  console.log(`LLM accuracy:     ${pct(s.llm_accuracy)}`);
  console.log(`Agreement rate:   ${pct(s.agreement_rate)}\n`);
}
