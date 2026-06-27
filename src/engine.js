// Deterministic claim-adjudication engine.
//
// The LLM's job is to read prose policy and emit structured rules. It is NOT
// trusted to adjudicate money — that has to be exact, repeatable, and auditable.
// This module executes the extracted rules in plain code: CPT matching, ICD-10
// prefix logic, and real date math for frequency limits. Every decision carries
// a `checks` trace so a human reviewer can see exactly why it landed.

// ---- diagnosis matching -----------------------------------------------------

// Covered-diagnosis entries come in a few shapes from the policy:
//   "N18.x"  -> family: matches N18 and anything under N18.<something>
//   "K70"    -> matches K70 and K70.<something>  (policy ranges expand to these)
//   "M81.0"  -> exact code
function diagnosisMatches(claimDx, coveredEntry) {
  const e = coveredEntry.trim();
  if (e.toLowerCase().endsWith('.x')) {
    const base = e.slice(0, -2); // "N18.x" -> "N18"
    return claimDx === base || claimDx.startsWith(base + '.');
  }
  return claimDx === e || claimDx.startsWith(e + '.');
}

function anyDiagnosisCovered(claim, rule) {
  return claim.diagnosis_codes.some((dx) =>
    rule.covered_diagnoses.some((entry) => diagnosisMatches(dx, entry))
  );
}

// ---- frequency math ---------------------------------------------------------

// Whole months elapsed between two ISO dates. If the day-of-month hasn't been
// reached yet, that month doesn't count (so Feb 1 -> Jun 1 = 4 months exactly).
function monthsBetween(fromIso, toIso) {
  const a = new Date(fromIso);
  const b = new Date(toIso);
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) months -= 1;
  return months;
}

// Plain-language exceptions can't be fully parsed deterministically, so we apply
// targeted clinical knowledge: the policy's malabsorption exception covers celiac
// (K90) and Crohn's (K50). In a production system these would be extracted as
// structured objects; here we keep the mapping explicit and auditable.
const MALABSORPTION_PREFIXES = ['K90', 'K50'];

function exceptionInterval(exceptionText) {
  const m = exceptionText.match(/(\d+)\s*month/i);
  return m ? parseInt(m[1], 10) : null;
}

function malabsorptionExceptionApplies(claim, rule) {
  const hasMalabsorptionDx = claim.diagnosis_codes.some((dx) =>
    MALABSORPTION_PREFIXES.some((p) => dx === p || dx.startsWith(p))
  );
  if (!hasMalabsorptionDx) return null;
  for (const ex of rule.exceptions || []) {
    if (/malabsorption|repletion/i.test(ex)) {
      const interval = exceptionInterval(ex);
      if (interval) return { interval, text: ex };
    }
  }
  return null;
}

// ---- main adjudication ------------------------------------------------------

function deny(claim, rule, reason, checks) {
  return {
    claim_id: claim.claim_id,
    decision: 'DENY',
    matched_rule_id: rule ? rule.rule_id : null,
    reason,
    policy_reference: rule ? rule.source_reference : 'No rule in policy governs this service.',
    checks,
  };
}

function approve(claim, rule, reason, checks) {
  return {
    claim_id: claim.claim_id,
    decision: 'APPROVE',
    matched_rule_id: rule.rule_id,
    reason,
    policy_reference: rule.source_reference,
    checks,
  };
}

export function adjudicate(rulesObj, claim) {
  const checks = [];
  const rules = rulesObj.rules || [];

  // 1. Which rules govern this CPT at all?
  const governing = rules.filter((r) => (r.cpt_codes || []).includes(claim.cpt_code));
  checks.push(`CPT ${claim.cpt_code}: ${governing.length} governing rule(s) [${governing.map((r) => r.rule_id).join(', ') || 'none'}]`);
  if (governing.length === 0) {
    return deny(claim, null, `CPT ${claim.cpt_code} is not addressed by this policy.`, checks);
  }

  // 2. Split into positive (coverage) rules and negative (non-covered) rules.
  const positive = governing.filter((r) => (r.covered_diagnoses || []).length > 0);
  const negative = governing.filter((r) => (r.covered_diagnoses || []).length === 0);

  // 3. Find a coverage rule whose diagnoses the claim satisfies.
  const matched = positive.find((r) => anyDiagnosisCovered(claim, r));
  if (!matched) {
    const dxList = claim.diagnosis_codes.join(', ');
    const citeRule = negative[0] || positive[0] || governing[0];
    checks.push(`Diagnoses [${dxList}] matched no covered indication for CPT ${claim.cpt_code}.`);
    return deny(
      claim,
      citeRule,
      `Diagnosis ${dxList} is not a covered indication for CPT ${claim.cpt_code}.`,
      checks
    );
  }
  checks.push(`Diagnosis matched covered indication under ${matched.rule_id}.`);

  // 4. Frequency check (only if this rule carries a limit and there is a prior test).
  const freq = matched.frequency_limit;
  if (freq && freq.period_months && claim.prior_test_date) {
    const elapsed = monthsBetween(claim.prior_test_date, claim.date_of_service);
    checks.push(`Frequency: ${elapsed} month(s) since prior test (limit: 1 per ${freq.period_months}).`);

    if (elapsed < freq.period_months) {
      // Base limit violated — is there a malabsorption/repletion exception that rescues it?
      const exc = malabsorptionExceptionApplies(claim, matched);
      if (exc) {
        checks.push(`Exception applies (every ${exc.interval} months for malabsorption/repletion).`);
        if (elapsed >= exc.interval) {
          return approve(
            claim,
            matched,
            `Approved under the malabsorption/repletion exception: ${elapsed} months meets the ${exc.interval}-month interval.`,
            checks
          );
        }
        return deny(
          claim,
          matched,
          `Denied: ${elapsed} months is shorter than even the ${exc.interval}-month exception interval.`,
          checks
        );
      }
      return deny(
        claim,
        matched,
        `Denied: retested after ${elapsed} months, inside the ${freq.period_months}-month frequency limit, and no exception applies.`,
        checks
      );
    }
  } else {
    checks.push('Frequency: no prior test or no limit on this rule — not applicable.');
  }

  // 5. Covered diagnosis + within frequency = approve.
  return approve(
    claim,
    matched,
    `Approved: CPT ${claim.cpt_code} is covered for ${claim.diagnosis_codes.join(', ')} and the frequency limit is satisfied.`,
    checks
  );
}

// CLI: run all sample claims through the deterministic engine.
if (process.argv[1] && process.argv[1].endsWith('engine.js')) {
  const fs = await import('fs');
  const path = await import('path');
  const { fileURLToPath } = await import('url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  const rules = JSON.parse(fs.readFileSync(path.join(root, 'data/extracted_rules.json'), 'utf8'));
  const claims = JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8'));

  for (const claim of claims) {
    const d = adjudicate(rules, claim);
    console.log(`${d.claim_id}: ${d.decision.padEnd(8)} (${d.matched_rule_id || 'none'}) - ${d.reason}`);
  }
}
