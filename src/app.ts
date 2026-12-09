import express, { type ErrorRequestHandler } from "express";
import { isNotificationQueueReady, notificationQueue } from "./jobs/notification.job";
import notificationRoutes from "./routes/notification.route";

const app = express();

app.use(express.json());

const handleJsonErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (error.type === "entity.parse.failed") {
    res.status(400).json({ error: "Invalid JSON request body" });
  } else if (error.type === "entity.too.large") {
    res.status(413).json({ error: "Request body is too large" });
  } else if (error.type === "charset.unsupported" || error.type === "encoding.unsupported") {
    res.status(415).json({ error: "Unsupported JSON charset or content encoding" });
  } else {
    next(error);
  }
};

app.use(handleJsonErrors);

app.use("/notify", notificationRoutes);

app.get("/ready", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const ready = await isNotificationQueueReady();
    return res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable" });
  } catch (error) {
    console.error("Notification queue readiness check failed:", error);
    return res.status(503).json({ status: "unavailable" });
  }
});

app.get("/", (req, res) => {
    res.send("Notification Service Running 🚀");
  });
  
const port = Number(process.env.PORT ?? 3000);

const server = app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close(async (error) => {
    if (error) {
      console.error("Could not close notification API server:", error);
      process.exitCode = 1;
    }
    try {
      await notificationQueue.close();
    } catch (error) {
      console.error("Could not close notification queue:", error);
      process.exitCode = 1;
    }
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
