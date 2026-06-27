import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';
import { extractRules } from './extract.js';
import { adjudicateWithFeedback } from './reconcile.js';
import { runProbeGate } from './probe.js';
import { runEval } from './eval.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const rulesPath = path.join(root, 'data/extracted_rules.json');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(root, 'public')));

function loadRules() {
  if (!fs.existsSync(rulesPath)) return null;
  return JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
}

const readPolicy = () => fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8');

// Outbound webhook: when a claim escalates (the feedback loop could not reconcile
// it), fire-and-forget a POST to ESCALATION_WEBHOOK_URL so an external workflow
// (n8n, a ticketing system, Slack) can pick it up. No-op if the env var is unset.
async function notifyEscalation(result) {
  const url = process.env.ESCALATION_WEBHOOK_URL;
  if (!url || result.status !== 'escalated') return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'claim.escalated', ...result }),
    });
  } catch (err) {
    console.error('escalation webhook failed:', err.message);
  }
}

app.get('/policy', (req, res) => {
  res.json({ policy: fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8') });
});

app.get('/claims', (req, res) => {
  res.json({ claims: JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8')) });
});

app.get('/reimbursement', (req, res) => {
  res.json(JSON.parse(fs.readFileSync(path.join(root, 'data/cpt_reimbursement.json'), 'utf8')));
});

// Read the cached/edited rules (for the human-in-the-loop editor).
app.get('/rules', (req, res) => {
  const rules = loadRules();
  if (!rules) return res.status(404).json({ error: 'No rules extracted yet.' });
  res.json(rules);
});

// Save human-edited rules back to the cache ("approve / deploy" the rule set).
app.post('/rules', (req, res) => {
  try {
    const { rules } = req.body;
    if (!rules || !Array.isArray(rules.rules)) {
      return res.status(400).json({ error: 'Body must be { rules: { rules: [...] } }.' });
    }
    fs.writeFileSync(rulesPath, JSON.stringify(rules, null, 2));
    res.json({ ok: true, rule_count: rules.rules.length });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/extract', async (req, res) => {
  try {
    const policyText = req.body.policy || fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8');
    const rules = await extractRules(policyText);
    fs.writeFileSync(rulesPath, JSON.stringify(rules, null, 2));
    res.json(rules);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Adjudicate one claim through the feedback loop: the deterministic engine and the
// LLM each decide; on disagreement a reconciliation agent runs (bounded rounds),
// correcting the LLM or patching the upstream rule until they converge or escalate.
// Set ?simpleDisagree=1 / forceDisagree in the body to inject a synthetic conflict for demos.
app.post('/validate', async (req, res) => {
  try {
    const rules = loadRules();
    if (!rules) return res.status(400).json({ error: 'Rules not extracted yet. Run /extract first.' });
    const { claim, forceDisagree } = req.body;
    const result = await adjudicateWithFeedback({ policy: readPolicy(), rules, claim, forceDisagree: !!forceDisagree });
    await notifyEscalation(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batch ingestion for workflow tools (n8n, schedulers, queue consumers). Adjudicate
// many claims in one call; defaults to the bundled sample claims if none are given.
// Returns per-claim results plus a summary, and fires the escalation webhook per escalation.
app.post('/batch', async (req, res) => {
  try {
    const rules = loadRules();
    if (!rules) return res.status(400).json({ error: 'Rules not extracted yet. Run /extract first.' });
    const policy = readPolicy();
    const claims = Array.isArray(req.body.claims) && req.body.claims.length
      ? req.body.claims
      : JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8'));

    const results = [];
    for (const claim of claims) {
      const r = await adjudicateWithFeedback({ policy, rules, claim });
      await notifyEscalation(r);
      results.push(r);
    }

    const tally = (s) => results.filter((r) => r.status === s).length;
    // Dollars flagged on denials = sum of each denied claim's allowed amount.
    const reimb = JSON.parse(fs.readFileSync(path.join(root, 'data/cpt_reimbursement.json'), 'utf8')).rates || {};
    const savingsRaw = claims.reduce(
      (s, claim, i) => (results[i].engine.decision === 'DENY' ? s + (reimb[claim.cpt_code] || 0) : s),
      0
    );
    res.json({
      summary: {
        total: results.length,
        approved: results.filter((r) => r.engine.decision === 'APPROVE').length,
        denied: results.filter((r) => r.engine.decision === 'DENY').length,
        savings: Math.round(savingsRaw * 100) / 100,
        converged: tally('converged'),
        reconciled: tally('reconciled'),
        escalated: tally('escalated'),
      },
      results,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Run the accuracy harness. ?engineOnly=1 skips the LLM (fast, free).
app.post('/eval', async (req, res) => {
  try {
    if (!loadRules()) return res.status(400).json({ error: 'Rules not extracted yet.' });
    const includeLlm = req.query.engineOnly !== '1';
    res.json(await runEval({ includeLlm }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Deploy-time gate: generate policy-grounded probe claims and validate the rules
// against them, independent of the rules. Flags likely extraction errors.
app.post('/probe', async (req, res) => {
  try {
    const rules = loadRules();
    if (!rules) return res.status(400).json({ error: 'Rules not extracted yet.' });
    const policy = fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8');
    res.json(await runProbeGate(rules, policy));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = 3000;
app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
