import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import openai from './openai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function stripFences(text) {
  return text.replace(/^```(?:json)?\n?/m, '').replace(/\n?```$/m, '').trim();
}

export async function extractRules(policyText) {
  const systemPrompt = fs.readFileSync(path.join(root, 'prompts/extract_rules.md'), 'utf8')
    .split('---\n')[1].trim();

  const response = await openai.chat.completions.create({
    model: 'gpt-5.4-mini',
    max_completion_tokens: 1500,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: policyText },
    ],
  });

  const raw = response.choices[0].message.content;
  try {
    return JSON.parse(stripFences(raw));
  } catch (err) {
    throw new Error(`Extraction agent returned invalid JSON: ${raw}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const policy = fs.readFileSync(path.join(root, 'data/sample_policy.md'), 'utf8');
  const rules = await extractRules(policy);
  const outPath = path.join(root, 'data/extracted_rules.json');
  fs.writeFileSync(outPath, JSON.stringify(rules, null, 2));
  console.log(JSON.stringify(rules, null, 2));
}
