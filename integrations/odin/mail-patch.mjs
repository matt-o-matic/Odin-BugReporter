import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function prepareReportingMail(target) {
  const repositoryFile = join(target, 'backend/src/modules/mail/mail.repository.js');
  const templateFile = join(target, 'backend/src/modules/mail/mail.templates.js');
  let repository = await readFile(repositoryFile, 'utf8'), templates = await readFile(templateFile, 'utf8');
  const changes = [];
  if (!repository.includes('getReportingMailMemory')) {
    const marker = 'export function createMysqlMailRepository({ pool } = {}) {';
    const parts = repository.split(marker);
    const anchor = '    async getTemplate({ templateId }) {';
    if (parts.length !== 2 || !parts.every(value => value.includes(anchor)) || !repository.includes("import { randomUUID } from 'node:crypto';")) throw new Error('Reporting mail repository anchors are missing.');
    parts[0] = parts[0].replace(anchor, '    async queueReportingMail(input) { return queueReportingMailMemory(state, input); },\n    async getReportingMail({ targetId }) { return getReportingMailMemory(state, targetId); },\n' + anchor);
    parts[1] = parts[1].replace(anchor, '    async queueReportingMail(input) { return queueReportingMailMysql(pool, () => ensureMysqlMailDeliverySchema(pool), input); },\n    async getReportingMail({ targetId }) { return getReportingMailMysql(pool, () => ensureMysqlMailDeliverySchema(pool), targetId); },\n' + anchor);
    repository = parts.join(marker).replace("import { randomUUID } from 'node:crypto';", "import { randomUUID } from 'node:crypto';\nimport { getReportingMailMemory, queueReportingMailMemory, getReportingMailMysql, queueReportingMailMysql } from '../bug-reporter/bug-reporter.mail-repository.js';");
    if (!repository.includes('function ensureMysqlMailDeliverySchema')) throw new Error('Odin mail table initializer is missing.');
    changes.push({ file: repositoryFile, value: repository });
  } else if ((repository.match(/async queueReportingMail\(/g) ?? []).length !== 2) throw new Error('Reporting mail repository patch is incomplete.');
  if (!templates.includes("['bug-reporter-key-v2']")) {
    const anchor = 'export const builtInTemplates = {';
    if (!templates.includes(anchor)) throw new Error('Reporting mail template anchor is missing.');
    templates = templates.replace(anchor, anchor + `
  ['bug-reporter-key-v2']: {
    name: 'Bug reporting access',
    subject: 'Your bug reporting key',
    styles: 'code { font-size:16px; overflow-wrap:anywhere; }',
    contents: '<h2>Hello {{stakeholderName}}</h2><p>You have been invited to report website issues through {{applicationName}}.</p><p>Your one-time reporting key is:</p><p><code>{{reportingKey}}</code></p><p>Start on the website you are testing:</p>{{websiteLinks}}<p>Click the bug icon, choose Connect and enable, and enter your key in the access window. Complete the connection and return to the website. Click the bug icon and choose Report a bug when you find an issue.</p><p>Review your submitted reports at <a href="{{reporterUrl}}">Bug Reporter</a>.</p><p>This unused key expires {{expiresAt}}. After redemption, access expires after 30 days of inactivity.</p>',
  },`);
    changes.push({ file: templateFile, value: templates });
  }
  if (!templates.includes("['bug-reporter-update-v1']")) {
    templates = templates.replace('export const builtInTemplates = {', `export const builtInTemplates = {
  ['bug-reporter-update-v1']: {
    name: 'Bug report status update',
    subject: 'Your bug report has been {{status}}: {{reportTitle}}',
    styles: 'p { overflow-wrap:anywhere; }',
    contents: '<h2>Hello {{reporterName}}</h2><p>Your bug report <strong>{{reportTitle}}</strong> has been {{status}}.</p>{{customerComment}}<p><a href="{{reportUrl}}">View your report</a> in Bug Reporter.</p>',
  },`);
    const pending = changes.find(change => change.file === templateFile);
    if (pending) pending.value = templates; else changes.push({ file: templateFile, value: templates });
  }
  if (!templates.includes("['bug-reporter-update-v2']")) {
    templates = templates.replace('export const builtInTemplates = {', `export const builtInTemplates = {
  ['bug-reporter-update-v2']: {
    name: 'Bug report update with status and priority',
    subject: 'Update on your bug report: {{reportTitle}}',
    styles: 'p { overflow-wrap:anywhere; }',
    contents: '<h2>Hello {{reporterName}}</h2><p>{{introduction}}</p><h3>{{reportTitle}}</h3><p><strong>Status:</strong> {{statusLabel}}<br><strong>Priority:</strong> {{priority}}</p>{{customerComment}}<p><a href="{{reportUrl}}">View your report</a> in Bug Reporter.</p>',
  },`);
    const pending = changes.find(change => change.file === templateFile);
    if (pending) pending.value = templates; else changes.push({ file: templateFile, value: templates });
  }
  return changes;
}

if (process.argv[1]?.endsWith('mail-patch.mjs') && process.argv[2]) {
  for (const change of await prepareReportingMail(process.argv[2])) await writeFile(change.file, change.value);
}
