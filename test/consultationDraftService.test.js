const test = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET ||= 'consultation_draft_test_secret';
process.env.DB_HOST ||= '127.0.0.1';
process.env.DB_USER ||= 'test_user';
process.env.DB_NAME ||= 'test_db';
const { getConsultationDraft, saveConsultationDraft, validateDraftSnapshot, subjectContext } = require('../services/consultationDraftService');

const appointment = { appointment_id: 10, fk_patient_id: 20, fk_patient_family_member_id: null,
    fk_branch_id: 1, is_active: 1, status: 'Confirmed', reception_status: 'APPROVED_BY_RECEPTION',
    consultation_payment_status: 'PAID', transfer_version: 0 };
const makeSnapshot = (diagnosis = '') => ({
    chiefComplaints: 'Draft complaint', diagnosis, treatmentNotes: '', hasNoAdvice: false, isRepeat: false,
    isSame: false, repeatMonths: 0, sameMonths: 0, consultationMode: 'PHYSICAL_PRESENT', o2Value: '',
    bpValue: '', heightValue: '', heightUnit: 'cm', weightValue: '', globalDuration: '15', thirtyDaysDoseFrequency: '3',
    followUpPreset: '15', customFollowUpDays: '', repeatedFromConsultationId: null, quickNumericInput: '',
    lastAppliedQuickFormulaVersion: null, lastAppliedQuickFormulaSetId: null, medications: [], otherMedications: [],
    tests: [], investigations: [], universalRemark: '', occupation: '', historyPresentIllness: '', historyPastIllness: '',
    familyHistory: '', allergiesHistory: '', gynecologicalHistory: '', personalSocialHistory: '', lifestyleHistory: { version: 1 },
    generalExamination: '', systematicExamination: '', differentialDiagnosis: '', followUp: '', mentalMindStatus: '', disease: '',
    followUpChainClosed: false, lastVisitAutofill: null,
});

function fixture() {
    let booking = { ...appointment };
    const rows = new Map();
    const key = (doctor, id) => `${doctor}:${id}`;
    const transaction = async handler => handler({ execute: async (sql, params) => {
        if (sql.includes('FROM tbl_appointments a')) return [[{ ...booking }]];
        if (sql.includes('FROM tbl_consultation_drafts')) return [[rows.get(key(...params))].filter(Boolean)];
        if (sql.includes('INSERT INTO tbl_consultation_drafts')) {
            const [doctor_id, appointment_id, subject_context, payload_json, revision, writer_versions] = params;
            rows.set(key(doctor_id, appointment_id), { subject_context, payload_json, revision, writer_versions, draft_unexpired: 1 });
            return [{ affectedRows: 1 }];
        }
        if (sql.includes('UPDATE tbl_consultation_drafts')) {
            const [subject_context, payload_json, revision, writer_versions, doctor_id, appointment_id] = params;
            rows.set(key(doctor_id, appointment_id), { subject_context, payload_json, revision, writer_versions, draft_unexpired: 1 });
            return [{ affectedRows: 1 }];
        }
        throw new Error('Unexpected statement');
    } });
    const read = async (doctorId = 1) => getConsultationDraft({ appointmentId: 10, doctorId, branchId: 1 }, async (sql, params) => {
        assert.deepEqual(params, [doctorId, 10, 1]);
        return [{ ...booking, ...rows.get(key(doctorId, 10)) }];
    });
    const write = (writer, sequence, payload, options = {}) => saveConsultationDraft({ appointmentId: 10, doctorId: 1,
        branchId: 1, ...options, body: { context: subjectContext(appointment), writer_id: writer, sequence, payload, ...options.body } }, transaction);
    return { read, write, updateBooking: changes => { booking = { ...booking, ...changes }; }, rows };
}
const writerA = 'doctor_device_A_1234';
const writerB = 'doctor_device_B_1234';

test('latest intentional device save is the entire visible snapshot; retry cannot overwrite another device', async () => {
    const { read, write } = fixture();
    const a = { ...makeSnapshot('A'), medications: [{ name: '54', amount: '', doses: { morning: 4, afternoon: 4, night: 4 } }] };
    const b = { ...makeSnapshot('B'), medications: [], tests: [{ test_name: 'CBC', amount: '100' }] };
    assert.deepEqual(await write(writerA, 1, a), { revision: 1, applied: true });
    assert.deepEqual((await read()).draft.payload, a);
    assert.deepEqual(await write(writerB, 1, b), { revision: 2, applied: true });
    assert.deepEqual((await read()).draft.payload, b);
    assert.deepEqual(await write(writerA, 1, a), { revision: 2, applied: false });
    assert.deepEqual((await read()).draft.payload, b);
    assert.deepEqual(await write(writerA, 2, a), { revision: 3, applied: true });
    assert.deepEqual((await read()).draft.payload, a);
    assert.equal((await read(2)).draft, null);
});

