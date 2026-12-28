import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readMetadataConfig } from "./metadata.js";
import { createApp } from "./app.js";
import { fixtureAdapter, fixtureProjects } from "./fixtures.js";
import { odinAdapter } from "./adapters/odin.js";
import { openStore } from "./store.js";
import { createProjectRegistry } from "./projects.js";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const fixture = process.env.BUGREPORTER_FIXTURE_MODE === "true";
const host = process.env.HOST || "127.0.0.1",
  port = Number(process.env.PORT) || 4320;
const origin = process.env.BUGREPORTER_ORIGIN || `http://127.0.0.1:${port}`;
if (
  fixture &&
  (!["127.0.0.1", "localhost", "::1"].includes(host) ||
    process.env.NODE_ENV === "production")
)
  throw new Error("Fixture mode must bind to loopback outside production.");
const directory = resolve(
  process.env.BUGREPORTER_DATA_DIR || join(root, ".local", "backend"),
);
// The projects file only seeds an empty database. After that, projects and websites
// are managed in the inbox under Project settings.
const seed = fixture
  ? fixtureProjects
  : process.env.BUGREPORTER_PROJECTS_FILE
    ? () => JSON.parse(readFileSync(process.env.BUGREPORTER_PROJECTS_FILE, "utf8"))
    : null;
const store = openStore(directory, process.env.BUGREPORTER_STORAGE_KEY);
const projects = createProjectRegistry({ db: store.db, seed });
const adapter = fixture
  ? fixtureAdapter({ projects })
  : odinAdapter({
      baseUrl: process.env.ODIN_URL,
      clientId: process.env.ODIN_CLIENT_ID,
      clientSecret: process.env.ODIN_CLIENT_SECRET,
      projects,
    });
let mailer;
if (fixture) {
  const outbox = join(directory, "fixture-mail");
  mkdirSync(outbox, { recursive: true, mode: 0o700 });
  mailer = {
    async send(message) {
      writeFileSync(
        join(outbox, Date.now() + "-" + crypto.randomUUID() + ".json"),
        JSON.stringify(message),
        { mode: 0o600, flag: "wx" },
      );
    },
  };
} else mailer = adapter.mailer;
// Assistant (MCP) access stays off until approved assistant origins are configured or loopback
// redirects are allowed for clients on the person's own computer, such as Claude Code and Codex.
// Fixture mode turns it on for loopback clients and callbacks only.
const list = (value) => (value || "").split(",").map((item) => item.trim()).filter(Boolean);
const redirectOrigins = list(process.env.BUGREPORTER_MCP_CLIENT_REDIRECT_ORIGINS),
  eventHosts = list(process.env.BUGREPORTER_MCP_EVENT_CALLBACK_HOSTS),
  loopbackRedirects = process.env.BUGREPORTER_MCP_LOOPBACK_REDIRECTS === "true";
for (const value of redirectOrigins)
  if (new URL(value).origin !== value || !value.startsWith("https://"))
    throw new Error("Assistant redirect origins must be HTTPS origins without a path.");
for (const value of eventHosts)
  if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value))
    throw new Error("Event callback hosts must be host names, optionally starting with *.");
const mcp = redirectOrigins.length || loopbackRedirects || fixture
  ? { clientRedirectOrigins: redirectOrigins, eventCallbackHosts: eventHosts, allowLoopbackRedirects: loopbackRedirects, allowLoopbackCallbacks: fixture }
  : undefined;
const frontendDirectory = join(root, "frontend", "dist"),
  widgetPath = join(root, "widget", "dist", "widget.js");
const service = createApp({
  directory,
  adapter,
  mailer,
  origin,
  fixture,
  store,
  faultlineOrigin: process.env.FAULTLINE_ORIGIN,
  odinTicketSync: !fixture && process.env.BUGREPORTER_ODIN_TICKET_SYNC === "true",
  emailReplies: !fixture && process.env.BUGREPORTER_ODIN_EMAIL_REPLIES === "true",
  assigneeEmails: !fixture && process.env.BUGREPORTER_ODIN_ASSIGNEE_EMAILS === "true",
  metadataConfig: readMetadataConfig(),
  mcp,
  frontendDirectory: existsSync(frontendDirectory)
    ? frontendDirectory
    : undefined,
  widgetPath: existsSync(widgetPath) ? widgetPath : undefined,
});
const server = service.app.listen(port, host, () =>
  console.log(
    `Bug Reporter listening at ${origin}${fixture ? " (local fixtures)" : ""}`,
  ),
);
service
  .resumeMail()
  .catch(() => console.error("Queued mail could not be resumed."));
service.runRetention();
service.resumeMetadata().catch(() => console.error("Report metadata could not be resumed."));
const metadataTimer = setInterval(() => service.resumeMetadata().catch(() => console.error("Report metadata could not be resumed.")), 5000);
metadataTimer.unref();
service.resumeFaultline().catch(() => console.error('FaultLine synchronization could not be resumed.'));
const faultlineTimer = setInterval(() => service.resumeFaultline().catch(() => console.error('FaultLine synchronization could not be resumed.')), 60000);
faultlineTimer.unref();
const odinTimer = setInterval(() => service.resumeOdin().catch(() => console.error("Odin ticket synchronization could not be resumed.")), 10000);
odinTimer.unref();
const repliesTimer = setInterval(() => service.resumeReplies().catch(() => console.error("Email replies could not be collected from Odin.")), 60000);
repliesTimer.unref();
const eventsTimer = setInterval(() => service.resumeEvents().catch(() => console.error("Assistant events could not be delivered.")), 5000);
eventsTimer.unref();
// Converts document attachments to Markdown in the background; reading one converts it sooner.
const documentsTimer = setInterval(() => service.resumeDocuments().catch(() => console.error("Document attachments could not be converted.")), 10000);
documentsTimer.unref();
const timer = setInterval(() => service.runRetention(), 60000);
timer.unref();
const mailTimer = setInterval(
  () =>
    service
      .resumeMail()
      .catch(() =>
        console.error("Odin delivery status could not be refreshed."),
      ),
  30000,
);
mailTimer.unref();
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    clearInterval(timer);
    clearInterval(metadataTimer);
    clearInterval(mailTimer);
    clearInterval(faultlineTimer);
    clearInterval(odinTimer);
    clearInterval(repliesTimer);
    clearInterval(eventsTimer);
    clearInterval(documentsTimer);
    server.close(async () => {
      await service.stopEvents();
      await service.stopDocuments();
      await service.stopMetadata();
      await service.stopFaultline();
      await service.stopOdin();
      await service.stopReplies();
      service.close();
      process.exit(0);
    });
  });
