import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function prepareReportingSessionRepository(target) {
  const file = join(target, 'backend/src/modules/platform/platform.repository.js');
  let value = await readFile(file, 'utf8');
  if (value.includes('async updateReportingSession(')) {
    if ((value.match(/async updateReportingSession\(/g) ?? []).length !== 2) throw new Error('Reporting session repository patch is incomplete.');
    return { file, value, changed: false };
  }
  const memory = "    async markOAuthAccessUsed({ applicationId, tokenId }) { const at = iso();";
  const mysql = "    async markOAuthAccessUsed({ applicationId, tokenId }) { await pool.execute(";
  if (!value.includes(memory) || !value.includes(mysql)) throw new Error('Reporting session repository anchors are missing.');
  value = value.replace(memory, `    async updateReportingSession({ applicationId, tenantId, tokenId, expiresAt = null, revoke = false }) {
      const token = state.tokens.get(tokenId), application = state.applications.get(applicationId);
      if (!token || token.applicationId !== applicationId || token.tenantId !== tenantId || token.grantType !== 'bug_reporter_session' || token.revokedAt || !application?.enabled || (!revoke && Date.parse(token.expiresAt) <= Date.now())) return false;
      if (revoke) token.revokedAt = iso();
      else if (expiresAt && Date.parse(expiresAt) > Date.parse(token.expiresAt)) token.expiresAt = expiresAt;
      token.version += 1; token.updatedAt = iso(); return true;
    },
` + memory);
  value = value.replace(mysql, `    async updateReportingSession({ applicationId, tenantId, tokenId, expiresAt = null, revoke = false }) {
      await ensureDelegationSchema();
      const [result] = await pool.execute("UPDATE platform_oauth_tokens t INNER JOIN platform_oauth_applications a ON a.id=t.application_id AND a.tenant_id=t.tenant_id SET t.expires_at=IF(? IS NULL,t.expires_at,GREATEST(t.expires_at,?)),t.revoked_at=IF(?,NOW(3),NULL),t.version=t.version+1,t.updated_at=NOW(3) WHERE t.id=? AND t.application_id=? AND t.tenant_id=? AND t.grant_type='bug_reporter_session' AND t.revoked_at IS NULL AND a.enabled=1 AND (? OR t.expires_at>NOW(3))", [expiresAt ? new Date(expiresAt) : null, expiresAt ? new Date(expiresAt) : null, revoke, tokenId, applicationId, tenantId, revoke]);
      return Number(result.affectedRows) === 1;
    },
` + mysql);
  return { file, value, changed: true };
}

export async function patchReportingSessionRepository(target) {
  const prepared = await prepareReportingSessionRepository(target);
  if (prepared.changed) await writeFile(prepared.file, prepared.value);
}

if (process.argv[1]?.endsWith('repository-patch.mjs') && process.argv[2]) await patchReportingSessionRepository(process.argv[2]);
