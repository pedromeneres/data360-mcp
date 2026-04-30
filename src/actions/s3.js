// Data360 Apify Actor — AWS S3 connector + CONNECTORSFRAMEWORK data stream
//
// Fully headless end-to-end pipeline verified 2026-04-30:
//   s3-connection-create → s3-data-stream-create → data-stream-run → query DLO
//
// Slackbot-confirmed canonical payload (field names, creds shape) live-tested
// against ws-datacloud-demo bucket in eu-west-1.

import { request, pollUntil } from '../http.js';

/**
 * Create an AwsS3 connection on the core org.
 * Endpoint: POST /services/data/{apiVersion}/ssot/connections
 *
 * Auth caveat: Data Cloud's AwsS3 connector accepts `accessKey` + `accessSecret`
 * from a permanent IAM user (keys starting `AKIA`). It does NOT accept SSO/STS
 * temporary credentials (`ASIA...` with session token) — those will fail the
 * authentication test because there's no `sessionToken` credential slot.
 *
 * Do NOT send `authenticationOption` as a credential — it's server-assigned
 * to `accessKeyAndSecret` when accessKey+accessSecret are present.
 *
 * Params:
 *   name          — short API name (e.g., "WS_S3_Conn")
 *   label         — display label
 *   bucketName    — S3 bucket name (no `s3://` prefix)
 *   parentDirectory — path inside bucket, default "/"
 *   accessKey     — AWS IAM access key ID (AKIA...)
 *   accessSecret  — AWS IAM secret access key
 *   runTest       — if true, call actions/test after create and wait for success
 */
export async function createS3Connection(params, ctx) {
  const { name, label, bucketName, parentDirectory = '/', accessKey, accessSecret, runTest = true } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!name || !label || !bucketName || !accessKey || !accessSecret) {
    throw new Error('createS3Connection requires: { name, label, bucketName, accessKey, accessSecret, parentDirectory? }');
  }

  const body = {
    connectorType: 'AwsS3',
    name,
    label,
    parameters: [
      { paramName: 'bucketName', value: bucketName },
      { paramName: 'parentDirectory', value: parentDirectory },
    ],
    credentials: [
      { paramName: 'accessKey', value: accessKey },
      { paramName: 'accessSecret', value: accessSecret },
    ],
  };

  const createRes = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/connections`,
    token: coreAccessToken,
    body,
  });

  const connectionId = createRes.data.id;
  const shortId = connectionId.slice(0, 15);

  if (!runTest) {
    return {
      connectionId,
      name: createRes.data.name,
      label: createRes.data.label,
      status: createRes.data.status,
    };
  }

  const testRes = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/connections/${shortId}/actions/test`,
    token: coreAccessToken,
    body: {},
  });

  const final = await pollUntil({
    fn: async () => {
      const r = await request({
        method: 'GET',
        baseUrl: coreInstanceUrl,
        path: `/services/data/${apiVersion}/ssot/connections/${shortId}`,
        token: coreAccessToken,
      });
      return r.data;
    },
    isDone: (d) => d.status === 'Active' || d.status === 'Error',
    timeoutMs: 60_000,
    intervalMs: 3000,
  });

  return {
    connectionId,
    name: final.name,
    label: final.label,
    status: final.status,
    testSuccess: testRes.data.success === true,
    testErrors: testRes.data.errors ?? [],
  };
}

/**
 * Update credentials on an existing AwsS3 connection (e.g., rotate IAM keys).
 * Endpoint: PUT /services/data/{apiVersion}/ssot/connections/{connectionId15}
 */
