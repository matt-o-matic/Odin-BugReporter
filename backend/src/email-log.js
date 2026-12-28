const emailTypes = new Set(["collaborator-key", "report-update"]);
const deliveryStates = new Set(["queued", "sent", "failed", "unknown"]);

const reportSubject = ({ title, status, updateType }) =>
  updateType === "addition"
    ? `New information on a bug assigned to you: ${title}`
    : updateType === "reopening"
      ? `A bug assigned to you was reopened: ${title}`
      : updateType === "manual"
        ? `Update on your bug report: ${title}`
        : `Your bug report has been ${String(status).toLowerCase()}: ${title}`;

export function collaboratorKeyEmailContent({
  stakeholderName,
  applicationName = "Bug Reporter",
  reportingKey,
  expiresAt,
  reporterUrl,
  websiteUrls = [],
}) {
  const websites = websiteUrls.length
    ? websiteUrls.map((url) => `- ${url}`).join("\n")
    : "Open the website provided by your project team. You can also find its link in Bug Reporter after signing in.";
  return {
    subject: "Your bug reporting key",
    body: [
      `Hello ${stakeholderName || "Tester"}`,
      `You have been invited to report website issues through ${applicationName}.`,
      `Your one-time reporting key is:\n\n${reportingKey}`,
      `Start on the website you are testing:\n\n${websites}`,
      "Click the bug icon, choose Connect and enable, and enter your key in the access window. Complete the connection and return to the website. Click the bug icon and choose Report a bug when you find an issue.",
      `Review your submitted reports at Bug Reporter:\n${reporterUrl}`,
      `This unused key expires ${expiresAt}. After redemption, access expires after 30 days of inactivity.`,
    ].join("\n\n"),
  };
}

