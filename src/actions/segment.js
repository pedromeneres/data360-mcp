import { request, pollUntil } from '../http.js';

/**
 * Section 5 — Segment
 *
 * CRITICAL PUBLISH STATUS WORKAROUND (§5.3):
 * The Connect API publishStatus field stays stuck at "PUBLISHING" indefinitely,
 * per Slack #cdp-segmentation-support 1776003471.692719 (2026-04-12).
 *
 * There is NO public updateStatus endpoint.
 *
 * Workaround: poll the offcore endpoint POST /v1/segments/{id}/actions/countAsync
 * using dcAccessToken + dcInstanceUrl. The response includes the REAL terminal
 * state (QUEUED → IN_PROGRESS → SUCCESSFUL | FAILED) + actual membership count.
 *
 * getSegmentStatus returns BOTH the stuck core-side publishStatus AND the
 * authoritative offcore status so the caller sees the discrepancy.
 */

/**
 * Create segment
 *
 * POST /services/data/vXX.0/ssot/segments
 *
 * @param {Object} params
 * @param {string} params.name - segment API name
 * @param {string} params.label - display name
 * @param {string} params.targetDmo - DMO to segment on (e.g., "ssot__Individual__dlm")
 * @param {string} params.filterCriteria - JSON-encoded filter AST (stringified JSON)
 * @param {string} [params.dataspace='default'] - dataspace name
 * @param {boolean} [params.externalTarget=false] - if true, enforce non-Unified DMO constraint
 * @param {string} [params.description] - segment description
 * @param {string} [params.publishInterval='NO_REFRESH'] - ONE|TWO|...|TWENTYFOUR|NO_REFRESH
 * @param {string} [params.segmentType='UI'] - UI|DBT|NESTED
 *
 * @param {Object} ctx - { coreAccessToken, coreInstanceUrl, dcAccessToken, dcInstanceUrl, apiVersion }
 * @returns {Object} { apiName, marketSegmentId, marketSegmentDefinitionId, segmentStatus, publishStatus }
 */
export async function createSegment(params, ctx) {
  const {
    name,
    label,
    targetDmo,
    description = '',
    dataspace = 'default',
    externalTarget = false,
    segmentType = 'UI',
    segmentCreationFlow = 'Datakit',
    body: bodyOverride,
  } = params;

  if (!bodyOverride && (!label || !targetDmo)) {
    throw new Error('createSegment requires: { label, targetDmo (DMO with __dlm suffix), description? } OR provide `body` override');
  }

  if (externalTarget && targetDmo && targetDmo.startsWith('Unified')) {
    throw new Error(
      `External activation targets do not support Unified DMOs. ` +
      `You requested externalTarget=true with targetDmo="${targetDmo}". ` +
      `Use the non-unified DMO instead (e.g., "Individual__dlm" not "UnifiedIndividual__dlm").`
    );
  }

  // Verified-working shape 2026-04-30: no apiName or SegmentOnId — service derives them.
  const body = bodyOverride ?? {
    displayName: label,
    description: description || label,
    segmentOnApiName: targetDmo,
    segmentType,
    segmentCreationFlow,
  };

  const res = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/segments?dataspace=${encodeURIComponent(dataspace)}`,
    token: ctx.coreAccessToken,
    body,
  });

  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`createSegment failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }

  const segment = res.data.segments?.[0] ?? res.data;

  return {
    apiName: segment.apiName ?? segment.name,
    marketSegmentId: segment.marketSegmentId ?? segment.id,
    marketSegmentDefinitionId: segment.marketSegmentDefinitionId,
    segmentStatus: segment.segmentStatus,
    publishStatus: segment.publishStatus,
    raw: res.data,
  };
}

/**
 * Publish segment
 *
 * POST /services/data/vXX.0/ssot/segments/{apiName}/actions/publish
 *
 * @param {Object} params
 * @param {string} params.segmentId - segment API name OR marketSegmentId
 * @param {string} [params.publishType='STANDARD'] - STANDARD
 *
 * @param {Object} ctx
 * @returns {Object} { jobId, publishStatus }
 */
