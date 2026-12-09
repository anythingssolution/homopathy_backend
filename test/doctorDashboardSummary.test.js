const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'doctor-dashboard-summary-test';
process.env.DB_HOST = '127.0.0.1';
process.env.DB_USER = 'test';
process.env.DB_NAME = 'test';

const db = require('../config/db');

const calls = [];
const mockSummaryRow = {
    total_appointments: 100,
    today_appointments: 15,
    today_pending: 9,
    today_completed: 6,
    cancelled_appointments: 4,
    unique_patients: 80,
    total_consultations: 70,
};
const mockSlotRows = [
    {
        slot_id: 1,
        slot_name: 'Morning Session',
        slot_total: 8,
        slot_pending: 4,
        slot_completed: 4,
    },
    {
        slot_id: 2,
        slot_name: 'Evening Session',
        slot_total: 7,
        slot_pending: 5,
        slot_completed: 2,
    },
];

db.query = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('AS today_appointments')) {
        return [mockSummaryRow];
    }
    if (sql.includes('AS slot_total')) {
        return mockSlotRows;
    }
    if (sql.includes('FROM master_slots WHERE id = ?')) {
        return [];
    }
    return [];
};

const { getDoctorDashboard } = require('../controllers/v1/doctor/dashboardController');

const invoke = (query = {}) => new Promise((resolve, reject) => {
    getDoctorDashboard(
        { query, user: { id: 1, branch_id: 2 } },
        { status() { return this; }, json: resolve },
        reject,
    );
});

test('getDoctorDashboard excludes cancelled appointments from today totals and scopes by slot_id', async () => {
    calls.length = 0;
    const evening = await invoke({
        date: '2026-12-09',
        branch_id: '2',
        session_scope: 'slot',
        slot_id: '2',
        summary_only: 'true',
    });

    assert.equal(evening.data.summary.slot_id, 2);
    assert.equal(evening.data.summary.slot_name, 'Evening Session');
    assert.equal(evening.data.summary.today_appointments, 7);
    assert.equal(evening.data.summary.today_pending, 5);
    assert.equal(evening.data.summary.today_completed, 2);

    const summaryCall = calls.find((c) => c.sql.includes('AS today_appointments'));
    const slotCall = calls.find((c) => c.sql.includes('AS slot_total'));
    assert.match(summaryCall.sql, /a\.status <> 'Cancelled'[^\n]*AS today_appointments/);
    assert.match(slotCall.sql, /SUM\(CASE WHEN a\.status <> 'Cancelled' THEN 1 ELSE 0 END\) AS slot_total/);
});

test('getDoctorDashboard returns combined day totals when session_scope is all', async () => {
    const allSessions = await invoke({
        date: '2026-12-09',
        branch_id: '2',
        session_scope: 'all',
        summary_only: 'true',
    });

    assert.equal(allSessions.data.summary.slot_id, null);
    assert.equal(allSessions.data.summary.slot_name, null);
    assert.equal(allSessions.data.summary.today_appointments, 15);
    assert.equal(allSessions.data.summary.today_pending, 9);
    assert.equal(allSessions.data.summary.today_completed, 6);
    assert.equal(allSessions.meta.filters.session_scope, 'all');
});

test('getDoctorDashboard rejects invalid session_scope values', async () => {
    await assert.rejects(
        invoke({
            date: '2026-12-09',
            branch_id: '2',
            session_scope: 'invalid',
            summary_only: 'true',
        }),
        /session_scope must be current, all or slot/,
    );
});
