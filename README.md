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
🔴 *Grid went off*

Observed at 15 Jan 2026, 7:30 pm
AC input · 0 V
```

## What you need

- A Solar of Things account that can view the inverter on [the Siseli portal](https://solar.siseli.com/). The inverter must report AC input voltage in volts.
- Access to **WhatsApp → Settings → Agents** in the personal WhatsApp app. This setup uses the [WhatsApp Agent Platform](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf).
- [Node.js 22.13 or later](https://nodejs.org/en/download) on a machine that can stay on and reach Siseli and WhatsApp over HTTPS. The project has no npm dependencies.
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

### 3. Choose a WhatsApp setup method

Use the [setup dashboard](#setup-dashboard) to pair, test, and manage multiple agents. The command-line flow below also works for an agent configured in `.env`.

#### Pair from the command line

1. On your phone, open **WhatsApp → Settings → Agents → Create an agent**. Give the agent a name you’ll recognize in your chats, such as **Solar Alerts**. If you already created an agent, open its chat.
2. Open **Chat info → API key** for that agent. Copy the key into `.env` as `WHATSAPP_API_KEY` and set `WHATSAPP_PROVIDER=agent`. Keep the key in `.env` and the pairing code in the WhatsApp chat.
3. On the machine that will run the worker, run `npm run setup:whatsapp`. While it is waiting, send the exact `solar` code printed in your terminal as a message in the agent’s chat.
4. Wait for `WhatsApp agent linked` in the terminal. The setup command saves the link in the local SQLite database. The agent sends alerts to the account that created it, so the phone number field is unnecessary for this provider.

```dotenv
WHATSAPP_PROVIDER=agent
WHATSAPP_API_KEY=your-agent-api-key
```

Pair again if you rotate the API key, move to a different WhatsApp account, or set up the worker on a machine without the saved link.

### 4. Send a test and start monitoring

```bash
npm run test:whatsapp
```

This sends one real message per linked agent. Open the agent chat and look for **✅ Solar Max test** Once it arrives, start the worker:

```bash
npm start
```

Leave it running for continuous alerts. The first fresh sample sets the starting state and does not send an alert on a new installation. Press `Ctrl+C` to stop a foreground run.

## Setup dashboard

The setup page manages WhatsApp delivery and checks the Siseli connection. It does not show solar history or controls for the inverter.

1. Set `DASHBOARD_PASSWORD` in `.env` to a strong password of at least 12 characters. Leave it blank to run without a web page.
2. Run `npm start` and open `http://127.0.0.1:8787` on the server. Sign in with the password from `.env`.
3. Choose **Check connection** to run the equivalent of `npm run check:siseli` for live telemetry.
4. Under **Add an agent**, enter an agent name and the API key from that agent’s WhatsApp chat. Choose **Get pairing code** and send the displayed code in that exact chat.
5. Once the agent appears under **Connected agents**, choose **Send test** and check that chat. Repeat for each agent that should receive alerts.

New and existing agents start with **All alerts and midnight summary**. Change **Notifications** for any agent to send only grid and battery alerts, only the midnight summary, or both. A change also removes queued messages of the disabled type. The **Send test** button works with any setting. Each agent must be paired with the WhatsApp account that created it. A delivery failure retries independently for that agent. Removing an agent also removes its queued alerts. The existing agent linked in `data/whatsapp-agent.json` is imported on the first run with its matching `.env` key.

### Access from another device

Keep Node listening on `127.0.0.1`. Use an HTTPS proxy on the always-on machine, and set `DASHBOARD_ORIGIN` to the exact URL you open in the browser. Keep the dashboard password in `.env` either way.

For private access across networks, use [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve). Enable HTTPS and Serve on the tailnet if prompted, run `tailscale serve --bg http://127.0.0.1:8787`, and set `DASHBOARD_ORIGIN` to its resulting HTTPS URL. Restart `npm start` after changing `.env`. Open the HTTPS URL from a device connected to the same tailnet.