function reportBody({ recipientName, title, status, priority, comment, reportUrl, updateType, authorName, fileCount }) {
  if (updateType === "addition" || updateType === "reopening") {
    const files = fileCount ? `${fileCount} ${fileCount === 1 ? "file" : "files"} added.` : null;
    return [
      recipientName ? `Hello ${recipientName},` : null,
      `${authorName || "The reporter"} ${updateType === "addition" ? "added information to" : "reopened"} a bug assigned to you.`,
      title,
      comment ? `${updateType === "addition" ? "Information" : "Reason"}:\n${comment}` : null,
      files,
      `View report: ${reportUrl}`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const introduction =
    updateType === "manual"
      ? "There is an update on your bug report."
      : `Your bug report has been ${String(status).toLowerCase()}.`;
  return [
    recipientName ? `Hello ${recipientName},` : null,
    introduction,
    title,
    `Status: ${status}`,
    `Priority: ${priority}`,
    comment ? `Message from the team:\n${comment}` : null,
    `View report: ${reportUrl}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function createEmailLog({ store, clock }) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS email_log (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    type TEXT NOT NULL,
    created INTEGER NOT NULL,
    sent INTEGER,
    delivery TEXT NOT NULL DEFAULT 'queued',
    report_id TEXT REFERENCES reports(id) ON DELETE CASCADE,
    content TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS email_log_project ON email_log(project,created,id);`);

  const insert = db.prepare(
    "INSERT INTO email_log(id,project,type,created,sent,delivery,report_id,content) VALUES(?,?,?,?,?,?,?,?)",
  );

  function record({ id, project, type, created, sent = null, delivery = "queued", reportId = null, content }) {
    if (!emailTypes.has(type) || !deliveryStates.has(delivery))
      throw new Error("Invalid email audit record.");
    insert.run(
      id,
      project,
      type,
      created,
      sent,
      delivery,
      reportId,
      store.seal(content),
    );
  }

  function recordKey({ id, project, collaborator, payload, created }) {
    const auditContent = collaboratorKeyEmailContent({
      stakeholderName: collaborator.name,
      applicationName: payload.applicationName,
      reportingKey: "[one-time key hidden]",
      expiresAt: payload.expiresAt,
      reporterUrl: payload.reporterOrigin,
      websiteUrls: payload.websiteUrls,
    });
    record({
      id,
      project: project.id,
      type: "collaborator-key",
      created,
      content: {
        recipient: {
          id: collaborator.id,
          kind: "collaborator",
          name: collaborator.name ?? null,
          email: payload.to,
        },
        subject: auditContent.subject,
        body: auditContent.body,
        contentAvailable: true,
        contentSource: "snapshot",
        unavailableReason: null,
      },
    });
  }

  // `recipient` is the assignee for a notice about the reporter's information; otherwise the
  // reporter receives the email.
  function recordReportUpdate({ id, row, payload, created, recipient = null }) {
    let reporter = null;
    try {
      reporter = JSON.parse(row.data).reporter ?? null;
    } catch {
      // The report payload is already validated before storage. Keep the audit durable
      // even if a legacy row cannot supply a display name.
    }
    const recipientName = recipient ? recipient.name ?? null : reporter?.name ?? null;
    record({
      id,
      project: row.project,
      type: "report-update",
      created,
      reportId: row.id,
      content: {
        recipient: {
          id: recipient ? recipient.id : row.reporter_id,
          kind: recipient ? recipient.kind : row.reporter_kind,
          name: recipientName,
          email: null,
        },
        subject: reportSubject(payload),
        body: reportBody({ ...payload, recipientName }),
        contentAvailable: true,
        contentSource: "snapshot",
        unavailableReason: null,
      },
    });
  }

  function setDelivery(id, delivery) {
    if (!deliveryStates.has(delivery) || delivery === "unknown")
      throw new Error("Invalid email delivery state.");
    db.prepare(
      "UPDATE email_log SET delivery=?,sent=CASE WHEN ?='sent' THEN coalesce(sent,?) ELSE sent END WHERE id=?",
    ).run(delivery, delivery, clock(), id);
  }

  function backfill() {
    for (const row of db
      .prepare(
        "SELECT id,project,collaborator,created,status,used,payload FROM collaborator_keys WHERE id NOT IN (SELECT id FROM email_log)",
      )
      .all()) {
      let content;
      if (row.payload) {
        try {
          const payload = store.unseal(row.payload);
          content = {
            recipient: {
              id: row.collaborator,
              kind: "collaborator",
              name: null,
              email: payload.to ?? null,
            },
            subject: payload.key ? "Your bug reporting key" : null,
            body: null,
            contentAvailable: false,
            contentSource: payload.key ? "derived" : "unavailable",
            unavailableReason:
              "This email predates the durable email log, so its exact body is unavailable.",
          };
        } catch {
          content = null;
        }
      }
      content ??= {
        recipient: {
          id: row.collaborator,
          kind: "collaborator",
          name: null,
          email: null,
        },
        subject: null,
        body: null,
        contentAvailable: false,
        contentSource: "unavailable",
        unavailableReason:
          "This email predates the durable email log, so its subject and body are unavailable.",
      };
      const delivery = ["queued", "sent", "failed"].includes(row.status)
        ? row.status
        : row.used !== null
          ? "sent"
          : "unknown";
      record({
        id: row.id,
        project: row.project,
        type: "collaborator-key",
        created: row.created,
        delivery,
        content,
      });
    }

    for (const row of db
      .prepare(
        `SELECT u.id,u.report_id,u.created,u.data,u.payload,u.delivery,
                r.project,r.reporter_id,r.reporter_kind,r.data AS report_data
           FROM report_updates u
           JOIN reports r ON r.id=u.report_id
          WHERE u.id NOT IN (SELECT id FROM email_log)`,
      )
      .all()) {
      let payload = null,
        update = null,
        report = null;
      try {
        payload = store.unseal(row.payload);
        update = JSON.parse(row.data);
        report = JSON.parse(row.report_data);
      } catch {
        // Preserve the row and mark unavailable fields explicitly below.
      }
      // A notice about the reporter's information went to the assignee named in its payload, and a
      // subscriber's copy of a team update to that subscriber.
      const addressed = Boolean(update?.recipient) || ["addition", "reopening"].includes(payload?.updateType);
      const recipient = {
        id: addressed ? payload?.reporterId ?? update.recipient.id : row.reporter_id,
        kind: addressed ? payload?.reporterKind ?? update.recipient.kind : row.reporter_kind,
        name: addressed ? update?.recipient?.name ?? null : report?.reporter?.name ?? null,
        email: null,
      };
      record({
        id: row.id,
        project: row.project,
        type: "report-update",
        created: row.created,
        delivery: ["queued", "sent", "failed"].includes(row.delivery)
          ? row.delivery
          : "unknown",
        reportId: row.report_id,
        content: {
          recipient,
          subject:
            payload && update
              ? reportSubject({
                  title: payload.title,
                  status: update.status,
                  // The subject follows the type Odin was sent. A receipt is stored as
                  // `submitted` for the inbox but sent as a manual update.
                  updateType: payload.updateType ?? update.updateType,
                })
              : null,
          body: null,
          contentAvailable: false,
          contentSource: payload && update ? "derived" : "unavailable",
          unavailableReason:
            "This email predates the durable email log, so its exact body is unavailable.",
        },
      });
    }
  }

  const summary = (row) => {
    let content;
    try {
      content = store.unseal(row.content);
    } catch {
      content = {
        recipient: { id: null, kind: null, name: null, email: null },
        subject: null,
        body: null,
        contentAvailable: false,
        contentSource: "unavailable",
        unavailableReason: "The stored email content could not be read.",
      };
    }
    return {
      id: row.id,
      type: row.type,
      delivery: row.delivery,
      createdAt: new Date(row.created).toISOString(),
      sentAt: row.sent === null ? null : new Date(row.sent).toISOString(),
      reportId: row.report_id,
      recipient: content.recipient,
      subject: content.subject,
      contentAvailable: content.contentAvailable,
      contentSource: content.contentSource,
      unavailableReason: content.unavailableReason,
      body: content.body,
      _created: row.created,
      _sent: row.sent,
    };
  };

  function list(
    project,
    {
      search = "",
      sort = "createdAt",
      direction = "desc",
      types = [],
      deliveries = [],
      from = null,
      to = null,
      limit = 25,
      offset = 0,
    },
  ) {
    const needle = search.trim().toLocaleLowerCase();
    const values = db
      .prepare("SELECT * FROM email_log WHERE project=?")
      .all(project)
      .map(summary)
      .filter((row) => {
        if (types.length && !types.includes(row.type)) return false;
        if (deliveries.length && !deliveries.includes(row.delivery))
          return false;
        if (from !== null && row._created < from) return false;
        if (to !== null && row._created > to) return false;
        if (!needle) return true;
        return [
          row.recipient?.name,
          row.recipient?.email,
          row.subject,
          row.type,
          row.delivery,
          row.body,
          row.reportId,
        ].some((value) =>
          String(value ?? "")
            .toLocaleLowerCase()
            .includes(needle),
        );
      });
    const selectors = {
      createdAt: (row) => row._created,
      sentAt: (row) => row._sent,
      recipient: (row) =>
        `${row.recipient?.name ?? ""}\u0000${row.recipient?.email ?? ""}`.toLocaleLowerCase(),
      subject: (row) => String(row.subject ?? "").toLocaleLowerCase(),
      type: (row) => row.type,
      delivery: (row) => row.delivery,
    };
    const select = selectors[sort],
      multiplier = ["asc", "ascending"].includes(direction) ? 1 : -1;
    values.sort((a, b) => {
      const left = select(a),
        right = select(b);
      if (left === null && right !== null) return 1;
      if (left !== null && right === null) return -1;
      if (left !== right) return (left < right ? -1 : 1) * multiplier;
      if (a._created !== b._created) return b._created - a._created;
      return a.id.localeCompare(b.id);
    });
    return {
      emails: values.slice(offset, offset + limit).map(({ body: _body, _created, _sent, ...row }) => row),
      total: values.length,
    };
  }

  function detail(project, id) {
    const row = db
      .prepare("SELECT * FROM email_log WHERE project=? AND id=?")
      .get(project, id);
    if (!row) return null;
    const { _created, _sent, ...result } = summary(row);
    return result;
  }

  return {
    backfill,
    detail,
    list,
    recordKey,
    recordReportUpdate,
    setDelivery,
  };
}
