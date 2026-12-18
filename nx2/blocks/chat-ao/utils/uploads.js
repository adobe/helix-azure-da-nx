import { loadIms } from '../../../utils/ims.js';
import { AO_HTTP_BASE, AO_WS_BASE } from '../ao-constants.js';
import { AEM_API, hashChange } from '../../../utils/utils.js';
import { getCoworkerConfig } from '../../../utils/ewFlags.js';

export function getOrgId(projectedProductContext) {
  return projectedProductContext?.find((p) => p.prodCtx?.owningEntity)?.prodCtx.owningEntity;
}

// Resolves the AO region from the IMS profile; null falls back to the default
// base — see docs/chat-ao-component.md#region-resolution.
function resolveAoLocation(projectedProductContext) {
  const found = projectedProductContext?.find(({ prodCtx } = {}) => prodCtx?.statusCode === 'ACTIVE'
    && (prodCtx?.serviceCode === 'acp' || prodCtx?.serviceCode === 'dma_tartan'));
  try {
    const { region, environment } = JSON.parse(found?.prodCtx?.fulfillable_data ?? 'null') ?? {};
    if (!region || !environment) return null;
    return { region: region.toLowerCase(), environment: environment.toLowerCase() };
  } catch {
    return null;
  }
}

export function resolveAoHttpBase(projectedProductContext) {
  const loc = resolveAoLocation(projectedProductContext);
  return loc ? `https://agent-orchestrator-${loc.environment}-${loc.region}.adobe.io` : AO_HTTP_BASE;
}

export function resolveAoWsBase(projectedProductContext) {
  const loc = resolveAoLocation(projectedProductContext);
  return loc ? `wss://agent-orchestrator-${loc.environment}-${loc.region}.adobe.io` : AO_WS_BASE;
}

// Shared IMS -> {base, headers} composition every AO REST call needs.
export async function aoContext() {
  const { accessToken, userId, projectedProductContext } = await loadIms();
  const tenantId = getOrgId(projectedProductContext);
  let context;
  const unsubscribe = hashChange.subscribe((value) => { context = value; });
  unsubscribe();
  const instanceTools = context?.org && context?.site
    && (await getCoworkerConfig(context)).instanceTools;
  const directBase = resolveAoHttpBase(projectedProductContext);
  const target = new URL(directBase).hostname.match(/^agent-orchestrator-((?:prod|stage)-[a-z]{2,8}\d{1,2})\.adobe\.io$/)?.[1];
  if (instanceTools && !target) throw new Error('Unsupported AO instance proxy target.');
  return {
    base: instanceTools ? `${AEM_API}/_coworker/${target}` : directBase,
    tenantId,
    userId,
    headers: {
      authorization: `Bearer ${accessToken?.token}`,
      'x-tenant-id': tenantId,
    },
  };
}

function base64ToBlob(base64, mediaType) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: mediaType });
}

// POST /files/upload -> PUT the blob -> POST /finalize, per AO's Files API.
export async function uploadAttachment({ fileName, mediaType, dataBase64 }) {
  try {
    const { base, headers } = await aoContext();

    const initiate = await fetch(`${base}/api/v1/files/upload`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: fileName, content_type: mediaType, scope: 'user' }),
    });
    if (!initiate.ok) return null;
    const { file_id: fileId, upload_url: uploadUrl } = await initiate.json();
    if (!fileId || !uploadUrl) return null;

    const put = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': mediaType, 'x-ms-blob-type': 'BlockBlob' },
      body: base64ToBlob(dataBase64, mediaType),
    });
    if (!put.ok) return null;

    const finalize = await fetch(`${base}/api/v1/files/${fileId}/finalize`, { method: 'POST', headers });
    if (!finalize.ok) return null;
    const { artifact_id: artifactId } = await finalize.json();
    return artifactId ?? null;
  } catch {
    return null;
  }
}
