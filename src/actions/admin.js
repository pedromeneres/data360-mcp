// Data360 — admin/CRUD operations across Data Cloud entities.
// Verified live against tenant 2026-04-30.
//
// Endpoints use core access token + coreInstanceUrl.
// Many list endpoints require ?dataspace=<name>; single-gets usually don't.

import { request } from '../http.js';

const qs = (params) => {
  const s = Object.entries(params ?? {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return s ? `?${s}` : '';
};

// ---------- Dataspaces ----------

export async function listDataspaces(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-spaces`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

// ---------- Connections ----------

export async function listConnections(params, ctx) {
  const { connectorType } = params;
  if (!connectorType) throw new Error('listConnections requires: { connectorType } (e.g., AwsS3, IngestApi)');
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/connections${qs({ connectorType })}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function getConnection(params, ctx) {
  const { connectionId } = params;
  if (!connectionId) throw new Error('getConnection requires: { connectionId }');
  const id = connectionId.slice(0, 15);
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/connections/${id}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteConnection(params, ctx) {
  const { connectionId } = params;
  if (!connectionId) throw new Error('deleteConnection requires: { connectionId }');
  const id = connectionId.slice(0, 15);
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/connections/${id}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, connectionId, response: res.data };
}

export async function testConnection(params, ctx) {
  const { connectionId } = params;
  if (!connectionId) throw new Error('testConnection requires: { connectionId }');
  const id = connectionId.slice(0, 15);
  const res = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/connections/${id}/actions/test`,
    token: ctx.coreAccessToken,
    body: {},
  });
  return res.data;
}

// ---------- Data Streams ----------

export async function listDataStreams(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-streams`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteDataStream(params, ctx) {
  const { streamName } = params;
  if (!streamName) throw new Error('deleteDataStream requires: { streamName }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-streams/${streamName}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, streamName, response: res.data };
}

// ---------- Data Lake Objects ----------

export async function listDlos(params, ctx) {
  const { dataspace = 'default' } = params;
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-lake-objects${qs({ dataspace })}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function getDlo(params, ctx) {
  const { dloName, dataspace = 'default' } = params;
  if (!dloName) throw new Error('getDlo requires: { dloName } (with __dll suffix)');
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-lake-objects/${dloName}${qs({ dataspace })}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteDlo(params, ctx) {
  const { dloName, dataspace = 'default' } = params;
  if (!dloName) throw new Error('deleteDlo requires: { dloName }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-lake-objects/${dloName}${qs({ dataspace })}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, dloName, response: res.data };
}

// ---------- DMO (extra CRUD beyond mapping.js) ----------

export async function deleteDmo(params, ctx) {
  const { dmoName, dataspace = 'default' } = params;
  if (!dmoName) throw new Error('deleteDmo requires: { dmoName } (with __dlm suffix)');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-model-objects/${dmoName}${qs({ dataspace })}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, dmoName, response: res.data };
}

// ---------- Mapping CRUD ----------

export async function listMappings(params, ctx) {
  const { dataspace = 'default', dmoDeveloperName } = params;
  if (!dmoDeveloperName) throw new Error('listMappings requires: { dmoDeveloperName } (the DMO name with __dlm suffix)');
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-model-object-mappings${qs({ dataspace, dmoDeveloperName })}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteMapping(params, ctx) {
  const { mappingId } = params;
  if (!mappingId) throw new Error('deleteMapping requires: { mappingId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-model-object-mappings/${mappingId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, mappingId, response: res.data };
}

// ---------- Calculated Insights ----------

export async function listCalculatedInsights(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/calculated-insights`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteCalculatedInsight(params, ctx) {
  const { ciId } = params;
  if (!ciId) throw new Error('deleteCalculatedInsight requires: { ciId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/calculated-insights/${ciId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, ciId, response: res.data };
}

// ---------- Segments ----------

export async function listSegments(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/segments`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function getSegment(params, ctx) {
  const { segmentId } = params;
  if (!segmentId) throw new Error('getSegment requires: { segmentId }');
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/segments/${segmentId}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteSegment(params, ctx) {
  const { segmentId } = params;
  if (!segmentId) throw new Error('deleteSegment requires: { segmentId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/segments/${segmentId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, segmentId, response: res.data };
}

// ---------- Identity Resolution ----------

export async function listIdentityResolutions(params, ctx) {
  const { dataspace = 'default' } = params;
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/identity-resolutions${qs({ dataspace })}`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteIdentityResolution(params, ctx) {
  const { rulesetId } = params;
  if (!rulesetId) throw new Error('deleteIdentityResolution requires: { rulesetId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/identity-resolutions/${rulesetId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, rulesetId, response: res.data };
}

// ---------- Activations + Activation Targets ----------

export async function listActivations(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/activations`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteActivation(params, ctx) {
  const { activationId } = params;
  if (!activationId) throw new Error('deleteActivation requires: { activationId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/activations/${activationId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, activationId, response: res.data };
}

export async function listActivationTargets(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/activation-targets`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteActivationTarget(params, ctx) {
  const { targetId } = params;
  if (!targetId) throw new Error('deleteActivationTarget requires: { targetId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/activation-targets/${targetId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, targetId, response: res.data };
}

// ---------- Data Action Targets ----------
// Note: /ssot/data-action-targets is DISTINCT from /ssot/activation-targets.
// Targets here are destinations (webhooks, SFMC, Core orgs) that Data Actions
// write to when DMO records change.

export async function createDataActionTarget(params, ctx) {
  const { name, label, type, config = {} } = params;
  if (!name || !label || !type) {
    throw new Error('createDataActionTarget requires: { name (apiName), label, type (WebHook | Core | MarketingCloudEngagement | ...), config? }');
  }
  const res = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-action-targets`,
    token: ctx.coreAccessToken,
    body: { type, label, apiName: name, config },
  });
  return res.data;
}

export async function listDataActionTargets(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-action-targets`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteDataActionTarget(params, ctx) {
  const { targetName } = params;
  if (!targetName) throw new Error('deleteDataActionTarget requires: { targetName }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-action-targets/${targetName}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, targetName, response: res.data };
}

// ---------- Data Actions ----------

export async function listDataActions(_params, ctx) {
  const res = await request({
    method: 'GET',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-actions`,
    token: ctx.coreAccessToken,
  });
  return res.data;
}

export async function deleteDataAction(params, ctx) {
  const { dataActionId } = params;
  if (!dataActionId) throw new Error('deleteDataAction requires: { dataActionId }');
  const res = await request({
    method: 'DELETE',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-actions/${dataActionId}`,
    token: ctx.coreAccessToken,
  });
  return { deleted: true, dataActionId, response: res.data };
}
