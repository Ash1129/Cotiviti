# Policy-to-Rules POC

Converts a written payer medical policy (prose) into structured, machine-readable
claim-editing rules, then adjudicates claims against them — the way an automated
Payment Policy Management system actually has to work. Built for a payment-integrity
intern assessment.

---

## TL;DR

1. `npm install`
2. `cp .env.example .env` and paste your OpenAI API key
3. `node src/server.js`
4. Open <http://localhost:3000> and click **Run all claims**.

The rules are extracted automatically, every claim is adjudicated by a deterministic
engine, an independent LLM cross-checks each one against the policy, and any
disagreement is reconciled by a bounded feedback loop or escalated to a drafted
review email. Click any metric on the dashboard to drill into the detail.

---

## The architecture (why this is more than "a few API calls")

<img width="719" height="634" alt="image" src="https://github.com/user-attachments/assets/18307afa-9067-4aea-9cf3-d6456c863110" />

The key design decision: **the LLM does not adjudicate claims.** Moving money on a
non-deterministic model is a non-starter — the same claim could flip APPROVE/DENY
between runs. Instead, responsibilities are split by what each component is good at:

| Stage | Who does it | Why |
|-------|-------------|-----|
| Read prose policy → structured rules | **LLM** (`src/extract.js`) | Reading clinical English is the fuzzy task LLMs excel at |
| Adjudicate a claim against rules | **Deterministic engine** (`src/engine.js`) | Exact CPT match, ICD-10 prefix logic, real date math — auditable & repeatable |
| Cross-check the decision | **Policy-grounded LLM** (`src/validate.js`) | Reads the *policy*, not the rules — an independent path, so disagreement signals a possible extraction error |
| Reconcile disagreements | **Feedback loop** (`src/reconcile.js`) | When the two diverge, a reconciliation agent loops back to correct the LLM or patch the rule |
| Validate the rules at deploy time | **Probe gate** (`src/probe.js`) | Generates policy-derived test claims and checks the rules against them — catches extraction errors before any real claim |
| Prove it works | **Eval harness** (`src/eval.js`) | Scores engine & LLM accuracy against expected outcomes |
| Route a claim to the right policy at scale | **Retrieval layer** (`src/rag.js`) | Lightweight RAG (chunk → embed → index → retrieve) that finds the governing policy/section before the engine decides. See [RAG.md](RAG.md) |

The engine emits a `checks` trace for every decision, so a reviewer can see exactly
which rule, diagnosis match, and frequency calculation drove the outcome.

### Not a chain — a bounded feedback graph

The pipeline is not linear. It fans out (rules → engine **and** policy-LLM in
parallel), joins (compare the two decisions), and on disagreement enters a
**bounded cycle**:

```
policy ─▶ extract ─▶ rules ─────────▶ engine(rules) ──┐
   │                                                   │
   └──────────────▶ LLM(policy) ──────────────────────┴─▶ compare ─▶ agree? ─▶ decision
                         (independent cross-check)          ▲             │ no
                                                            │             ▼
                                                     reconcile agent ◀─ disagreement
                                                            │ (≤ N rounds)
                                            ┌───────────────┴───────────────┐
                                   correct the LLM              patch the rule ─▶ (engine re-runs)
                                                                       │ still stuck after N
                                                                       ▼
                                                          escalate to human (drafted email)
```

The reconciliation agent (`src/reconcile.js`) inspects the engine's trace against
the LLM's reasoning and the original policy, then classifies the disagreement:
- **`llm_error`** — the engine was right; correct the LLM and converge, or
- **`rule_extraction_error`** — the *rule* was mis-extracted; emit a patch, which
  re-runs the engine (the genuine **backward edge** — output mutating an upstream node), or
- **`genuine_ambiguity`** — escalate to a human.

The loop is bounded (`maxRounds`, default 2): each claim ends as **converged**
(agreed on the first pass), **reconciled** (agreed within the round budget), or
**escalated** (sent to human review).

### Closing the shared blind spot

A cross-check is only meaningful if it's **independent** of what it checks. The LLM
cross-check therefore reads the **policy prose directly** (`validateClaimFromPolicy`),
never the extracted rules — so `engine(rules)` vs `LLM(policy)` are two independent
paths. If a rule is mis-extracted, the engine and the policy-grounded check diverge,
the loop fires, and the `rule_extraction_error` patch heals it. Comparing two readers
of the *same* rules would let a shared extraction error pass silently — both wrong, in
agreement.

Two further safeguards, both grounding back to the policy:
- **Probe gate** (`src/probe.js`) — at deploy time, an LLM reads the policy and emits
  boundary test claims with policy-derived expected outcomes; the engine runs them and
  any mismatch flags a likely extraction error, *before any real claim hits it*. The
  policy is the oracle, not the rules.