For a hostname you already route to the server, [Caddy](https://caddyserver.com/docs/quick-starts/reverse-proxy) can terminate HTTPS. Set `DASHBOARD_ORIGIN=https://solar.example.com`, replacing the hostname with yours, and configure:

```caddyfile
solar.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

### Command-line setup

The earlier `npm run setup:whatsapp` command still pairs the agent whose key is in `.env`. `npm run test:whatsapp` sends one real test to each linked agent. The dashboard’s **Send test** button only sends to the selected agent.

## Midnight summary

At midnight in `TIME_ZONE`, the worker prepares a summary for the day that just ended. It uses the recorded readings and waits for delivery independently for each agent. If the process restarts, the SQLite records prevent a second summary from being queued for the same day. Previously unsent reports can be sent after the worker comes back online.

| In the summary | Where it comes from |
| --- | --- |
| Daily solar generation | The station’s daily kWh total from Siseli. For a station with multiple inverters, this is the station-wide total. If unavailable, use the latest daily inverter counter or estimate kWh from observed power samples up to 15 minutes apart. Estimates state their sample coverage. |
| Peak solar, peak load, and battery range | The maximum or range across valid readings saved for the day, when those fields are available. |
| Grid off and on times | Timestamped changes in the inverter’s AC input voltage. The time is when the cloud sample observed the change. |
| Outage count and longest observed outage | Counts off periods that were observed during the local day, including an outage that was already underway. The longest figure uses only the covered portion of each outage on that day. |
| Observed downtime | Time attributed to grid-off readings within the local day. It is estimated only between consecutive samples no more than `MAX_SAMPLE_AGE_SECONDS` apart. The message shows the covered time as well. |
| Sample coverage | Number of stored samples and the first and last observed time. |

SQLite keeps one row per distinct inverter timestamp in `data/solar.sqlite` by default. Days with little telemetry can have partial metrics. The worker does not reconstruct missing grid changes or solar peaks from before it started recording. Keep the database private and on persistent storage. It also contains linked agent keys and the pending delivery queue.

## Run it continuously

Run one worker for the configured inverter. Use the project directory as the working directory so the worker can read `.env` and resolve the database path. Give the service account access to `.env` and write access to the database directory.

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
| `LOW_BATTERY_THRESHOLD` | `20` | Send one low-battery warning per outage when the inverter reports a battery percentage below this threshold. Set it to `0` to disable. |
| `POLL_SECONDS` | `60` | Delay between checks. The minimum is 30 seconds. |
| `MAX_SAMPLE_AGE_SECONDS` | `900` | Maximum age of a sample eligible to change the grid state. The minimum is 60 seconds. |
| `DB_PATH` | `data/solar.sqlite` | Stores readings, linked agents, and the delivery queue. Run with a separate database when changing inverter or time zone. |
| `DASHBOARD_PASSWORD` | Unset | Password for the setup dashboard. An unset value disables the server. |
| `DASHBOARD_PORT` | `8787` | Local port used by the dashboard and your HTTPS proxy. |
| `DASHBOARD_ORIGIN` | Unset | Exact HTTPS origin accepted in addition to the local dashboard address. |
| `TIME_ZONE` | `Asia/Karachi` | IANA time zone for timestamps and the midnight summary. Set it before the first run. |

Existing installations can also use `WHATSAPP_PROVIDER=callmebot` or `WHATSAPP_PROVIDER=custom`. Those providers use their own key and an international `WHATSAPP_TO` number. A custom sender also needs `WHATSAPP_URL` and whatever method, auth header, and JSON payload its provider expects. The `agent` setup above uses WhatsApp’s own API directly.

## When alerts fire

| Last known grid state | Next fresh sample | Result |
| --- | --- | --- |
| Unknown | `0 V` or above | Record the starting state. |
| On | `0 V` | Send **Grid went off**. |
| Off | Above `0 V` | Send **Grid is back**. |
| On or off | Missing, stale, or already seen | Keep the last known state. |

Alerts include the inverter’s AC input voltage and sample time. A low-battery warning can go out once during each outage, even if the first off-grid reading is already below the threshold. The next observed return to grid power re-arms it. A recovery alert includes the time between the first observed off and on readings when the start was recorded. Long sample gaps make the duration uncertain. The midnight total clips intervals to the local day and leaves time outside known sample pairs out of the calculation. Checking once a minute does not make the logger upload once a minute. Siseli samples can arrive several minutes apart, so alerts may arrive late and short outages between samples can be missed. If the logger goes offline during an outage, the worker waits for a fresh reading instead of treating the missing data as `0 V`.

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

Keep `.env` and the runtime data directory private. Both are excluded from Git by default. Use `npm test` to run the local dashboard, fan-out, and summary tests with simulated WhatsApp responses.

## References

- [WhatsApp Agent Platform developer manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf)
- [WhatsApp terms for third-party agents](https://www.whatsapp.com/legal/third-party-agents-terms)
- [Solar of Things Cloud community integration](https://github.com/redhunt07/ha-solar-of-things-cloud)
