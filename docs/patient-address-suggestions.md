# Patient address suggestions

## Country and state update — 8 December 2026

Deploy `sql/2026-12-08_patient_address_country_manual.sql` after the 3 December masters and before the API/frontend. The script seeds countries and Indian states/UTs, widens the existing PIN field to 20 characters and adds a nullable country to patient accounts. Previous patient country values stay unknown. Existing city and constituency master entries from the Indian state picker remain available under India.

All seven patient address forms use the same field order: Country, State / Province, City, Area / Mohalla / Colony, PIN / Postal code, Ward No., Vidhan Sabha. State, City and Area are required. Each remaining field is labelled optional.

New-address forms preselect India. Existing accounts display their saved country or a blank value. Country and state accept typed names. A successful save remembers a state only when a country is supplied. City, area and constituency suggestions use the selected country. Clearing Country allows an international postal code without assigning the patient to India. The location report groups by country and distinguishes identically named locations across countries. Family records inherit the account address.

## Original masters — 3 December 2026

City, Area/Mohalla/Colony and Vidhan Sabha use the same reusable input wrapper.
Original input classes, labels, validation, required flags and save handlers are
retained. Uncached prefix searches use an 80 ms debounce. Recent results are cached per input for 20 seconds; backspace/retyping can show them immediately. Narrowed prefix previews still refresh from the server because results are capped. State/city scopes never share cached results. Typing after selection resumes search without requiring blur/refocus. Blank, exact-matched,
unmatched, disabled and read-only inputs show no list. No add-new row, empty-state
message or new explanatory text is added. Users can type any valid new location.
Mouse and arrow/Enter selection are supported; Escape dismisses the list.

`GET /api/v1/address-suggestions?field=city&q=rai&state=Chhattisgarh`
returns only up to eight shared location labels. It exposes no patient IDs,
patient counts, names or contact details. Public registration needs access before
login; the route has its own rate limit and validates fields/lengths and escapes
LIKE wildcard characters. Known state narrows city/constituency suggestions;
known city also narrows areas. Before parents are chosen, matching labels are
deduplicated across scopes. Requests cancel as values/context change. Failure
leaves normal typing and save available.

The current structure uses three simple masters:

- `master_cities`: id, state_name, city_name, normalized_name, is_active.
- `master_areas`: id, city_id, area_name, normalized_name, is_active.
- `master_vidhan_sabhas`: id, state_name, vidhan_sabha_name, normalized_name, is_active.

City/state, area/city, and constituency/state have unique normalized identities.
State names are stored as normalized keys; visible location names retain their
original display spelling. Unicode width, case and repeated spaces deduplicate;
arbitrary spelling is not guessed. No hash or field-type column is stored.
Inactive master options are never reactivated by ordinary saves. Patient address
fields are not rewritten to master spelling. The existing primary/family account
address ownership and all existing required/optional validation remain unchanged.

Address options are remembered inside the existing patient-write transactions:
self registration/profile, staff create, separate registration create/link/edit,
reception booking create/update, booking address edit, reception patient edit and
doctor Self/family header edit. No writes happen merely by typing/searching. A
failed patient transaction also rolls back new options. Family identity-only
forms have no separate address; they continue sharing the account address.

## Deployment

1. Run the complete manual file
   `sql/2026-12-03_separate_address_masters_manual.sql` in the selected clinic DB
   before deploying this code, during a maintenance window so old code cannot
   write the retiring table. It creates the three tables, copies
   the existing options, verifies every normalized mapping and inactive flag,
   then drops the old `master_patient_address_options` table only on success.
   This feature has no managed migration or startup SQL. Re-running the manual
   file after a partial copy or after the old table was removed is supported.
   Before running, back up the legacy options. The local backup includes SQL and
   JSON under `master_prev_user_data/address_masters_realign_2026-12-03/`.
2. Optional existing-data initialization: `node scripts/seedAddressSuggestions.js`
   from the backend folder. It reads structured fields of active patient accounts
   and writes only the new master. Rows without state are not guessed. Missing
   city prevents an area entry. Repeated execution is safe; labels stay after a
   patient's address is later edited. Legacy free-text full addresses are not
   inferred as areas. A normal standalone CREATE file is also provided under
   `sql/2026-12-03_separate_address_masters_manual.sql` for manual SQL clients.
3. Deploy backend/frontend and reopen forms.

Local migration and seed completed: 536 patient addresses read, 591 options;
all 591 were verified after the three-table migration, and the old table was
removed. A seed rerun added zero. No existing patient record was modified.
Local MariaDB integration used isolated fixture tables to check partial-copy
recovery, complete rerun, preserved inactive flags, deduplication, scope and
rollback. A forced verification failure retained the legacy fixture table.
It does not establish execution on production MySQL. Native HTTP checks covered
matching, unmatched, blank and invalid-field requests through the frontend proxy.
Browser testing of the shared component covered mouse/keyboard selection, area
scope and no-match behavior in an isolated temporary page (removed afterward).
No real patient was registered/edited for browser verification.
