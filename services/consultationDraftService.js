const { query, withTransaction } = require('../config/db');
const { env } = require('../config/env');
const AppError = require('../utils/AppError');

const TTL_DAYS = 30;
const DRAFT_CONTEXT_COLUMNS = `a.appointment_id, a.fk_patient_id, a.fk_patient_family_member_id,
    a.fk_branch_id, a.is_active, a.status, a.reception_status, a.consultation_payment_status,
    (SELECT COALESCE(MAX(e.id), 0) FROM tbl_appointment_queue_events e
     WHERE e.appointment_id = a.appointment_id AND e.event_type = 'PATIENT_TRANSFERRED') AS transfer_version`;

const isEligible = appointment => appointment && Number(appointment.is_active) === 1
    && !['Completed', 'Cancelled'].includes(appointment.status)
    && appointment.reception_status === 'APPROVED_BY_RECEPTION'
    && appointment.consultation_payment_status === 'PAID';

const subjectContext = appointment => [
    appointment.appointment_id, appointment.fk_patient_id,
    appointment.fk_patient_family_member_id || 0, appointment.fk_branch_id,
    appointment.transfer_version || 0,
].map(String).join(':');

const isMissingTable = error => error?.code === 'ER_NO_SUCH_TABLE';
const parseObject = raw => {
    try {
        const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch { return null; }
};

// A draft may contain incomplete medicine/test rows, so final-consultation validation is deliberately separate.
const stringFields = ['chiefComplaints', 'diagnosis', 'treatmentNotes', 'consultationMode', 'o2Value',
    'bpValue', 'heightValue', 'heightUnit', 'weightValue', 'globalDuration', 'thirtyDaysDoseFrequency',
    'followUpPreset', 'customFollowUpDays', 'quickNumericInput', 'universalRemark', 'occupation',
    'historyPresentIllness', 'historyPastIllness', 'familyHistory', 'allergiesHistory', 'gynecologicalHistory',
    'personalSocialHistory', 'generalExamination', 'systematicExamination', 'differentialDiagnosis',
    'followUp', 'mentalMindStatus', 'disease'];
const booleanFields = ['hasNoAdvice', 'isRepeat', 'isSame', 'followUpChainClosed'];
const numberFields = ['repeatMonths', 'sameMonths'];
const nullableNumberFields = ['repeatedFromConsultationId', 'lastAppliedQuickFormulaVersion', 'lastAppliedQuickFormulaSetId'];
const requiredArrays = ['medications', 'otherMedications', 'tests'];
const rowFields = {
    medications: { strings: ['name', 'amount'], objects: ['doses'] },
    otherMedications: { strings: ['name', 'remark', 'amount'] },
    tests: { strings: ['test_name', 'amount'] },
    investigations: { strings: ['investigation_type', 'test_name', 'investigation_date', 'status', 'findings', 'report_reference'] },
};

const validateDraftSnapshot = payload => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new AppError('Invalid consultation draft', 400);
    for (const field of stringFields) if (typeof payload[field] !== 'string') throw new AppError(`Invalid draft field: ${field}`, 400);
    for (const field of booleanFields) if (typeof payload[field] !== 'boolean') throw new AppError(`Invalid draft field: ${field}`, 400);
    for (const field of numberFields) if (typeof payload[field] !== 'number' || !Number.isFinite(payload[field])) throw new AppError(`Invalid draft field: ${field}`, 400);
    for (const field of nullableNumberFields) if (payload[field] !== null && (typeof payload[field] !== 'number' || !Number.isFinite(payload[field]))) throw new AppError(`Invalid draft field: ${field}`, 400);
    for (const field of requiredArrays) if (!Array.isArray(payload[field])) throw new AppError(`Invalid draft field: ${field}`, 400);
    if (payload.investigations !== undefined && !Array.isArray(payload.investigations)) throw new AppError('Invalid draft investigations', 400);
    for (const [field, rules] of Object.entries(rowFields)) {
        for (const row of payload[field] || []) {
            if (!row || typeof row !== 'object' || Array.isArray(row)
                || rules.strings.some(key => typeof row[key] !== 'string')
                || (rules.objects || []).some(key => !parseObject(row[key]))) throw new AppError(`Invalid draft ${field} row`, 400);
        }
    }
    if (payload.lifestyleHistory !== undefined && !parseObject(payload.lifestyleHistory)) throw new AppError('Invalid lifestyle history', 400);
    if (payload.extendedHistoryRecorded !== undefined && typeof payload.extendedHistoryRecorded !== 'boolean') throw new AppError('Invalid extended history state', 400);
    if (payload.lastVisitAutofill != null && !parseObject(payload.lastVisitAutofill)) throw new AppError('Invalid draft source', 400);
    // Only form fields belong in this store. Rows retain their existing optional fields.
    const fields = [...stringFields, ...booleanFields, ...numberFields, ...nullableNumberFields,
        ...requiredArrays, 'investigations', 'lifestyleHistory', 'extendedHistoryRecorded', 'lastVisitAutofill'];
    const snapshot = Object.fromEntries(fields.filter(field => payload[field] !== undefined).map(field => [field, payload[field]]));
    return JSON.stringify(snapshot);
};

