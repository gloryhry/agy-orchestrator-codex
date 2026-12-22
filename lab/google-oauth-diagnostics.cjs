'use strict';

// Responses can echo credentials in any field. Only emit known identifiers and
// locally authored descriptions, including when reloading an existing log.
const codes = new Map(Object.entries({
  invalid_grant_type: '授权方式无效。',
  invalid_audience: '令牌的目标应用不匹配。',
  invalid_credentials: '身份凭据未通过验证。',
  token_expired: '令牌已过期。',
  token_revoked: '令牌已被撤销。',
  account_disabled: '账号已停用。',
  interaction_required: '需要交互式身份验证。',
  login_required: '需要重新登录。',
  consent_required: '账号需要再次确认授权。',
  unauthorized_client: '该 OAuth 客户端未获准使用此授权方式。',
  invalid_client: 'Google 未接受 OAuth 客户端配置。',
  invalid_grant: 'Google 未接受 Refresh Token，授权可能已撤销或需要重新登录。',
  invalid_request: '令牌请求的参数不符合要求。',
  invalid_scope: '请求的授权范围无效。',
  unsupported_grant_type: '服务不支持此授权方式。',
  access_denied: '授权请求被拒绝。',
  admin_policy_enforced: '组织策略限制了此次授权。',
  org_internal: '此应用仅允许组织内部账号使用。',
  deleted_client: 'OAuth 客户端已删除。',
  disabled_client: 'OAuth 客户端已停用。',
  invalid_token: '服务拒绝了提交的令牌。',
  invalid_rapt: '账号需要再次验证身份。',
  rapt_required: '账号需要再次验证身份。',
  temporarily_unavailable: '授权服务暂时不可用。',
  server_error: '授权服务返回内部错误。',
  insufficient_scope: '授权范围不足。',
  unauthorized: '请求未通过身份验证。',
  unauthenticated: '服务未能验证请求身份。',
  permission_denied: '服务拒绝了访问权限。',
  invalid_argument: '请求包含无效参数。',
  resource_exhausted: '服务返回资源或配额限制。',
}));
const descriptions = new Map(Object.entries({
  expired_or_revoked: '令牌已过期或被撤销。',
  revoked: '令牌已被撤销。',
  expired: '令牌已过期。',
  client_mismatch: '令牌与 OAuth 客户端不匹配。',
  client_not_found: '找不到指定的 OAuth 客户端。',
  reauth_required: '账号需要再次验证身份。',
  client_not_authorized: '客户端未获准使用此授权方式。',
  bad_request: '服务报告请求无效。',
}));
const patterns = [
  [/token has been expired or revoked|token (?:has )?expired or (?:was )?revoked/i, 'expired_or_revoked'],
  [/token (?:has been |was |is )?revoked/i, 'revoked'],
  [/token (?:has |is )?expired/i, 'expired'],
  [/client[_ ]id mismatch|issued to (?:a )?different client|does not match (?:the )?client/i, 'client_mismatch'],
  [/oauth client was not found|unknown client/i, 'client_not_found'],
  [/reauth related error|reauthentication (?:is )?required/i, 'reauth_required'],
  [/client is unauthorized|client (?:is )?not authorized/i, 'client_not_authorized'],
  [/^bad request\.?$/i, 'bad_request'],
];

function identifier(value) {
  if (typeof value !== 'string' || !value || value.length > 64) return undefined;
  const key = value.trim().toLowerCase();
  return codes.has(key) ? key : undefined;
}

function safeOAuthDetails(value) {
  if (!value || typeof value !== 'object') return undefined;
  const result = {};
  for (const field of ['code', 'subtype', 'status', 'challenge']) {
    const key = identifier(value[field]);
    if (key) result[field] = key;
    else if (typeof value[field] === 'string') result[field] = 'unrecognized';
  }
  if (['oauth', 'nested', 'missing', 'malformed'].includes(value.format)) result.format = value.format;
  if (descriptions.has(value.detail)) {
    result.detail = value.detail;
    result.description = descriptions.get(value.detail);
  }
  return Object.keys(result).length ? result : undefined;
}

function oauthDetails(response, body) {
  const error = body?.error;
  const nested = error && typeof error === 'object' && !Array.isArray(error);
  const header = response.headers?.get?.('www-authenticate') || '';
  const challenge = /(?:^|[ ,])error\s*=\s*"?([a-z_]+)"?(?=,|\s|$)/i.exec(header)?.[1];
  const description = body?.error_description ?? error?.message ?? body?.message;
  let format = 'missing';
  if (!body || typeof body !== 'object' || Array.isArray(body)) format = 'malformed';
  else if (nested) format = 'nested';
  else if (typeof error === 'string') format = 'oauth';
  const detail = typeof description === 'string'
    ? patterns.find(([pattern]) => pattern.test(description.slice(0, 1024)))?.[1] : undefined;
  return safeOAuthDetails({
    format, code: nested ? error.code : error, subtype: body?.error_subtype ?? error?.error_subtype,
    status: error?.status ?? body?.status, challenge, detail,
  });
}

function tokenMessage(details, status) {
  const { code, subtype, challenge, description } = details;
  const key = [subtype, code, details.status, challenge].find(value => codes.has(value));
  const labels = [...new Set([code, subtype, details.status, challenge].filter(value => codes.has(value)))];
  const label = ['HTTP ' + status, ...labels].join(' / ');
  const message = codes.get(key) || (description ? '' : '令牌请求被拒绝，响应中没有可识别的具体原因。');
  const extra = description && description !== message ? description : '';
  return `${message}${extra}（${label}）`;
}

module.exports = { oauthDetails, safeOAuthDetails, tokenMessage };
