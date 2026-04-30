import { request, pollUntil } from '../http.js';

/**
 * Section 6 — Activation
 *
 * Three interlocking objects:
 * 1. Activation Target (MarketSegmentActivationTarget) — destination: S3, SFTP, Google Ads, Meta, etc.
 * 2. Data Action Target — for event-driven activations (e.g., Flow via platform event)
 * 3. Market Segment Activation — binding segment → target + schedule
 *
 * Activations publish when the parent segment publishes. Segments drive activations.
 *
 * CRITICAL CONSTRAINT (§6.2 + Slack 1776967415.088399):
 * External platform activation targets (Google Ads, Meta, LiveRamp, S3, SFTP, etc.)
 * require a NON-UNIFIED DMO (Individual__dlm, NOT UnifiedIndividual__dlm).
 */

/**
 * Create Activation Target
 *
 * POST /services/data/vXX.0/ssot/activation-targets
 *
 * @param {Object} params
 * @param {string} params.name - API name
 * @param {string} params.label - display name
 * @param {string} params.targetType - S3|SFTP|GCS|AZURE|MARKETINGCLOUD|ECOSYSTEM|DATACLOUD|etc.
 * @param {Object} params.configuration - target-type-specific config (bucket, accountId, etc.)
 * @param {string} [params.dataspace='default']
 * @param {string} [params.connectorApiName] - connector API name if needed
 *
 * @param {Object} ctx - { coreAccessToken, coreInstanceUrl, apiVersion }
 * @returns {Object} { id, apiName, targetType, displayName }
 */
export async function createTarget(params, ctx) {
  const { name, label, targetType, configuration = {}, dataspace = 'default', connectorApiName } = params;

  if (!name || !label || !targetType) {
    throw new Error('Missing required params: name (apiName), label, targetType');
  }

  const body = {
    name,
    label,
    platformType: targetType,
    dataSpaceName: dataspace,
    connectorApiName,
    ...configuration,
  };

  const res = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/activation-targets`,
    token: ctx.coreAccessToken,
    body,
  });

  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`createTarget failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }

  return {
    id: res.data.id,
    name: res.data.name,
    platformType: res.data.platformType,
    label: res.data.label,
    raw: res.data,
  };
}

/**
 * Create Data Action (real-time DMO→event trigger, NOT segment-based)
 *
 * POST /services/data/vXX.0/ssot/data-actions
 *
 * This is for event-driven activations: whenever a DMO row is inserted/updated,
 * fire an event to a Flow, webhook, or SFMC Data Extension.
 *
 * Not used for segment activation (which uses MarketSegmentActivation instead).
 *
 * @param {Object} params
 * @param {string} params.name - API name
 * @param {string} params.targetId - DataActionTarget API name
 * @param {string} params.dmoName - trigger DMO (e.g., UnifiedssotIndividual__dlm)
 * @param {string} [params.frequency='REALTIME'] - REALTIME|SCHEDULED
 * @param {string} [params.triggerCondition='INSERT'] - INSERT|UPDATE|DELETE
 * @param {Array<string>} [params.includedFields] - field API names to include in payload
 *
 * @param {Object} ctx
 * @returns {Object} { id, apiName, triggerDmoApiName, dataActionTargetApiName }
 */
export async function createDataAction(params, ctx) {
  const {
    name,
    label,
    description = '',
    dataActionTargetNames,
    dmoName,
    cdcSubscriptions = ['CREATE', 'UPDATE'],
    actionConditionExpression = '',
    dataspace = 'default',
    body: bodyOverride,
  } = params;

  if (!bodyOverride && (!name || !Array.isArray(dataActionTargetNames) || dataActionTargetNames.length === 0 || !dmoName)) {
    throw new Error('createDataAction requires: { name, dataActionTargetNames[] (target apiNames), dmoName (DMO with __dlm), label?, cdcSubscriptions? } OR provide `body` override. Note: DMO must have Change Data Capture enabled.');
  }

  // Verified-working shape 2026-04-30 (Anjali @ #cdp-actions-alerts working payload).
  const body = bodyOverride ?? {
    dataActionTargetNames,
    dataspace,
    dataActionName: name,
    developerName: name,
    description: description || label || name,
    masterLabel: label || name,
    dataActionSources: [{
      sourceName: dmoName,
      sourceType: 'DataModelEntity',
      sourceCdcSubscriptions: cdcSubscriptions,
    }],
    actionConditionExpression,
    actionConditions: [],
    dataActionEnrichmentProperties: [],
    dataActionProjectedFields: [],
  };

  const res = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/data-actions`,
    token: ctx.coreAccessToken,
    body,
  });

  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`createDataAction failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }

  return {
    id: res.data.id,
    apiName: res.data.apiName,
    triggerDmoApiName: res.data.triggerDmoApiName,
    dataActionTargetApiName: res.data.dataActionTargetApiName,
  };
}

