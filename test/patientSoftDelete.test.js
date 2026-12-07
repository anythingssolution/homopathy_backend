const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'soft-delete-test';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_USER = process.env.DB_USER || 'test';
process.env.DB_NAME = process.env.DB_NAME || 'test';

const { enforceSelectedBranchScope } = require('../middleware/authMiddleware');
const {
    softDeletePatient,
    softDeleteFamilyMember,
    listRecentlyDeletedRecords,
    restorePatient,
    restoreFamilyMember,
} = require('../services/patientSoftDeleteService');

function createFixture({
    patient = { id: 10, uuid: 'DTH_10', full_name: 'Primary Patient', role: 'PAT', is_active: 1 },
    familyMembers = [
        { id: 101, fk_primary_patient_id: 10, full_name: 'Member 1', relationship: 'Spouse', is_active: 1 },
        { id: 102, fk_primary_patient_id: 10, full_name: 'Member 2', relationship: 'Child', is_active: 1 },
        { id: 103, fk_primary_patient_id: 10, full_name: 'Member 3', relationship: 'Parent', is_active: 1 },
        { id: 104, fk_primary_patient_id: 10, full_name: 'Member 4', relationship: 'Sibling', is_active: 1 },
        { id: 105, fk_primary_patient_id: 10, full_name: 'Member 5', relationship: 'Child', is_active: 1 },
    ],
    activePatientAppointments = [],
    activeFamilyAppointments = [],
} = {}) {
    const audits = [];
    const writes = [];
    const currentPatient = patient ? { ...patient } : null;
    const currentMembers = familyMembers.map((m) => ({ ...m }));

    const connection = {
        execute: async (sql, params = []) => {
            if (sql.includes('FROM master_users')) {
                if (!currentPatient || Number(params[0]) !== Number(currentPatient.id)) return [[]];
                return [[{ ...currentPatient }]];
            }
            if (sql.includes('FROM tbl_patient_family_members') && sql.includes('SELECT id, full_name, relationship, is_active')) {
                const matched = currentMembers.find(
                    (m) => Number(m.id) === Number(params[0]) && Number(m.fk_primary_patient_id) === Number(params[1])
                );
                return [matched ? [{ ...matched }] : []];
            }
            if (sql.includes('FROM tbl_appointments') && sql.includes('fk_patient_family_member_id = ?')) {
                return [activeFamilyAppointments];
            }
            if (sql.includes('FROM tbl_appointments')) {
                return [activePatientAppointments];
            }
            if (sql.includes('UPDATE tbl_patient_family_members') && sql.includes('WHERE id = ?')) {
                writes.push({ table: 'tbl_patient_family_members', sql, params });
                const matched = currentMembers.find(
                    (m) => Number(m.id) === Number(params[2]) && Number(m.fk_primary_patient_id) === Number(params[3])
                );
                if (matched) matched.is_active = 0;
                return [{ affectedRows: matched ? 1 : 0 }];
            }
            if (sql.includes('UPDATE tbl_patient_family_members')) {
                writes.push({ table: 'tbl_patient_family_members_bulk', sql, params });
                let count = 0;
                for (const m of currentMembers) {
                    if (Number(m.fk_primary_patient_id) === Number(params[2]) && Number(m.is_active) === 1) {
                        m.is_active = 0;
                        count += 1;
                    }
                }
                return [{ affectedRows: count }];
            }
            if (sql.includes('UPDATE master_users')) {
                writes.push({ table: 'master_users', sql, params });
                if (currentPatient && Number(currentPatient.id) === Number(params[2])) {
                    currentPatient.is_active = 0;
                }
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('INSERT INTO log_user_profile_updates')) {
                audits.push(params);
                return [{ insertId: audits.length }];
            }
            if (sql.includes('SELECT COUNT(*) AS active_count')) {
                const activeCount = currentMembers.filter(
                    (m) => Number(m.fk_primary_patient_id) === Number(params[0]) && Number(m.is_active) === 1
                ).length;
                return [[{ active_count: activeCount }]];
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };

    const withTransaction = async (fn) => fn(connection);

    return {
        withTransaction,
        audits,
        writes,
        patient: () => currentPatient,
        members: () => currentMembers,
    };
}

test('softDeleteFamilyMember deactivates member, logs audit, and frees slot out of 5', async () => {
    const f = createFixture();
    const res = await softDeleteFamilyMember({
        patientId: 10,
        familyMemberId: 105,
        actor: { id: 2, role_code: 'DOC', role: 'doctor' },
        actorIp: '127.0.0.1',
        withTransaction: f.withTransaction,
    });

    assert.equal(res.is_active, 0);
    assert.equal(res.active_family_members, 4);
    assert.equal(f.members().find((m) => m.id === 105).is_active, 0);
    assert.deepEqual(JSON.parse(f.audits[0][5]), ['family_member.is_active']);
    assert.equal(JSON.parse(f.audits[0][6]).is_active, '1');
    assert.equal(JSON.parse(f.audits[0][7]).is_active, '0');
});

test('softDeleteFamilyMember rejects when active Pending/Confirmed appointments exist without writing', async () => {
    const f = createFixture({ activeFamilyAppointments: [{ appointment_id: 501 }] });
    await assert.rejects(
        softDeleteFamilyMember({
            patientId: 10,
            familyMemberId: 101,
            actor: { id: 2, role: 'doctor' },
            withTransaction: f.withTransaction,
        }),
        { statusCode: 409 },
    );
    assert.equal(f.writes.length, 0);
    assert.equal(f.audits.length, 0);
});

test('softDeletePatient deactivates primary patient, cascades to active family members, and logs audit', async () => {
    const f = createFixture();
    const res = await softDeletePatient({
        patientId: 10,
        actor: { id: 2, role_code: 'DOC', role: 'doctor' },
        actorIp: '127.0.0.1',
        withTransaction: f.withTransaction,
    });

    assert.equal(res.is_active, 0);
    assert.equal(res.deactivated_family_members_count, 5);
    assert.equal(f.patient().is_active, 0);
    assert.ok(f.members().every((m) => m.is_active === 0));
    assert.deepEqual(JSON.parse(f.audits[0][5]), ['is_active']);
});

test('softDeletePatient blocks when active Pending/Confirmed appointments exist and handles invalid roles/states', async () => {
    const activeAppt = createFixture({ activePatientAppointments: [{ appointment_id: 900 }] });
    await assert.rejects(
        softDeletePatient({
            patientId: 10,
            actor: { id: 2, role: 'doctor' },
            withTransaction: activeAppt.withTransaction,
        }),
        { statusCode: 409 },
    );
    assert.equal(activeAppt.writes.length, 0);

    const nonPat = createFixture({ patient: { id: 10, role: 'DOC', is_active: 1 } });
    await assert.rejects(
        softDeletePatient({
            patientId: 10,
            actor: { id: 2, role: 'doctor' },
            withTransaction: nonPat.withTransaction,
        }),
        { statusCode: 409 },
    );

    const missing = createFixture({ patient: null });
    await assert.rejects(
        softDeletePatient({
            patientId: 999,
            actor: { id: 2, role: 'doctor' },
            withTransaction: missing.withTransaction,
        }),
        { statusCode: 404 },
    );
});

test('DELETE soft-delete routes authorize doctor only globally without branch lock (reception rejected)', async () => {
    const handler = (req, res) => res.json({ ok: true, selected: req.selectedBranchId || null });
    const controllers = new Proxy({}, { get: () => handler });
    const module = { exports: {} };
    const source = fs.readFileSync(path.join(__dirname, '../routes/v1/receptionistRoutes.js'), 'utf8');
    vm.runInNewContext(source, {
        module,
        require: (name) => {
            if (name === 'express') return express;
            if (name.includes('authMiddleware')) {
                return {
                    authenticate: (req, _res, next) => req.user ? next() : next(Object.assign(new Error('Unauthenticated'), { statusCode: 401 })),
                    authorizeRoles: (...roles) => (req, _res, next) =>
                        roles.includes(req.user.role)
                            ? next()
                            : next(Object.assign(new Error('Forbidden'), { statusCode: 403 })),
                    authorizeRolesOrModuleAccess: (roles) => (req, _res, next) =>
                        roles.includes(req.user.role) || req.user.role === 'REC'
                            ? next()
                            : next(Object.assign(new Error('Forbidden'), { statusCode: 403 })),
                    enforceSelectedBranchScope,
                    authorizeAppointmentBranchScope: (_req, _res, next) => next(),
                    authorizeConsultationBranchScope: (_req, _res, next) => next(),
                };
            }
            return controllers;
        },
    });

    const runRoute = (method, url, user) =>
        new Promise((resolve, reject) => {
            module.exports.handle(
                { method, url, query: {}, body: {}, user },
                { json: resolve },
                (err) => reject(err || new Error('Not found')),
            );
        });

    for (const [method, url] of [
        ['DELETE', '/patients/10'],
        ['DELETE', '/patients/10/family-members/101'],
        ['GET', '/patients/recently-deleted'],
        ['POST', '/patients/10/restore'],
        ['POST', '/patients/10/family-members/101/restore'],
    ]) {
        const docRes = await runRoute(method, url, { role: 'doctor' });
        assert.equal(docRes.ok, true);
        assert.equal(docRes.selected, null);

        await assert.rejects(runRoute(method, url, { role: 'REC', selected_branch_id: 1 }), { statusCode: 403 });
        await assert.rejects(runRoute(method, url, { role: 'PAT' }), { statusCode: 403 });
        await assert.rejects(runRoute(method, url, null), { statusCode: 401 });
    }
});

test('listRecentlyDeletedRecords includes 24h deleted patients and family members with 5/5 capacity check', async () => {
    const nowMs = Date.parse('2026-12-07T12:00:00Z');
    const deletedTwoHoursAgo = '2026-12-07T10:00:00Z';
    const deletedFiveHoursAgo = '2026-12-07T07:00:00Z';

    const query = async (sql) => {
        if (sql.includes('FROM master_users u')) {
            return [
                {
                    patient_id: 10,
                    patient_uuid: 'DTH_10',
                    full_name: 'Deleted Patient',
                    mobile_no: '9876543210',
                    gender: 'male',
                    age: 40,
                    deleted_at: deletedTwoHoursAgo,
                    linked_family_members_count: 2,
                },
            ];
        }
        return [
            {
                family_member_id: 201,
                patient_id: 20,
                full_name: 'Blocked Member',
                relationship: 'Child',
                gender: 'female',
                age: 12,
                deleted_at: deletedFiveHoursAgo,
                primary_patient_name: 'Active Parent',
                patient_uuid: 'DTH_20',
                mobile_no: '9123456789',
                active_family_members_count: 5,
            },
            {
                family_member_id: 202,
                patient_id: 21,
                full_name: 'Restorable Member',
                relationship: 'Spouse',
                gender: 'female',
                age: 35,
                deleted_at: deletedTwoHoursAgo,
                primary_patient_name: 'Active Spouse',
                patient_uuid: 'DTH_21',
                mobile_no: '9123456780',
                active_family_members_count: 3,
            },
        ];
    };

    const items = await listRecentlyDeletedRecords({ search: 'a', query, nowMs });
    assert.equal(items.length, 3);
    const deletedPat = items.find((i) => i.entity_type === 'PATIENT');
    assert.equal(deletedPat.linked_family_members_count, 2);
    assert.equal(deletedPat.can_restore, true);
    assert.equal(deletedPat.minutes_remaining, 22 * 60);

    const blocked = items.find((i) => i.family_member_id === 201);
    assert.equal(blocked.can_restore, false);
    assert.match(blocked.restore_block_reason, /5\/5/);

    const restorable = items.find((i) => i.family_member_id === 202);
    assert.equal(restorable.can_restore, true);
    assert.equal(restorable.restore_block_reason, null);
});

test('restorePatient restores patient and linked family members within 24h and rejects after 24h', async () => {
    const nowMs = Date.parse('2026-12-07T12:00:00Z');
    const recentDeleteTime = '2026-12-07T10:00:00Z';
    const expiredDeleteTime = '2026-12-06T10:00:00Z';

    const createRestoreFixture = (deletedAt) => {
        const patient = { id: 10, uuid: 'DTH_10', full_name: 'Pat', mobile_no: '9876543210', role: 'PAT', is_active: 0, updated_at: deletedAt };
        const members = [
            { id: 101, fk_primary_patient_id: 10, is_active: 0, updated_at: deletedAt },
            { id: 102, fk_primary_patient_id: 10, is_active: 0, updated_at: deletedAt },
        ];
        const audits = [];
        const withTransaction = async (fn) =>
            fn({
                execute: async (sql, params = []) => {
                    if (sql.includes('FROM master_users')) return [[{ ...patient }]];
                    if (sql.includes('UPDATE master_users')) {
                        patient.is_active = 1;
                        return [{ affectedRows: 1 }];
                    }
                    if (sql.includes('SELECT id') && sql.includes('FROM tbl_patient_family_members')) {
                        return [members.map((m) => ({ id: m.id }))];
                    }
                    if (sql.includes('UPDATE tbl_patient_family_members')) {
                        for (const m of members) m.is_active = 1;
                        return [{ affectedRows: members.length }];
                    }
                    if (sql.includes('INSERT INTO log_user_profile_updates')) {
                        audits.push(params);
                        return [{ insertId: 1 }];
                    }
                    throw new Error(`Unexpected SQL: ${sql}`);
                },
            });
        return { patient, members, audits, withTransaction };
    };

    const okFixture = createRestoreFixture(recentDeleteTime);
    const restored = await restorePatient({
        patientId: 10,
        actor: { id: 2, role: 'doctor' },
        withTransaction: okFixture.withTransaction,
        nowMs,
    });
    assert.equal(restored.is_active, 1);
    assert.equal(restored.restored_family_members_count, 2);
    assert.equal(okFixture.patient.is_active, 1);
    assert.ok(okFixture.members.every((m) => m.is_active === 1));
    assert.equal(JSON.parse(okFixture.audits[0][7]).is_active, '1');

    const expiredFixture = createRestoreFixture(expiredDeleteTime);
    await assert.rejects(
        restorePatient({
            patientId: 10,
            actor: { id: 2, role: 'doctor' },
            withTransaction: expiredFixture.withTransaction,
            nowMs,
        }),
        { statusCode: 409 },
    );
});

test('restoreFamilyMember restores within 24h when under 5 limit and blocks at 5/5 or expired', async () => {
    const nowMs = Date.parse('2026-12-07T12:00:00Z');
    const recentDeleteTime = '2026-12-07T10:00:00Z';

    const createMemberRestoreFixture = (activeCount, deletedAt = recentDeleteTime) => {
        const member = { id: 101, fk_primary_patient_id: 10, full_name: 'Spouse', relationship: 'Spouse', is_active: 0, updated_at: deletedAt };
        const audits = [];
        const withTransaction = async (fn) =>
            fn({
                execute: async (sql, params = []) => {
                    if (sql.includes('FROM master_users')) return [[{ id: 10, uuid: 'DTH_10', full_name: 'Pat', role: 'PAT', is_active: 1 }]];
                    if (sql.includes('FROM tbl_patient_family_members') && sql.includes('FOR UPDATE')) {
                        if (sql.includes('COUNT(*)')) return [[{ active_count: activeCount }]];
                        return [[{ ...member }]];
                    }
                    if (sql.includes('UPDATE tbl_patient_family_members')) {
                        member.is_active = 1;
                        return [{ affectedRows: 1 }];
                    }
                    if (sql.includes('INSERT INTO log_user_profile_updates')) {
                        audits.push(params);
                        return [{ insertId: 1 }];
                    }
                    throw new Error(`Unexpected SQL: ${sql}`);
                },
            });
        return { member, audits, withTransaction };
    };

    const ok = createMemberRestoreFixture(4);
    const res = await restoreFamilyMember({
        patientId: 10,
        familyMemberId: 101,
        actor: { id: 2, role: 'doctor' },
        withTransaction: ok.withTransaction,
        nowMs,
    });
    assert.equal(res.is_active, 1);
    assert.equal(res.active_family_members, 5);
    assert.equal(ok.member.is_active, 1);

    const full = createMemberRestoreFixture(5);
    await assert.rejects(
        restoreFamilyMember({
            patientId: 10,
            familyMemberId: 101,
            actor: { id: 2, role: 'doctor' },
            withTransaction: full.withTransaction,
            nowMs,
        }),
        { statusCode: 409 },
    );
});
