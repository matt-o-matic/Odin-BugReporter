// Only explicit Odin project membership or a current project stakeholder grants access.
// `projects` is the reporting project registry that maps reporting projects to Odin.
export function odinAdapter({
  baseUrl,
  clientId,
  clientSecret,
  projects,
  fetchImpl = fetch,
  clock = Date.now,
}) {
  if (!baseUrl || !clientId || !clientSecret || !projects)
    throw new Error(
      "Odin URL, client credentials, and a project registry are required.",
    );
  const base = new URL(baseUrl);
  if (
    base.protocol !== "https:" &&
    !["127.0.0.1", "localhost"].includes(base.hostname)
  )
    throw new Error("Odin requires HTTPS.");
  let serviceToken = null,
    serviceExpiry = 0;
  async function request(path, { token, body, timeout = 10000 } = {}) {
    const response = await fetchImpl(new URL(path, base), {
      method: body ? "POST" : "GET",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    if (!response.ok) {
      const error = new Error("Odin access verification failed.");
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  async function appToken() {
    if (serviceToken && serviceExpiry > clock() + 10000) return serviceToken;
    const result = await request("/api/v1/oauth/token", {
      body: {
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "projects.read",
      },
    });
    const data = result.data ?? result;
    serviceToken = data.access_token;
    serviceExpiry = clock() + (Number(data.expires_in) || 3600) * 1000;
    if (!serviceToken) throw new Error("Odin returned no token.");
    return serviceToken;
  }
  const mapping = (id) => {
    const value = projects.get(id);
    if (!value) throw new Error("Unknown reporting project.");
    return value;
  };
  const unwrap = (result) => result.data ?? result;
  const credentials = { client_id: clientId, client_secret: clientSecret };
  async function refresh(identity, activity = false) {
    const value = unwrap(
      await request("/api/v1/bug-reporter/session/refresh", {
        body: {
          ...credentials,
          refresh_token: identity.refreshToken,
          activity,
        },
      }),
    );
    if (!value.access_token)
      throw new Error("Odin returned no delegated token.");
    identity.accessToken = value.access_token;
    identity.accessExpiresAt =
      clock() + (Number(value.expires_in) || 3600) * 1000;
  }
  const pathFor = (id, suffix) =>
    `/api/v1/bug-reporter/projects/${encodeURIComponent(mapping(id).odinProjectId)}/${suffix}`;
  const deliveryPath = (value) =>
    pathFor(
      value.projectId,
      value.kind === "report-update" ? `report-updates/${encodeURIComponent(value.notificationId)}` : `collaborators/${encodeURIComponent(value.collaboratorId)}/key-deliveries/${encodeURIComponent(value.keyId)}`,
    );
  async function getCollaborator(projectId, id) {
    const project = mapping(projectId);
    try {
      const result = unwrap(
        await request(
          pathFor(projectId, `collaborators/${encodeURIComponent(id)}`),
          { token: await appToken() },
        ),
      );
      const person = result.collaborator;
      if (
        !person ||
        String(person.projectId) !== String(project.odinProjectId) ||
        String(person.tenantId) !== String(project.odinTenantId)
      )
        return null;
      return { ...person, id: String(person.id) };
    } catch (error) {
      if (error.status === 404 || error.status === 403) return null;
      throw error;
    }
  }
  // Ticket synchronization uses a separate projects.write token so a missing write
  // grant stops only synchronization, not sign-in, access checks, or mail.
  let syncToken = null,
    syncExpiry = 0;
  async function writeToken() {
    if (syncToken && syncExpiry > clock() + 10000) return syncToken;
    const data = unwrap(await request("/api/v1/oauth/token", { body: { grant_type: "client_credentials", ...credentials, scope: "projects.write" } }));
    if (!data.access_token) throw new Error("Odin returned no token.");
    syncToken = data.access_token;
    syncExpiry = clock() + (Number(data.expires_in) || 3600) * 1000;
    return syncToken;
  }
  async function ticketCall(projectId, suffix, { method = "GET", json, bytes, contentType, headers = {} } = {}) {
    const response = await fetchImpl(new URL(pathFor(projectId, suffix), base), {
      method,
      headers: {
        Authorization: `Bearer ${await writeToken()}`,
        ...(json ? { "Content-Type": "application/json" } : {}),
        ...(bytes ? { "Content-Type": contentType } : {}),
        ...headers,
      },
      body: json ? JSON.stringify(json) : bytes,
      signal: AbortSignal.timeout(bytes ? 60000 : 15000),
      redirect: "error",
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) syncToken = null;
      // Odin explains conflicts such as an assignee who left the project.
      const error = new Error(response.status === 409 && typeof data?.error === "string" ? data.error : "Odin could not update the ticket.");
      error.status = response.status;
      throw error;
    }
    return unwrap(data);
  }
  const tickets = {
    url: (projectId) => new URL(`/app/projects/${encodeURIComponent(mapping(projectId).odinProjectId)}/tickets`, base).href,
    async put(projectId, reportId, body) {
      return (await ticketCall(projectId, `tickets/${encodeURIComponent(reportId)}`, { method: "PUT", json: body })).ticket;
    },
    async list(projectId, reportIds) {
      return (await ticketCall(projectId, `tickets?reportIds=${reportIds.map(encodeURIComponent).join(",")}`)).tickets;
    },
    async comments(projectId, reportId) {
      return (await ticketCall(projectId, `tickets/${encodeURIComponent(reportId)}/comments`)).comments;
    },
    async comment(projectId, reportId, body) {
      return (await ticketCall(projectId, `tickets/${encodeURIComponent(reportId)}/comments`, { method: "POST", json: body })).comment;
    },
    async file(projectId, reportId, { name, mediaType, bytes, uploaderId }) {
      return (await ticketCall(projectId, `tickets/${encodeURIComponent(reportId)}/files/${encodeURIComponent(name)}`, {
        method: "PUT", bytes, contentType: mediaType, headers: uploaderId ? { "X-Bug-Reporter-Uploader": uploaderId } : {},
      })).file;
    },
  };
  // Reporters' email replies that Odin received and checked, waiting for Bug Reporter.
  const replies = {
    async list(projectId, limit = 10) {
      // A page can carry up to 20 MB of attachments.
      return unwrap(await request(pathFor(projectId, `replies?limit=${limit}`), { token: await appToken(), timeout: 60000 })).replies ?? [];
    },
    async settle(projectId, replyId, outcome) {
      return unwrap(await request(pathFor(projectId, `replies/${encodeURIComponent(replyId)}/outcome`), { token: await appToken(), body: outcome }));
    },
  };
  return {
    tickets,
    replies,
    projectReference(id) { const p = mapping(id); return { odinTenantId: p.odinTenantId, odinProjectId: p.odinProjectId }; },
    mailer: {
      async send(value) {
        const result = unwrap(
          await request(deliveryPath(value), {
            token: await appToken(),
            body: value.kind === 'report-update' ? {
              reporterId: value.reporterId, reporterKind: value.reporterKind, reportId: value.reportId,
              reportUrl: value.reportUrl, title: value.title, status: value.status, comment: value.comment,
              ...(value.priority ? { priority: value.priority } : {}),
              ...(value.updateType ? { updateType: value.updateType } : {}),
              // An assignee notice names the reporter and counts the files they added.
              ...(value.authorName !== undefined ? { authorName: value.authorName, fileCount: value.fileCount ?? 0 } : {}),
              retryVersion: value.retryVersion ?? 0,
            } : {
              key: value.key,
              expiresAt: value.expiresAt,
              reporterOrigin: value.reporterOrigin,
              websiteUrls: mapping(value.projectId).sites.map(site => site.origin),
              retryVersion: value.retryVersion ?? 0,
            },
          }),
        );
        return result.delivery;
      },
      async status(value) {
        try {
          return unwrap(
            await request(deliveryPath(value), { token: await appToken() }),
          ).delivery;
        } catch (error) {
          if (error.status === 404) return null;
          throw error;
        }
      },
    },
    projects,
    authorizationUrl({ state, codeChallenge, redirectUri }) {
      const url = new URL("/app/oauth/authorize", base);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "projects.read",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      }).toString();
      return url.href;
    },
    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const token = unwrap(
        await request("/api/v1/oauth/token", {
          body: {
            grant_type: "authorization_code",
            code,
            code_verifier: codeVerifier,
            redirect_uri: redirectUri,
            client_id: clientId,
            client_secret: clientSecret,
          },
        }),
      );
      if (!token.access_token) throw new Error("Odin returned no token.");
      const access = unwrap(
        await request("/api/v1/bug-reporter/access", {
          token: token.access_token,
        }),
      );
      if (access.identity?.kind !== "internal")
        throw new Error("A delegated user is required.");
      const session = unwrap(
        await request("/api/v1/bug-reporter/session", {
          token: token.access_token,
          body: credentials,
        }),
      );
      if (!session.refresh_token)
        throw new Error("Odin returned no reporting session.");
      return {
        ...access.identity,
        id: String(access.identity.id),
        accessToken: token.access_token,
        accessExpiresAt: clock() + (Number(token.expires_in) || 3600) * 1000,
        refreshToken: session.refresh_token,
      };
    },
    async getAccess(identity, { activity = false } = {}) {
      if (identity.kind === "collaborator") {
        const person = await getCollaborator(identity.projectId, identity.id);
        if (!person) return { identity, projects: [], available: [] };
        const project = mapping(identity.projectId);
        return {
          available: [],
          identity: { id: person.id, kind: "collaborator", name: person.name },
          projects: [
            {
              id: project.id,
              name: project.name,
              sites: project.sites,
              role: "collaborator",
            },
          ],
        };
      }
      if (identity.kind !== "internal" || !identity.accessToken)
        throw new Error("A delegated user is required.");
      if (
        identity.refreshToken &&
        (activity || identity.accessExpiresAt <= clock() + 10000)
      )
        await refresh(identity, activity);
      const result = unwrap(
        await request("/api/v1/bug-reporter/access", {
          token: identity.accessToken,
        }),
      );
      if (
        result.identity?.kind !== "internal" ||
        String(result.identity.id) !== String(identity.id) ||
        String(result.identity.tenantId) !== String(identity.tenantId)
      )
        throw new Error("Odin identity changed.");
      const assigned = result.projects.filter((remote) => remote.role === "internal");
      const mapped = projects.list();
      const mappingFor = (remote) =>
        mapped.find(
          (p) =>
            String(remote.id) === p.odinProjectId &&
            String(remote.tenantId) === p.odinTenantId,
        );
      return {
        identity: { ...result.identity, id: String(result.identity.id) },
        projects: assigned.flatMap((remote) => {
          const p = mappingFor(remote);
          return p ? [{ id: p.id, name: p.name, sites: p.sites, role: "internal" }] : [];
        }),
        // Odin projects this person may set up in Bug Reporter: allowlisted for the
        // OAuth application and explicitly assigned, but not yet mapped.
        available: assigned
          .filter((remote) => !mappingFor(remote))
          .map((remote) => ({
            odinProjectId: String(remote.id),
            odinTenantId: String(remote.tenantId),
            name: String(remote.name || "Odin project"),
          })),
      };
    },
    async getMembers(projectId, identity) {
      if (identity.kind !== "internal" || !identity.accessToken)
        throw new Error("Internal membership is required.");
      const result = unwrap(
        await request(pathFor(projectId, "members"), {
          token: identity.accessToken,
        }),
      );
      return result.members.map((m) => ({ ...m, id: String(m.id) }));
    },
    async getCollaborators(projectId, identity) {
      if (identity.kind !== "internal" || !identity.accessToken)
        throw new Error("Internal membership is required.");
      const result = unwrap(
        await request(pathFor(projectId, "collaborators"), {
          token: identity.accessToken,
        }),
      );
      return result.collaborators.map((m) => ({ ...m, id: String(m.id) }));
    },
    getCollaborator,
    async revoke(identity) {
      if (identity.refreshToken)
        await request("/api/v1/bug-reporter/session/revoke", {
          body: { ...credentials, refresh_token: identity.refreshToken },
        });
    },
  };
}
