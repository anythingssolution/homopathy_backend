// SQL expressions are internal constants, never request values.
const medicineSessionSql = (timestamp, branch = 'b.fk_branch_id') => `CASE WHEN EXISTS (
    SELECT 1 FROM tbl_live_queue_sessions billing_session
    JOIN master_slots billing_slot ON billing_slot.id = billing_session.fk_slot_id
    WHERE billing_session.fk_branch_id = ${branch}
      AND billing_session.appointment_date = DATE(${timestamp})
      AND (LOWER(billing_slot.slot_name) LIKE '%evening%'
        OR LOWER(billing_slot.slot_name) LIKE '%afternoon%'
        OR LOWER(billing_slot.slot_name) LIKE '%night%'
        OR (LOWER(billing_slot.slot_name) NOT LIKE '%morning%' AND HOUR(billing_slot.start_time) >= 12))
      AND billing_session.session_started_at IS NOT NULL
      AND billing_session.session_started_at <= ${timestamp}
) THEN 'evening' ELSE 'morning' END`;
module.exports = { medicineSessionSql };
