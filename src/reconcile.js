// Feedback loop. The forward pipeline (extract -> engine + LLM -> compare) is a
// DAG. This module adds the cycle: when the deterministic engine and the LLM
// disagree, a reconciliation agent inspects the engine's trace against the LLM's
// reasoning and either (a) corrects the LLM, or (b) patches the upstream rule —
// the backward edge — after which the engine re-runs. The loop is bounded: it
// either converges to agreement or escalates to a human after maxRounds.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import openai from './openai.js';
import { adjudicate } from './engine.js';
import { validateClaimFromPolicy } from './validate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function stripFences(text) {
  return text.replace(/^```(?:json)?\n?/m, '').replace(/\n?```$/m, '').trim();
}

const clone = (o) => JSON.parse(JSON.stringify(o));

// Apply an LLM-proposed rule patch to a fresh copy of the rule set.
function applyPatch(rulesObj, patch) {
  const next = clone(rulesObj);
  const rule = next.rules.find((r) => r.rule_id === patch.rule_id);
  if (rule && patch.field) rule[patch.field] = patch.new_value;
  return next;
}

async function reconcileAgent({ policy, rules, claim, engine, llm }) {
  const systemPrompt = fs
    .readFileSync(path.join(root, 'prompts/reconcile.md'), 'utf8')
    .split('---\n')[1]
    .trim();

  const userMessage = JSON.stringify({
    policy,
    rules,
    claim,
    engine_decision: engine,
    llm_decision: llm,
  });

  const response = await openai.chat.completions.create({
    model: 'gpt-5.4-mini',
    max_completion_tokens: 1500,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
  });

  const raw = response.choices[0].message.content;
  try {
    return JSON.parse(stripFences(raw));
  } catch (err) {
    throw new Error(`Reconciliation agent returned invalid JSON: ${raw}`);
  }
}

// Run a single claim through the feedback loop.
// options.forceDisagree (test only) flips the initial LLM decision to exercise the loop.
export async function adjudicateWithFeedback({ policy, rules, claim, maxRounds = 2, forceDisagree = false }) {
  let currentRules = clone(rules);
  let engine = adjudicate(currentRules, claim);
  // Independent path: the cross-check reads the POLICY, not the rules, so a
  // disagreement can surface a mis-extracted rule (not just an LLM slip).
  let llm = await validateClaimFromPolicy(policy, claim);

  if (forceDisagree) {
    llm = { ...llm, decision: engine.decision === 'APPROVE' ? 'DENY' : 'APPROVE', reason: '(synthetic disagreement injected for testing)' };
  }

  const iterations = [];
  let round = 0;

  while (engine.decision !== llm.decision && round < maxRounds) {
    round += 1;
    const rec = await reconcileAgent({ policy, rules: currentRules, claim, engine, llm });

    let patched = false;
    if (rec.rule_patch) {
      currentRules = applyPatch(currentRules, rec.rule_patch);
      engine = adjudicate(currentRules, claim); // backward edge: rule change re-runs the engine
      patched = true;
    }

    // The LLM updates its belief to the reconciled decision.
    llm = { decision: rec.revised_decision, reason: rec.analysis, revised: true };

    iterations.push({
      round,
      root_cause: rec.root_cause,
      analysis: rec.analysis,
      patched,
      rule_patch: rec.rule_patch || null,
      engine_after: engine.decision,
      llm_after: llm.decision,
    });

    if (rec.root_cause === 'genuine_ambiguity' || rec.resolved === false) break;
  }

  const agree = engine.decision === llm.decision;
  const status = agree ? (round === 0 ? 'converged' : 'reconciled') : 'escalated';
  const rulesChanged = JSON.stringify(currentRules) !== JSON.stringify(rules);

  return { claim_id: claim.claim_id, engine, llm, agree, status, rounds: round, iterations, rules_changed: rulesChanged };
}

// CLI: demonstrate the loop by injecting a synthetic disagreement on the first claim.
if (process.argv[1] && process.argv[1].endsWith('reconcile.js')) {
  const rules = JSON.parse(fs.readFileSync(path.join(root, 'data/extracted_rules.json'), 'utf8'));
  const claims = JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8'));
  const policy = fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8');
  const claim = claims[0];

  console.log(`Injecting a synthetic disagreement on ${claim.claim_id} to exercise the feedback loop…\n`);
  const result = await adjudicateWithFeedback({ policy, rules, claim, forceDisagree: true });

  console.log(`status:  ${result.status}`);
  console.log(`rounds:  ${result.rounds}`);
  console.log(`final:   engine ${result.engine.decision} | llm ${result.llm.decision} | agree ${result.agree}`);
  result.iterations.forEach((it) => {
    console.log(`\n  round ${it.round}: root_cause=${it.root_cause} patched=${it.patched}`);
    console.log(`    ${it.analysis}`);
    if (it.rule_patch) console.log(`    patch: ${JSON.stringify(it.rule_patch)}`);
  });
}
