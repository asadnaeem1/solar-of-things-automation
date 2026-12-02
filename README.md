# Solar of Things WhatsApp alerts

Get a WhatsApp message when the utility grid goes down or comes back. This project is for homes and small sites with a Solar Max inverter connected to Solar of Things (Siseli). If your batteries keep the lights on during an outage, the inverter’s AC input voltage still tells you when grid power dropped. The monitor can notify you while you are away and tell you when the grid is back.

The worker runs on an always-on computer or server. It reads the latest inverter sample from Siseli over HTTPS and sends alerts to the personal WhatsApp agent chat you pair during setup. The browser is useful for finding your inverter ID. Normal operation runs entirely through APIs.

```mermaid
flowchart LR
    A[Inverter Wi-Fi logger] --> B[Siseli cloud]
    B --> C[Solar monitor]
    C --> D[WhatsApp Agent Platform]
    D --> E[Your personal agent chat]
```

An example alert looks like this:

```text
Grid went off
Inverter AC input: 0 V
Reading time: 15 Jan 2026, 7:30 pm
```

## What you need

- A Solar of Things account that can view the inverter on [the Siseli portal](https://solar.siseli.com/). The inverter must report AC input voltage in volts.
- Access to **WhatsApp → Settings → Agents** in the personal WhatsApp app. This setup uses the [WhatsApp Agent Platform](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf).
- [Node.js 22 or later](https://nodejs.org/en/download) on a machine that can stay on and reach Siseli and WhatsApp over HTTPS. The project has no npm dependencies.
- An inverter logger and internet connection that can keep reporting during a grid outage if you want alerts while the grid is still off.

## Setup

### 1. Clone the repository and create `.env`

```bash
git clone https://github.com/asadnaeem1/solar-of-things-automation.git
cd solar-of-things-automation
```

On Linux or macOS:

```bash
cp .env.example .env
```

On Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

If you already have a `.env`, open it and add any missing settings.

### 2. Connect the inverter

Sign in to the [Siseli portal](https://solar.siseli.com/) and open the details page for the inverter you want to monitor. Copy the digits after `deviceId=` in the address bar, stopping at the next `&` if there is one. This is the portal’s device ID. Add it to `.env` along with the same login you use for Solar of Things.

```dotenv
SISELI_ACCOUNT=your-siseli-login
SISELI_PASSWORD='your-siseli-password'
SISELI_DEVICE_ID=your-numeric-device-id
```

Run the following from the project folder. It should print the latest AC input voltage and sample time. A fresh `0 V` reading is valid when grid power is off.

```bash
npm run check:siseli
```

The worker uses the login to open a Siseli session for your private inverter readings. It reuses the session for polling, refreshes it as needed, and signs in again if the refresh credentials expire.

### 3. Create and pair your personal WhatsApp agent

1. On your phone, open **WhatsApp → Settings → Agents → Create an agent**. Give the agent a name you’ll recognize in your chats, such as **Solar Alerts**. If you already created an agent, open its chat.
2. Open **Chat info → API key** for that agent. Copy the key into `.env` as `WHATSAPP_API_KEY` and set `WHATSAPP_PROVIDER=agent`. Keep the key in `.env` and the pairing code in the WhatsApp chat.
3. On the machine that will run the worker, run `npm run setup:whatsapp`. While it is waiting, send the exact `solar` code printed in your terminal as a message in the agent’s chat.
4. Wait for `WhatsApp agent linked` in the terminal. The setup command saves the recipient for that agent key in `data/whatsapp-agent.json` by default. The agent sends alerts to the account that created it, so the phone number field is unnecessary for this provider.

```dotenv
WHATSAPP_PROVIDER=agent
WHATSAPP_API_KEY=your-agent-api-key
```

Pair again if you rotate the API key, move to a different WhatsApp account, or set up the worker on a machine without the saved link.

### 4. Send a test and start monitoring

```bash
npm run test:whatsapp
```

This sends one real message. Open the agent chat and look for `Solar Max test: WhatsApp alerts are connected.` Once it arrives, start the worker:

```bash
npm start
```

Leave it running for continuous alerts. The first fresh sample sets the starting state and does not send an alert on a new installation. Press `Ctrl+C` to stop a foreground run.

## Run it continuously

Run one worker for the configured inverter. Use the project directory as the working directory so the worker can read `.env` and resolve its state paths. Give the service account access to `.env` and write access to the state directory.

On Linux with systemd, the following is a starting point for `/etc/systemd/system/solar-of-things.service`. Set `User` to a local account that can run the worker, point `WorkingDirectory` at your checkout, and use the Node path reported by `command -v node` in `ExecStart`.

```ini
[Unit]
Description=Solar of Things WhatsApp alerts
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=solar-monitor
WorkingDirectory=/opt/solar-of-things-automation
ExecStart=/usr/bin/node --env-file=.env monitor.js
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now solar-of-things.service
sudo journalctl -u solar-of-things.service -f
```

On Windows or macOS, the same `npm start` command works in a terminal. If you want it to resume after a reboot, configure your machine’s process manager to run the command at startup from the project directory.

## Configuration

| Setting | Default | What it does |
| --- | --- | --- |
| `SISELI_ACCOUNT` | Required | Solar of Things account login. |
| `SISELI_PASSWORD` | Required | Password for the account. Quote values that contain `#`. |
| `SISELI_DEVICE_ID` | Required | Numeric `deviceId` from the portal. |
| `WHATSAPP_PROVIDER` | `agent` | Uses the personal WhatsApp Agent Platform. |
| `WHATSAPP_API_KEY` | Required | API key from the agent chat. |
| `POLL_SECONDS` | `60` | Delay between checks. The minimum is 30 seconds. |
| `MAX_SAMPLE_AGE_SECONDS` | `900` | Maximum age of a sample eligible to change the grid state. The minimum is 60 seconds. |
| `STATE_PATH` | `data/grid-state.json` | Saves the latest state and pending alerts. The pairing file lives alongside it. Keep both on persistent storage. |
| `TIME_ZONE` | `Asia/Karachi` | IANA time zone used in alert timestamps. Set it to your local time zone. |

Existing installations can also use `WHATSAPP_PROVIDER=callmebot` or `WHATSAPP_PROVIDER=custom`. Those providers use their own key and an international `WHATSAPP_TO` number. A custom sender also needs `WHATSAPP_URL` and whatever method, auth header, and JSON payload its provider expects. The `agent` setup above uses WhatsApp’s own API directly.

## When alerts fire

| Last known grid state | Next fresh sample | Result |
| --- | --- | --- |
| Unknown | `0 V` or above | Record the starting state. |
| On | `0 V` | Send **Grid went off**. |
| Off | Above `0 V` | Send **Grid is back**. |
| On or off | Missing, stale, or already seen | Keep the last known state. |

Alerts include the inverter’s AC input voltage and sample time. Checking once a minute does not make the logger upload once a minute. Siseli samples can arrive several minutes apart, so alerts may arrive late and short outages between samples can be missed. If the logger goes offline during an outage, the worker waits for a fresh reading instead of treating the missing data as `0 V`.

The worker saves transitions before sending and retries pending alerts in order. It resumes from its saved state after a restart. A retry can produce a duplicate if WhatsApp accepts an alert but the connection drops before the worker receives the acknowledgment.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Siseli rejects the login | Check the credentials in `.env` against the portal. Make sure the account can open the inverter’s details. |
| Siseli reports the inverter offline, a stale sample, or missing AC input | Check the inverter logger and the latest update in the portal. Confirm you copied the correct `deviceId`. |
| Pairing times out | Run `npm run setup:whatsapp` again, then send the newly printed code in the same personal agent’s chat while the command is waiting. |
| WhatsApp rejects the key or the linked recipient | Verify the key in the agent chat’s **Chat info** and pair again. |
| A second poll replaces the first | Stop any other pairing process or agent integration polling with that same API key, then retry pairing. |
| The test arrives but grid alerts don’t | Make sure the worker is still running. Check for a fresh voltage sample and a change from the last saved state. |

Keep `.env` and the runtime state directory private. The first contains your credentials. The state directory contains the linked chat identity, inverter state, and pending alerts. Both are excluded from Git by default.

## References

- [WhatsApp Agent Platform developer manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf)
- [WhatsApp terms for third-party agents](https://www.whatsapp.com/legal/third-party-agents-terms)
- [Solar of Things Cloud community integration](https://github.com/redhunt07/ha-solar-of-things-cloud)
