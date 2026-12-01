# DryPilot

DryPilot is a CPC357 IoT prototype for protecting laundry in a shared drying area. An ESP8266 NodeMCU checks a fork-shaped water probe and commands an SG90 servo to close or open a cover. A buzzer signals confirmed water contact. A DHT22 measures ambient temperature and relative humidity.

## System architecture

```mermaid
flowchart LR
  Sensors["Fork probe and DHT22"] --> MCU["NodeMCU ESP8266"]
  MCU --> Actuators["SG90 servo and buzzer"]
  MCU -->|UDP| Gateway["Computer gateway and SQLite queue"]
  Gateway -->|HTTPS| Cloud["Cloudflare Worker and D1"]
  Cloud --> Browser["DryPilot dashboard"]
```

The NodeMCU handles the cover locally. When the gateway is reachable, it timestamps and queues UDP packets and retries unsuccessful cloud uploads. Cloud history stores readings and records changes in water contact or cover command. The dashboard code can show one hour, six hours, 24 hours or 30 days, including earlier saved readings while the device is offline. It displays timestamps in Malaysia time. CSV exports use UTC and contain the original samples.

## Hardware

| Component | NodeMCU signal | Power |
| --- | --- | --- |
| DHT22 module | OUT to D2 / GPIO4 | 3.3 V and common GND |
| Fork probe comparator | DO to D6 / GPIO12 | 3.3 V and common GND. Leave AO unused. |
| SG90 servo | Signal to D1 / GPIO5 | Servo supply and common GND. The prototype used VV / USB 5 V for its unloaded test. |
| Buzzer module | I/O to D7 / GPIO13 | 3.3 V and common GND |

Disconnect USB before making connections. D1 carries the servo control signal. Match your board's labels to the wiring table before using VV. This setup demonstrates an unloaded servo and needs a suitable separate supply and mechanism for a working full-size cover.

The comparator's digital output is HIGH (1) when dry and LOW (0) when wet on the tested unit. Confirm both states using `FORK_DO` in Serial Monitor. If necessary, adjust the comparator trimmer in small steps and repeat both tests. The firmware requires 150 ms of continuous LOW to command closing and 5 s of continuous HIGH to command opening.

## Requirements

- Arduino IDE with the ESP8266 board package (tested with 3.1.2). Select **NodeMCU 1.0 (ESP-12E Module)**.
- Adafruit DHT sensor library and its Adafruit Unified Sensor dependency. ESP8266WiFi, WiFiUDP and Servo come from the ESP8266 board package.
- Node.js 24 or later and npm. The application has no npm package dependencies.
- A 2.4 GHz hotspot or local network shared by the NodeMCU and the gateway computer.
- For hosted telemetry, a private Sites application with an authorized service token and a Cloudflare D1 binding named `DB`. The schema is under `drizzle/`.

## Run the dashboard locally

```sh
npm run build
npm test
npm run dev
```

Open the local URL printed by the preview server. It uses its own SQLite database. The tests use an in-memory database and do not write to a live deployment. The preview starts without fabricated measurements. The Worker build is at `dist/server/index.js`. To host separately, provision the `DB` binding, apply the migration, and secure the dashboard and write endpoint before connecting the gateway.

## Program the device and start the gateway

1. Open `firmware/Stage10_Cloud_Link/Stage10_Cloud_Link.ino` in Arduino IDE, select the board and serial port, and upload.
2. Connect the computer and NodeMCU to the same 2.4 GHz network. Find the computer's local IPv4 address.
3. From the repository directory run `npm run gateway`. At the hidden prompt, provide the configuration as one line with your authorized values.

```json
{"cloudOrigin":"https://<your-site>.chatgpt.site","serviceToken":"<your-service-token>","deviceKey":"<64-lowercase-hex-characters>","bindIp":"<gateway-ipv4>"}
```

4. Open Arduino Serial Monitor at **115200 baud** and select **New Line**. Enter each item separately. Use the same device key and gateway address as above.

```text
SSID=<2.4-GHz-network>
PASS=<network-password>
GATEWAY=<gateway-ipv4>
GWKEY=<64-lowercase-hex-characters>
CONNECT
STATUS
```

5. Check the gateway's local status at `http://127.0.0.1:4211/status`. The gateway listens for UDP on port 4210 at `bindIp`. Confirm that the received and forwarded counters increase. Re-enter the serial configuration after resetting the NodeMCU.

Use authorized runtime configuration for real passwords, keys and tokens. The hosted setup relies on an owner-private Sites access boundary for its API. Connecting the same Worker to a publicly reachable host requires separate authentication for the write endpoint.

## Source layout

| Path | Contents |
| --- | --- |
| `firmware/Stage10_Cloud_Link/` | NodeMCU firmware for sensing, actuation and UDP telemetry |
| `scripts/gateway.mjs` | UDP receiver, SQLite buffer and HTTPS delivery |
| `src/` | Worker API and dashboard source |
| `drizzle/` | D1 schema migration |
| `tests/` | API, history and CSV regression tests |

The fork probe detects water contact at its location. The cover value is the servo command, and the bench prototype uses an unloaded servo. The intended SDG 11 scenario is a shared drying space in student housing. Weekly wetting incidents and repeat washes are proposed measures for a future trial.


## Deploy on Cloudflare Workers

The Workers deployment uses a `workers.dev` hostname. Connect this branch to a Worker in your Cloudflare account, with `npm run build` as the build command and `npx wrangler@4 deploy` as the deploy command. The configuration enables Node.js compatibility and provisions a D1 binding named `DB`. Use Wrangler 4.45 or later for automatic provisioning.

1. Apply `drizzle/0000_readings.sql` to the bound D1 database with `npx wrangler@4 d1 migrations apply DB --remote` after provisioning. Backfill historical readings separately before cutting over if they must appear on the new dashboard.
2. Configure Worker secrets `DASHBOARD_PASSWORD` (a strong password at least 20 characters long) and `INGEST_TOKEN` (64 lowercase hexadecimal characters). The service stays closed until both secrets are configured. In the browser, sign in as `drypilot` with `DASHBOARD_PASSWORD`.
3. Set the gateway's `cloudOrigin` to the deployed `https://...workers.dev` URL and its `serviceToken` to `INGEST_TOKEN`. Restart the gateway and verify that a new reading appears. Keep its existing UDP key and NodeMCU configuration.

Keep the D1 export and all secret values outside this repository.
