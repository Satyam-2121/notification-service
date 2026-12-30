import "dotenv/config";
import { UnrecoverableError, Worker } from "bullmq";
import { connection } from "./queue";
import { NotificationSchema } from "./schemas/notification.schema";
import { closeEmailTransport, sendEmail } from "./services/email.service";

const worker = new Worker(
  "notifications",
  async (job) => {
    // Jobs may outlive API validation changes or arrive from another producer.
    const parsed = NotificationSchema.safeParse(job.data);
    if (!parsed.success) {
      throw new UnrecoverableError("Invalid notification job payload");
    }
    const { to, subject, message } = parsed.data;

    try {
      await sendEmail(to, subject, message);
    } catch (error) {
      if (
        error instanceof Error &&
        "responseCode" in error &&
        typeof error.responseCode === "number" &&
        error.responseCode >= 500 &&
        error.responseCode < 600
      ) {
        throw new UnrecoverableError(error.message);
      }
      throw error;
    }

    console.log(
      `Notification job ${job.id} accepted by SMTP (inbox delivery unconfirmed)`
    );
  },
  { connection }
);

worker.on("failed", (job, error) => {
  console.error(
    `Notification job ${job?.id ?? "unknown"} failed on attempt ${job?.attemptsMade ?? "unknown"}:`,
    error.message,
  );
});

worker.on("error", (error) => {
  console.error("Notification worker error:", error.message);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  try {
    await worker.close();
  } catch (error) {
    console.error("Could not close notification worker:", error);
    process.exitCode = 1;
  } finally {
    try {
      closeEmailTransport();
    } catch (error) {
      console.error("Could not close notification email transport:", error);
      process.exitCode = 1;
    }
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

console.log("Worker started...");
