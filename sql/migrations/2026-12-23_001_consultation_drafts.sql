-- Private, temporary consultation snapshots. No changes to clinical or billing tables.
CREATE TABLE IF NOT EXISTS tbl_consultation_drafts (
    doctor_id BIGINT UNSIGNED NOT NULL,
    appointment_id BIGINT UNSIGNED NOT NULL,
    subject_context VARCHAR(180) NOT NULL,
    payload_json MEDIUMTEXT NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    writer_versions MEDIUMTEXT NOT NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (doctor_id, appointment_id),
    KEY idx_consultation_drafts_appointment (appointment_id),
    KEY idx_consultation_drafts_updated (updated_at),
    CONSTRAINT fk_consultation_draft_doctor FOREIGN KEY (doctor_id)
        REFERENCES master_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_consultation_draft_appointment FOREIGN KEY (appointment_id)
        REFERENCES tbl_appointments(appointment_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
