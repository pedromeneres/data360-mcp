// Worker B: Identity Resolution implementation (§3 of data360-research.md)
import { request, pollUntil } from '../http.js';

/**
 * Create an Identity Resolution ruleset.
 *
 * Per §3 of research doc:
 * - Core token, coreInstanceUrl
 * - doesRunAutomatically: true triggers the run on creation (no explicit run endpoint)
 * - Returns ruleset ID and initial status
 *
 * @param {Object} params
 * @param {string} params.name - Ruleset ID (e.g., "main")
 * @param {string} params.label - Display name
 * @param {string} params.sourceDmo - DMO to perform identity resolution on (e.g., "ssot__Individual__dlm")
 * @param {Array<Object>} params.matchRules - Match rules (see §3.1 for schema)
 * @param {Array<Object>} params.reconciliationRules - Reconciliation rules
 * @param {string} [params.dataspace='default'] - Dataspace name
 * @param {Object} ctx
 */
export async function createRuleset(params, ctx) {
  const {
    rulesetId,
    label,
    description = '',
    configurationType = 'Individual',
    matchRules = [],
    reconciliationRules,
    doesRunAutomatically = false,
    dataspace = 'default',
    body: bodyOverride,
  } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!bodyOverride) {
    if (!rulesetId || !label) {
      throw new Error('createRuleset requires { rulesetId (max 4 chars), label } — or pass `body` override');
    }
    if (rulesetId.length > 4) {
      throw new Error(`rulesetId "${rulesetId}" exceeds 4-char limit (verified 2026-04-30)`);
    }
    if (!Array.isArray(reconciliationRules) || reconciliationRules.length === 0) {
      throw new Error('createRuleset requires reconciliationRules[] (at least one, with entityName + ruleType). matchRules[] is optional.');
    }
  }

  const path = `/services/data/${apiVersion}/ssot/identity-resolutions?dataspace=${encodeURIComponent(dataspace)}`;

  // Verified-working shape 2026-04-30 against storm-0f2dda95714fa3 (Slack #cdp-core
  // thread 1743597907, Richard Weber #support-data-cloud-swarming 1731954832).
  // Service auto-expands a single Individual recon rule into all four standard
  // reconciliation rules (Individual + ContactPoint Email/Phone/Address).
  const body = bodyOverride ?? {
    label,
    description,
    configurationType,
    rulesetId,
    doesRunAutomatically,
    matchRules,
    reconciliationRules,
  };

  const res = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path,
    token: coreAccessToken,
    body,
  });

  return res.data;
}

/**
 * Get the status of an Identity Resolution ruleset.
 *
 * Per §3.3 of research doc:
 * - Poll both rulesetStatus (PUBLISHED) and lastJobStatus (SUCCESS/FAILED)
 * - If pollUntilTerminal is true, use pollUntil to wait
 *
 * @param {Object} params
 * @param {string} params.rulesetId - Ruleset ID (from create response)
 * @param {boolean} [params.pollUntilTerminal=false] - Poll until terminal state
 * @param {number} [params.timeoutMs=240*60*1000] - Timeout for polling (default 4 hours per §3.3)
 * @param {Object} ctx
 */
export async function getStatus(params, ctx) {
  const { rulesetId, pollUntilTerminal = false, timeoutMs = 240 * 60_000 } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!rulesetId) {
    throw new Error('getStatus requires rulesetId');
  }

  const path = `/services/data/${apiVersion}/ssot/identity-resolutions/${rulesetId}`;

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
  // Per §3.3: Terminal success = rulesetStatus "PUBLISHED" AND lastJobStatus "SUCCESS"
  // Terminal failure = lastJobStatus "FAILED" or "TIMEOUT"
  const result = await pollUntil({
    fn: fetchStatus,
    isDone: (data) => {
      const rulesetStatus = data.rulesetStatus;
      const lastJobStatus = data.lastJobStatus;

      // Terminal failure
      if (lastJobStatus === 'FAILED' || lastJobStatus === 'TIMEOUT') {
        return true;
      }

      // Terminal success
      if (rulesetStatus === 'PUBLISHED' && lastJobStatus === 'SUCCESS') {
        return true;
      }

      // Error state
      if (rulesetStatus === 'ERROR') {
        return true;
      }

      return false;
    },
    timeoutMs,
    intervalMs: 10_000, // Poll every 10 seconds (IR can take a while)
  });

  // Extract unified DMO names from reconciliation rules
  const unifiedDmoNames = result.reconciliationRules
    ? result.reconciliationRules.map((rule) => rule.unifiedDmoName).filter(Boolean)
    : [];

  return {
    ...result,
    unifiedDmoNames,
  };
}
