# Escalator and Lift Monitoring Microservice

Standalone Node.js worker package located at `backend/microservice/` (keep schema queries synced with `../prisma/schema.prisma`), containing three processes in one package and one Docker image:

1. **Producer** (`producer/mqtt-producer.js`) — subscribes to MQTT device topics (`+/events`, `+/responses`) at QoS 1, forwards messages into RabbitMQ with publish confirms, and withholds MQTT `PUBACK` until RabbitMQ confirms receipt.
2. **Consumer** (`consumer/rabbitmq-consumer.js`) — consumes `escalator.events` and `escalator.responses`, runs PostgreSQL transactions via `pg`, deduplicates events, manages `Place.underMaintenance`, updates `DeviceCommand` state, runs background sweepers, and publishes `{ alertId }` notifications.
3. **Notifier** (`notification/pushNotification.js`) — consumes `escalator.notifications`, checks severity and recipient permissions (including active `SUPER_ADMIN` accounts on `CRITICAL` alerts only), dispatches FCM push, SMTP email, and DLT SMS alerts, cleans up invalid FCM tokens, and sets `Alert.notifiedAt`.
4. **Command Publisher** (`command-publisher/command-publisher.js`) — consumes `escalator.commands` (`prefetch: 10`), validates the `PENDING` `DeviceCommand` + `ASSIGNED` `Device` in PostgreSQL (`pg` Pool `max: 5`), attaches `MQTT_COMMAND_TOKEN`, publishes QoS 1 (`retain: false`) to `<serialNo>/command`, and waits for MQTT `PUBACK` before acking RabbitMQ. Never logs the token or payload.

## Architecture

```text
+------------------+       QoS 1        +--------------------+
| Hardware Devices | -----------------> |     Producer       |
|  <serialNo>/...  |  events/responses  | (mqtt-producer.js) |
+------------------+                    +---------+----------+
                                                  | ConfirmChannel (routing keys: events, responses)
                                                  v
                                        +--------------------+
                                        |     RabbitMQ       |
                                        |  escalator.mqtt    |
                                        +----+----------+----+
                                             |          |
                      escalator.events       |          |  escalator.responses
                                             v          v
+------------------+   notifiedAt=NOW() +--------------------+   ConfirmChannel    +--------------------+
|     Notifier     | <----------------- |     Consumer       | ------------------> |     RabbitMQ       |
| pushNotification |   escalator.notify | rabbitmq-consumer  |   key: alert        |  escalator.notify  |
+--------+---------+                    +---------+----------+                     +--------------------+
         |                                        |
         | FCM / SMTP / SMS                       | pg Pool (max: 20 consumer / 10 notifier)
         v                                        v
+------------------+                    +--------------------+
| User Recipients  |                    |    PostgreSQL      |
+------------------+                    |  (Prisma Tables)   |
                                        +--------------------+
```

## MQTT Topics

Topics use `<DEVICE_ID>` matching `Device.serialNo` (case-insensitive DB lookup, exact topic vs payload `device_id` match):

| Topic | Direction | Purpose |
|---|---|---|
| `<DEVICE_ID>/events` | Device to Producer | Detection scenarios 1 to 5 (QoS 1) |
| `<DEVICE_ID>/responses` | Device to Producer | Command lifecycle replies and health/URL payloads |
| `<DEVICE_ID>/command` | Backend/Admin to Device | Outbound commands (`Device Status`, `Camera Temp URL`), not subscribed here |

## RabbitMQ Topology and DLQ Handling

All processes assert exchanges and queues with identical durable arguments (`x-dead-letter-exchange` and `x-dead-letter-routing-key`) so starting producer, consumer, or notifier in any order avoids `PRECONDITION_FAILED`.

| Exchange (direct) | Routing Key | Queue | Dead-Letter Exchange | Dead-Letter Queue (routing key) |
|---|---|---|---|---|
| `escalator.mqtt` | `events` | `escalator.events` | `escalator.mqtt.dlx` | `escalator.events.dlq` (`events.dlq`) |
| `escalator.mqtt` | `responses` | `escalator.responses` | `escalator.mqtt.dlx` | `escalator.responses.dlq` (`responses.dlq`) |
| `escalator.notify` | `alert` | `escalator.notifications` | `escalator.mqtt.dlx` | `escalator.notifications.dlq` (`alert.dlq`) |
| `escalator.commands` | `command` | `escalator.commands` | `escalator.commands.dlx` | `escalator.commands.dlq` (`command.dlq`) |

### Poison-Message Retries and Dead-Letter Inspection