test('cancelled, completed, transferred, and outside-branch writes are rejected', async () => {
    const f = fixture();
    await f.write(writerA, 1, makeSnapshot('Before'));
    await assert.rejects(f.write(writerA, 2, makeSnapshot(), { branchId: 2 }), { statusCode: 403 });
    f.updateBooking({ fk_patient_id: 21, transfer_version: 7 });
    assert.equal((await f.read()).draft, null);
    await assert.rejects(f.write(writerA, 2, makeSnapshot()), { statusCode: 409 });
    f.updateBooking({ fk_patient_id: 20, transfer_version: 8 });
    assert.equal((await f.read()).draft, null);
    await assert.rejects(f.write(writerB, 1, makeSnapshot()), { statusCode: 409 });
    await f.write(writerB, 2, makeSnapshot('New patient assignment'), { body: { context: '10:20:0:1:8' } });
    f.updateBooking({ status: 'Cancelled' });
    assert.equal((await f.read()).eligible, false);
    await assert.rejects(f.write(writerB, 3, makeSnapshot(), { body: { context: '10:20:0:1:8' } }), { statusCode: 409 });
    f.updateBooking({ status: 'Completed' });
    assert.equal((await f.read()).eligible, false);
    await assert.rejects(f.write(writerB, 3, makeSnapshot(), { body: { context: '10:20:0:1:8' } }), { statusCode: 409 });
});

test('incomplete medicine and test rows and copied formula metadata are retained; non-draft data excluded', () => {
    const snapshot = { ...makeSnapshot(), medications: [{ name: '', amount: '', doses: { morning: 4, afternoon: 0, night: 4 }, quickFormulaToken: '54' }],
        tests: [{ test_name: '', amount: '' }], consultation_payment_status: 'PAID', followUpChainClosed: true, repeatedFromConsultationId: 99,
        extendedHistoryRecorded: true };
    const parsed = JSON.parse(validateDraftSnapshot(snapshot));
    assert.deepEqual(parsed.medications, snapshot.medications);
    assert.deepEqual(parsed.tests, snapshot.tests);
    assert.equal(parsed.repeatedFromConsultationId, 99);
    assert.equal(parsed.extendedHistoryRecorded, true);
    assert.equal(parsed.followUpChainClosed, true);
    assert.equal('consultation_payment_status' in parsed, false);
    assert.throws(() => validateDraftSnapshot({ ...snapshot, medications: null }), { statusCode: 400 });
});

test('expired drafts are ignored and next intentional save creates a fresh snapshot', async () => {
    const f = fixture();
    await f.write(writerA, 1, makeSnapshot('Expired'));
    f.rows.get('1:10').draft_unexpired = 0;
    assert.equal((await f.read()).draft, null);
    assert.deepEqual(await f.write(writerB, 1, makeSnapshot('Fresh')), { revision: 1, applied: true });
    assert.equal((await f.read()).draft.payload.diagnosis, 'Fresh');
});

test('feature switch disables server reads and writes without database access', async () => {
    const { env } = require('../config/env');
    const previous = env.consultationDraftSyncEnabled;
    env.consultationDraftSyncEnabled = false;
    try {
        const unexpected = () => { throw new Error('Disabled sync must not access the database'); };
        assert.deepEqual(await getConsultationDraft({ doctorId: 1, appointmentId: 10, branchId: 1 }, unexpected), { available: false });
        await assert.rejects(saveConsultationDraft({ doctorId: 1, appointmentId: 10, branchId: 1, body: {} }, unexpected), { statusCode: 409 });
    } finally { env.consultationDraftSyncEnabled = previous; }
});

