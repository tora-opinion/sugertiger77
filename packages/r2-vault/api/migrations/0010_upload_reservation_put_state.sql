ALTER TABLE upload_reservations ADD COLUMN id TEXT;
ALTER TABLE upload_reservations ADD COLUMN put_started_at TEXT;
ALTER TABLE upload_reservations ADD COLUMN put_at TEXT;

CREATE UNIQUE INDEX upload_reservations_id_idx
  ON upload_reservations (id) WHERE id IS NOT NULL;
