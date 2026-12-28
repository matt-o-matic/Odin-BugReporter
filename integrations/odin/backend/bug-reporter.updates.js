import { createHash } from 'node:crypto';
import { HttpError } from '../../lib/errors/http-error.js';
import { renderEmailFromTemplate } from '../mail/mail.service.js';
import { REPORTING_UPDATE_TEMPLATE_ID } from './bug-reporter.mail-repository.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function registerReportingUpdates({ router, oauth, wrap, internal, assigned, authRepository, assistantRepository, projectRepository, mailRepository }) {
  const path = '/projects/:projectId/report-updates/:notificationId';
  async function context(req) {
    if (!mailRepository?.queueReportingMail) throw new HttpError(503, 'Odin reporting mail is not configured.');
    const { application, token } = req.oauthAuth, { projectId, notificationId } = req.params;
    if (!application.projectIds.includes(projectId) || !/^[a-zA-Z0-9_-]{1,100}$/.test(notificationId)) throw new HttpError(404, 'Report update not found.');
    if (token.userId) await internal(req);
    const project = await projectRepository.getProjectAccess({ projectId, tenantId: application.tenantId, userId: token.userId ?? '' });
    if (!project?.exists) throw new HttpError(404, 'Report update not found.');
    return { application, projectId, targetId: 'reportupdate:' + hash(JSON.stringify([application.id, application.tenantId, projectId, notificationId])) };
  }
  router.get(path, oauth, wrap(async (req, res) => {
    const { targetId } = await context(req);
    const delivery = await mailRepository.getReportingMail({ targetId });
    if (!delivery) throw new HttpError(404, 'Report update not found.');
    res.json({ delivery });
  }));
  router.post(path, oauth, wrap(async (req, res) => {
    const { application, projectId, targetId } = await context(req);
    const body = req.body ?? {}, { reporterKind, reporterId, reportId, reportUrl, title, status, comment = '', priority, updateType = 'status', retryVersion = 0 } = body;
    if (Object.keys(body).some(key => !['reporterKind', 'reporterId', 'reportId', 'reportUrl', 'title', 'status', 'comment', 'priority', 'updateType', 'retryVersion'].includes(key)) ||
      !['internal', 'collaborator'].includes(reporterKind) || typeof reporterId !== 'string' || reporterId.length > 200 ||
      typeof reportId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(reportId) ||
      typeof title !== 'string' || !title.trim() || title.length > 300 || /[\r\n]/.test(title) ||
      !['status', 'manual'].includes(updateType) || !(updateType === 'manual' ? ['New', 'Triaged', 'In progress', 'Resolved', 'Closed'] : ['Resolved', 'Closed']).includes(status) || (priority !== undefined || updateType === 'manual') && !['Low', 'Normal', 'High', 'Urgent'].includes(priority) || updateType === 'manual' && (typeof comment !== 'string' || !comment.trim()) || typeof comment !== 'string' || comment.length > 20000 ||
      !Number.isSafeInteger(retryVersion) || retryVersion < 0) throw new HttpError(400, 'Invalid report update.');
    let url;
    try { url = new URL(reportUrl); } catch { throw new HttpError(400, 'Invalid report link.'); }
    if (typeof reportUrl !== 'string' || reportUrl.length > 2048 || url.username || url.password || url.hash || url.pathname !== '/' || url.searchParams.get('reportId') !== reportId || !application.redirectUris.some(uri => new URL(uri).origin === url.origin)) throw new HttpError(403, 'Report link is not registered for this application.');
    let person;
    if (reporterKind === 'internal') {
      person = await authRepository.findUserById(reporterId);
      if (!await assigned(person, projectId, application.tenantId)) person = null;
    } else {
      person = (await assistantRepository.listProjectStakeholders({ projectId, tenantId: application.tenantId })).find(value => value.id === reporterId);
    }
    if (!person) throw new HttpError(404, 'The reporter is no longer assigned to this project.');
    if (typeof person.email !== 'string' || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(person.email)) throw new HttpError(409, 'Correct the reporter email in Odin before retrying.');
    const templateId = body.priority === undefined && body.updateType === undefined ? 'bug-reporter-update-v1' : REPORTING_UPDATE_TEMPLATE_ID;
    const rendered = await renderEmailFromTemplate({ mailRepository, templateId, vars: {
      reporterName: escape(person.name || 'Tester'), priority: escape(priority || 'Not supplied'), statusLabel: escape(status), introduction: updateType === 'manual' ? 'There is an update on your bug report.' : `Your bug report has been ${status.toLowerCase()}.`, reportTitle: escape(title), status: status.toLowerCase(),
      customerComment: comment.trim() ? '<h3>Message from the team</h3><p>' + escape(comment).replace(/\r?\n/g, '<br>') + '</p>' : '',
      reportUrl: escape(url.href),
    } });
    rendered.subject = updateType === 'manual' ? `Update on your bug report: ${title}` : `Your bug report has been ${status.toLowerCase()}: ${title}`;
    const requestHash = hash(JSON.stringify([reporterKind, reporterId, reportId, url.href, title, status, comment, person.email.trim().toLowerCase(), ...(body.priority === undefined && body.updateType === undefined ? [] : [priority ?? null, updateType])]));
    const delivery = await mailRepository.queueReportingMail({ ...rendered, recipientEmail: person.email, templateId, targetId, requestHash, retryVersion });
    if (delivery.conflict) throw new HttpError(409, 'This notification identifier was already used for different report data.');
    res.status(delivery.status === 'queued' ? 202 : 200).json({ delivery });
  }));
}
