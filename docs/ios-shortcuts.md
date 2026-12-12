# iPhone shortcuts for the power button

Four shortcuts turn the power controller into buttons on the phone: Start, Stop, Status, and Hold. Each one is a single "Get Contents of URL" action.

## What you need

- `PowerControllerUrl` from the stack outputs (it ends in `.lambda-url.us-east-1.on.aws/`).
- The token: `aws secretsmanager get-secret-value --secret-id <TokenSecretName> --query SecretString --output text`.

Treat the token like a password. Anyone with it can start and stop the instance. It can't reach the instance itself or anything on it.

## Build one shortcut

In the Shortcuts app, create a shortcut and add the **Get Contents of URL** action:

| Field | Start | Stop | Status | Hold |
|---|---|---|---|---|
| URL | `<url>?action=start` | `<url>?action=stop` | `<url>?action=status` | `<url>?action=hold&hours=` + **Ask Each Time** (number) |
| Method | POST | POST | GET | POST |
| Headers | `Authorization`: `Bearer <token>` | same | same | same |

Then add **Get Dictionary Value** for the key `state` (or `holdUntil` for Hold) and **Show Content** (older iOS versions call it **Show Result**), so the shortcut tells you what happened.

Duplicate the first shortcut to make the others; only the URL and method change.

## What the answers mean

| Response | Meaning |
|---|---|
| `200` with `state: pending` | Starting. T3 can reach the workstation after about 100 seconds (measured 2026-12-12). |
| `200` with `state: stopping` | Stopping. |
| `409` | The instance is still starting or stopping from an earlier request. Wait a minute and try again. |
| `401` | Wrong or missing token. |
| `holdUntil: <time>` | Neither the 01:30 stop nor the idle stop will stop it before that time (UTC). `hours=0` clears the hold. |

A manual Stop ignores any hold.

## Optional

- Add Start to the home screen, or ask Siri ("Start workstation").
- An automation (Shortcuts → Automation → Time of Day) can run Start before your workday. With the idle stop, an unused morning start costs about 50 minutes of runtime, about 6 cents.
