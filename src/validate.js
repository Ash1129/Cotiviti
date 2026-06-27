import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import openai from './openai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function stripFences(text) {
  return text.replace(/^```(?:json)?\n?/m, '').replace(/\n?```$/m, '').trim();
}

export async function validateClaim(rules, claim) {
  const systemPrompt = fs.readFileSync(path.join(root, 'prompts/validate_claim.md'), 'utf8')
    .split('---\n')[1].trim();

  const userMessage = JSON.stringify({ rules, claim });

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
    throw new Error(`Validation agent returned invalid JSON: ${raw}`);
  }
}

// Independent cross-check: adjudicate from the POLICY prose, not the extracted
// rules. Because it doesn't share the rules artifact with the engine, a
// disagreement between the two genuinely signals a possible extraction error —
// closing the shared blind spot of comparing two readers of the same rules.
export async function validateClaimFromPolicy(policy, claim) {
  const systemPrompt = fs.readFileSync(path.join(root, 'prompts/validate_from_policy.md'), 'utf8')
    .split('---\n')[1].trim();

  const userMessage = JSON.stringify({ policy, claim });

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
    throw new Error(`Policy cross-check returned invalid JSON: ${raw}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rulesPath = path.join(root, 'data/extracted_rules.json');
  if (!fs.existsSync(rulesPath)) {
    console.error('No extracted_rules.json found. Run src/extract.js first.');
    process.exit(1);
  }
  const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  const claims = JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8'));
  const result = await validateClaim(rules, claims[0]);
  console.log(JSON.stringify(result, null, 2));
}
