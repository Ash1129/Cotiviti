// Probe-claim gate. Validates the extracted rules at deploy time — independent of
// the rules themselves. An LLM reads the POLICY and emits boundary test claims
// with policy-derived expected outcomes; we then run those probes through the
// deterministic engine. A mismatch means a rule was mis-extracted, caught even
// for indications no real claim ever touched. The policy is the oracle, not the rules.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import openai from './openai.js';
import { adjudicate } from './engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function stripFences(text) {
  return text.replace(/^```(?:json)?\n?/m, '').replace(/\n?```$/m, '').trim();
}

export async function generateProbes(policy) {
  const systemPrompt = fs
    .readFileSync(path.join(root, 'prompts/generate_probes.md'), 'utf8')
    .split('---\n')[1]
    .trim();

  const response = await openai.chat.completions.create({
    model: 'gpt-5.4-mini',
    max_completion_tokens: 2000,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: policy },
    ],
  });

  const raw = response.choices[0].message.content;
  try {
    const probes = JSON.parse(stripFences(raw));
    if (!Array.isArray(probes)) throw new Error('expected an array');
    return probes;
  } catch (err) {
    throw new Error(`Probe generator returned invalid JSON: ${raw}`);
  }
}

// Generate probes from the policy, run each through the engine, and compare the
// engine's decision to the policy-derived expectation.
export async function runProbeGate(rulesObj, policy) {
  const probes = await generateProbes(policy);

  const results = probes.map((p) => {
    const claim = {
      claim_id: p.probe_id,
      cpt_code: p.cpt_code,
      diagnosis_codes: p.diagnosis_codes || [],
      date_of_service: p.date_of_service,
      prior_test_date: p.prior_test_date ?? null,
    };
    const d = adjudicate(rulesObj, claim);
    return {
      probe_id: p.probe_id,
      cpt_code: p.cpt_code,
      diagnosis_codes: claim.diagnosis_codes,
      expected: p.expected,
      engine_decision: d.decision,
      matched_rule_id: d.matched_rule_id,
      tests: p.tests,
      pass: d.decision === p.expected,
    };
  });

  const passed = results.filter((r) => r.pass).length;
  return {
    summary: { total: results.length, passed, failed: results.length - passed },
    results,
  };
}

// CLI
if (process.argv[1] && process.argv[1].endsWith('probe.js')) {
  const rules = JSON.parse(fs.readFileSync(path.join(root, 'data/extracted_rules.json'), 'utf8'));
  const policy = fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8');

  console.log('Generating policy-grounded probes and validating the rules…\n');
  const report = await runProbeGate(rules, policy);

  console.log('Probe     CPT     Dx                Expected  Engine    Result');
  console.log('---------------------------------------------------------------');
  for (const r of report.results) {
    console.log(
      `${(r.probe_id || '').padEnd(9)} ${(r.cpt_code || '').padEnd(7)} ${r.diagnosis_codes.join(',').padEnd(17)} ${(r.expected || '').padEnd(9)} ${(r.engine_decision || '').padEnd(9)} ${r.pass ? 'pass' : 'FAIL'}`
    );
  }
  const s = report.summary;
  console.log('---------------------------------------------------------------');
  console.log(`${s.passed}/${s.total} probes passed${s.failed ? ` — ${s.failed} likely extraction error(s)` : ' — rules match the policy'}`);
}
