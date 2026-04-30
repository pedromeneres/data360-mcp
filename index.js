#!/usr/bin/env node
// Data360 MCP server — standalone, no Apify hop.
// Reuses src/actions/* directly; creds come from env vars.
//
// Env vars required:
//   SF_LOGIN_URL         e.g. https://storm-xxx.my.salesforce.com
//   SF_CLIENT_ID         Connected App consumer key
//   SF_CLIENT_SECRET     Connected App consumer secret
//   SF_API_VERSION       optional, default v64.0

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { authenticate } from './src/auth.js';
import * as ingest from './src/actions/ingest.js';
import * as mapping from './src/actions/mapping.js';
import * as identity from './src/actions/identity-resolution.js';
import * as ci from './src/actions/calculated-insight.js';
import * as segment from './src/actions/segment.js';
import * as activation from './src/actions/activation.js';
import * as s3 from './src/actions/s3.js';
import * as admin from './src/actions/admin.js';

function must(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

// Strip noisy fields so tool responses stay under Claude Desktop's per-message
// context budget. Callers who need the raw body pass fullResponse: true.
function slimResult(toolName, result) {
  if (!result || typeof result !== 'object') return result;

  // Lists — return count + a limited preview of the collection
  const LIST_KEYS = {
    dataSpaces: (r) => r.dataSpaces,
    connections: (r) => r.connections,
    dataStreams: (r) => r.dataStreams,
    dataLakeObjects: (r) => r.dataLakeObjects,
    dataModelObject: (r) => r.dataModelObject,
    dataModelObjectMappings: (r) => r.dataModelObjectMappings || r.mappings,
    calculatedInsights: (r) => r.collection?.calculatedInsights || r.calculatedInsights,
    segments: (r) => r.segments,
    identityResolutions: (r) => r.identityResolutions,
    activations: (r) => r.activations,
    activationTargets: (r) => r.activationTargets,
    dataActions: (r) => r.dataActions,
    dataActionTargets: (r) => r.dataActionTargets,
  };

  for (const [key, extract] of Object.entries(LIST_KEYS)) {
    const items = extract(result);
    if (Array.isArray(items)) {
      return {
        _type: 'list',
        count: items.length,
        items: items.slice(0, 25).map((it) => ({
          id: it.id,
          name: it.name ?? it.developerName ?? it.apiName ?? it.fullName,
          label: it.label ?? it.masterLabel ?? it.displayName,
          status: it.status ?? it.connectionStatus ?? it.segmentStatus,
          category: it.category,
          createdDate: it.createdDate,
          connectorType: it.connectorType ?? it.connectorInfo?.connectorType,
        })).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined))),
        truncated: items.length > 25,
        hint: items.length > 25
          ? `Only first 25 of ${items.length} shown. Pass fullResponse: true for all.`
          : undefined,
      };
    }
  }

  // Query API — strip metadata block, keep rows
  if (Array.isArray(result.data) && result.metadata) {
    return {
      _type: 'query',
      rowCount: result.rowCount ?? result.data.length,
      columns: Object.keys(result.metadata ?? {}),
      rows: result.data.slice(0, 50),
      truncated: result.data.length > 50,
      queryId: result.queryId,
      done: result.done,
    };
  }

  // Create / get single entity — drop noisy system fields, keep identifiers
  const NOISY = new Set([
    'capabilities', 'dataLakeFieldInfoRepresentation', 'fields',
    'dataLakeObjectInfo', 'dataSpaceInfo', 'dataspaceInfo',
    'reconciliationRules', 'sourceFields', 'mappings',
    'parameters', 'params', 'credentials', 'advancedAttributes',
    'problemRecordDataLakeObjectName', 'connectorInfo',
    'raw', 'details', 'urls',
  ]);
  const slim = {};
  for (const [k, v] of Object.entries(result)) {
    if (NOISY.has(k)) continue;
    // Skip empty arrays/objects
    if (Array.isArray(v) && v.length === 0) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    slim[k] = v;
  }

  // For create responses, include a summary of what was stripped so Claude
  // knows it can re-query with fullResponse: true if needed.
  const stripped = Object.keys(result).filter((k) => NOISY.has(k));
  if (stripped.length > 0) {
    slim._omitted = stripped;
    slim._hint = `Fields ${stripped.join(', ')} were omitted for brevity. Pass fullResponse: true if you need them.`;
  }

  return slim;
}