export async function updateS3Connection(params, ctx) {
  const { connectionId, bucketName, parentDirectory = '/', accessKey, accessSecret, name, label } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!connectionId || !bucketName || !accessKey || !accessSecret) {
    throw new Error('updateS3Connection requires: { connectionId, bucketName, accessKey, accessSecret, parentDirectory? }');
  }

  const shortId = connectionId.slice(0, 15);

  const res = await request({
    method: 'PUT',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/connections/${shortId}`,
    token: coreAccessToken,
    body: {
      connectorType: 'AwsS3',
      name,
      label,
      parameters: [
        { paramName: 'bucketName', value: bucketName },
        { paramName: 'parentDirectory', value: parentDirectory },
      ],
      credentials: [
        { paramName: 'accessKey', value: accessKey },
        { paramName: 'accessSecret', value: accessSecret },
      ],
    },
  });

  return {
    connectionId,
    name: res.data.name,
    status: res.data.status,
    lastModifiedDate: res.data.lastModifiedDate,
  };
}

/**
 * Create a CONNECTORSFRAMEWORK data stream on an S3 connection.
 * Endpoint: POST /services/data/{apiVersion}/ssot/data-streams
 *
 * Params:
 *   name            — stream API name (e.g., "WS_Brand_Stream")
 *   label           — display label
 *   connectionName  — short connection API name (e.g., "WS_S3_Conn")
 *   dloName         — DLO developer name with __dll suffix (e.g., "WS_Brand__dll")
 *   dloLabel        — DLO display label
 *   category        — DLO category: "Profile", "Engagement", "Other"
 *   primaryKeyField — name of the primary key field
 *   fields          — [{name, dataType, isPrimaryKey?}] — must include primaryKeyField
 *   importDirectory — path inside bucket to pull from (e.g., "brand")
 *   fileName        — file pattern, default "*"
 *   fileType        — default "CSV"
 *   areHeadersIncludedInFile — default true
 *   refreshMode     — "UPSERT" | "TOTAL_REPLACE" — default "UPSERT"
 *   frequencyType   — "HOURLY" | "WEEKLY" | "DAILY" — default "HOURLY"
 *   dataspace       — default "default"
 *   runAfterCreate  — if true, trigger actions/run after create
 */
export async function createS3DataStream(params, ctx) {
  const {
    name,
    label,
    connectionName,
    dloName,
    dloLabel,
    category = 'Other',
    primaryKeyField,
    fields,
    importDirectory,
    fileName = '*',
    fileType = 'CSV',
    areHeadersIncludedInFile = true,
    isMissingFileFailure = false,
    refreshMode = 'UPSERT',
    frequencyType = 'HOURLY',
    dataspace = 'default',
    runAfterCreate = false,
  } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!name || !label || !connectionName || !dloName || !primaryKeyField || !Array.isArray(fields) || !importDirectory) {
    throw new Error('createS3DataStream requires: { name, label, connectionName, dloName, primaryKeyField, fields[], importDirectory }');
  }

  const hasPk = fields.some((f) => f.name === primaryKeyField && f.isPrimaryKey === true);
  const normalizedFields = fields.map((f) => ({
    name: f.name,
    label: f.label ?? f.name,
    dataType: f.dataType ?? 'Text',
    isPrimaryKey: f.isPrimaryKey === true || f.name === primaryKeyField,
  }));
  if (!hasPk && !normalizedFields.some((f) => f.isPrimaryKey)) {
    throw new Error(`primaryKeyField "${primaryKeyField}" not found in fields list`);
  }

  const sourceFields = fields.map((f) => ({ name: f.name, dataType: f.dataType ?? 'Text' }));
  const mappings = fields.map((f) => ({ sourceFieldLabel: f.name, targetFieldName: f.name }));

  const body = {
    name,
    label,
    datasource: `AwsS3_${connectionName}`,
    datastreamType: 'CONNECTORSFRAMEWORK',
    connectorInfo: {
      connectorType: 'DataConnector',
      connectorDetails: { name: connectionName },
    },
    dataLakeObjectInfo: {
      label: dloLabel ?? label,
      name: dloName,
      category,
      dataspaceInfo: [{ name: dataspace }],
      dataLakeFieldInputRepresentations: normalizedFields,
    },
    sourceFields,
    mappings,
    refreshConfig: {
      refreshMode,
      frequency: { frequencyType },
    },
    advancedAttributes: {
      fileName,
      fileType,
      importDirectory,
      isMissingFileFailure,
      areHeadersIncludedInFile,
    },
  };

  const res = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-streams`,
    token: coreAccessToken,
    body,
  });

  const streamName = res.data.name;
  const result = {
    streamId: res.data.id,
    streamName,
    status: res.data.status,
    recordId: res.data.recordId,
    dlo: {
      id: res.data.dataLakeObjectInfo?.id,
      name: res.data.dataLakeObjectInfo?.name,
      fields: res.data.dataLakeObjectInfo?.fields,
    },
  };

  if (runAfterCreate) {
    await request({
      method: 'POST',
      baseUrl: coreInstanceUrl,
      path: `/services/data/${apiVersion}/ssot/data-streams/${streamName}/actions/run`,
      token: coreAccessToken,
      body: {},
    });
    result.runTriggered = true;
  }

  return result;
}

/**
 * Trigger a manual refresh (pull) of an existing data stream.
 * Endpoint: POST /services/data/{apiVersion}/ssot/data-streams/{streamName}/actions/run
 */
export async function runDataStream(params, ctx) {
  const { streamName, pollUntilComplete = false, timeoutMs = 5 * 60_000 } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!streamName) {
    throw new Error('runDataStream requires: { streamName, pollUntilComplete?, timeoutMs? }');
  }

  const runRes = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-streams/${streamName}/actions/run`,
    token: coreAccessToken,
    body: {},
  });

  if (!pollUntilComplete) {
    return { streamName, triggered: runRes.data.success === true, errors: runRes.data.errors ?? [] };
  }

  const final = await pollUntil({
    fn: async () => {
      const r = await request({
        method: 'GET',
        baseUrl: coreInstanceUrl,
        path: `/services/data/${apiVersion}/ssot/data-streams/${streamName}`,
        token: coreAccessToken,
      });
      return r.data;
    },
    isDone: (d) => {
      const s = d.lastRunStatus;
      return s === 'SUCCESS' || s === 'FAILED' || s === 'ERROR';
    },
    timeoutMs,
    intervalMs: 10_000,
  });

  return {
    streamName,
    triggered: true,
    lastRunStatus: final.lastRunStatus,
    totalRecords: final.totalRecords,
    lastAddedRecords: final.lastAddedRecords,
    lastRefreshDate: final.lastRefreshDate,
  };
}

/**
 * Get status of a data stream.
 * Endpoint: GET /services/data/{apiVersion}/ssot/data-streams/{streamName}
 */
export async function getDataStream(params, ctx) {
  const { streamName } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!streamName) {
    throw new Error('getDataStream requires: { streamName }');
  }

  const res = await request({
    method: 'GET',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-streams/${streamName}`,
    token: coreAccessToken,
  });

  return res.data;
}

/**
 * Query a DLO via Data Cloud Query API (SQL). Uses the offcore DC token.
 * Endpoint: POST https://<dcInstanceUrl>/api/v2/query
 */
export async function queryDlo(params, ctx) {
  const { sql } = params;
  const { dcAccessToken, dcInstanceUrl } = ctx;

  if (!sql) {
    throw new Error('queryDlo requires: { sql }');
  }

  const res = await request({
    method: 'POST',
    baseUrl: dcInstanceUrl,
    path: '/api/v2/query',
    token: dcAccessToken,
    body: { sql },
  });

  return res.data;
}
