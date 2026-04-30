// DMO mapping + DMO CRUD
import { request } from '../http.js';

/**
 * Create a custom Data Model Object.
 * Endpoint: POST /services/data/vXX/ssot/data-model-objects?dataspace=default
 * Verified live 2026-04-30: needs name, label, category, fields[] with at least
 * one isPrimaryKey: true. Name auto-suffixes with __dlm on creation.
 *
 * params:
 *   name     — short DMO name (creation will produce name__dlm)
 *   label    — display label
 *   category — "Profile" | "Engagement" | "Other"
 *   fields   — [{name, label, dataType, isPrimaryKey?}]
 *   dataspace — default "default"
 */
export async function createDmo(params, ctx) {
  const { name, label, category = 'Other', fields, dataspace = 'default' } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!name || !label || !Array.isArray(fields) || fields.length === 0) {
    throw new Error('createDmo requires: { name, label, category?, fields[] }');
  }
  if (!fields.some((f) => f.isPrimaryKey === true)) {
    throw new Error('At least one field must have isPrimaryKey: true');
  }

  const normalized = fields.map((f) => ({
    name: f.name,
    label: f.label ?? f.name,
    dataType: f.dataType ?? 'Text',
    isPrimaryKey: f.isPrimaryKey === true,
  }));

  const res = await request({
    method: 'POST',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-model-objects?dataspace=${encodeURIComponent(dataspace)}`,
    token: coreAccessToken,
    body: { name, label, category, fields: normalized },
  });

  return {
    name: res.data.name,
    label: res.data.label,
    category: res.data.category,
    fullName: `${name}__dlm`,
    fields: res.data.fields,
    raw: res.data,
  };
}

export async function getDmo(params, ctx) {
  const { dmoName, dataspace = 'default' } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!dmoName) throw new Error('getDmo requires: { dmoName }');

  const res = await request({
    method: 'GET',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-model-objects/${dmoName}?dataspace=${encodeURIComponent(dataspace)}`,
    token: coreAccessToken,
  });
  return res.data;
}

export async function listDmos(params, ctx) {
  const { dataspace = 'default' } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;
  const res = await request({
    method: 'GET',
    baseUrl: coreInstanceUrl,
    path: `/services/data/${apiVersion}/ssot/data-model-objects?dataspace=${encodeURIComponent(dataspace)}`,
    token: coreAccessToken,
  });
  return res.data;
}

/**
 * Create a DLO → DMO field mapping.
 *
 * Per §2 of research doc:
 * - Core token, coreInstanceUrl
 * - Dataspace conflict: include in BOTH query string AND body (§2.2)
 * - Primary key must be mapped on first call (§2.3 gotcha #1)
 * - Clear error pass-through for debugging
 *
 * @param {Object} params
 * @param {string} params.sourceObject - DLO developer name (e.g., "Data360IngestConnector_VV_Contact__dll")
 * @param {string} params.targetDmo - DMO developer name (e.g., "ssot__Individual__dlm")
 * @param {Array<{source: string, target: string}>} params.fieldMappings - Array of field mappings
 * @param {string} [params.dataspace='default'] - Dataspace name
 * @param {string} [params.primaryKey] - Primary key field mapping (DLO field → DMO field)
 * @param {Object} ctx - Context with tokens and config
 */
export async function createMapping(params, ctx) {
  const { sourceObject, targetDmo, fieldMappings, dataspace = 'default', primaryKey } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!sourceObject || !targetDmo) {
    throw new Error('createMapping requires sourceObject and targetDmo');
  }
  if (!Array.isArray(fieldMappings) || fieldMappings.length === 0) {
    throw new Error('createMapping requires at least one field mapping');
  }

  // Transform fieldMappings array into API shape
  const fieldMapping = fieldMappings.map((fm) => {
    if (!fm.source || !fm.target) {
      throw new Error(`Invalid field mapping: ${JSON.stringify(fm)}`);
    }
    return {
      sourceFieldDeveloperName: fm.source,
      targetFieldDeveloperName: fm.target,
    };
  });

  // Per §2.3 gotcha #1: primary key must be in first call
  // If primaryKey provided, ensure it's in the mapping
  if (primaryKey) {
    const hasPrimaryKey = fieldMapping.some(
      (fm) => fm.sourceFieldDeveloperName === primaryKey.source && fm.targetFieldDeveloperName === primaryKey.target,
    );
    if (!hasPrimaryKey) {
      fieldMapping.unshift({
        sourceFieldDeveloperName: primaryKey.source,
        targetFieldDeveloperName: primaryKey.target,
      });
    }
  }

  // Per §2.2: dataspace in BOTH query string AND body
  const path = `/services/data/${apiVersion}/ssot/data-model-object-mappings?dataspace=${encodeURIComponent(dataspace)}`;

  const body = {
    sourceEntityDeveloperName: sourceObject,
    targetEntityDeveloperName: targetDmo,
    dataspaceName: dataspace,
    fieldMapping,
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
    // Clear error pass-through per research doc
    throw new Error(
      `DMO mapping creation failed: ${err.message}. ` +
      `Check for: missing primary key, dataspace conflict, field type mismatch. ` +
      `Original error: ${err.body ? JSON.stringify(err.body) : err.message}`
    );
  }
}

/**
 * Get an existing DMO mapping.
 *
 * @param {Object} params
 * @param {string} params.mappingId - Mapping ID (e.g., "0i5XX00000000abIAA")
 * @param {Object} ctx
 */
export async function getMapping(params, ctx) {
  const { mappingId } = params;
  const { coreAccessToken, coreInstanceUrl, apiVersion } = ctx;

  if (!mappingId) {
    throw new Error('getMapping requires mappingId');
  }

  const path = `/services/data/${apiVersion}/ssot/data-model-object-mappings/${mappingId}`;

  const res = await request({
    method: 'GET',
    baseUrl: coreInstanceUrl,
    path,
    token: coreAccessToken,
  });

  return res.data;
}
