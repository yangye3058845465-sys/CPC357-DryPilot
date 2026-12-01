CREATE TABLE readings (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 device_id TEXT NOT NULL,
 boot_id TEXT NOT NULL,
 sequence INTEGER NOT NULL,
 received_at INTEGER NOT NULL,
 cloud_received_at INTEGER NOT NULL,
 sampled_uptime_ms INTEGER NOT NULL,
 temperature_c REAL,
 humidity_pct REAL,
 dht_valid INTEGER NOT NULL,
 contact TEXT NOT NULL CHECK(contact IN ('checking','dry','wet')),
 cover_cmd TEXT NOT NULL CHECK(cover_cmd IN ('open','closed','error')),
 water_raw INTEGER NOT NULL CHECK(water_raw IN (0,1)),
 rssi_dbm INTEGER,
 servo_moving INTEGER NOT NULL,
 buzzer_active INTEGER NOT NULL,
 UNIQUE(device_id,boot_id,sequence)
);
--> statement-breakpoint
CREATE INDEX readings_device_time ON readings(device_id,received_at);
