const assert = require('node:assert/strict');
const test = require('node:test');

test('courier register includes saved pending drafts and prefers finalized entries', async (t) => {
    const sharedPath = require.resolve('../services/reports/shared');
    const reportPath = require.resolve('../services/reports/medical/courierRegister');
    const originals = new Map([
        [sharedPath, require.cache[sharedPath]],
        [reportPath, require.cache[reportPath]],
    ]);
    let capturedSql = '';
    let capturedParams = [];
    let cancellationSql = '';
    let pendingSql = '';
    const scopeCalls = [];

    require.cache[sharedPath] = {
        id: sharedPath,
        filename: sharedPath,
        loaded: true,
        exports: {
            buildTimestampDateRangeScope: (scope) => {
                scopeCalls.push(scope);
                return {
                    whereClause: `WHERE DATE(${scope.alias}.${scope.column}) >= ? AND DATE(${scope.alias}.${scope.column}) <= ? AND ${scope.branchAlias}.fk_branch_id = ?`,
                    params: [scope.fromDate, scope.toDate, scope.branchId],
                };
            },
            query: async (sql, params) => {
                if (sql.includes('FROM tbl_medical_prescription_pricing mpp')) {
                    pendingSql = sql;
                    return [
                        { consultation_id: 100, booked_at: '2026-09-23T12:00:00Z', courier_address: 'Draft address', medicine_count: 2 },
                        { consultation_id: 99 },
                        { consultation_id: 98 },
                    ];
                }
                if (sql.includes("c.workflow_status = 'DISPENSE_CANCELLED'")) { cancellationSql = sql; return [{ consultation_id: 99, dispense_cancellation: JSON.stringify({ delivery_mode: 'COURIER', reason: 'Not collected', cancelled_at: '2026-09-24T12:00:00Z' }) }]; }
                capturedSql = sql;
                capturedParams = params;
                return [{
                    bill_id: 10, consultation_id: 98, appointment_id: 8, appointment_date: '2026-09-20',
                    booked_at: '2026-09-25T11:00:00Z', dispensed_at: '2026-09-25T12:00:00Z',
                }];
            },
        },
    };
    delete require.cache[reportPath];

    t.after(() => {
        originals.forEach((value, key) => {
            if (value) require.cache[key] = value;
            else delete require.cache[key];
        });
    });

    const getCourierRegisterReport = require('../services/reports/medical/courierRegister');
    const rows = await getCourierRegisterReport({ fromDate: '2026-09-01', toDate: '2026-09-25', branchId: 2 });

    assert.deepEqual(capturedParams, ['2026-09-01', '2026-09-25', 2]);
    assert.match(capturedSql, /b\.delivery_mode = 'COURIER'/);
    assert.match(capturedSql, /DATE\(b\.created_at\)/);
    assert.match(capturedSql, /DATE_FORMAT\(a\.appointment_date, '%Y-%m-%d'\) AS appointment_date/);
    assert.match(capturedSql, /CASE WHEN c\.appointment_id = b\.appointment_id THEN c\.medical_processed_at END AS dispensed_at/);
    assert.doesNotMatch(capturedSql, /tbl_courier_deliveries/);
    assert.match(capturedSql, /discount_category IN \('COURIER', 'MEDICINE'\)/);
    assert.match(capturedSql, /WHERE status = 'ACTIVE'/);
    assert.match(capturedSql, /COALESCE\(b\.gross_amount, b\.total_amount, 0\) - COALESCE\(items\.test_gross, 0\) - COALESCE\(items\.courier_gross, 0\)\) AS medicine_gross/);
    assert.match(capturedSql, /COALESCE\(discounts\.medicine_discount, 0\) AS medicine_discount/);
    assert.match(capturedSql, /UPPER\(item_type\) = 'TEST'/);
    assert.match(capturedSql, /GREATEST\(0, COALESCE\(items\.courier_gross/);
    assert.equal(rows[0].bill_id, 10);
    assert.equal(rows[0].appointment_date, '2026-09-20');
    assert.equal(rows[0].dispensed_at, '2026-09-25T12:00:00Z');
    assert.equal(rows[1].is_cancelled, true);
    assert.equal(rows[1].courier_net, 0);
    assert.equal(rows[1].delivery_remark, 'Not collected');
    assert.match(cancellationSql, /delivery_mode.*COURIER/);
    assert.match(cancellationSql, /DATE\(c\.updated_at\).*a\.fk_branch_id = \?/);
    assert.match(pendingSql, /DATE\(mpp\.updated_at\).*a\.fk_branch_id = \?/);
    assert.match(pendingSql, /mpp\.delivery_mode = 'COURIER' AND c\.workflow_status = 'READY_FOR_MEDICAL'/);
    assert.match(pendingSql, /NOT EXISTS \(SELECT 1 FROM tbl_bills b[\s\S]*b\.bill_type = 'MEDICATION' AND b\.status = 'ACTIVE'/);
    assert.equal(scopeCalls[1].branchId, 2);
    assert.equal(rows.length, 3);
    assert.equal(rows[2].is_pending, true);
    assert.equal(rows[2].bill_id, null);
    assert.equal(rows[2].courier_net, 0);
    assert.equal(rows[2].courier_address, 'Draft address');
    assert.equal(rows[2].medicine_count, 2);
});
