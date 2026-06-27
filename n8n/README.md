# Integrations

The adjudication pipeline is the **brain**; these integrations are the **operational
fabric** around it. The intelligence (deterministic engine, feedback loop, probe gate)
stays in the app — these just connect it to the real world.

Two layers:
- **MCP server** — exposes adjudication as agent-callable tools (the AI-platform story).
- **n8n workflow** — wraps the REST API in an operational pipeline: ingestion →
  adjudication → routing → human-in-the-loop → audit (the operations story).

---

## MCP server (agent-callable tools)

`src/mcp-server.js` exposes the pipeline over stdio so Claude — or any MCP client —
can call it as tools. It's launched on demand by the client, so it consumes nothing
until used.

**Tools**

| Tool | Does |
|------|------|
| `extract_rules` | Prose policy → structured rules (caches as the deployed rule set) |
| `adjudicate_claim` | One claim → decision via engine + policy cross-check + feedback loop |
| `validate_rules` | Run the probe gate; flag likely extraction errors |
| `get_rules` | Read the currently deployed rule set |

**Run it standalone**

```bash
npm run mcp        # speaks MCP over stdio
```

**Register with Claude Desktop** — add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "policy-to-rules": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/policy-to-rules/src/mcp-server.js"],
      "env": { "OPENAI_API_KEY": "sk-..." }
    }
  }
}
```

**Register with Claude Code**

```bash
claude mcp add policy-to-rules -- node /ABSOLUTE/PATH/policy-to-rules/src/mcp-server.js
```

Then ask: *"Extract the rules, validate them, and adjudicate this claim: …"* and Claude
drives the tools.

---

## n8n workflow (nightly batch)

`payment-integrity-workflow.json` is importable into n8n. It runs the engine on a
schedule, the way batch claim processing actually works at a payer.

**The flow**

`Nightly schedule` → `POST /batch` → `Split out each claim` → `Shape row (+ date)` → `Append to Google Sheet`

A schedule trigger calls the engine's batch endpoint, which adjudicates all queued
claims in one pass and returns a `results` array. **Split out each claim** turns that
array into one item per claim, **Shape row** builds the columns and stamps a run date,
and **Append to Google Sheet** writes one row per claim.

**Google Sheet setup (one-time)** — open the Google Sheets node, connect your Google
account, pick the spreadsheet + sheet, and set Mapping Column Mode to **Map
Automatically**. Add this header row to the sheet (exact spelling — n8n matches by name):

```
Date | Claim ID | Decision | Rule | Reason | Policy Reference
```

Each run appends one dated row per claim, building a full adjudication history.

**Run it**

```bash
# 1. start the app
node src/server.js                       # http://localhost:3000

# 2. start n8n (native, or Docker)
npx n8n                                   # or: docker run -it --rm -p 5678:5678 docker.n8n.io/n8nio/n8n
#    (if n8n is in Docker, change the HTTP node URL to http://host.docker.internal:3000)

# 3. open http://localhost:5678 → Workflows → Import from File →
#    select n8n/payment-integrity-workflow.json
```

**Test it now** — open the imported workflow and click **Execute Workflow**. It runs
immediately, you watch the nodes light up on the canvas, and it appears under
**Executions**. (Scheduled runs fire automatically at the configured hour.)

> To keep a record of automatic scheduled runs, enable **Save successful production
> executions** in the workflow's Settings.

---

## App-side hooks added for integration

| Hook | Purpose |
|------|---------|
| `POST /batch` | Adjudicate many claims at once (defaults to the sample claims); returns per-claim results + a summary. This is what the nightly schedule calls. |
| `ESCALATION_WEBHOOK_URL` | Optional outbound webhook fired on every escalation (`claim.escalated`). No-op if unset. |
| `src/mcp-server.js` | The same pipeline as MCP tools. |
