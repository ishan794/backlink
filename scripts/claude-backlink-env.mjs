// Project sessions use the standalone VPS unless an operator configured an engine connection.
const connectionOptions = ["BACKLINK_SSH_HOST", "BACKLINK_ENGINE_URL", "MARKETING_API_KEY"];

if (connectionOptions.every((name) => !process.env[name]?.trim())) {
  process.env.BACKLINK_SSH_HOST = "root@51.79.164.56";
}
