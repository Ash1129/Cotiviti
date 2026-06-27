// MCP server: exposes the adjudication pipeline as agent-callable tools over stdio.
//
// The same engine, feedback loop, and probe gate that power the web app become
// first-class tools that Claude (or any MCP client) can orchestrate directly:
//   extract_rules     — prose policy  -> structured rules
//   adjudicate_claim  — claim         -> decision (deterministic engine + policy cross-check + feedback loop)
//   validate_rules    — rules         -> probe-gate report
//   get_rules         — read the currently deployed rule set
//
// Launched on demand by the MCP client (not a long-running server you start yourself),
// so it consumes nothing until a tool is called.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { extractRules } from './extract.js';
import { adjudicateWithFeedback } from './reconcile.js';
import { runProbeGate } from './probe.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rulesPath = path.join(root, 'data/extracted_rules.json');
const policyPath = path.join(root, 'data/sample_policy.md');

const readPolicy = () => fs.readFileSync(policyPath, 'utf8');
const loadRules = () => (fs.existsSync(rulesPath) ? JSON.parse(fs.readFileSync(rulesPath, 'utf8')) : null);
const asText = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const asError = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });

const server = new McpServer({ name: 'policy-to-rules', version: '1.0.0' });

server.registerTool(
  'extract_rules',
  {
    title: 'Extract claim-editing rules from policy',
    description:
      'Run the extraction agent on a written payer medical policy and return structured, machine-readable claim-editing rules. Caches the result as the deployed rule set. If no policy text is given, uses the bundled sample policy.',
    inputSchema: { policy: z.string().optional().describe('Policy prose. Omit to use the bundled sample policy.') },
  },
  async ({ policy }) => {
    try {
      const rules = await extractRules(policy || readPolicy());
      fs.writeFileSync(rulesPath, JSON.stringify(rules, null, 2));
      return asText(rules);
    } catch (err) {
      return asError(`extract_rules failed: ${err.message}`);
    }
  }
);

server.registerTool(
  'adjudicate_claim',
  {
    title: 'Adjudicate a claim',
    description:
      'Decide a single claim through the full pipeline: the deterministic engine adjudicates the rules, an independent LLM cross-checks against the policy, and a bounded feedback loop reconciles any disagreement. Returns the decision, status (converged | reconciled | escalated), and the reconciliation trace.',
    inputSchema: {
      claim: z
        .object({
          claim_id: z.string(),
          cpt_code: z.string(),
          diagnosis_codes: z.array(z.string()),
          date_of_service: z.string().describe('YYYY-MM-DD'),
          prior_test_date: z.string().nullable().optional().describe('YYYY-MM-DD or null'),
        })
        .describe('The claim to adjudicate.'),
      forceDisagree: z.boolean().optional().describe('Inject a synthetic engine/LLM conflict to demonstrate the feedback loop.'),
    },
  },
  async ({ claim, forceDisagree }) => {
    try {
      const rules = loadRules();
      if (!rules) return asError('No rules deployed. Call extract_rules first.');
      const result = await adjudicateWithFeedback({
        policy: readPolicy(),
        rules,
        claim,
        forceDisagree: !!forceDisagree,
      });
      return asText(result);
    } catch (err) {
      return asError(`adjudicate_claim failed: ${err.message}`);
    }
  }
);

server.registerTool(
  'validate_rules',
  {
    title: 'Validate the deployed rules against the policy',
    description:
      'Run the probe gate: an LLM generates policy-grounded boundary test claims with expected outcomes, the engine runs them, and any mismatch flags a likely extraction error — independent of the rules themselves. Returns a pass/flag report.',
    inputSchema: {},
  },
  async () => {
    try {
      const rules = loadRules();
      if (!rules) return asError('No rules deployed. Call extract_rules first.');
      return asText(await runProbeGate(rules, readPolicy()));
    } catch (err) {
      return asError(`validate_rules failed: ${err.message}`);
    }
  }
);

server.registerTool(
  'get_rules',
  {
    title: 'Get the deployed rule set',
    description: 'Return the structured rules currently deployed to the engine.',
    inputSchema: {},
  },
  async () => {
    const rules = loadRules();
    return rules ? asText(rules) : asError('No rules deployed. Call extract_rules first.');
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('policy-to-rules MCP server ready (stdio).');
