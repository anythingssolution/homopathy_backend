const { query: defaultQuery, withTransaction: defaultWithTransaction } = require('../config/db');
const AppError = require('../utils/AppError');
const { MAX_ACTIVE_FAMILY_MEMBERS } = require('../utils/patientFamily');

const PATIENT_ROLE = 'PAT';
const RESTORE_WINDOW_HOURS = 24;
const RESTORE_WINDOW_MS = RESTORE_WINDOW_HOURS * 60 * 60 * 1000;

const toPositiveInt = (value) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const computeMinutesRemaining = (deletedAt, nowMs = Date.now()) => {
    if (!deletedAt) return 0;
    const deletedMs = new Date(deletedAt).getTime();
    if (!Number.isFinite(deletedMs)) return 0;
    const remainingMs = deletedMs + RESTORE_WINDOW_MS - nowMs;
    return remainingMs > 0 ? Math.ceil(remainingMs / 60000) : 0;
};

/**
 * Soft-deletes a primary patient account (`is_active = 0`) and any active
 * dependents while preserving historical bills, visits, prescriptions and audits.
 */
const softDeletePatient = async ({
    patientId,
    actor = {},
    actorIp = '0.0.0.0',
    actorUserAgent = null,
    withTransaction = defaultWithTransaction,
}) => {
    const normalizedPatientId = toPositiveInt(patientId);
    if (!normalizedPatientId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    const actorId = toPositiveInt(actor?.id);
    const actorRole = actor?.role_code || actor?.role || null;

    return withTransaction(async (connection) => {
        const [patientRows] = await connection.execute(
            `SELECT id, uuid, full_name, role, is_active
             FROM master_users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [normalizedPatientId]
        );

        if (patientRows.length === 0) {
            throw new AppError('Patient not found', 404);
        }

        const patient = patientRows[0];
        if (String(patient.role || '').toUpperCase() !== PATIENT_ROLE) {
            throw new AppError('Selected record is not a patient account', 409);
        }

        if (Number(patient.is_active) !== 1) {
            throw new AppError('Selected patient is already inactive', 409);
        }

        const [activeAppointments] = await connection.execute(
            `SELECT appointment_id
             FROM tbl_appointments
             WHERE fk_patient_id = ?
               AND is_active = 1
               AND status IN ('Pending', 'Confirmed')
             LIMIT 1`,
            [normalizedPatientId]
        );

        if (activeAppointments.length > 0) {
            throw new AppError(
                'Cannot delete patient with active Pending or Confirmed appointments. Cancel or complete them first.',
                409
            );
        }

        const [familyDeactivateResult] = await connection.execute(
            `UPDATE tbl_patient_family_members
             SET is_active = 0,
                 updated_by = ?,
                 updated_ip = ?
             WHERE fk_primary_patient_id = ?
               AND is_active = 1`,
            [actorId, actorIp, normalizedPatientId]
        );

        await connection.execute(
            `UPDATE master_users
             SET is_active = 0,
                 updated_by = ?,
                 updated_ip = ?
             WHERE id = ?`,
            [actorId, actorIp, normalizedPatientId]
        );

        await connection.execute(
            `INSERT INTO log_user_profile_updates
             (user_id, changed_by_user_id, changed_by_role, ip_address, user_agent, changed_fields_json, old_values_json, new_values_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                normalizedPatientId,
                actorId,
                actorRole,
                actorIp,
                actorUserAgent,
                JSON.stringify(['is_active']),
                JSON.stringify({ is_active: '1' }),
                JSON.stringify({ is_active: '0' }),
            ]
        );

        return {
            patient_id: normalizedPatientId,
            patient_uuid: patient.uuid,
            full_name: patient.full_name,
            is_active: 0,
            deactivated_family_members_count: Number(familyDeactivateResult?.affectedRows || 0),
        };
    });
};

/**
 * Soft-deletes a family member (`is_active = 0`), immediately freeing their
 * slot against MAX_ACTIVE_FAMILY_MEMBERS while keeping historical records intact.
 */
const softDeleteFamilyMember = async ({
    patientId,
    familyMemberId,
    actor = {},
    actorIp = '0.0.0.0',
    actorUserAgent = null,
    withTransaction = defaultWithTransaction,
}) => {
    const normalizedPatientId = toPositiveInt(patientId);
    const normalizedMemberId = toPositiveInt(familyMemberId);
    if (!normalizedPatientId || !normalizedMemberId) {
        throw new AppError('Valid patient_id and family_member_id are required', 400);
    }

    const actorId = toPositiveInt(actor?.id);
    const actorRole = actor?.role_code || actor?.role || null;

    return withTransaction(async (connection) => {
        const [patientRows] = await connection.execute(
            `SELECT id, uuid, full_name, role, is_active
             FROM master_users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [normalizedPatientId]
        );

        if (patientRows.length === 0) {
            throw new AppError('Patient not found', 404);
        }

        const patient = patientRows[0];
        if (String(patient.role || '').toUpperCase() !== PATIENT_ROLE) {
            throw new AppError('Selected record is not a patient account', 409);
        }

        if (Number(patient.is_active) !== 1) {
            throw new AppError('Selected patient is inactive', 409);
        }

        const [memberRows] = await connection.execute(
            `SELECT id, full_name, relationship, is_active
             FROM tbl_patient_family_members
             WHERE id = ?
               AND fk_primary_patient_id = ?
             LIMIT 1
             FOR UPDATE`,
            [normalizedMemberId, normalizedPatientId]
        );

        if (memberRows.length === 0) {
            throw new AppError('Family member not found', 404);
        }

        const member = memberRows[0];
        if (Number(member.is_active) !== 1) {
            throw new AppError('Selected family member is already inactive', 409);
        }

        const [activeAppointments] = await connection.execute(
            `SELECT appointment_id
             FROM tbl_appointments
             WHERE fk_patient_id = ?
               AND fk_patient_family_member_id = ?
               AND is_active = 1
               AND status IN ('Pending', 'Confirmed')
             LIMIT 1`,
            [normalizedPatientId, normalizedMemberId]
        );

        if (activeAppointments.length > 0) {
            throw new AppError(
                'Cannot delete family member with active Pending or Confirmed appointments. Cancel or complete them first.',
                409
            );
        }

        await connection.execute(
            `UPDATE tbl_patient_family_members
             SET is_active = 0,
                 updated_by = ?,
                 updated_ip = ?
             WHERE id = ?
               AND fk_primary_patient_id = ?`,
            [actorId, actorIp, normalizedMemberId, normalizedPatientId]
        );

        await connection.execute(
            `INSERT INTO log_user_profile_updates
             (user_id, changed_by_user_id, changed_by_role, ip_address, user_agent, changed_fields_json, old_values_json, new_values_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                normalizedPatientId,
                actorId,
                actorRole,
                actorIp,
                actorUserAgent,
                JSON.stringify(['family_member.is_active']),
                JSON.stringify({ is_active: '1', full_name: member.full_name }),
                JSON.stringify({ is_active: '0', full_name: member.full_name }),
            ]
        );

        const [activeCountRows] = await connection.execute(
            `SELECT COUNT(*) AS active_count
             FROM tbl_patient_family_members
             WHERE fk_primary_patient_id = ?
               AND is_active = 1`,
            [normalizedPatientId]
        );

        return {
            patient_id: normalizedPatientId,
            family_member_id: normalizedMemberId,
            full_name: member.full_name,
            relationship: member.relationship,
            is_active: 0,
            active_family_members: Number(activeCountRows[0]?.active_count || 0),
        };
    });
};

/**
 * Lists primary patients and standalone family members soft-deleted within the last 24 hours.
 */
const listRecentlyDeletedRecords = async ({
    search = '',
    query = defaultQuery,
    nowMs = Date.now(),
} = {}) => {
    const trimmedSearch = String(search || '').trim();
    const searchLike = `%${trimmedSearch}%`;

    const patientSearchClause = trimmedSearch
        ? 'AND (u.full_name LIKE ? OR u.mobile_no LIKE ? OR u.uuid LIKE ?)'
        : '';
    const patientParams = trimmedSearch ? [searchLike, searchLike, searchLike] : [];

    const familySearchClause = trimmedSearch
        ? 'AND (fm.full_name LIKE ? OR u.full_name LIKE ? OR u.mobile_no LIKE ? OR u.uuid LIKE ?)'
        : '';
    const familyParams = trimmedSearch ? [searchLike, searchLike, searchLike, searchLike] : [];

    const [deletedPatients, deletedMembers] = await Promise.all([
        query(
            `SELECT u.id AS patient_id,
                    u.uuid AS patient_uuid,
                    u.full_name,
                    u.mobile_no,
                    u.gender,
                    u.age,
                    u.updated_at AS deleted_at,
                    (SELECT COUNT(*)
                     FROM tbl_patient_family_members fm_linked
                     WHERE fm_linked.fk_primary_patient_id = u.id
                       AND fm_linked.is_active = 0
                       AND ABS(TIMESTAMPDIFF(SECOND, fm_linked.updated_at, u.updated_at)) <= 5) AS linked_family_members_count
             FROM master_users u
             WHERE u.role = ?
               AND u.is_active = 0
               AND u.updated_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
               ${patientSearchClause}
             ORDER BY u.updated_at DESC, u.id DESC
             LIMIT 100`,
            [PATIENT_ROLE, RESTORE_WINDOW_HOURS, ...patientParams]
        ),
        query(
            `SELECT fm.id AS family_member_id,
                    fm.fk_primary_patient_id AS patient_id,
                    fm.full_name,
                    fm.relationship,
                    fm.gender,
                    fm.age,
                    fm.updated_at AS deleted_at,
                    u.full_name AS primary_patient_name,
                    u.uuid AS patient_uuid,
                    u.mobile_no,
                    (SELECT COUNT(*)
                     FROM tbl_patient_family_members fm_active
                     WHERE fm_active.fk_primary_patient_id = u.id
                       AND fm_active.is_active = 1) AS active_family_members_count
             FROM tbl_patient_family_members fm
             JOIN master_users u ON u.id = fm.fk_primary_patient_id
             WHERE u.role = ?
               AND u.is_active = 1
               AND fm.is_active = 0
               AND fm.updated_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
               ${familySearchClause}
             ORDER BY fm.updated_at DESC, fm.id DESC
             LIMIT 100`,
            [PATIENT_ROLE, RESTORE_WINDOW_HOURS, ...familyParams]
        ),
    ]);

    const items = [
        ...(deletedPatients || []).map((row) => ({
            entity_type: 'PATIENT',
            patient_id: Number(row.patient_id),
            family_member_id: null,
            patient_uuid: row.patient_uuid || '',
            full_name: row.full_name || '',
            mobile_no: row.mobile_no || '',
            gender: row.gender || null,
            age: row.age !== null && row.age !== undefined ? Number(row.age) : null,
            relationship: null,
            primary_patient_name: null,
            deleted_at: row.deleted_at,
            minutes_remaining: computeMinutesRemaining(row.deleted_at, nowMs),
            linked_family_members_count: Number(row.linked_family_members_count || 0),
            active_family_members_count: null,
            can_restore: computeMinutesRemaining(row.deleted_at, nowMs) > 0,
            restore_block_reason: null,
        })),
        ...(deletedMembers || []).map((row) => {
            const activeCount = Number(row.active_family_members_count || 0);
            const minutesRemaining = computeMinutesRemaining(row.deleted_at, nowMs);
            const slotFull = activeCount >= MAX_ACTIVE_FAMILY_MEMBERS;
            return {
                entity_type: 'FAMILY_MEMBER',
                patient_id: Number(row.patient_id),
                family_member_id: Number(row.family_member_id),
                patient_uuid: row.patient_uuid || '',
                full_name: row.full_name || '',
                mobile_no: row.mobile_no || '',
                gender: row.gender || null,
                age: row.age !== null && row.age !== undefined ? Number(row.age) : null,
                relationship: row.relationship || '',
                primary_patient_name: row.primary_patient_name || '',
                deleted_at: row.deleted_at,
                minutes_remaining: minutesRemaining,
                linked_family_members_count: 0,
                active_family_members_count: activeCount,
                can_restore: !slotFull && minutesRemaining > 0,
                restore_block_reason: slotFull
                    ? `Remove 1 active family member (${activeCount}/${MAX_ACTIVE_FAMILY_MEMBERS}) to restore`
                    : null,
            };
        }),
    ].sort((a, b) => new Date(b.deleted_at).getTime() - new Date(a.deleted_at).getTime());

    return items;
};

/**
 * Restores a primary patient account within 24 hours of soft-deletion, along
 * with any family members deactivated in the same operation (up to 5 active).
 */
const restorePatient = async ({
    patientId,
    actor = {},
    actorIp = '0.0.0.0',
    actorUserAgent = null,
    withTransaction = defaultWithTransaction,
    nowMs = Date.now(),
}) => {
    const normalizedPatientId = toPositiveInt(patientId);
    if (!normalizedPatientId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    const actorId = toPositiveInt(actor?.id);
    const actorRole = actor?.role_code || actor?.role || null;

    return withTransaction(async (connection) => {
        const [patientRows] = await connection.execute(
            `SELECT id, uuid, full_name, mobile_no, role, is_active, updated_at
             FROM master_users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [normalizedPatientId]
        );

        if (patientRows.length === 0) {
            throw new AppError('Patient not found', 404);
        }

        const patient = patientRows[0];
        if (String(patient.role || '').toUpperCase() !== PATIENT_ROLE) {
            throw new AppError('Selected record is not a patient account', 409);
        }

        if (Number(patient.is_active) === 1) {
            throw new AppError('Selected patient is already active', 409);
        }

        if (computeMinutesRemaining(patient.updated_at, nowMs) <= 0) {
            throw new AppError('Restore window (24 hours) has expired for this patient', 409);
        }

        await connection.execute(
            `UPDATE master_users
             SET is_active = 1,
                 updated_by = ?,
                 updated_ip = ?
             WHERE id = ?`,
            [actorId, actorIp, normalizedPatientId]
        );

        const [linkedMembers] = await connection.execute(
            `SELECT id
             FROM tbl_patient_family_members
             WHERE fk_primary_patient_id = ?
               AND is_active = 0
               AND ABS(TIMESTAMPDIFF(SECOND, updated_at, ?)) <= 5
             ORDER BY id ASC
             LIMIT ${MAX_ACTIVE_FAMILY_MEMBERS}`,
            [normalizedPatientId, patient.updated_at]
        );

        let restoredFamilyCount = 0;
        if (linkedMembers.length > 0) {
            const memberIds = linkedMembers.map((m) => Number(m.id)).filter(Boolean);
            if (memberIds.length > 0) {
                const placeholders = memberIds.map(() => '?').join(', ');
                const [restoreFamilyResult] = await connection.execute(
                    `UPDATE tbl_patient_family_members
                     SET is_active = 1,
                         updated_by = ?,
                         updated_ip = ?
                     WHERE fk_primary_patient_id = ?
                       AND id IN (${placeholders})`,
                    [actorId, actorIp, normalizedPatientId, ...memberIds]
                );
                restoredFamilyCount = Number(restoreFamilyResult?.affectedRows || memberIds.length);
            }
        }

        await connection.execute(
            `INSERT INTO log_user_profile_updates
             (user_id, changed_by_user_id, changed_by_role, ip_address, user_agent, changed_fields_json, old_values_json, new_values_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                normalizedPatientId,
                actorId,
                actorRole,
                actorIp,
                actorUserAgent,
                JSON.stringify(['is_active']),
                JSON.stringify({ is_active: '0' }),
                JSON.stringify({ is_active: '1' }),
            ]
        );

        return {
            patient_id: normalizedPatientId,
            patient_uuid: patient.uuid,
            full_name: patient.full_name,
            is_active: 1,
            restored_family_members_count: restoredFamilyCount,
        };
    });
};

/**
 * Restores a standalone soft-deleted family member within 24 hours if the
 * primary account still has fewer than MAX_ACTIVE_FAMILY_MEMBERS active members.
 */
const restoreFamilyMember = async ({
    patientId,
    familyMemberId,
    actor = {},
    actorIp = '0.0.0.0',
    actorUserAgent = null,
    withTransaction = defaultWithTransaction,
    nowMs = Date.now(),
}) => {
    const normalizedPatientId = toPositiveInt(patientId);
    const normalizedMemberId = toPositiveInt(familyMemberId);
    if (!normalizedPatientId || !normalizedMemberId) {
        throw new AppError('Valid patient_id and family_member_id are required', 400);
    }

    const actorId = toPositiveInt(actor?.id);
    const actorRole = actor?.role_code || actor?.role || null;

    return withTransaction(async (connection) => {
        const [patientRows] = await connection.execute(
            `SELECT id, uuid, full_name, role, is_active
             FROM master_users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [normalizedPatientId]
        );

        if (patientRows.length === 0) {
            throw new AppError('Patient not found', 404);
        }

        const patient = patientRows[0];
        if (String(patient.role || '').toUpperCase() !== PATIENT_ROLE) {
            throw new AppError('Selected record is not a patient account', 409);
        }

        if (Number(patient.is_active) !== 1) {
            throw new AppError('Restore the primary patient account first', 409);
        }

        const [memberRows] = await connection.execute(
            `SELECT id, full_name, relationship, is_active, updated_at
             FROM tbl_patient_family_members
             WHERE id = ?
               AND fk_primary_patient_id = ?
             LIMIT 1
             FOR UPDATE`,
            [normalizedMemberId, normalizedPatientId]
        );

        if (memberRows.length === 0) {
            throw new AppError('Family member not found', 404);
        }

        const member = memberRows[0];
        if (Number(member.is_active) === 1) {
            throw new AppError('Selected family member is already active', 409);
        }

        if (computeMinutesRemaining(member.updated_at, nowMs) <= 0) {
            throw new AppError('Restore window (24 hours) has expired for this family member', 409);
        }

        const [activeCountRows] = await connection.execute(
            `SELECT COUNT(*) AS active_count
             FROM tbl_patient_family_members
             WHERE fk_primary_patient_id = ?
               AND is_active = 1
             FOR UPDATE`,
            [normalizedPatientId]
        );

        const activeCount = Number(activeCountRows[0]?.active_count || 0);
        if (activeCount >= MAX_ACTIVE_FAMILY_MEMBERS) {
            throw new AppError(
                `Maximum ${MAX_ACTIVE_FAMILY_MEMBERS} active family members reached. Remove 1 active member to restore.`,
                409
            );
        }

        await connection.execute(
            `UPDATE tbl_patient_family_members
             SET is_active = 1,
                 updated_by = ?,
                 updated_ip = ?
             WHERE id = ?
               AND fk_primary_patient_id = ?`,
            [actorId, actorIp, normalizedMemberId, normalizedPatientId]
        );

        await connection.execute(
            `INSERT INTO log_user_profile_updates
             (user_id, changed_by_user_id, changed_by_role, ip_address, user_agent, changed_fields_json, old_values_json, new_values_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                normalizedPatientId,
                actorId,
                actorRole,
                actorIp,
                actorUserAgent,
                JSON.stringify(['family_member.is_active']),
                JSON.stringify({ is_active: '0', full_name: member.full_name }),
                JSON.stringify({ is_active: '1', full_name: member.full_name }),
            ]
        );

        return {
            patient_id: normalizedPatientId,
            family_member_id: normalizedMemberId,
            full_name: member.full_name,
            relationship: member.relationship,
            is_active: 1,
            active_family_members: activeCount + 1,
        };
    });
};

module.exports = {
    softDeletePatient,
    softDeleteFamilyMember,
    listRecentlyDeletedRecords,
    restorePatient,
    restoreFamilyMember,
    RESTORE_WINDOW_HOURS,
};