async function getConsultationDraft({ appointmentId, doctorId, branchId }, execute = query) {
    if (!env.consultationDraftSyncEnabled) return { available: false };
    const rows = await execute(`SELECT ${DRAFT_CONTEXT_COLUMNS}, d.subject_context, d.payload_json, d.revision,
            CASE WHEN d.updated_at >= NOW(3) - INTERVAL ${TTL_DAYS} DAY THEN 1 ELSE 0 END AS draft_unexpired
        FROM tbl_appointments a
        LEFT JOIN tbl_consultation_drafts d ON d.appointment_id = a.appointment_id AND d.doctor_id = ?
        WHERE a.appointment_id = ? AND a.fk_branch_id = ? LIMIT 1`, [doctorId, appointmentId, branchId]);
    const appointment = rows[0];
    if (!isEligible(appointment)) return { available: true, eligible: false };
    const context = subjectContext(appointment);
    const payload = appointment.subject_context === context && Number(appointment.draft_unexpired) === 1
        ? parseObject(appointment.payload_json) : null;
    return { available: true, eligible: true, context, draft: payload ? { payload, revision: Number(appointment.revision) } : null };
}

async function saveConsultationDraft({ appointmentId, doctorId, branchId, body }, transact = withTransaction) {
    if (!env.consultationDraftSyncEnabled) throw new AppError('Consultation draft sync is disabled', 409);
    const context = body?.context;
    const writer = body?.writer_id;
    const sequence = body?.sequence;
    if (typeof context !== 'string' || !/^\d+:\d+:\d+:\d+:\d+$/.test(context)
        || typeof writer !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(writer)
        || !Number.isSafeInteger(sequence) || sequence <= 0) throw new AppError('Invalid consultation draft context', 400);
    const payloadJson = validateDraftSnapshot(body.payload);
    return transact(async connection => {
        // The final consultation and appointment transfer both lock this row first.
        const [appointments] = await connection.execute(`SELECT ${DRAFT_CONTEXT_COLUMNS}
            FROM tbl_appointments a WHERE a.appointment_id = ? LIMIT 1 FOR UPDATE`, [appointmentId]);
        const appointment = appointments[0];
        if (!appointment) throw new AppError('Appointment not found', 404);
        if (Number(appointment.fk_branch_id) !== Number(branchId)) throw new AppError('Appointment is outside the selected branch', 403);
        if (!isEligible(appointment) || subjectContext(appointment) !== context) throw new AppError('Appointment no longer accepts this draft', 409);
        const [rows] = await connection.execute(`SELECT subject_context, revision, writer_versions,
            CASE WHEN updated_at >= NOW(3) - INTERVAL ${TTL_DAYS} DAY THEN 1 ELSE 0 END AS draft_unexpired
            FROM tbl_consultation_drafts WHERE doctor_id = ? AND appointment_id = ? FOR UPDATE`, [doctorId, appointmentId]);
        const row = rows[0];
        const sameContext = row?.subject_context === context && Number(row.draft_unexpired) === 1;
        const writers = sameContext ? parseObject(row.writer_versions) || {} : {};
        // Duplicate or delayed requests from the same open form never reapply an older snapshot.
        if (Number(Object.hasOwn(writers, writer) ? writers[writer] : 0) >= sequence) {
            return { revision: Number(row.revision), applied: false };
        }
        // Server commit order determines the latest intentional full-form save across devices.
        // Keep per-writer receipts with the draft until its normal expiry.
        Object.defineProperty(writers, writer, { value: sequence, enumerable: true, configurable: true, writable: true });
        const revision = sameContext ? Number(row.revision) + 1 : 1;
        const writerJson = JSON.stringify(writers);
        if (row) {
            await connection.execute(`UPDATE tbl_consultation_drafts SET subject_context = ?, payload_json = ?, revision = ?,
                writer_versions = ?, updated_at = NOW(3) WHERE doctor_id = ? AND appointment_id = ?`,
            [context, payloadJson, revision, writerJson, doctorId, appointmentId]);
        } else {
            await connection.execute(`INSERT INTO tbl_consultation_drafts
                (doctor_id, appointment_id, subject_context, payload_json, revision, writer_versions)
                VALUES (?, ?, ?, ?, ?, ?)`, [doctorId, appointmentId, context, payloadJson, revision, writerJson]);
        }
        return { revision, applied: true };
    });
}

async function removeConsultationDrafts(appointmentId, execute = query) {
    await execute('DELETE FROM tbl_consultation_drafts WHERE appointment_id = ?', [appointmentId]);
}

function startConsultationDraftCleanup() {
    let running = false;
    const cleanup = async () => {
        if (running) return;
        running = true;
        try {
            await query(`DELETE FROM tbl_consultation_drafts WHERE updated_at < NOW(3) - INTERVAL ${TTL_DAYS} DAY
                ORDER BY updated_at LIMIT 500`);
        } catch (error) {
            if (!isMissingTable(error)) console.warn('Consultation draft cleanup failed:', error.code || error.name);
        } finally { running = false; }
    };
    void cleanup();
    const timer = setInterval(cleanup, 60 * 60 * 1000);
    timer.unref();
}

module.exports = { getConsultationDraft, saveConsultationDraft, removeConsultationDrafts,
    startConsultationDraftCleanup, subjectContext, isMissingTable, validateDraftSnapshot };