async function getCtx() {
  const loginUrl = must('SF_LOGIN_URL');
  const clientId = must('SF_CLIENT_ID');
  const clientSecret = must('SF_CLIENT_SECRET');
  const apiVersion = process.env.SF_API_VERSION || 'v64.0';
  const tokens = await authenticate({ loginUrl, clientId, clientSecret });
  return { ...tokens, apiVersion };
}

// Each tool: [name, description, paramsSchema, handler]
const TOOLS = [
  // --- Auth ---
  ['data360_auth_probe',
    'Verify OAuth Client Credentials → a360 token exchange. Returns core and Data Cloud instance URLs. Run this first to confirm the Connected App is set up correctly.',
    { type: 'object', properties: {} },
    async () => {
      const ctx = await getCtx();
      return { ok: true, coreInstanceUrl: ctx.coreInstanceUrl, dcInstanceUrl: ctx.dcInstanceUrl };
    }],

  // --- IngestApi connector ---
  ['data360_connector_create',
    'Create an Ingestion API connector via /ssot/connections. Returns connectorId and auto-suffixed fullName.',
    {
      type: 'object',
      required: ['name', 'label'],
      properties: {
        name: { type: 'string', description: 'Short API name (e.g., "MyConnector")' },
        label: { type: 'string', description: 'Display label' },
      },
    },
    (p, ctx) => ingest.createConnector(p, ctx)],

  ['data360_connector_upload_schema',
    'Deploy schema for an IngestApi connector via Metadata API (ExternalDataConnector XML). Takes an OpenAPI 3.0 YAML string and extracts components.schemas.*. Does NOT register the schema with the offcore ingestion service — see STATUS.md for that known gap.',
    {
      type: 'object',
      required: ['connectorName', 'connectorApiName', 'schema'],
      properties: {
        connectorName: { type: 'string', description: 'Full connector fullName (with UUID suffix)' },
        connectorApiName: { type: 'string', description: 'Short connector API name' },
        connectorLabel: { type: 'string' },
        schema: { type: 'string', description: 'OpenAPI 3.0 YAML string' },
      },
    },
    (p, ctx) => ingest.uploadSchema(p, ctx)],

  // --- IngestApi bulk ingest lifecycle ---
  ['data360_ingest_create_job',
    'Create a bulk ingestion job. Returns jobId. The connectorApiName is the SHORT name (no UUID suffix).',
    {
      type: 'object',
      required: ['connectorApiName', 'objectName'],
      properties: {
        connectorApiName: { type: 'string' },
        objectName: { type: 'string' },
        operation: { type: 'string', enum: ['upsert', 'delete'], default: 'upsert' },
      },
    },
    (p, ctx) => ingest.createJob(p, ctx)],

  ['data360_ingest_upload_csv',
    'Upload a CSV batch to an open ingestion job. CSV first row must be headers matching schema field names.',
    {
      type: 'object',
      required: ['jobId', 'csvContent'],
      properties: {
        jobId: { type: 'string' },
        csvContent: { type: 'string' },
      },
    },
    (p, ctx) => ingest.uploadCsv(p, ctx)],

  ['data360_ingest_close_job',
    'Mark job as UploadComplete so Data Cloud starts processing.',
    { type: 'object', required: ['jobId'], properties: { jobId: { type: 'string' } } },
    (p, ctx) => ingest.closeJob(p, ctx)],

  ['data360_ingest_job_status',
    'Get job status. Set pollUntilTerminal=true to wait for JobComplete/Failed/Aborted.',
    {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string' },
        pollUntilTerminal: { type: 'boolean', default: false },
        timeoutMs: { type: 'number', default: 1800000 },
      },
    },
    (p, ctx) => ingest.jobStatus(p, ctx)],

  // --- S3 connector (fully working end-to-end) ---
  ['data360_s3_connection_create',
    'Create an AwsS3 Data Cloud connection with IAM credentials. Auto-tests the connection. Use permanent IAM user keys (AKIA...), NOT SSO temp creds (ASIA...).',
    {
      type: 'object',
      required: ['name', 'label', 'bucketName', 'accessKey', 'accessSecret'],
      properties: {
        name: { type: 'string', description: 'Short connection API name' },
        label: { type: 'string', description: 'Display label' },
        bucketName: { type: 'string', description: 'S3 bucket name, no s3:// prefix' },
        parentDirectory: { type: 'string', default: '/', description: 'Path inside bucket' },
        accessKey: { type: 'string', description: 'AWS IAM access key ID (AKIA...)' },
        accessSecret: { type: 'string', description: 'AWS IAM secret access key' },
        runTest: { type: 'boolean', default: true },
      },
    },
    (p, ctx) => s3.createS3Connection(p, ctx)],

  ['data360_s3_connection_update',
    'Rotate credentials on an existing AwsS3 connection via PUT.',
    {
      type: 'object',
      required: ['connectionId', 'bucketName', 'accessKey', 'accessSecret'],
      properties: {
        connectionId: { type: 'string' },
        bucketName: { type: 'string' },
        parentDirectory: { type: 'string', default: '/' },
        accessKey: { type: 'string' },
        accessSecret: { type: 'string' },
        name: { type: 'string' },
        label: { type: 'string' },
      },
    },
    (p, ctx) => s3.updateS3Connection(p, ctx)],

  ['data360_s3_data_stream_create',
    'Create a CONNECTORSFRAMEWORK data stream on an S3 connection. Atomically creates DataStream + DLO. Field names become column names in the DLO.',
    {
      type: 'object',
      required: ['name', 'label', 'connectionName', 'dloName', 'primaryKeyField', 'fields', 'importDirectory'],
      properties: {
        name: { type: 'string', description: 'Stream API name' },
        label: { type: 'string' },
        connectionName: { type: 'string', description: 'Short connection API name (not full UUID)' },
        dloName: { type: 'string', description: 'DLO developer name with __dll suffix' },
        dloLabel: { type: 'string' },
        category: { type: 'string', enum: ['Profile', 'Engagement', 'Other'], default: 'Other' },
        primaryKeyField: { type: 'string', description: 'Name of the primary key field (must be in fields[])' },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string' },
              label: { type: 'string' },
              dataType: { type: 'string', enum: ['Text', 'Number', 'Boolean', 'DateTime', 'Date'], default: 'Text' },
              isPrimaryKey: { type: 'boolean' },
            },
          },
        },
        importDirectory: { type: 'string', description: 'Path inside bucket (e.g., "orders")' },
        fileName: { type: 'string', default: '*' },
        fileType: { type: 'string', default: 'CSV' },
        areHeadersIncludedInFile: { type: 'boolean', default: true },
        isMissingFileFailure: { type: 'boolean', default: false },
        refreshMode: { type: 'string', enum: ['UPSERT', 'TOTAL_REPLACE'], default: 'UPSERT' },
        frequencyType: { type: 'string', enum: ['HOURLY', 'DAILY', 'WEEKLY'], default: 'HOURLY' },
        dataspace: { type: 'string', default: 'default' },
        runAfterCreate: { type: 'boolean', default: false },
      },
    },
    (p, ctx) => s3.createS3DataStream(p, ctx)],

  ['data360_data_stream_run',
    'Trigger a manual refresh/pull on a data stream. Set pollUntilComplete=true to wait for lastRunStatus terminal state.',
    {
      type: 'object',
      required: ['streamName'],
      properties: {
        streamName: { type: 'string' },
        pollUntilComplete: { type: 'boolean', default: false },
        timeoutMs: { type: 'number', default: 300000 },
      },
    },
    (p, ctx) => s3.runDataStream(p, ctx)],

  ['data360_data_stream_get',
    'Get full data stream info (status, totalRecords, lastRunStatus, DLO info).',
    { type: 'object', required: ['streamName'], properties: { streamName: { type: 'string' } } },
    (p, ctx) => s3.getDataStream(p, ctx)],

  ['data360_query_dlo',
    'Run SQL against a DLO via Data Cloud Query API. Tenant-scoped, uses offcore token automatically.',
    {
      type: 'object',
      required: ['sql'],
      properties: { sql: { type: 'string', description: 'SQL SELECT against a DLO (e.g., SELECT * FROM WS_Brand__dll LIMIT 10)' } },
    },
    (p, ctx) => s3.queryDlo(p, ctx)],

  // --- DMO Mapping ---
  ['data360_mapping_create',
    'Create a DLO→DMO mapping. Dataspace goes in both query param and body (documented quirk). Primary key must be in field mappings.',
    {
      type: 'object',
      required: ['sourceObject', 'targetDmo', 'fieldMappings'],
      properties: {
        sourceObject: { type: 'string', description: 'DLO developer name (ends __dll)' },
        targetDmo: { type: 'string', description: 'DMO developer name (e.g., ssot__Individual__dlm)' },
        fieldMappings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['source', 'target'],
            properties: { source: { type: 'string' }, target: { type: 'string' } },
          },
        },
        dataspace: { type: 'string', default: 'default' },
        primaryKey: {
          type: 'object',
          properties: { source: { type: 'string' }, target: { type: 'string' } },
        },
      },
    },
    (p, ctx) => mapping.createMapping(p, ctx)],

  ['data360_mapping_get',
    'Get a DMO mapping by ID.',
    { type: 'object', required: ['mappingId'], properties: { mappingId: { type: 'string' } } },
    (p, ctx) => mapping.getMapping(p, ctx)],

  ['data360_dmo_create',
    'Create a new custom Data Model Object (DMO). Auto-suffixes with __dlm. Requires at least one field with isPrimaryKey: true. Verified live 2026-04-30.',
    {
      type: 'object',
      required: ['name', 'label', 'fields'],
      properties: {
        name: { type: 'string', description: 'Short DMO name (will become <name>__dlm)' },
        label: { type: 'string' },
        category: { type: 'string', enum: ['Profile', 'Engagement', 'Other'], default: 'Other' },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', description: 'Field API name (often ends __c)' },
              label: { type: 'string' },
              dataType: { type: 'string', enum: ['Text', 'Number', 'Boolean', 'DateTime', 'Date'], default: 'Text' },
              isPrimaryKey: { type: 'boolean' },
            },
          },
        },
        dataspace: { type: 'string', default: 'default' },
      },
    },
    (p, ctx) => mapping.createDmo(p, ctx)],

  ['data360_dmo_get',
    'Get full DMO details including all fields (System + Custom).',
    {
      type: 'object',
      required: ['dmoName'],
      properties: {
        dmoName: { type: 'string', description: 'DMO name with __dlm suffix (e.g., TestDmo__dlm)' },
        dataspace: { type: 'string', default: 'default' },
      },
    },
    (p, ctx) => mapping.getDmo(p, ctx)],

  ['data360_dmo_list',
    'List all DMOs in a dataspace.',
    {
      type: 'object',
      properties: { dataspace: { type: 'string', default: 'default' } },
    },
    (p, ctx) => mapping.listDmos(p, ctx)],

  ['data360_dmo_delete',
    'Delete a DMO by its full developer name (ends __dlm).',
    {
      type: 'object',
      required: ['dmoName'],
      properties: {
        dmoName: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
      },
    },
    (p, ctx) => admin.deleteDmo(p, ctx)],

  // ---------- Admin / CRUD ----------

  ['data360_dataspace_list',
    'List all dataspaces in the org (uses /ssot/data-spaces).',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listDataspaces(p, ctx)],

  ['data360_connection_list',
    'List connections of a given type. connectorType examples: AwsS3, IngestApi, SalesforceDotCom, SFMC.',
    {
      type: 'object',
      required: ['connectorType'],
      properties: { connectorType: { type: 'string' } },
    },
    (p, ctx) => admin.listConnections(p, ctx)],

  ['data360_connection_get',
    'Get a connection by ID (full 18-char or 15-char prefix both accepted).',
    { type: 'object', required: ['connectionId'], properties: { connectionId: { type: 'string' } } },
    (p, ctx) => admin.getConnection(p, ctx)],

  ['data360_connection_delete',
    'Delete a connection by ID.',
    { type: 'object', required: ['connectionId'], properties: { connectionId: { type: 'string' } } },
    (p, ctx) => admin.deleteConnection(p, ctx)],

  ['data360_connection_test',
    'Test a connection (validates credentials against source — works for AwsS3). Returns {success, errors[]}.',
    { type: 'object', required: ['connectionId'], properties: { connectionId: { type: 'string' } } },
    (p, ctx) => admin.testConnection(p, ctx)],

  ['data360_data_stream_list_all',
    'List all data streams in the org (paginated).',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listDataStreams(p, ctx)],

  ['data360_data_stream_delete',
    'Delete a data stream by its developer name.',
    { type: 'object', required: ['streamName'], properties: { streamName: { type: 'string' } } },
    (p, ctx) => admin.deleteDataStream(p, ctx)],

  ['data360_dlo_list',
    'List DLOs in a dataspace.',
    { type: 'object', properties: { dataspace: { type: 'string', default: 'default' } } },
    (p, ctx) => admin.listDlos(p, ctx)],

  ['data360_dlo_get',
    'Get a DLO by developer name (with __dll suffix).',
    {
      type: 'object',
      required: ['dloName'],
      properties: {
        dloName: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
      },
    },
    (p, ctx) => admin.getDlo(p, ctx)],

  ['data360_dlo_delete',
    'Delete a DLO by developer name.',
    {
      type: 'object',
      required: ['dloName'],
      properties: {
        dloName: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
      },
    },
    (p, ctx) => admin.deleteDlo(p, ctx)],

  ['data360_mapping_list',
    'List all DLO→DMO mappings for a given target DMO. Requires the DMO developer name (with __dlm suffix).',
    {
      type: 'object',
      required: ['dmoDeveloperName'],
      properties: {
        dmoDeveloperName: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
      },
    },
    (p, ctx) => admin.listMappings(p, ctx)],

  ['data360_mapping_delete',
    'Delete a DLO→DMO mapping by its ID.',
    { type: 'object', required: ['mappingId'], properties: { mappingId: { type: 'string' } } },
    (p, ctx) => admin.deleteMapping(p, ctx)],

  ['data360_calculated_insight_list',
    'List calculated insights.',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listCalculatedInsights(p, ctx)],

  ['data360_calculated_insight_delete',
    'Delete a calculated insight by ID.',
    { type: 'object', required: ['ciId'], properties: { ciId: { type: 'string' } } },
    (p, ctx) => admin.deleteCalculatedInsight(p, ctx)],

  ['data360_segment_list',
    'List all segments in the org.',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listSegments(p, ctx)],

  ['data360_segment_get',
    'Get full segment detail by ID.',
    { type: 'object', required: ['segmentId'], properties: { segmentId: { type: 'string' } } },
    (p, ctx) => admin.getSegment(p, ctx)],

  ['data360_segment_delete',
    'Delete a segment by ID.',
    { type: 'object', required: ['segmentId'], properties: { segmentId: { type: 'string' } } },
    (p, ctx) => admin.deleteSegment(p, ctx)],

  ['data360_identity_resolution_list',
    'List identity resolution rulesets.',
    { type: 'object', properties: { dataspace: { type: 'string', default: 'default' } } },
    (p, ctx) => admin.listIdentityResolutions(p, ctx)],

  ['data360_identity_resolution_delete',
    'Delete an identity resolution ruleset by ID.',
    { type: 'object', required: ['rulesetId'], properties: { rulesetId: { type: 'string' } } },
    (p, ctx) => admin.deleteIdentityResolution(p, ctx)],

  ['data360_activation_list',
    'List activations.',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listActivations(p, ctx)],

  ['data360_activation_delete',
    'Delete an activation by ID.',
    { type: 'object', required: ['activationId'], properties: { activationId: { type: 'string' } } },
    (p, ctx) => admin.deleteActivation(p, ctx)],

  ['data360_activation_target_list',
    'List activation targets.',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listActivationTargets(p, ctx)],

  ['data360_activation_target_delete',
    'Delete an activation target by ID.',
    { type: 'object', required: ['targetId'], properties: { targetId: { type: 'string' } } },
    (p, ctx) => admin.deleteActivationTarget(p, ctx)],

  ['data360_data_action_list',
    'List data actions (real-time DMO triggers).',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listDataActions(p, ctx)],

  ['data360_data_action_delete',
    'Delete a data action by ID.',
    { type: 'object', required: ['dataActionId'], properties: { dataActionId: { type: 'string' } } },
    (p, ctx) => admin.deleteDataAction(p, ctx)],

  // --- Calculated Insights ---
  ['data360_calculated_insight_create',
    'Create a Calculated Insight (SQL-based aggregate DMO). definitionType must be CALCULATED_METRIC on v64+.',
    {
      type: 'object',
      required: ['name', 'label', 'sqlExpression'],
      properties: {
        name: { type: 'string', description: 'API name (e.g., LifetimeSpend__cio)' },
        label: { type: 'string' },
        sqlExpression: { type: 'string', description: 'SQL with GROUP BY + aggregate measures ending __c' },
        outputDmo: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
        publishScheduleInterval: { type: 'string', enum: ['ONE', 'TWO', 'FOUR', 'SIX', 'TWELVE', 'TWENTYFOUR'], default: 'TWELVE' },
      },
    },
    (p, ctx) => ci.createCi(p, ctx)],

  ['data360_calculated_insight_run',
    'Trigger a CI run.',
    { type: 'object', required: ['ciId'], properties: { ciId: { type: 'string' } } },
    (p, ctx) => ci.runCi(p, ctx)],

  ['data360_calculated_insight_status',
    'Get CI status. Set pollUntilTerminal=true to wait.',
    {
      type: 'object',
      required: ['ciId'],
      properties: {
        ciId: { type: 'string' },
        pollUntilTerminal: { type: 'boolean', default: false },
        timeoutMs: { type: 'number', default: 3600000 },
      },
    },
    (p, ctx) => ci.getCiStatus(p, ctx)],

  // --- Identity Resolution ---
  ['data360_identity_resolution_create',
    'Create an Identity Resolution ruleset. Verified live 2026-04-30 — service auto-expands a single "ssot__Individual__dlm" reconciliation rule into all 4 standard rules (Individual + ContactPoint Email/Phone/Address) and generates Unified DMOs. rulesetId MUST be max 4 characters.',
    {
      type: 'object',
      required: ['rulesetId', 'label', 'reconciliationRules'],
      properties: {
        rulesetId: { type: 'string', description: 'Max 4 chars (e.g., "main", "ir01"). Hard API constraint.' },
        label: { type: 'string', description: 'Display name (no length limit)' },
        description: { type: 'string' },
        configurationType: { type: 'string', enum: ['Individual', 'Account'], default: 'Individual' },
        doesRunAutomatically: { type: 'boolean', default: false, description: 'If true, triggers run on creation and on subsequent rule/data changes' },
        matchRules: {
          type: 'array',
          description: 'Optional. Each: { label, criteria: [{ entityName, fieldName, matchMethodType: "exact"|..., caseSensitiveMatch, shouldMatchOnBlank, partyIdentificationInfo? }] }',
          items: { type: 'object' },
        },
        reconciliationRules: {
          type: 'array',
          description: 'Required, at least one. Each: { entityName (DMO with __dlm), ruleType: "MostFrequent"|"LastUpdated"|"SourceSequence", shouldIgnoreEmptyValue, fields: [], sources?: [{name: "<DLO>__dll"}] }.',
          items: { type: 'object' },
        },
        dataspace: { type: 'string', default: 'default' },
        body: { type: 'object', description: 'Pass-through full body override (takes precedence)' },
      },
    },
    (p, ctx) => identity.createRuleset(p, ctx)],

  ['data360_identity_resolution_status',
    'Poll ruleset status (rulesetStatus + lastJobStatus). Set pollUntilTerminal=true.',
    {
      type: 'object',
      required: ['rulesetId'],
      properties: {
        rulesetId: { type: 'string' },
        pollUntilTerminal: { type: 'boolean', default: false },
        timeoutMs: { type: 'number', default: 14400000 },
      },
    },
    (p, ctx) => identity.getStatus(p, ctx)],

  // --- Segment ---
  ['data360_segment_create',
    'Create a segment. Verified-working shape 2026-04-30: requires label + targetDmo (DMO with __dlm suffix). Service auto-derives apiName and SegmentOnId. Returns marketSegmentId for downstream ops.',
    {
      type: 'object',
      required: ['label', 'targetDmo'],
      properties: {
        label: { type: 'string', description: 'Display name' },
        targetDmo: { type: 'string', description: 'DMO developer name with __dlm suffix' },
        description: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
        externalTarget: { type: 'boolean', default: false, description: 'If true, rejects Unified DMOs' },
        segmentType: { type: 'string', enum: ['UI', 'Dbt', 'Lookalike'], default: 'UI' },
        segmentCreationFlow: { type: 'string', default: 'Datakit' },
        body: { type: 'object', description: 'Pass-through full body override (takes precedence)' },
      },
    },
    (p, ctx) => segment.createSegment(p, ctx)],

  ['data360_segment_publish',
    'Publish a segment.',
    { type: 'object', required: ['segmentId'], properties: { segmentId: { type: 'string' } } },
    (p, ctx) => segment.publishSegment(p, ctx)],

  ['data360_segment_status',
    'Get segment status. Uses offcore countAsync workaround for real status (core publishStatus is stuck-at-PUBLISHING — known bug).',
    {
      type: 'object',
      required: ['segmentId'],
      properties: {
        segmentId: { type: 'string' },
        marketSegmentId: { type: 'string' },
        pollUntilPublished: { type: 'boolean', default: false },
        timeoutMs: { type: 'number', default: 1800000 },
      },
    },
    (p, ctx) => segment.getSegmentStatus(p, ctx)],

  // --- Activation ---
  ['data360_activation_target_create',
    'Create activation target. Note: field names are `name` and `platformType` (not apiName/targetType).',
    {
      type: 'object',
      properties: {
        name: { type: 'string' },
        label: { type: 'string' },
        targetType: { type: 'string', description: 'platformType value (e.g., S3, SFTP)' },
        configuration: { type: 'object' },
        dataspace: { type: 'string', default: 'default' },
        connectorApiName: { type: 'string' },
      },
    },
    (p, ctx) => activation.createTarget(p, ctx)],

  ['data360_data_action_create',
    'Create a Data Action (CDC-triggered data flow from a DMO to one or more Data Action Targets). Verified 2026-04-30 — DMO must have Change Data Capture enabled or the call errors with "Data model objects that don\'t have change data feed capability can\'t be used as primary objects".',
    {
      type: 'object',
      required: ['name', 'dataActionTargetNames', 'dmoName'],
      properties: {
        name: { type: 'string', description: 'API name / developer name' },
        label: { type: 'string' },
        description: { type: 'string' },
        dataActionTargetNames: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of Data Action Target apiNames (created via data_action_target_create).',
        },
        dmoName: { type: 'string', description: 'DMO developer name with __dlm suffix (must have CDC)' },
        cdcSubscriptions: {
          type: 'array',
          items: { type: 'string', enum: ['CREATE', 'UPDATE', 'DELETE'] },
          default: ['CREATE', 'UPDATE'],
        },
        actionConditionExpression: { type: 'string' },
        dataspace: { type: 'string', default: 'default' },
        body: { type: 'object', description: 'Pass-through body override (takes precedence)' },
      },
    },
    (p, ctx) => activation.createDataAction(p, ctx)],

  ['data360_data_action_target_create',
    'Create a Data Action Target (destination for Data Actions). Distinct endpoint from activation-targets. Types: WebHook, Core (Salesforce Core org), MarketingCloudEngagement, etc. Verified 2026-04-30.',
    {
      type: 'object',
      required: ['name', 'label', 'type'],
      properties: {
        name: { type: 'string', description: 'API name' },
        label: { type: 'string' },
        type: {
          type: 'string',
          description: 'Target type: WebHook | Core | MarketingCloudEngagement | etc.',
        },
        config: {
          type: 'object',
          description: 'Type-specific config. WebHook: {targetEndpoint}. Core: {orgId, orgLabel}. SFMC: varies.',
        },
      },
    },
    (p, ctx) => admin.createDataActionTarget(p, ctx)],

  ['data360_data_action_target_list',
    'List all Data Action Targets.',
    { type: 'object', properties: {} },
    (p, ctx) => admin.listDataActionTargets(p, ctx)],

  ['data360_data_action_target_delete',
    'Delete a Data Action Target by developer name.',
    {
      type: 'object',
      required: ['targetName'],
      properties: { targetName: { type: 'string' } },
    },
    (p, ctx) => admin.deleteDataActionTarget(p, ctx)],

  ['data360_activation_run',
    'Run activation (publishes parent segment to fire attached activations).',
    {
      type: 'object',
      required: ['activationId'],
      properties: {
        activationId: { type: 'string' },
        segmentApiName: { type: 'string' },
      },
    },
    (p, ctx) => activation.runActivation(p, ctx)],

  ['data360_activation_status',
    'Get activation status. Poll for terminal states.',
    {
      type: 'object',
      required: ['activationId'],
      properties: {
        activationId: { type: 'string' },
        pollUntilTerminal: { type: 'boolean', default: false },
        timeoutMs: { type: 'number', default: 3600000 },
      },
    },
    (p, ctx) => activation.getActivationStatus(p, ctx)],
];

const server = new Server(
  { name: 'data360-mcp', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(([name, description, inputSchema]) => ({ name, description, inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  const tool = TOOLS.find((t) => t[0] === name);
  if (!tool) {
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  }
  const [, , , handler] = tool;

  // Pull fullResponse out before forwarding so handlers don't see it.
  const { fullResponse, ...handlerArgs } = args;

  try {
    const ctx = name === 'data360_auth_probe' ? null : await getCtx();
    const result = await handler(handlerArgs, ctx);
    const output = fullResponse ? result : slimResult(name, result);
    const json = JSON.stringify(output, null, 2);
    // Guard: truncate at ~50KB even with slim. Claude Desktop chokes past this.
    const MAX = 50_000;
    const text = json.length > MAX
      ? json.slice(0, MAX) + `\n\n... [truncated at ${MAX} chars of ${json.length}. Use narrower query / params.]`
      : json;
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    const payload = {
      error: err.message,
      status: err.status ?? null,
      body: err.body ?? null,
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