- Failed probes are **review flags**, not proven bugs — a flag may be a real extraction
  error, an engine limitation, or a genuinely ambiguous policy clause (e.g. the "active
  repletion therapy" exception, which can't be resolved from claim data alone).

### Human-in-the-loop

Two places a human stays in control:
- **Editable rules** — the extracted rule set is editable in the UI; *Save & deploy*
  writes it back and the engine adjudicates with the human's version.
- **Escalation email** — when a claim escalates, the dashboard auto-drafts a review
  request (claim details, both decisions, the policy reference). Enter a reviewer's
  address and *Send* opens the mail client with the draft prefilled.

---

## The dashboard

The page is a **dashboard-first** UI: a hero strip of six metric cards over a
drill-down detail panel.

- **Run all claims** silently extracts the rules, then adjudicates each claim through
  the feedback loop. Before you run, the panel previews the **queued claims**.
- **Six KPI cards** — Claims run · Approved · Denied · $ flagged on denials ·
  Engine ↔ LLM agree · Needs review. After a run they're **clickable**: each opens a
  filtered drill-down (e.g. *Approved* lists only approved claims; *$ flagged* shows the
  per-claim allowed-amount math behind the total; *Needs review* shows escalations plus
  the drafted email).
- **Each claim card** shows the engine decision (system of record) next to the
  policy-grounded LLM check, a status pill (*converged* / *reconciled · N rounds* /
  *escalated*), the reasoning, the source-policy reference, an expandable **engine
  trace**, and — when the loop ran — a **reconciliation trace** of each round.
- **Validate rules** runs the probe gate and shows a pass/flag scorecard.
- **Run eval** scores engine vs LLM accuracy against the expected outcomes.
- **Header nav buttons** jump to Claims, Source policy, and Extracted rules. The policy
  and the (editable) rules live in collapsible panels, hidden until opened.

---

## File tree

```
policy-to-rules/
├── prompts/
│   ├── extract_rules.md          extraction system prompt + rules schema  (provided)
│   ├── validate_claim.md          rules-based adjudication prompt          (provided)
│   ├── validate_from_policy.md    independent policy-grounded cross-check
│   ├── reconcile.md               reconciliation-agent prompt
│   └── generate_probes.md         policy-derived probe-claim generator
├── data/
│   ├── sample_policy.md           input policy (Vitamin D, LAB-0042)       (provided)
│   ├── sample_claims.json         eight test claims w/ expected outcomes
│   ├── cpt_reimbursement.json     illustrative allowed amounts ($ impact)
│   ├── policies/                  extra policies for the retrieval demo (lipid, MRI)
│   ├── extracted_rules.json       cached extraction output      (generated, gitignored)
│   └── policy_index.json          RAG vector index              (generated, gitignored)
├── src/
│   ├── openai.js                  OpenAI SDK client from env
│   ├── extract.js                 LLM: policy prose → structured rules
│   ├── engine.js                  deterministic adjudication engine
│   ├── validate.js                LLM cross-check (rules-based + policy-grounded)
│   ├── reconcile.js               bounded feedback loop
│   ├── probe.js                   policy-grounded probe gate
│   ├── eval.js                    accuracy harness
│   ├── rag.js                     retrieval layer (chunk · embed · index · route)
│   ├── server.js                  Express API + static UI
│   └── mcp-server.js              MCP server: adjudication as agent-callable tools
├── public/
│   └── index.html                 single-page dashboard (vanilla JS)
├── n8n/
│   ├── payment-integrity-workflow.json   nightly batch → Google Sheets
│   └── README.md                  integration guide (MCP + n8n)
├── architecture.drawio           editable architecture diagram (draw.io)
├── RAG.md                        retrieval layer: design + Qdrant scale-up path
├── .env.example                   OPENAI_API_KEY=, ESCALATION_WEBHOOK_URL=
├── .gitignore                     ignores .env and node_modules
└── README.md
```

---

## CLI

Each stage runs standalone — useful for verifying the pipeline without the UI.

```bash
node src/extract.js                # LLM: prose policy -> rules JSON (cached to data/extracted_rules.json)
node src/engine.js                 # deterministic engine: adjudicate all sample claims
node src/validate.js               # LLM adjudicator: first claim
node src/reconcile.js              # feedback loop: injects a synthetic conflict and reconciles it
node src/probe.js                  # probe gate: generate policy-derived probes, validate the rules
node src/eval.js                   # accuracy scorecard (engine vs LLM vs expected)
node src/eval.js --engine-only     # score the engine offline, no API calls
node src/rag.js ingest             # retrieval layer: chunk + embed + index the policy corpus
node src/rag.js route              # route each claim to its governing policy (see RAG.md)
```

---

## Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/policy` | Raw policy text |
| GET  | `/claims` | Sample claims |
| GET  | `/reimbursement` | CPT → allowed-amount table (dollar impact) |
| GET  | `/rules` | Current cached rules |
| POST | `/rules` | Save human-edited rules |
| POST | `/extract` | Run extraction agent, cache rules |
| POST | `/validate` | Adjudicate one claim through the feedback loop: `{ engine, llm, agree, status, rounds, iterations }`. Pass `forceDisagree:true` to inject a synthetic conflict for demos |
| POST | `/batch` | Adjudicate many claims at once (defaults to the sample claims): `{ summary, results }`. For schedulers / queue consumers |
| POST | `/probe` | Generate policy-derived probes and validate the rules: `{ summary, results }` |
| POST | `/eval` | Accuracy scorecard (`?engineOnly=1` to skip the LLM) |

---

## Expected demo results

| Claim | CPT | Diagnosis | Outcome | Driver |
|-------|-----|-----------|---------|--------|
| CLM-001 | 82306 | E55.9  | APPROVE | covered, first test |
| CLM-002 | 82306 | Z00.00 | DENY    | non-covered indication |
| CLM-003 | 82306 | M81.0  | DENY    | 12-month frequency exceeded |
| CLM-004 | 82306 | K90.0  | APPROVE | 3-month malabsorption exception |
| CLM-005 | 82652 | E55.9  | DENY    | 82652 not covered for this diagnosis |
| CLM-006 | 82652 | N18.4  | APPROVE | covered indication for 82652 (CKD) |
| CLM-007 | 82306 | N18.9  | APPROVE | covered, first test (CKD) |
| CLM-008 | 82306 | E55.9  | DENY    | retested 1 month later, frequency exceeded |

Totals on this set: **4 approved, 4 denied, $181.12 flagged on denials.**

The deterministic engine hits 100% on these every run. The LLM cross-check
occasionally diverges on the frequency/exception edge cases — which is exactly what
the feedback loop is there to reconcile and the review queue is there to surface.

To see the loop fire on demand, send a claim to `/validate` with `forceDisagree:true`,
or corrupt a rule in the editable panel and re-run — the policy-grounded cross-check
catches it and the loop patches it back.

---

## Integrations

The pipeline is the **brain**; integrations are the **operational fabric** around it.
See [`n8n/README.md`](n8n/README.md) for setup.

- **MCP server** (`src/mcp-server.js`, `npm run mcp`) — exposes `extract_rules`,
  `adjudicate_claim`, `validate_rules`, and `get_rules` as MCP tools, so Claude or any
  agent can drive the engine directly. Register it with Claude Desktop / Claude Code.
- **n8n workflow** (`n8n/payment-integrity-workflow.json`) — importable nightly batch:
  a schedule trigger calls `POST /batch`, which adjudicates all queued claims; the
  results are split per claim and appended to a **Google Sheet** (one row per claim:
  Date · Claim ID · Decision · Rule · Reason · Policy Reference). The app can also push
  `claim.escalated` events outbound via `ESCALATION_WEBHOOK_URL`.
- **Retrieval layer** (`src/rag.js`, [RAG.md](RAG.md)) — for large/many policies, a
  zero-infra RAG pipeline (chunk → embed → index) with hybrid routing (exact CPT filter
  first, then vector rank) that picks the governing policy before adjudication. Qdrant /
  pgvector is the documented scale-up path.

## Stack

- **Node.js + Express** — thin backend, no database, no auth, no extra services.
- **OpenAI SDK** — model `gpt-5.4-mini`, `max_completion_tokens` 1500 (2000 for probe
  generation). Each prompt file is sent as a `system` message; the payload as `user`.
- **Vanilla HTML/JS** single-page dashboard — no build step, no framework.
- API key from `.env` (`OPENAI_API_KEY`). `.env` is gitignored; only `.env.example`
  (variable name, no value) is committed.

## Notes & honest limitations

- Reimbursement amounts in `data/cpt_reimbursement.json` are illustrative; swap in a
  real fee schedule for production.
- Plain-language policy *exceptions* (e.g. the malabsorption clause) can't be fully
  parsed deterministically. The engine applies an explicit, commented clinical mapping
  (celiac/Crohn's → malabsorption). In production these would be extracted as structured
  objects rather than free text — and the "active repletion therapy" exception genuinely
  can't be decided from claim data alone, so it surfaces as a review flag.
- Rule patches proposed by the reconciliation loop are applied **locally** for that
  claim's adjudication and surfaced in the trace; they are not auto-persisted to the
  cached rule set — a human deploys them via the editable rules panel.
- The escalation email opens the local mail client via `mailto:` (zero-config for the
  demo). Swap in an SMTP/SendGrid call for true server-side sending.
