import "dotenv/config";

const portText = process.env.REDIS_PORT?.trim() || "6379";
const port = Number(portText);
if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("REDIS_PORT must be an integer between 1 and 65535.");
}

export const connection = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port,
};
