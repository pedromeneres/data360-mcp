// Worker B: Calculated Insight implementation (§4 of data360-research.md)
import { request, pollUntil } from '../http.js';

/**
 * Create a Calculated Insight.
 *
 * Per §4 of research doc:
 * - Core token, coreInstanceUrl
 * - Rate limit ~30/min - rely on request() built-in 429/503 backoff
 * - definitionType casing: use CALCULATED_METRIC on v64+ (§4.1)
 *
 * @param {Object} params
 * @param {string} params.name - API name (e.g., "LifetimeSpendPerCustomer__cio")
 * @param {string} params.label - Display name
 * @param {string} params.sqlExpression - SQL query defining the insight
 * @param {string} params.outputDmo - DMO to materialize results into
 * @param {string} [params.dataspace='default'] - Dataspace name
 * @param {string} [params.publishScheduleInterval='TWELVE'] - Refresh interval
 * @param {Object} ctx
 */
export async function createCi(params, ctx) {
  const {
    name,
    label,
    sqlExpression,
    outputDmo,
    dataspace = 'default',
    publishScheduleInterval = 'TWELVE',
  } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!name || !label || !sqlExpression) {
    throw new Error('createCi requires name, label, and sqlExpression');
  }

  const path = `/services/data/${apiVersion}/ssot/calculated-insights`;

  const body = {
    apiName: name,
    displayName: label,
    description: label,
    definitionType: 'CALCULATED_METRIC', // Per §4.1: use CALCULATED_METRIC on v64+
    dataSpaceName: dataspace,
    createdFromPackage: false,
    draft: false,
    expression: sqlExpression,
    publishScheduleInterval,
    // Default schedule start/end
    publishScheduleStartDateTime: new Date().toISOString().split('.')[0], // ISO8601 without ms
    publishScheduleEndDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0], // 1 year from now
  };

  try {
    const res = await request({
      method: 'POST',
      baseUrl: coreInstanceUrl,
      path,
      token: coreAccessToken,
      body,
    });

    return res.data;
  } catch (err) {
    // Handle known errors per §4.4
    if (err.body && err.body[0]?.errorCode === 'DUPLICATE_DEVELOPER_NAME') {
      throw new Error(`Calculated Insight with apiName "${name}" already exists`);
    }
    throw err;
  }
}

/**
 * Trigger a CI run.
 *
 * Per §4.2 of research doc:
 * - Fire-and-forget POST (202 Accepted)
 *
 * @param {Object} params
 * @param {string} params.ciId - Calculated Insight API name
 * @param {Object} ctx
 */
export async function runCi(params, ctx) {
  const { ciId } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!ciId) {
    throw new Error('runCi requires ciId');
  }

  const path = `/services/data/${apiVersion}/ssot/calculated-insights/${ciId}/actions/run`;

  const res = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path,
    token: coreAccessToken,
    body: {},
  });

  return res.data;
}

/**
 * Get CI status and optionally poll until terminal.
 *
 * Per §4.2 of research doc:
 * - lastRunStatus: IN_PROGRESS | SUCCESS | FAILED
 * - calculatedInsightStatus: ACTIVE | INACTIVE | ERROR
 *
 * @param {Object} params
 * @param {string} params.ciId - Calculated Insight API name
 * @param {boolean} [params.pollUntilTerminal=false] - Poll until terminal state
 * @param {number} [params.timeoutMs=60*60*1000] - Timeout for polling (default 1 hour)
 * @param {Object} ctx
 */
export async function getCiStatus(params, ctx) {
  const { ciId, pollUntilTerminal = false, timeoutMs = 60 * 60_000 } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!ciId) {
    throw new Error('getCiStatus requires ciId');
  }

  const path = `/services/data/${apiVersion}/ssot/calculated-insights/${ciId}`;

  const fetchStatus = async () => {
    const res = await request({
      method: 'GET',
      baseUrl: coreInstanceUrl,
      path,
      token: coreAccessToken,
    });
    return res.data;
  };

  if (!pollUntilTerminal) {
    return fetchStatus();
  }

  // Poll until terminal state
  const result = await pollUntil({
    fn: fetchStatus,
    isDone: (data) => {
      const lastRunStatus = data.lastRunStatus;

      // Terminal states per §4.2
      if (lastRunStatus === 'SUCCESS' || lastRunStatus === 'FAILED') {
        return true;
      }

      // Also check calculatedInsightStatus for ERROR
      if (data.calculatedInsightStatus === 'ERROR') {
        return true;
      }

      return false;
    },
    timeoutMs,
    intervalMs: 5000, // Poll every 5 seconds
  });

  return result;
}
