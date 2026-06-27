# Retrieval layer (RAG) — lightweight POC + scale-up path

A claim must be matched to the **right policy and section** before it's adjudicated.
With one short policy that's trivial; with large policies (>500 pages) or many
policies, it becomes a retrieval problem. This is a **zero-infra** implementation of
the standard RAG ingestion pipeline that solves it.

## Where it sits — in front of the engine, not instead of it

```
Policies ─▶ [ingest → parse → chunk → enrich → embed → index]   ← src/rag.js (this layer)
                                  │
Claim ────▶ retrieve governing policy / section ─▶ extract rules ─▶ ENGINE decides
                                                                     (deterministic, auditable)
```

**Retrieval finds the right rules; the engine still makes the decision.** This keeps
RAG's good properties (external, updatable knowledge; grounded, cited answers) without
letting fuzzy similarity search decide whether to pay a claim.

## The pipeline (maps 1:1 to the standard diagram)

| Standard RAG step | `src/rag.js` |
|---|---|
| 1. Ingest & load | `loadDocuments()` — reads `data/sample_policy.md` + every `data/policies/*.md` |
| 2. Parse & clean | markdown/plain-text read; title + policy id extracted |
| 3. Chunk | `chunkDocument()` — section-aware split on headings, then overlap-window long sections |
| 4. Enrich metadata | each chunk tagged with `source`, `policy_id`, `title`, `section` |
| 5. Embed | `embed()` — OpenAI `text-embedding-3-small` |
| 6. Index & store | written to `data/policy_index.json` (the local "vector DB") |
| Retrieval | `retrieve(query, k)` — cosine similarity in code; `routeClaim(claim)` for routing |

## Run it

```bash
node src/rag.js ingest                       # build the index (chunk -> embed -> store)
node src/rag.js query "MRI of the lower back" # top-k chunks across all policies
node src/rag.js route                         # route each sample claim to its governing policy
```

The corpus ships with three policies (Vitamin D `LAB-0042`, Lipid panel `LAB-0088`,
MRI lumbar `RAD-0203`) so routing has something real to choose between — a vitamin D
query lands on LAB-0042, a lipid query on LAB-0088, an MRI query on RAD-0203.

## Deliberate deviations from "textbook" RAG

- **Local JSON store, cosine in code** — no Pinecone/Qdrant/pgvector. Fine for a POC;
  the chunks + embeddings live in `data/policy_index.json`.
- **Structured-first hybrid — and it's not optional.** For claim→policy routing the
  strongest key is structured (CPT code, payer, line of business), which is *exact and
  auditable* — better than semantic similarity. This isn't theoretical: vector-*only*
  routing in this very repo sent every CPT-82306 (vitamin D) claim to the **lipid** policy,
  because an embedding model doesn't know `82306` means vitamin D. So `routeClaim()`
  filters to policies that actually mention the claim's CPT (an exact "where"), then uses
  the vector score to rank sections within that candidate set. Vector search earns its
  place for the fuzzy part (which *section*, or free-text claim notes with no clean code),
  not for picking the policy.
- **Retrieval never decides.** It selects the policy/section; the deterministic engine
  adjudicates.

## Why this matters at >500 pages (the two payoffs)

1. **Extraction scaling.** `extract.js` currently sends the whole policy to the LLM in one
   call — fine for 2 pages, impossible for 500. Chunking lets you extract rules
   **section by section** instead.
2. **Routing at scale.** With thousands of policies, you can't try them all; you retrieve
   the candidate policy/section for each claim, then extract + adjudicate.

## Future scope — Qdrant (or pgvector)

The local JSON store is the only thing that changes; the pipeline stays identical.

- **Ingest:** instead of writing `policy_index.json`, **upsert** each chunk as a Qdrant
  *point* — the embedding as the vector, and `{ policy_id, source, section, effective_date }`
  as the **payload**.
- **Retrieve:** call Qdrant `search` with the query embedding and `limit: k`. Crucially,
  add a **payload filter** (e.g. `cpt_code == "82306"`) so you get the **hybrid**:
  structured pre-filter + vector ranking, server-side.
- **Why Qdrant:** persistent, scales to millions of chunks, metadata filtering, and
  approximate-nearest-neighbor search far faster than scanning a JSON file. `pgvector` is
  the same idea inside Postgres if you'd rather not run another service.
- **What stays the same:** chunking, metadata schema, the embedding model, and the rule
  that retrieval feeds the engine rather than replacing it. Swapping the store is a
  localized change to the index/retrieve functions — the rest of the system doesn't move.

In short: this POC proves the *pattern* end-to-end; going to Qdrant is a storage swap, not
a redesign.
