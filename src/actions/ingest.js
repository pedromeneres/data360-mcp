// Data360 Apify Actor — Ingestion + Connector Provisioning

import { request, pollUntil } from '../http.js';
import { deployMetadata } from '../metadata-deploy.js';

/**
 * Minimal OpenAPI 3.0 YAML parser — pulls components.schemas.<Name>.properties.
 * Not a full YAML parser; handles the subset Data Cloud accepts for ingestion
 * schema files (flat object types, no refs, no nesting deeper than properties).
 */
function parseOpenApiSchemas(yaml) {
  const lines = yaml.split(/\r?\n/);
  let inSchemas = false;
  let currentObj = null;
  let inProps = false;
  let currentField = null;
  const objects = {}; // name -> { required: [], fields: {name: type} }

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;

    if (/^\s{0,2}components:/.test(line)) { inSchemas = false; continue; }
    if (/^\s{2,4}schemas:/.test(line)) { inSchemas = true; continue; }
    if (!inSchemas) continue;

    // "    ObjectName:" (4 or 6 spaces for the object name, under schemas)
    const objMatch = line.match(/^\s{4,6}([A-Za-z_][A-Za-z0-9_]*):\s*$/);
    if (objMatch && !inProps) {
      currentObj = objMatch[1];
      objects[currentObj] = { required: [], fields: {} };
      inProps = false;
      currentField = null;
      continue;
    }

    if (/^\s{6,8}required:/.test(line)) continue;
    const reqItem = line.match(/^\s{8,10}-\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (reqItem && currentObj) { objects[currentObj].required.push(reqItem[1]); continue; }
    if (/^\s{6,8}properties:/.test(line)) { inProps = true; continue; }
    if (/^\s{6,8}type:/.test(line)) continue; // object-level type

    if (inProps) {
      const fieldMatch = line.match(/^\s{8,10}([A-Za-z_][A-Za-z0-9_]*):\s*$/);
      if (fieldMatch && currentObj) {
        currentField = fieldMatch[1];
        objects[currentObj].fields[currentField] = 'Text';
        continue;
      }
      const typeMatch = line.match(/^\s{10,12}type:\s*([A-Za-z_]+)/);
      const formatMatch = line.match(/^\s{10,12}format:\s*([A-Za-z_-]+)/);
      if ((typeMatch || formatMatch) && currentField && currentObj) {
        const t = typeMatch?.[1];
        const f = formatMatch?.[1];
        let dt = 'Text';
        if (f === 'date-time') dt = 'DateTime';
        else if (f === 'date') dt = 'Date';
        else if (t === 'number' || t === 'integer') dt = 'Number';
        else if (t === 'boolean') dt = 'Boolean';
        objects[currentObj].fields[currentField] = dt;
      }
    }
  }

  return objects;
}

function buildExternalDataConnectorXml({ connectorName, connectorLabel, connectorApiName, objects }) {
  const objectsXml = Object.entries(objects).map(([objName, def]) => {
    const fieldsXml = Object.entries(def.fields).map(([fieldName, datatype]) => `
        <externalDataTranFields>
            <fullName>${fieldName}</fullName>
            <datatype>${datatype}</datatype>
            <masterLabel>${fieldName}</masterLabel>
        </externalDataTranFields>`).join('');
    return `
    <externalDataTranObjects>
        <fullName>${objName}</fullName>
        <availabilityStatus>Available</availabilityStatus>
        <creationType>Custom</creationType>
        <masterLabel>${objName}</masterLabel>
        <objectCategory>Salesforce_SFDCReferenceModel_0_93.Related</objectCategory>${fieldsXml}
    </externalDataTranObjects>`;
  }).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<ExternalDataConnector xmlns="http://soap.sforce.com/2006/04/metadata">
    <dataConnectionStatus>Connected</dataConnectionStatus>
    <dataConnectorConfiguration>${connectorApiName}</dataConnectorConfiguration>
    <dataConnectorType>IngestApi</dataConnectorType>
    <dataPlatform>Ingest_Api</dataPlatform>${objectsXml}
    <masterLabel>${connectorLabel}</masterLabel>
</ExternalDataConnector>`;
}

function buildPackageXml(connectorName, apiVersion) {
  const v = apiVersion.replace(/^v/i, '');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Package xmlns="http://soap.sforce.com/2006/04/metadata">
 <types>
  <members>${connectorName}</members>
  <name>ExternalDataConnector</name>
 </types>
 <version>${v}</version>
</Package>`;
}

