'use strict';

/**
 * Synchronous fail-closed secret redaction & workspace path containment middleware.
 */

const fs = require('node:fs');
const path = require('node:path');

const BLOCKED_FILENAME_RE = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|id_ecdsa|credentials\.json|gui\.token|k_vault\.dpapi|k_hub\.key|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.dpapi)$/i;

const REDACTION_RULES = [
  { name: 'pem_private_key_block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, replace: '[REDACTED_PRIVATE_KEY]' },
  { name: 'pem_private_key_header', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/gi, replace: '[REDACTED_PRIVATE_KEY]' },
  { name: 'aws_access_key', re: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g, replace: '[REDACTED_AWS_KEY]' },
  { name: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, replace: '[REDACTED_GH_TOKEN]' },
  { name: 'sk_api_key', re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, replace: '[REDACTED_API_KEY]' },
  { name: 'jwt_token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: '[REDACTED_JWT]' },
  { name: 'auth_header', re: /(\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token)\s+)[^\s"'`<>]+/gi, replace: '$1[REDACTED]' },
  { name: 'cookie_header', re: /(\b(?:Set-)?Cookie\s*[:=]\s*)[^\r\n]+/gi, replace: '$1[REDACTED_COOKIE]' },
  { name: 'session_cookie_val', re: /(\b(?:__Secure-next-auth\.session-token|__Host-next-auth\.csrf-token|cf_clearance|sessionid|connect\.sid)\s*=\s*)[^;\s"'`]+/gi, replace: '$1[REDACTED_SESSION]' },
  { name: 'url_secret_param', re: /([?&#](?:token|access_token|refresh_token|api_key|apikey|secret|password|auth|code)=)[^&#\s"'`]+/gi, replace: '$1[REDACTED]' },
  { name: 'generic_kv_secret', re: /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|auth[_-]?token)\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;}\]]+/gi, replace: '$1[REDACTED]' },
];

function isBlockedSecretFilename(filePath) {
  const base = path.basename(String(filePath || ''));
  return BLOCKED_FILENAME_RE.test(base);
}

function redactSecretsSync(input) {
  if (typeof input !== 'string') {
    throw new Error('REDACTION_FAILED: input must be a string (fail-closed)');
  }
  let text = input;
  let redactions = 0;
  const matchedRules = new Set();

  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.re, (...args) => {
      redactions++;
      matchedRules.add(rule.name);
      if (typeof rule.replace === 'string' && rule.replace.includes('$1')) {
        return rule.replace.replace('$1', args[1] || '');
      }
      return rule.replace;
    });
  }

  return {
    text,
    redactions,
    hadSecrets: redactions > 0,
    matchedRules: Array.from(matchedRules),
  };
}

function normalizeCmp(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertPathContainedInRoots(targetPath, allowedRoots) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new Error('SECURITY_VIOLATION: Invalid target path');
  }
  const absTarget = path.resolve(targetPath);
  if (!fs.existsSync(absTarget)) {
    throw new Error(`Target path does not exist: ${absTarget}`);
  }
  const lstat = fs.lstatSync(absTarget);
  if (lstat.isSymbolicLink()) {
    throw new Error(`SECURITY_VIOLATION: Symlink target rejected: ${absTarget}`);
  }
  const realTarget = fs.realpathSync(absTarget);
  const targetCmp = normalizeCmp(realTarget);

  const validRoots = [];
  for (const r of allowedRoots || []) {
    if (!r || typeof r !== 'string') continue;
    try {
      if (fs.existsSync(r)) validRoots.push(fs.realpathSync(path.resolve(r)));
    } catch {}
  }

  const allowed = validRoots.some((realRoot) => {
    const rootCmp = normalizeCmp(realRoot);
    return targetCmp === rootCmp || targetCmp.startsWith(rootCmp + path.sep);
  });

  if (!allowed) {
    throw new Error(`SECURITY_VIOLATION: Path '${realTarget}' is outside allowed workspace roots`);
  }
  return realTarget;
}

module.exports = {
  REDACTION_RULES,
  isBlockedSecretFilename,
  redactSecretsSync,
  assertPathContainedInRoots,
};
