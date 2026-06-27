// Lightweight RAG retrieval layer (zero infra).
//
// Implements the standard ingestion pipeline — ingest -> parse -> chunk -> enrich
// metadata -> embed -> index — but stores the index in a local JSON file and does
// cosine similarity in code, instead of a vector DB (Pinecone/Qdrant/pgvector).
//
// This sits IN FRONT OF the engine: at claim time it RETRIEVES the governing
// policy/section; the deterministic engine still makes the decision. Retrieval
// finds the right rules; it does not decide the claim. For one tiny policy this is
// overkill — it earns its place when you have large or many policies. See RAG.md.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import openai from './openai.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = path.join(root, 'data/policy_index.json');
const EMBED_MODEL = 'text-embedding-3-small';

// ---- 1-2. ingest & parse -------------------------------------------------
// Pull the bundled sample policy plus every file in data/policies/.
function loadDocuments() {
  const docs = [];
  const samplePath = path.join(root, 'data/sample_policy.md');
  if (fs.existsSync(samplePath)) {
    docs.push({ source: 'sample_policy.md', text: fs.readFileSync(samplePath, 'utf8') });
  }
  const dir = path.join(root, 'data/policies');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.md'))) {
      docs.push({ source: f, text: fs.readFileSync(path.join(dir, f), 'utf8') });
    }
  }
  return docs;
}

// ---- 3-4. chunk & enrich metadata ---------------------------------------
// Split on markdown headings (section-aware), then window long sections with
// overlap. Each chunk is tagged with its source file, policy id, and section.
function splitWithOverlap(text, size = 900, overlap = 150) {
  if (text.length <= size) return [text];
  const out = [];
  for (let i = 0; i < text.length; i += size - overlap) out.push(text.slice(i, i + size));
  return out;
}

function chunkDocument(doc) {
  const lines = doc.text.split('\n');
  const policyId = (doc.text.match(/\b([A-Z]{2,4}-\d{3,4})\b/) || [])[1] || doc.source;
  const title =
    (doc.text.match(/^#\s+(.+)$/m) || [])[1] ||
    (doc.text.match(/^Policy:\s*(.+)$/m) || [])[1] ||
    doc.source;

  const sections = [];
  let cur = { heading: title, body: [] };
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      if (cur.body.join('').trim()) sections.push(cur);
      cur = { heading: line.replace(/^#{1,6}\s/, '').trim(), body: [] };
    } else {
      cur.body.push(line);
    }
  }
  if (cur.body.join('').trim()) sections.push(cur);

  const chunks = [];
  for (const s of sections) {
    const body = s.body.join('\n').trim();
    if (!body) continue;
    splitWithOverlap(body).forEach((piece, i) => {
      chunks.push({
        id: `${doc.source}#${s.heading}#${i}`,
        source: doc.source,
        policy_id: policyId,
        title,
        section: s.heading,
        text: `${title} — ${s.heading}\n${piece}`,
      });
    });
  }
  return chunks;
}

// ---- 5. embed ------------------------------------------------------------
async function embed(texts) {
  const res = await openai.embeddings.create({ model: EMBED_MODEL, input: texts });
  return res.data.map((d) => d.embedding);
}

// ---- 6. index & store ----------------------------------------------------
export async function ingest() {
  const docs = loadDocuments();
  const chunks = docs.flatMap(chunkDocument);
  const vectors = await embed(chunks.map((c) => c.text));
  chunks.forEach((c, i) => (c.embedding = vectors[i]));
  const index = { model: EMBED_MODEL, dim: vectors[0].length, built_at: new Date().toISOString(), chunks };
  fs.writeFileSync(indexPath, JSON.stringify(index));
  return { documents: docs.length, chunks: chunks.length, dim: index.dim };
}

// ---- retrieval -----------------------------------------------------------
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function loadIndex() {
  if (!fs.existsSync(indexPath)) throw new Error('No index found. Run: node src/rag.js ingest');
  return JSON.parse(fs.readFileSync(indexPath, 'utf8'));
}

export async function retrieve(query, k = 3) {
  const index = loadIndex();
  const [qv] = await embed([query]);
  return index.chunks
    .map((c) => ({ score: cosine(qv, c.embedding), source: c.source, policy_id: c.policy_id, section: c.section, text: c.text }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

// Route a claim to its governing policy/section — HYBRID retrieval.
// A CPT code is a structured key the embedding model doesn't understand
// semantically (vector-only routing sends "82306" to the wrong policy). So we
// first pre-filter to policies that actually mention the claim's CPT (an exact,
// auditable "where"), then use the vector score to rank sections within that
// candidate set. This is the structured-first hybrid from RAG.md.
export async function routeClaim(claim) {
  const index = loadIndex();
  const cpt = String(claim.cpt_code);

  const candidateSources = new Set(index.chunks.filter((c) => c.text.includes(cpt)).map((c) => c.source));
  const pool = candidateSources.size ? index.chunks.filter((c) => candidateSources.has(c.source)) : index.chunks;

  const query = `Coverage and frequency for CPT ${cpt}, diagnoses ${(claim.diagnosis_codes || []).join(', ')}`;
  const [qv] = await embed([query]);
  const top = pool
    .map((c) => ({ score: cosine(qv, c.embedding), policy_id: c.policy_id, source: c.source, section: c.section }))
    .sort((a, b) => b.score - a.score)[0];

  return {
    claim_id: claim.claim_id,
    routed_to: top.policy_id,
    section: top.section,
    score: Number(top.score.toFixed(3)),
    matched_by: candidateSources.size ? 'cpt-filter + vector' : 'vector only (no CPT match)',
  };
}

// ---- CLI -----------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('rag.js')) {
  const [cmd, ...rest] = process.argv.slice(2);

  if (cmd === 'ingest') {
    const r = await ingest();
    console.log(`Indexed ${r.chunks} chunks from ${r.documents} documents (dim ${r.dim}) -> data/policy_index.json`);
  } else if (cmd === 'query') {
    const q = rest.join(' ');
    const hits = await retrieve(q, 3);
    console.log(`Query: "${q}"\n`);
    hits.forEach((h, i) => console.log(`${i + 1}. [${h.score.toFixed(3)}] ${h.policy_id} · ${h.section}\n   ${h.text.split('\n')[1].slice(0, 90)}…\n`));
  } else if (cmd === 'route') {
    const claims = JSON.parse(fs.readFileSync(path.join(root, 'data/sample_claims.json'), 'utf8'));
    console.log('Routing each sample claim to its governing policy (retrieval, not decision):\n');
    for (const c of claims) {
      const r = await routeClaim(c);
      console.log(`  ${r.claim_id}  CPT ${c.cpt_code.padEnd(6)} -> ${r.routed_to.padEnd(9)} · ${r.section}  (score ${r.score})`);
    }
  } else {
    console.log('Usage: node src/rag.js <ingest | query "text" | route>');
  }
}