/**
 * Create a data stream (generic). Endpoint verified 2026-04-30.
 * POST /services/data/vXX/ssot/data-streams — core token.
 *
 * Pass-through `body` param for flexibility; shape varies by connector type.
 */
export async function createDataStream(params, ctx) {
  const { body: bodyOverride, dataspace } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!bodyOverride) {
    throw new Error('createDataStream requires params.body (capture from UI DevTools and pass through)');
  }

  const qs = dataspace ? `?dataspace=${encodeURIComponent(dataspace)}` : '';
  const res = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-streams${qs}`,
    token: coreAccessToken,
    body: bodyOverride,
  });
  return res.data;
}

export async function listDataStreams(params, ctx) {
  const { dataspace = 'default' } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;
  const res = await request({
    method: 'GET',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-streams?dataspace=${encodeURIComponent(dataspace)}`,
    token: coreAccessToken,
  });
  return res.data;
}

/**
 * Create Ingestion API connection via Connect API.
 * Endpoint: POST /services/data/{apiVersion}/ssot/connections
 * Token: core access token
 * connectorType must be exactly "IngestApi" (verified 2026-04-30 against live tenant).
 *
 * Response includes: id, name (auto-suffixed with UUID), label, connectorType,
 * status (CONNECTED on success), tenantSpecificEndpoint.
 */
