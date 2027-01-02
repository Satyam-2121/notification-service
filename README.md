# Notification Service

A backend service that processes notifications asynchronously using Redis and BullMQ.

Instead of sending notifications directly from the API, requests are placed into a queue and processed by background workers. This approach improves performance, reliability, and scalability.

## Why I Built This

I wanted to learn how modern backend systems handle time-consuming tasks without blocking API requests.

This project helped me understand:

* Redis
* BullMQ
* Background Workers
* Queue-based Architecture
* Request Validation
* Asynchronous Processing

## Tech Stack

* TypeScript
* Express.js
* Redis
* BullMQ
* Zod

## System Design

```text
Client
   │
POST /notify
   │
   ▼
Express API
   │
   ▼
Zod Validation
   │
   ▼
BullMQ Queue
   │
   ▼
Redis
   │
   ▼
Worker
   │
   ▼
Notification Processing
```

## Features

### Create Notification

Accepts notification requests through a REST API.

### Validation Layer

All incoming requests are validated using Zod schemas.

### Queue Processing

Notifications are pushed into a BullMQ queue backed by Redis.

### Background Workers

Workers consume jobs independently from the API server.

### Asynchronous Architecture

The API responds after Redis confirms enqueueing, without waiting for delivery.
Producer Redis commands time out after 5 seconds, even if the connected socket
stalls. A timeout does not cancel a command Redis may already have received.

### Job Processing Flow

1. Client sends a notification request.
2. API validates the payload with Zod.
3. BullMQ adds the notification to Redis.
4. Worker picks up the job and revalidates the stored payload. Invalid jobs fail permanently without contacting SMTP.
5. Worker processes the notification asynchronously.

Transient delivery failures are retried up to two times after the initial attempt, with
exponential backoff starting at one second. After three unsuccessful attempts,
the job remains in the failed queue for inspection. A permanent SMTP rejection
(a 5xx reply) moves the job directly to the failed queue. Retries provide at-least-once
delivery: an ambiguous SMTP failure can result in a duplicate email.
Each SMTP connection or greeting can take up to 10 seconds, and an idle
SMTP connection closes after 60 seconds.
Redis retains the 1,000 most recent completed jobs for inspection. A completed
job means the SMTP transport accepted the message for sending; it does not
confirm inbox delivery. The worker log uses the same distinction.

## API Example

Request:

```json
{
  "type": "email",
  "to": "test@example.com",
  "subject": "Hello",
  "message": "First notification"
}
```

Response:

```json
{
  "status": "queued",
  "jobId": "42"
}
```

## Running Locally

With Node.js 20 or newer, install dependencies:

```bash
npm ci
```

Start Redis:

```bash
redis-server
```

Copy the example configuration from the project root:

```sh
cp .env.example .env
```

Fill in `EMAIL_USER` and `EMAIL_PASS` with the Gmail account and app password
used for notifications. The worker refuses to start while either is blank.
The API can accept jobs without those credentials if Redis is ready.

The worker loads this file when it starts. Keep the credentials private.
`.env` is excluded from Git. The API and worker connect to Redis at
`127.0.0.1:6379` by default. Set `REDIS_HOST` and `REDIS_PORT` in the
environment or in `.env` to use a different address.

Start API:

```bash
npm start
```

The API listens on port 3000 by default. Set the `PORT` environment variable
when your hosting platform assigns a different port, for example
`PORT=8080 npm start`.

`GET /` reports that the API is running. Use `GET /ready` to check
whether the notification queue is connected to Redis. It returns HTTP
503 while the queue is initializing or reconnecting. Readiness does not
measure SMTP health, available workers, or backlog.

A `202 Accepted` response and a job ID confirm Redis accepted the work,
not that the email was delivered. If the worker is busy, new jobs can wait
in Redis. The 1,000-job limit applies to completed history, not to
pending work.

This demo API does not authenticate callers; keep it on a trusted private
network and do not expose it as a public mail relay. Use a recipient address
you control when testing delivery. A 503 or lost response means the API could
not confirm enqueueing; it does not prove Redis never accepted the job. There
is no client-supplied idempotency key, so blindly resubmitting an ambiguous
request may cause duplicate notifications.

Start Worker:

```bash
npm run worker
```

## Tests

Run validation tests with `npm test` and TypeScript checks with `npx tsc --noEmit`.
For a faster runtime-only test pass, use `TS_NODE_TRANSPILE_ONLY=1 npm test`
on macOS/Linux. The explicit TypeScript source root supports this mode with
TypeScript 6; run the separate typecheck as well.
Run `npm run test:integration` to check retries and queue behavior against an
isolated Redis instance. The tests start and stop Redis automatically and
require `redis-server` on your PATH. No SMTP credentials or real mail are used.

To see how the API handles a slow delivery, run this from the repo root after
`npm ci`:

```sh
node --test --test-name-pattern="^a slow delivery does not block a second HTTP enqueue$" -r ts-node/register tests/notification-retry.integration.cjs
```

The test pauses a fake worker while it handles the first job. A second request
still returns HTTP 202 and its job waits in Redis. Releasing the first job lets
both finish. This demonstrates that enqueueing does not wait for delivery; it
does not test SMTP or how much backlog the system can handle.

## What I Learned

* How message queues work
* Why background workers are useful
* How Redis stores queue data
* How BullMQ manages jobs
* How to build asynchronous backend systems
* How to validate requests using Zod

## Future Improvements

* Dead Letter Queue (DLQ)
* PostgreSQL integration
* SMS notifications
* Docker support

## Author

Satyam Singh

GitHub: https://github.com/Satyam-2121
