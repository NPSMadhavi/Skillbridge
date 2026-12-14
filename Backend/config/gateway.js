/**
 * Central SkillBridge Gateway configuration.
 *
 * Routing Rules:
 * - Chat calls (/api/v1/chat, /health, /api/v1/models) use SKILLBRIDGE_LLM_GATEWAY_URL / LLM_GATEWAY_URL
 * - Face, STT, TTS, Document/OCR and Embeddings calls use PYTHON_SERVICE_URL (or dedicated service URLs if set)
 * - Image analysis uses VISION_SERVICE_URL (falls back to PYTHON_SERVICE_URL)
 * - Headers send X-API-Key: SKILLBRIDGE_API_KEY (this project's own key) first,
 *   then SKILLBRIDGE_LLM_GATEWAY_API_KEY, then LLM_GATEWAY_API_KEY
 * - No URL is hardcoded: an unset variable means the service is not configured.
 */

export function getChatGatewayUrl() {
  const url = process.env.SKILLBRIDGE_LLM_GATEWAY_URL || process.env.LLM_GATEWAY_URL || '';
  return String(url).trim().replace(/\/+$/, '');
}

export function getChatGatewayVarName() {
  if (process.env.SKILLBRIDGE_LLM_GATEWAY_URL) return 'SKILLBRIDGE_LLM_GATEWAY_URL';
  if (process.env.LLM_GATEWAY_URL) return 'LLM_GATEWAY_URL';
  return '(not set)';
}

export function getPythonServiceUrl() {
  const url = process.env.PYTHON_SERVICE_URL || process.env.SKILLBRIDGE_PYTHON_SERVICE_URL || process.env.SKILLBRIDGE_LLM_GATEWAY_URL || process.env.LLM_GATEWAY_URL || '';
  return String(url).trim().replace(/\/+$/, '');
}

export function getPythonServiceVarName() {
  if (process.env.PYTHON_SERVICE_URL) return 'PYTHON_SERVICE_URL';
  if (process.env.SKILLBRIDGE_PYTHON_SERVICE_URL) return 'SKILLBRIDGE_PYTHON_SERVICE_URL';
  if (process.env.SKILLBRIDGE_LLM_GATEWAY_URL) return 'SKILLBRIDGE_LLM_GATEWAY_URL (fallback)';
  if (process.env.LLM_GATEWAY_URL) return 'LLM_GATEWAY_URL (fallback)';
  return '(not set)';
}

// Dedicated microservice URLs with fallback to pythonServiceUrl
export function getFaceServiceUrl() {
  const url = process.env.FACE_SERVICE_URL || getPythonServiceUrl();
  return String(url).trim().replace(/\/+$/, '');
}

export function getSttServiceUrl() {
  const url = process.env.STT_SERVICE_URL || getPythonServiceUrl();
  return String(url).trim().replace(/\/+$/, '');
}

export function getTtsServiceUrl() {
  const url = process.env.TTS_SERVICE_URL || getPythonServiceUrl();
  return String(url).trim().replace(/\/+$/, '');
}

export function getDocServiceUrl() {
  const url = process.env.DOC_SERVICE_URL || process.env.UBUNTU_DOCUMENT_SERVICE_URL || getPythonServiceUrl();
  return String(url).trim().replace(/\/+$/, '');
}

export function getVisionServiceUrl() {
  const url = process.env.VISION_SERVICE_URL || getPythonServiceUrl();
  return String(url).trim().replace(/\/+$/, '');
}

export function getEmbeddingServiceUrl() {
  const url = process.env.EMBEDDING_SERVICE_URL || getPythonServiceUrl();
  return String(url).trim().replace(/\/+$/, '');
}

export function getGatewayApiKey() {
  const key =
    process.env.SKILLBRIDGE_API_KEY ||
    process.env.SKILLBRIDGE_LLM_GATEWAY_API_KEY ||
    process.env.LLM_GATEWAY_API_KEY ||
    '';
  return String(key).trim();
}

export function getApiKeyVarName() {
  if (process.env.SKILLBRIDGE_API_KEY) return 'SKILLBRIDGE_API_KEY';
  if (process.env.SKILLBRIDGE_LLM_GATEWAY_API_KEY) return 'SKILLBRIDGE_LLM_GATEWAY_API_KEY';
  if (process.env.LLM_GATEWAY_API_KEY) return 'LLM_GATEWAY_API_KEY';
  return '(not set)';
}

export function getGatewayHeaders(extra = {}) {
  const headers = { Accept: 'application/json', ...extra };
  const apiKey = getGatewayApiKey();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }
  return headers;
}

// Backward compatibility alias for chat calls
export function getGatewayBaseUrl() {
  return getChatGatewayUrl();
}

export default {
  getChatGatewayUrl,
  getChatGatewayVarName,
  getPythonServiceUrl,
  getPythonServiceVarName,
  getFaceServiceUrl,
  getSttServiceUrl,
  getTtsServiceUrl,
  getDocServiceUrl,
  getEmbeddingServiceUrl,
  getVisionServiceUrl,
  getGatewayBaseUrl,
  getGatewayApiKey,
  getApiKeyVarName,
  getGatewayHeaders
};