export async function publishSegment(params, ctx) {
  const { segmentId, publishType = 'STANDARD' } = params;

  if (!segmentId) {
    throw new Error('Missing required param: segmentId');
  }

  const body = { publishType };

  const res = await request({
    method: 'POST',
    baseUrl: ctx.coreInstanceUrl,
    path: `/services/data/${ctx.apiVersion}/ssot/segments/${segmentId}/actions/publish`,
    token: ctx.coreAccessToken,
    body,
  });

  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`publishSegment failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }

  return {
    jobId: res.data.jobId,
    publishStatus: res.data.publishStatus, // Will be "PUBLISHING"
  };
}

/**
 * Get segment status — THE KEY WORKAROUND
 *
 * PROBLEM (Slack #cdp-segmentation-support 1776003471.692719):
 * The Connect API publishStatus field stays stuck at "PUBLISHING" even after
 * the offcore job completes. There is no updateStatus endpoint.
 *
 * SOLUTION:
 * Poll the offcore endpoint POST /v1/segments/{id}/actions/countAsync using
 * dcAccessToken + dcInstanceUrl. This returns the REAL terminal state:
 * QUEUED → IN_PROGRESS → SUCCESSFUL | FAILED
 *
 * This function returns BOTH:
 * - corePublishStatus: the stuck value from Connect API (will say "PUBLISHING")
 * - offcoreStatus: the authoritative real status from the countAsync endpoint
 * - offcorePopulationSize: the actual membership count
 *
 * @param {Object} params
 * @param {string} params.segmentId - segment API name
 * @param {string} [params.marketSegmentId] - 15/18-char ID (1sgXX...) — required for offcore poll
 * @param {boolean} [params.pollUntilPublished=false] - if true, poll until offcore SUCCESSFUL
 * @param {number} [params.timeoutMs=30*60*1000] - poll timeout (default 30 min)
 * @param {number} [params.intervalMs=5000] - poll interval (default 5s)
 *
 * @param {Object} ctx
 * @returns {Object} { segmentApiName, corePublishStatus, offcoreStatus?, offcorePopulationSize?, ... }
 */
export async function getSegmentStatus(params, ctx) {
  const {
    segmentId,
    marketSegmentId,
    pollUntilPublished = false,
    timeoutMs = 30 * 60_000,
    intervalMs = 5000,
  } = params;

  if (!segmentId) {
    throw new Error('Missing required param: segmentId');
  }

  // Step 1: Fetch core-side status (will be stuck at PUBLISHING)
  const fetchCoreStatus = async () => {
    const res = await request({
      method: 'GET',
      baseUrl: ctx.coreInstanceUrl,
      path: `/services/data/${ctx.apiVersion}/ssot/segments/${segmentId}`,
      token: ctx.coreAccessToken,
    });

    if (res.status !== 200) {
      throw new Error(`getSegmentStatus (core) failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
    }

    return res.data;
  };

  // Step 2: If marketSegmentId is provided, poll offcore countAsync for REAL status
  const fetchOffcoreStatus = async (mktSegId) => {
    if (!mktSegId) return null;

    try {
      // POST /v1/segments/{id}/actions/countAsync
      // This endpoint is the authoritative source of publish completion.
      // Response: { status: QUEUED|IN_PROGRESS|SUCCESSFUL|FAILED, included_population_size, segment_population_size, records_processed }
      const res = await request({
        method: 'POST',
        baseUrl: ctx.dcInstanceUrl,
        path: `/v1/segments/${mktSegId}/actions/countAsync`,
        token: ctx.dcAccessToken,
        body: {},
      });

      if (res.status === 200 || res.status === 202) {
        return {
          status: res.data.status,
          includedPopulationSize: res.data.included_population_size ?? null,
          segmentPopulationSize: res.data.segment_population_size ?? null,
          recordsProcessed: res.data.records_processed ?? null,
        };
      }

      // If offcore endpoint fails (e.g., segment not yet known offcore), return null
      return null;
    } catch (err) {
      // Offcore endpoint may 404 if segment hasn't been published yet
      return null;
    }
  };

  if (!pollUntilPublished) {
    // Single-shot: fetch both core and offcore status, return immediately
    const coreData = await fetchCoreStatus();
    const offcoreData = await fetchOffcoreStatus(marketSegmentId || coreData.marketSegmentId);

    return {
      segmentApiName: coreData.apiName,
      marketSegmentId: coreData.marketSegmentId,
      corePublishStatus: coreData.publishStatus, // Stuck at PUBLISHING
      coreSegmentStatus: coreData.segmentStatus,
      segmentMembershipTable: coreData.segmentMembershipTable,
      offcoreStatus: offcoreData?.status ?? null,
      offcorePopulationSize: offcoreData?.segmentPopulationSize ?? null,
    };
  }

  // Poll mode: poll offcore until SUCCESSFUL or FAILED
  const result = await pollUntil({
    fn: async () => {
      const coreData = await fetchCoreStatus();
      const offcoreData = await fetchOffcoreStatus(marketSegmentId || coreData.marketSegmentId);
      return { coreData, offcoreData };
    },
    isDone: ({ offcoreData }) => {
      if (!offcoreData) return false;
      return offcoreData.status === 'SUCCESSFUL' || offcoreData.status === 'FAILED';
    },
    timeoutMs,
    intervalMs,
  });

  const { coreData, offcoreData } = result;

  return {
    segmentApiName: coreData.apiName,
    marketSegmentId: coreData.marketSegmentId,
    corePublishStatus: coreData.publishStatus, // Still stuck at PUBLISHING
    coreSegmentStatus: coreData.segmentStatus,
    segmentMembershipTable: coreData.segmentMembershipTable,
    offcoreStatus: offcoreData?.status ?? null,
    offcorePopulationSize: offcoreData?.segmentPopulationSize ?? null,
    offcoreIncludedPopulationSize: offcoreData?.includedPopulationSize ?? null,
    offcoreRecordsProcessed: offcoreData?.recordsProcessed ?? null,
  };
}