- **Permanent bad payloads** (invalid JSON, missing required fields, topic/payload `device_id` mismatch, unknown device, non-`ASSIGNED` device, unknown `request_id`) are acknowledged and discarded immediately.
- **Connection-level outages** (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, pool timeouts, SQLSTATE `08xxx`, `57P01`, `53300`, or RabbitMQ publish failures) wait ~2 seconds and `nack` with `requeue: true`. They **never** increment the retry counter and **never** route to a DLQ.
- **Unexpected non-connection errors** increment an in-memory `Map` keyed by RabbitMQ `messageId` (UUID for events/responses, `alert-<id>` for notifications). After **5 attempts**, the message is rejected with `requeue: false` into its `.dlq` queue. Because the counter lives in memory, restarting the worker resets per-message attempt counts.

To inspect and replay DLQ messages using RabbitMQ Management CLI (`rabbitmqadmin`) or Management UI (port `15672`):

1. Inspect messages without consuming permanently (`ackmode=ack_requeue_true`):
   ```bash
   rabbitmqadmin get queue=escalator.events.dlq count=10 ackmode=ack_requeue_true
   ```
2. Replay messages back into the source exchange after fixing the underlying issue (using the Shovel plugin in Management UI under Admin -> Shovel Management, or moving from `escalator.events.dlq` to exchange `escalator.mqtt` with routing key `events`, `escalator.responses.dlq` with `responses`, or `escalator.notifications.dlq` to `escalator.notify` with `alert`).

## Scenario Mapping

| Scenario | Condition | AlertType | AlertSeverity | Place Update |
|---|---|---|---|---|
| `1` | Always | `RUNNING_EMPTY` | `INFO` | None |
| `2` | Always | `PERSON_WAITING_IDLE` | `WARNING` | None |
| `3` | `Place.underMaintenance = false` | `ESCALATOR_USED_AS_STAIRS` | `WARNING` | None |
| `3` | `Place.underMaintenance = true` | `WALKING_DURING_MAINTENANCE` | `CRITICAL` | None |
| `4` | Always | `LIFT_EMERGENCY` | `CRITICAL` | None |
| `5` | Always | `MAINTENANCE_DETECTED` | `INFO` | `underMaintenance = true`, `maintenanceSince = occurredAt`, `updatedAt = NOW()` |
| Other | Unknown integer | `OTHER` | `WARNING` | None |

## Environment Variables

Copy `.env.example` to `.env` and fill in environment-specific values. Never commit `.env` or Firebase service account JSON files.

| Variable | Process | Default | Description |
|---|---|---|---|
| `DATABASE_URL` | Consumer, Notifier | Required | PostgreSQL connection URL |
| `MQTT_HOST` | Producer | Required | MQTT broker URL, e.g. `mqtt://localhost` |
| `MQTT_PORT` | Producer | Required | MQTT broker port |
| `MQTT_USERNAME` | Producer | Optional | MQTT username |
| `MQTT_PASSWORD` | Producer | Optional | MQTT password |
| `MQTT_CLIENT_ID` | Producer | Required | Fixed client ID used with `clean: false` |
| `MQTT_EVENTS_TOPIC` | Producer | `+/events` | Event topic subscription |
| `MQTT_RESPONSES_TOPIC` | Producer | `+/responses` | Response topic subscription |
| `MQTT_COMMAND_TOKEN` | Command Publisher | Required | Secret token sent in outbound command payloads (never logged or stored in DB/backend) |
| `MQTT_COMMAND_CLIENT_ID` | Command Publisher | `escalator-command-publisher` | Client ID (must differ from `MQTT_CLIENT_ID`) |
| `RABBITMQ_COMMAND_EXCHANGE` | Command Publisher | `escalator.commands` | Direct exchange for outbound commands (also names `.dlx`) |
| `RABBITMQ_COMMAND_QUEUE` | Command Publisher | `escalator.commands` | Command queue |
| `RABBITMQ_URL` | All | Required | AMQP connection URL |
| `RABBITMQ_EXCHANGE` | Producer, Consumer, Notifier | `escalator.mqtt` | Direct exchange for events/responses (also names `.dlx`) |
| `RABBITMQ_EVENTS_QUEUE` | Producer, Consumer | `escalator.events` | Events queue |
| `RABBITMQ_RESPONSES_QUEUE` | Producer, Consumer | `escalator.responses` | Responses queue |
| `RABBITMQ_NOTIFY_EXCHANGE` | Consumer, Notifier | `escalator.notify` | Notification direct exchange |
| `RABBITMQ_NOTIFY_QUEUE` | Consumer, Notifier | `escalator.notifications` | Notification queue |
| `RABBITMQ_PREFETCH` | Consumer, Notifier | `50` | AMQP channel prefetch count |
| `DEBUG_LOG` | All | `false` | Log payloads when `true` (`url` redacted) |
| `MAINTENANCE_AUTO_CLEAR_HOURS` | Consumer | `4` | Temporary auto-clear window for `underMaintenance` |
| `MEDIA_BASE_PATH` | Consumer, Backfill | `/ftp/RTGAIESC` | Allowed absolute SFTP base path prefix stripped when storing relative media paths (matches backend `SFTP_BASE_PATH`) |
| `NOTIFY_MIN_SEVERITY` | Notifier | `WARNING` | Minimum severity (`INFO`, `WARNING`, `CRITICAL`) |
| `NOTIFY_TIMEZONE` | Notifier | `Asia/Kolkata` | IANA timezone for alert notification timestamps |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | Notifier | `notification/config/firebase/escalator-notification.json` | Path to Firebase Admin service account JSON |
| `FCM_CHANNEL_ID` | Notifier | `escalator_alerts` | Android FCM notification channel ID |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Notifier | Optional | SMTP settings (email enabled when host and from are set) |
| `SMS_API_URL`, `SMS_AUTH_KEY`, `SMS_SENDER_ID`, `SMS_TEMPLATE` | Notifier | Optional | DLT SMS API settings |