export async function createConnector(params, ctx) {
  const { name, label } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!name || !label) {
    throw new Error('createConnector requires params: { name, label }');
  }

  const res = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/connections`,
    token: coreAccessToken,
    body: {
      connectorType: 'IngestApi',
      name,
      label,
    },
  });

  return {
    connectorId: res.data.id,
    name: res.data.name,
    label: res.data.label,
    connectorType: res.data.connectorType,
    status: res.data.status,
    tenantSpecificEndpoint: res.data.tenantSpecificEndpoint,
  };
}

/**
 * Upload OpenAPI schema to an Ingestion API connector.
 *
 * Data Cloud has no REST endpoint for schema upload — the Setup UI uses an
 * Aura controller (CdpSetup.upsertExternalDataTranObjectsIngestionApi) that
 * requires a Lightning session cookie (no headless OAuth path).
 *
 * The sanctioned headless path is the Metadata API: deploy the schema as
 * ExternalDataTranObject/ExternalDataTranField under the connector's
 * ExternalDataConnector. Verified 2026-04-30 against live tenant.
 *
 * Params:
 *   connectorApiName — short API name (e.g., "Data360_Ingest_Connector")
 *   connectorName — full metadata fullName (e.g., "Data360_Ingest_Connector_052e7748_..."),
 *     as returned by connector-create in the `name` field
 *   connectorLabel — display label
 *   schema — OpenAPI YAML string defining `components.schemas.*`
 */
export async function uploadSchema(params, ctx) {
  const { connectorName, connectorApiName, connectorLabel = 'Ingestion Connector', schema } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!connectorName || !connectorApiName || !schema) {
    throw new Error('uploadSchema requires: { connectorName (fullName), connectorApiName (short name), connectorLabel, schema (OpenAPI YAML) }');
  }

  const objects = parseOpenApiSchemas(schema);
  if (Object.keys(objects).length === 0) {
    throw new Error('No objects parsed from schema. Expected OpenAPI 3.0 with components.schemas.*');
  }

  const connectorXml = buildExternalDataConnectorXml({
    connectorName, connectorLabel, connectorApiName, objects,
  });
  const packageXml = buildPackageXml(connectorName, apiVersion);

  const result = await deployMetadata({
    coreInstanceUrl,
    coreAccessToken,
    apiVersion,
    files: [
      { path: 'package.xml', content: packageXml },
      { path: `externalDataConnectors/${connectorName}.externalDataConnector`, content: connectorXml },
    ],
  });

  return {
    connectorName,
    connectorApiName,
    objects: Object.entries(objects).map(([name, def]) => ({
      name,
      fieldCount: Object.keys(def.fields).length,
      fields: def.fields,
    })),
    deployId: result.id,
    deployStatus: result.status,
    success: result.success,
    errors: result.errors,
  };
}

/**
 * §1.3 — Create ingestion job
 * Endpoint: POST /api/v1/ingest/jobs
 * Token: offcore DC token
 * Base URL: dcInstanceUrl (the c360a.salesforce.com tenant URL)
 *
 * Default operation: "upsert"
 */
export async function createJob(params, ctx) {
  const { connectorApiName, objectName, operation = 'upsert' } = params;
  const { dcAccessToken, dcInstanceUrl } = ctx;

  if (!connectorApiName || !objectName) {
    throw new Error('createJob requires params: { connectorApiName (short name, e.g. "Data360_Ingest_Connector"), objectName, operation? }');
  }

  const path = '/api/v1/ingest/jobs';

  const res = await request({
    method: 'POST',
    baseUrl: dcInstanceUrl,
    path,
    token: dcAccessToken,
    body: {
      object: objectName,
      sourceName: connectorApiName,
      operation,
    },
  });

  return {
    jobId: res.data.id,
    operation: res.data.operation,
    object: res.data.object,
    sourceName: res.data.sourceName,
    state: res.data.state,
    contentType: res.data.contentType,
    apiVersion: res.data.apiVersion,
    createdDate: res.data.createdDate,
  };
}

/**
 * §1.3 — Upload CSV batch
 * Endpoint: PUT /api/v1/ingest/jobs/{jobId}/batches
 * Token: offcore DC token
 * Content-Type: text/csv
 *
 * CSV must have header row matching schema field developer names.
 * Max 150MB per batch; recommended max 32MB.
 */
export async function uploadCsv(params, ctx) {
  const { jobId, csvContent } = params;
  const { dcAccessToken, dcInstanceUrl } = ctx;

  if (!jobId || !csvContent) {
    throw new Error('uploadCsv requires params: { jobId, csvContent }');
  }

  const path = `/api/v1/ingest/jobs/${jobId}/batches`;

  const res = await request({
    method: 'PUT',
    baseUrl: dcInstanceUrl,
    path,
    token: dcAccessToken,
    body: csvContent,
    contentType: 'text/csv',
  });

  return {
    jobId,
    batchUploaded: true,
    response: res.data,
  };
}

/**
 * §1.3 — Close job (signal UploadComplete)
 * Endpoint: PATCH /api/v1/ingest/jobs/{jobId}
 * Token: offcore DC token
 * Body: { "state": "UploadComplete" }
 */
export async function closeJob(params, ctx) {
  const { jobId } = params;
  const { dcAccessToken, dcInstanceUrl } = ctx;

  if (!jobId) {
    throw new Error('closeJob requires params: { jobId }');
  }

  const path = `/api/v1/ingest/jobs/${jobId}`;

  const res = await request({
    method: 'PATCH',
    baseUrl: dcInstanceUrl,
    path,
    token: dcAccessToken,
    body: {
      state: 'UploadComplete',
    },
  });

  return {
    jobId,
    state: res.data.state,
    closed: true,
  };
}

/**
 * §1.3 — Get job status (with optional polling)
 * Endpoint: GET /api/v1/ingest/jobs/{jobId}
 * Token: offcore DC token
 *
 * If pollUntilTerminal = true, polls until state in {JobComplete, Failed, Aborted}.
 * Terminal states: JobComplete (success), Failed, Aborted.
 * Non-terminal: Open, UploadComplete, InProgress.
 *
 * Default timeout: 30 minutes (per §1.3 recommended polling).
 */
export async function jobStatus(params, ctx) {
  const { jobId, pollUntilTerminal = false, timeoutMs = 30 * 60_000 } = params;
  const { dcAccessToken, dcInstanceUrl } = ctx;

  if (!jobId) {
    throw new Error('jobStatus requires params: { jobId, pollUntilTerminal?, timeoutMs? }');
  }

  const path = `/api/v1/ingest/jobs/${jobId}`;

  const fetchStatus = async () => {
    const res = await request({
      method: 'GET',
      baseUrl: dcInstanceUrl,
      path,
      token: dcAccessToken,
    });
    return res.data;
  };

  if (!pollUntilTerminal) {
    // Single fetch
    const job = await fetchStatus();
    return {
      jobId,
      state: job.state,
      job,
    };
  }

  // Poll until terminal
  const terminalStates = ['JobComplete', 'Failed', 'Aborted'];
  const isDone = (job) => terminalStates.includes(job.state);

  const finalJob = await pollUntil({
    fn: fetchStatus,
    isDone,
    timeoutMs,
    intervalMs: 5000, // 5s initial poll, exponential backoff handled by pollUntil's sleep
  });

  return {
    jobId,
    state: finalJob.state,
    terminal: true,
    success: finalJob.state === 'JobComplete',
    job: finalJob,
  };
}
