# Data360 MCP Server

Local MCP server exposing Salesforce Data Cloud headless operations as tools Claude Desktop can call directly — no Apify hop, no network overhead beyond the Salesforce calls themselves.

## Install

```bash
git clone https://github.com/pedromeneres/data360-mcp.git
cd data360-mcp
npm install
```

## Wire into Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "data360": {
      "command": "node",
      "args": ["/absolute/path/to/data360-mcp/index.js"],
      "env": {
        "SF_LOGIN_URL": "https://your-org.my.salesforce.com",
        "SF_CLIENT_ID": "<connected-app-consumer-key>",
        "SF_CLIENT_SECRET": "<connected-app-consumer-secret>",
        "SF_API_VERSION": "v64.0"
      }
    }
  }
}
```

Restart Claude Desktop. The `data360_*` tools appear in the tools panel.

## Response size management

Tool responses are slimmed by default so they fit inside Claude Desktop's per-message context:
- **List calls** return `count` + the first 25 items with just `id/name/label/status/category/createdDate/connectorType`.
- **`query_dlo`** returns `rowCount` + first 50 rows only, with metadata blocks stripped.
- **Create / get single-entity** calls drop noisy fields (`capabilities`, `fields`, `reconciliationRules`, `credentials`, `advancedAttributes`, etc.) and list what was omitted under `_omitted`.
- Final hard cap: 50,000 characters.

Pass `fullResponse: true` to any tool to bypass slimming and get the raw Salesforce body.

## Test via inspector

```bash
npx @modelcontextprotocol/inspector node ./index.js
```

Set the env vars first. Opens a local web UI for listing tools and invoking them with arbitrary params.

## Tool catalogue

All tools prefixed `data360_`:

**Auth:** `auth_probe`

**IngestApi:** `connector_create`, `connector_upload_schema`, `ingest_create_job`, `ingest_upload_csv`, `ingest_close_job`, `ingest_job_status`

**S3:** `s3_connection_create`, `s3_connection_update`, `s3_data_stream_create`

**Data streams (any type):** `data_stream_run`, `data_stream_get`, `query_dlo`

**Mapping & DMO:** `mapping_create`, `mapping_get`, `dmo_create`, `dmo_get`, `dmo_list`

**Calculated Insights:** `calculated_insight_create`, `calculated_insight_run`, `calculated_insight_status`

**Identity Resolution:** `identity_resolution_create` (rulesetId must be ≤ 4 chars), `identity_resolution_status`

**Segment:** `segment_create`, `segment_publish`, `segment_status`

**Activation:** `activation_target_create`, `data_action_create`, `activation_run`, `activation_status`

**Admin (list/get/delete across all resource types):** `dataspace_list`, `connection_*`, `data_stream_list_all`, `data_stream_delete`, `dlo_*`, `mapping_list`, `mapping_delete`, `calculated_insight_list`, `calculated_insight_delete`, `segment_list`, `segment_get`, `segment_delete`, `identity_resolution_list`, `identity_resolution_delete`, `activation_*`, `activation_target_*`, `data_action_*`, `data_action_target_*`

## License

MIT