## Firebase Setup

Place the Firebase service account JSON file at `notification/config/firebase/escalator-notification.json` (gitignored) or set `FIREBASE_SERVICE_ACCOUNT_PATH`. If the file is missing, push notifications are disabled with a startup warning while email and SMS continue operating.

## SMS DLT Template Note

Indian DLT SMS gateways validate outgoing SMS messages strictly against pre-approved templates registered with the provider. Set `SMS_TEMPLATE` in `.env` so the substituted string (`{title}`, `{place}`, `{time}`, `{severity}`, `{device}`) matches your approved DLT template verbatim, including punctuation and company suffix.

## Running Locally

```bash
cd backend/microservice
npm install
cp .env.example .env

# Run each process in separate terminals
npm run start:producer
npm run start:consumer
npm run start:notifier
npm run start:command-publisher
```

## Backfilling Existing Alert Media Paths

For historical alerts inserted before absolute path normalization was added, run the one-time backfill script from `backend/microservice/`:

```bash
# Dry run (default, read-only): prints scanned count, update count, null reason counts, and up to 5 samples
node scripts/backfill-alert-media.js

# Apply updates in a single PostgreSQL transaction (fills only NULL imagePath/videoPath columns)
node scripts/backfill-alert-media.js --apply
```

## Docker Compose Reference

`Dockerfile` defaults to `CMD ["node", "producer/mqtt-producer.js"]`. Use the included [docker-compose.yml](./docker-compose.yml) from `backend/microservice/` (`docker compose up -d --build`) to run RabbitMQ and all four workers from the same image:

```yaml
services:
  rabbitmq:
    image: rabbitmq:4-management
    ports:
      - "5672:5672"
      - "15672:15672"
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "ping"]
      interval: 10s
      timeout: 5s
      retries: 10
    restart: unless-stopped

  producer:
    build: .
    command: npm run start:producer
    env_file: .env
    depends_on:
      rabbitmq:
        condition: service_healthy
    restart: unless-stopped

  consumer:
    build: .
    command: npm run start:consumer
    env_file: .env
    depends_on:
      rabbitmq:
        condition: service_healthy
    restart: unless-stopped

  notifier:
    build: .
    command: npm run start:notifier
    env_file: .env
    depends_on:
      rabbitmq:
        condition: service_healthy
    restart: unless-stopped

  command-publisher:
    build: .
    command: npm run start:command-publisher
    env_file: .env
    depends_on:
      rabbitmq:
        condition: service_healthy
    restart: unless-stopped
```

## Open Assumptions and Temporary Rules

- **UTC timestamps without timezone**: `parseDeviceTime()` assumes any hardware timestamp missing an explicit timezone offset or trailing `Z` is in UTC. Unparseable timestamps fall back to server receive time with a warning log.
- **Temporary maintenance auto-clear**: Because the hardware contract does not emit a maintenance-cleared event, the consumer runs a sweeper every 5 minutes that sets `Place.underMaintenance = false` when `maintenanceSince` is older than `MAINTENANCE_AUTO_CLEAR_HOURS`.
- **`Place.status` untouched**: Hardware events do not send a reliable running vs stopped signal yet, so `Place.status` (`UNKNOWN`, `WORKING`, `NOT_WORKING`) is not altered by incoming MQTT events.
- **`INFO` notifications skipped**: With `NOTIFY_MIN_SEVERITY=WARNING`, scenarios `1` (`RUNNING_EMPTY`) and `5` (`MAINTENANCE_DETECTED`) are stored in PostgreSQL and marked `notifiedAt = NOW()` without dispatching push/email/SMS notifications.
- **`SUPER_ADMIN` alert recipients**: Active `SUPER_ADMIN` users (regardless of `orgId = NULL` or empty access tables) receive notifications **only** when `Alert.severity = 'CRITICAL'`, respecting each user's configured FCM/email/SMS channels. `WARNING` and `INFO` alerts never notify `SUPER_ADMIN` accounts.