/**
 * Run Activation (MarketSegmentActivation)
 *
 * IMPORTANT: Activations publish when the parent SEGMENT publishes.
 * To "run" an activation, you re-publish the segment.
 *
 * This function triggers a publish on the segment that drives the activation.
 *
 * @param {Object} params
 * @param {string} params.activationId - MarketSegmentActivation API name OR ID
 * @param {string} [params.segmentApiName] - if provided, publish this segment instead of looking up
 *
 * @param {Object} ctx
 * @returns {Object} { activationId, segmentApiName, jobId, publishStatus }
 */
export async function runActivation(params, ctx) {
  const { activationId, segmentApiName } = params;

  if (!activationId) {
    throw new Error('Missing required param: activationId');
  }

  // Step 1: if segmentApiName not provided, fetch the activation to get its segment
  let targetSegment = segmentApiName;

  if (!targetSegment) {
    const activationRes = await request({
      method: 'GET',
      baseUrl: ctx.coreInstanceUrl,
      path: `/services/data/${ctx.apiVersion}/ssot/activations/${activationId}`,
      token: ctx.coreAccessToken,
    });

    if (activationRes.status !== 200) {
      throw new Error(`runActivation fetch failed: HTTP ${activationRes.status} ${JSON.stringify(activationRes.data)}`);
    }

    targetSegment = activationRes.data.marketSegmentApiName;

    if (!targetSegment) {
      throw new Error(`Activation ${activationId} missing marketSegmentApiName: ${JSON.stringify(activationRes.data)}`);
    }
  }

  // Step 2: publish the segment (which triggers all attached activations)
  const publishRes = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/segments/${targetSegment}/actions/publish`,
    token: ctx.coreAccessToken,
    body: { publishType: 'STANDARD' },
  });

  if (publishRes.status !== 200 && publishRes.status !== 202) {
    throw new Error(`runActivation publish failed: HTTP ${publishRes.status} ${JSON.stringify(publishRes.data)}`);
  }

  return {
    activationId,
    segmentApiName: targetSegment,
    jobId: publishRes.data.jobId,
    publishStatus: publishRes.data.publishStatus,
  };
}

/**
 * Get Activation Status
 *
 * Fetch activation status from Connect API. Optionally poll until terminal state.
 *
 * Terminal states for lastPublishStatus:
 * SUCCESS, PARTIAL_SUCCESS, ERROR, PARTNER_ERROR, TASK_CANCELLED_TIMEOUT,
 * INTERNAL_RUNTIME_ERROR, SCHEMA_ANALYSIS_ERROR
 *
 * @param {Object} params
 * @param {string} params.activationId - MarketSegmentActivation API name OR ID
 * @param {boolean} [params.pollUntilTerminal=false] - poll until terminal state
 * @param {number} [params.timeoutMs=60*60*1000] - poll timeout (default 60 min)
 * @param {number} [params.intervalMs=10000] - poll interval (default 10s)
 *
 * @param {Object} ctx
 * @returns {Object} { activationId, activationStatus, lastPublishStatus, lastPublishDateTime, activatedPopulationSize, ... }
 */
export async function getActivationStatus(params, ctx) {
  const {
    activationId,
    pollUntilTerminal = false,
    timeoutMs = 60 * 60_000,
    intervalMs = 10_000,
  } = params;

  if (!activationId) {
    throw new Error('Missing required param: activationId');
  }

  const fetchStatus = async () => {
    const res = await request({
      method: 'GET',
      baseUrl: ctx.coreInstanceUrl,
      path: `/services/data/${ctx.apiVersion}/ssot/activations/${activationId}`,
      token: ctx.coreAccessToken,
    });

    if (res.status !== 200) {
      throw new Error(`getActivationStatus failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
    }

    return res.data;
  };

  if (!pollUntilTerminal) {
    const data = await fetchStatus();
    return {
      activationId: data.apiName,
      activationStatus: data.activationStatus,
      lastPublishStatus: data.lastPublishStatus,
      lastPublishDateTime: data.lastPublishDateTime,
      lastPublishJobId: data.lastPublishJobId,
      activatedPopulationSize: data.activatedPopulationSize ?? null,
      acceptedCount: data.acceptedCount ?? null,
      rejectedCount: data.rejectedCount ?? null,
    };
  }

  // Poll until terminal state
  const TERMINAL_STATES = [
    'SUCCESS',
    'PARTIAL_SUCCESS',
    'ERROR',
    'PARTNER_ERROR',
    'TASK_CANCELLED_TIMEOUT',
    'INTERNAL_RUNTIME_ERROR',
    'SCHEMA_ANALYSIS_ERROR',
  ];

  const result = await pollUntil({
    fn: fetchStatus,
    isDone: (data) => {
      if (!data.lastPublishStatus) return false;
      return TERMINAL_STATES.includes(data.lastPublishStatus);
    },
    timeoutMs,
    intervalMs,
  });

  return {
    activationId: result.apiName,
    activationStatus: result.activationStatus,
    lastPublishStatus: result.lastPublishStatus,
    lastPublishDateTime: result.lastPublishDateTime,
    lastPublishJobId: result.lastPublishJobId,
    activatedPopulationSize: result.activatedPopulationSize ?? null,
    acceptedCount: result.acceptedCount ?? null,
    rejectedCount: result.rejectedCount ?? null,
  };
}
