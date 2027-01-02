import app from "./app";
import { logger } from "./lib/logger";
import { closeDb } from "./lib/mongodb";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

// Fail closed in production: required secrets must exist and be strong.
// Values are never logged — only variable names.
if (process.env["NODE_ENV"] === "production") {
  const problems: string[] = [];
  const requireStrong = (name: string, value: string | undefined) => {
    if (!value || value.length < 32) problems.push(name);
  };
  requireStrong(
    "OUTLINE_ENCRYPTION_KEY or SESSION_SECRET",
    process.env["OUTLINE_ENCRYPTION_KEY"] || process.env["SESSION_SECRET"],
  );
  requireStrong("WEBHOOK_SECRET", process.env["WEBHOOK_SECRET"]);
  if (process.env["MG_PRODUCT_API_SECRET"]) {
    requireStrong("MG_PRODUCT_API_SECRET", process.env["MG_PRODUCT_API_SECRET"]);
  }
  if (!process.env["CORS_ALLOWED_ORIGINS"]) problems.push("CORS_ALLOWED_ORIGINS");
  if (!process.env["MINI_APP_URL"]) problems.push("MINI_APP_URL");
  if (problems.length > 0) {
    throw new Error(
      `Missing or weak production environment variables: ${problems.join(", ")}`,
    );
  }
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
});

// Graceful shutdown: stop accepting connections, let in-flight requests
// finish, close Mongo, then exit. A hard deadline forces exit so the
// host never has to SIGKILL a hung process mid-request.
let shuttingDown = false;
function shutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down");

  const force = setTimeout(() => {
    logger.error("Graceful shutdown timed out — forcing exit");
    process.exit(1);
  }, 15_000);
  force.unref();

  server.close(() => {
    closeDb()
      .catch((err) => logger.error({ err }, "Mongo close failed"))
      .finally(() => process.exit(exitCode));
  });
  // Drop idle keep-alive sockets so close() is not held open by them.
  server.closeIdleConnections?.();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// A stray rejection should be visible in logs, not silently kill (or
// silently corrupt) the process. Log and keep serving; the failing
// operation's own error handling owns recovery.
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});

// After an uncaught exception the process state is unknowable — log,
// drain, and exit non-zero so the host restarts a clean instance.
process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught exception — shutting down");
  shutdown("uncaughtException", 1);
});
