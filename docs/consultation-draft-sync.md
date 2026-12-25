# Consultation draft synchronization

Implemented 23 December 2026. The consultation screen retains its local draft storage, form layout, repeat and auto-fill entry points, and existing final submission flow. This feature adds background sync for an editable consultation under the same doctor login.

## Behaviour

- The existing 400 ms local autosave and local flush on navigation continue. The remote scheduler coalesces changes, attempts a save after 5 seconds of quiet input when the 15-second save interval allows it, and checkpoints sustained editing within 20 seconds. Dirty drafts flush on navigation, visibility loss and page exit when possible. A browser termination or offline device can leave an unsynced local copy.
- The initial remote snapshot is included only when the consultation screen opts into the existing appointment-detail request with `include_consultation_draft=true`. A clean device restores the server snapshot. An unsynced, valid local draft is retained and synchronized. Existing meaningful local drafts keep their contents. A remote response cannot replace edits already entered on the open form.
- No polling, field-level merging, or synchronization-related conflict dialogs are needed. Each intentional save replaces the entire previous server snapshot. A form already open on another device retains its visible values. Per-writer sequence receipts prevent duplicate or delayed retries from replacing a newer save by the same or another device after that request was already accepted.
- The existing `POST /api/v1/doctors/consultations` still builds its clinical payload from the current form. Draft metadata only validates the booking's identity and that an initial consultation has not already completed elsewhere. Progress in another draft cannot block completion solely because its revision is newer. The completed-edit workflow remains subject to existing medical restrictions. Successful completion clears the local draft and schedules deletion of the temporary server rows. Failed completion retains the draft.
- Both devices must use the same doctor login and the booking's current authorized working branch. The existing account-level branch selection is retained. The draft identity includes the booking, patient, exact family member, branch and transfer generation. Transferred, cancelled, completed and inactive bookings are rejected or excluded from the draft API. Legacy unbound local drafts cannot be restored into a verified transferred booking.

## APIs and database

- `GET /api/v1/doctors/appointments/:appointment_id?include_consultation_draft=true` adds an optional `draft_sync` result. Other callers receive the existing response. If draft storage is unavailable, the appointment response still succeeds.
- `PUT /api/v1/doctors/consultations/:appointment_id/draft` accepts the verified context, writer ID, sequence and a complete form snapshot. Existing doctor authentication and appointment branch access apply. Draft writes have their own bounded IP quota and do not consume the ordinary API quota. Private draft request bodies and SQL are excluded from error logs.
- Migration `2026-12-23_001_consultation_drafts.sql` adds one indexed InnoDB table keyed by doctor and appointment. It contains temporary JSON snapshots, identity context and writer sequence receipts. There are no draft writes to clinical, billing or queue tables. A short appointment-row lock serializes writes with completion and transfer. An indexed cleanup expires snapshots after 30 days and deletes expired rows in bounded batches.
- `CONSULTATION_DRAFT_SYNC_ENABLED=false` disables new server reads/writes after a backend restart while keeping local drafting available. Existing draft rows remain for recovery until their normal cleanup or consultation completion. The default is enabled.

## Verification and rollout

- The managed migration was applied to the local MariaDB 12.1.2 database. All 42 previously applied migrations were preserved. The managed rerun applied zero changes. The additive migration was also executed twice in an isolated synthetic schema.
- The isolated real-database test verifies full-snapshot replacement, same-writer retry protection, doctor isolation, expiry, transfer identity, completion and draft removal without changing the fixture appointment during drafting.
- Browser tests with two isolated browser contexts and mocked API responses verified cross-device opening, unchanged idle drafts, latest visible form saves, local restore during server unavailability, last-visit auto-fill, repeat treatment and final submission from the displayed fields. The existing local API was separately checked for its optional read response, write-route authorization and validation.
- Run the existing managed migration before or during deployment of the new backend. Production database engine/version compatibility and deployed verification remain pending; the local MariaDB result does not establish live MySQL compatibility.