test('real local database: migration retry, full snapshots, writer ordering and terminal appointment scope', {
    skip: process.env.RUN_CONSULT_DRAFT_DB_TEST !== '1',
}, async () => {
    const mysql = require('mysql2/promise');
    const fs = require('node:fs');
    const path = require('node:path');
    const dotenv = require('dotenv');
    const env = dotenv.parse(fs.readFileSync(path.join(__dirname, '../.env')));
    assert.ok(['localhost', '127.0.0.1', '::1'].includes(env.DB_HOST), 'fixture must use a local DB');
    const connection = await mysql.createConnection({ host: env.DB_HOST, port: Number(env.DB_PORT || 3306),
        user: env.DB_USER, password: env.DB_PASSWORD, multipleStatements: true, timezone: '+05:30' });
    const schema = `tmp_consult_draft_${process.pid}_${Date.now()}`;
    let created = false;
    try {
        await connection.query(`CREATE DATABASE \`${schema}\``);
        created = true;
        await connection.query(`USE \`${schema}\``);
        await connection.query(`CREATE TABLE master_users (id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB;
            CREATE TABLE tbl_appointments (appointment_id BIGINT UNSIGNED PRIMARY KEY, fk_patient_id BIGINT UNSIGNED NOT NULL,
                fk_patient_family_member_id BIGINT UNSIGNED NULL, fk_branch_id BIGINT UNSIGNED NOT NULL,
                is_active TINYINT NOT NULL, status VARCHAR(20), reception_status VARCHAR(30), consultation_payment_status VARCHAR(20)) ENGINE=InnoDB;
            CREATE TABLE tbl_appointment_queue_events (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, appointment_id BIGINT UNSIGNED NOT NULL,
                event_type VARCHAR(100), KEY idx_queue_events_appointment (appointment_id)) ENGINE=InnoDB;
            INSERT INTO master_users (id) VALUES (1),(2),(20),(21);
            INSERT INTO tbl_appointments VALUES (10,20,NULL,1,1,'Confirmed','APPROVED_BY_RECEPTION','PAID')`);
        const migration = fs.readFileSync(path.join(__dirname, '../sql/migrations/2026-12-23_001_consultation_drafts.sql'), 'utf8');
        await connection.query(migration);
        await connection.query(migration);
        const execute = async (sql, params) => (await connection.query(sql, params))[0];
        const transact = async handler => {
            await connection.beginTransaction();
            try { const result = await handler(connection); await connection.commit(); return result; }
            catch (error) { await connection.rollback(); throw error; }
        };
        const read = (doctorId = 1) => getConsultationDraft({ appointmentId: 10, branchId: 1, doctorId }, execute);
        const write = (writer, sequence, payload, context = '10:20:0:1:0') => saveConsultationDraft({
            appointmentId: 10, branchId: 1, doctorId: 1, body: { context, writer_id: writer, sequence, payload },
        }, transact);
        const before = await execute('SELECT * FROM tbl_appointments');
        const a = makeSnapshot('Device A');
        const b = { ...makeSnapshot('Device B'), medications: [{ name: '54', amount: '100', doses: { morning: 4, afternoon: 0, night: 4 } }] };
        assert.equal((await write(writerA, 1, a)).revision, 1);
        assert.deepEqual((await read()).draft.payload, a);
        assert.equal((await write(writerB, 1, b)).revision, 2);
        assert.equal((await write(writerA, 1, a)).applied, false);
        assert.deepEqual((await read()).draft.payload, b);
        assert.equal((await write(writerA, 2, a)).revision, 3);
        assert.deepEqual((await read()).draft.payload, a);
        assert.equal((await read(2)).draft, null);
        assert.deepEqual(await execute('SELECT * FROM tbl_appointments'), before);
        await execute("UPDATE tbl_consultation_drafts SET updated_at = NOW() - INTERVAL 31 DAY");
        assert.equal((await read()).draft, null);
        assert.equal((await write(writerA, 3, a)).revision, 1);
        await execute("UPDATE tbl_appointments SET fk_patient_id=21 WHERE appointment_id=10");
        await execute("INSERT INTO tbl_appointment_queue_events(appointment_id,event_type) VALUES (10,'PATIENT_TRANSFERRED')");
        assert.equal((await read()).draft, null);
        await assert.rejects(write(writerB, 2, b), { statusCode: 409 });
        const nextContext = (await read()).context;
        assert.equal((await write(writerB, 3, b, nextContext)).revision, 1);
        await execute("UPDATE tbl_appointments SET status='Completed' WHERE appointment_id=10");
        assert.equal((await read()).eligible, false);
        await assert.rejects(write(writerA, 4, a, nextContext), { statusCode: 409 });
        const { removeConsultationDrafts } = require('../services/consultationDraftService');
        await removeConsultationDrafts(10, execute);
        assert.equal((await execute('SELECT COUNT(*) total FROM tbl_consultation_drafts'))[0].total, 0);
    } finally {
        if (created) await connection.query(`DROP DATABASE \`${schema}\``);
        await connection.end();
    }
});
