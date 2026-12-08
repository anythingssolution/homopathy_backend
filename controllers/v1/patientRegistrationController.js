const { rememberPatientAddress } = require('../../services/addressSuggestionService');
const { normalizeOptionalAddressFields, validatePostalCode } = require('../../utils/patientAddressFields');
const bcrypt = require('bcryptjs');
const { randomUUID } = require('crypto');
const { query, withTransaction } = require('../../config/db');
const AppError = require('../../utils/AppError');
const asyncHandler = require('../../utils/asyncHandler');
const { normalizePatientRegistrationId, assertRegistrationIdAvailable, auditRegistrationIdChange } = require('../../utils/patientRegistrationId');
const { normalizeAgePayload } = require('../../utils/age');

const PATIENT_ROLE = 'PAT';

const toPositiveInt = (value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }
    return parsed;
};

const validateGender = (gender) => ['male', 'female', 'other'].includes(String(gender || '').toLowerCase());
const validateMobile = (mobileNo) => /^[6-9]\d{9}$/.test(String(mobileNo || '').trim());
const validateEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());

const getClientIp = (req) => {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        return forwarded.split(',')[0].trim();
    }
    return req.ip || req.socket?.remoteAddress || '0.0.0.0';
};

const normalizeCreatePayload = (body = {}) => {
    const fullName = String(body.full_name || '').trim();
    // Normalize whitespace/case before the shared registration ID formatter adds DTH_.
    const patientIdRaw =
        body.patient_uuid !== undefined && body.patient_uuid !== null
            ? String(body.patient_uuid).replace(/\s+/g, '').toUpperCase()
            : '';
    const agePayload = normalizeAgePayload({ age: body.age, dateOfBirth: body.date_of_birth });
    const gender = String(body.gender || '').trim().toLowerCase();
    const mobileNo = String(body.mobile_no || '').trim();
    const emailRaw = body.email !== undefined && body.email !== null ? String(body.email).trim() : '';
    const addressRaw = body.address !== undefined && body.address !== null ? String(body.address).trim() : '';
    const wardNoRaw = body.ward_no !== undefined && body.ward_no !== null ? String(body.ward_no).trim() : '';
    const vidhanSabhaRaw = body.vidhan_sabha !== undefined && body.vidhan_sabha !== null ? String(body.vidhan_sabha).trim() : '';
    const { state_name: stateName, country_name: countryName } = normalizeOptionalAddressFields(body);
    const pincodeRaw = body.pincode !== undefined && body.pincode !== null ? String(body.pincode).trim() : '';
    const cityRaw = body.city !== undefined && body.city !== null ? String(body.city).trim() : '';
    const descriptionRaw =
        body.description !== undefined && body.description !== null ? String(body.description).trim() : '';

    if (!fullName || fullName.length > 100) {
        throw new AppError('full_name must be between 1 and 100 characters', 400);
    }

    if (patientIdRaw && patientIdRaw.length > 36) {
        throw new AppError('Registration number must be at most 36 characters', 400);
    }

    if (!validateGender(gender)) {
        throw new AppError("gender must be one of 'male', 'female' or 'other'", 400);
    }

    if (!validateMobile(mobileNo)) {
        throw new AppError('mobile_no must be a valid 10-digit number starting with 6, 7, 8 or 9', 400);
    }

    if (emailRaw && !validateEmail(emailRaw)) {
        throw new AppError('email must be a valid email address', 400);
    }




    return {
        full_name: fullName,
        patient_uuid: patientIdRaw ? normalizePatientRegistrationId(patientIdRaw) : null,
        age: agePayload.age,
        date_of_birth: agePayload.date_of_birth,
        gender,
        mobile_no: mobileNo,
        email: emailRaw || null,
        area_name: addressRaw || null,
        ward_no: wardNoRaw || null,
        vidhan_sabha: vidhanSabhaRaw || null,
        state_name: stateName,
        country_name: countryName,
        pincode: pincodeRaw || null,
        city: cityRaw || null,
        description: descriptionRaw || null,
    };
};

function completeAddress(payload, previous = {}) {
    if (payload.state_name === undefined) payload.state_name = previous.state_name;
    if (payload.country_name === undefined) payload.country_name = previous.country_name;
    if (!payload.state_name) throw new AppError('State is required', 400);
    if (!payload.city) throw new AppError('City is required', 400);
    if (!payload.area_name) throw new AppError('Area is required', 400);
    validatePostalCode(payload.pincode, payload.country_name);
    payload.address = [payload.area_name, payload.ward_no ? `Ward ${payload.ward_no}` : null,
        payload.vidhan_sabha, payload.pincode, payload.city, payload.state_name, payload.country_name].filter(Boolean).join(', ') || null;
}

const createRegisteredPatient = asyncHandler(async (req, res) => {
    const payload = normalizeCreatePayload(req.body);
    const actorIp = getClientIp(req);
    const actorRole = req.user?.role_code || req.user?.role || null;

    if (!req.user?.id) {
        throw new AppError('Authenticated user is required', 401);
    }

    if (!actorRole) {
        throw new AppError('Unable to determine actor role for audit log', 400);
    }


    const saved = await withTransaction(async (connection) => {
        const [matchedRows] = await connection.execute(
            `SELECT id, role, uuid, is_active, state_name, country_name
             FROM master_users
             WHERE mobile_no = ?
             LIMIT 1
             FOR UPDATE`,
            [payload.mobile_no]
        );

        if (!matchedRows.length && payload.patient_uuid) {
            throw new AppError('New patients receive their registration number at first check-in', 400);
        }
        if (matchedRows.length && !matchedRows[0].uuid && payload.patient_uuid) {
            throw new AppError('Registration number will be assigned at first check-in', 400);
        }
        payload.patient_uuid = payload.patient_uuid || matchedRows[0]?.uuid || null;
        await assertRegistrationIdAvailable(connection, payload.patient_uuid, matchedRows[0]?.id || null);
        if (matchedRows[0] && !matchedRows[0].is_active) {
            throw new AppError('This contact belongs to an inactive patient account', 409);
        }
        let patientId;
        let action;

        if (matchedRows.length > 0) {
            const matched = matchedRows[0];
            completeAddress(payload, matched);
            if (String(matched.role || '').toUpperCase() !== PATIENT_ROLE) {
                throw new AppError('Mobile number already belongs to a non-patient user', 409);
            }

            await connection.execute(
                `UPDATE master_users
                 SET uuid = ?,
                     area_name = ?,
                     ward_no = ?,
                     vidhan_sabha = ?,
                     state_name = ?,
                     country_name = ?,
                     pincode = ?,
                     city = ?,
                     address = ?,
                     updated_by = ?,
                     updated_ip = ?
                 WHERE id = ?`,
                [
                    payload.patient_uuid,
                    payload.area_name,
                    payload.ward_no,
                    payload.vidhan_sabha,
                    payload.state_name ?? null,
                    payload.country_name ?? null,
                    payload.pincode,
                    payload.city,
                    payload.address,
                    req.user.id,
                    actorIp,
                    matched.id,
                ]
            );

            patientId = matched.id;
            await auditRegistrationIdChange(connection, {
                patientId, oldUuid: matched.uuid, uuid: payload.patient_uuid, actor: req.user, ip: actorIp,
            });
            action = 'LINK_EXISTING';
        } else {
            completeAddress(payload);
            const generatedPasswordHash = await bcrypt.hash(randomUUID(), 10);

            const [insertResult] = await connection.execute(
                `INSERT INTO master_users
                 (uuid, full_name, age, date_of_birth, gender, email, address, area_name, ward_no,
                  vidhan_sabha, state_name, country_name, pincode, city, description, mobile_no, password,
                  role, is_active, created_by, updated_by, created_ip, updated_ip)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
                [
                    payload.patient_uuid,
                    payload.full_name,
                    payload.age,
                    payload.date_of_birth,
                    payload.gender,
                    payload.email,
                    payload.address,
                    payload.area_name,
                    payload.ward_no,
                    payload.vidhan_sabha,
                    payload.state_name ?? null,
                    payload.country_name ?? null,
                    payload.pincode,
                    payload.city,
                    payload.description,
                    payload.mobile_no,
                    generatedPasswordHash,
                    PATIENT_ROLE,
                    req.user.id,
                    req.user.id,
                    actorIp,
                    actorIp,
                ]
            );

            patientId = insertResult.insertId;
            action = 'CREATE_PATIENT';
        }

        await rememberPatientAddress(connection, patientId);
        const [rows] = await connection.execute(
            `SELECT
                u.id AS patient_id,
                u.id AS linked_patient_id,
                u.full_name,
                u.uuid AS patient_uuid,
                u.age,
                u.date_of_birth,
                u.gender,
                u.mobile_no,
                u.email,
                u.address,
                u.area_name,
                u.ward_no,
                u.vidhan_sabha,
                u.state_name, u.country_name,
                u.pincode,
                u.city,
                u.description,
                NULL AS fk_branch_id,
                COALESCE(u.updated_by, u.created_by) AS entered_by_user_id,
                ? AS entered_by_role,
                actor.full_name AS entered_by_name,
                u.is_active,
                u.updated_at AS created_at,
                u.updated_at,
                ? AS import_action
             FROM master_users u
             LEFT JOIN master_users actor ON actor.id = COALESCE(u.updated_by, u.created_by)
             WHERE u.id = ?
             LIMIT 1`,
            [actorRole, action, patientId]
        );

        return rows[0];
    });

    return res.status(201).json({
        success: true,
        message: saved.import_action === 'LINK_EXISTING'
            ? 'Patient ID linked to existing patient successfully'
            : 'Patient registered successfully',
        data: saved,
    });
});

const updateRegisteredPatient = asyncHandler(async (req, res) => {
    const patientAccountId = toPositiveInt(req.params.patient_id);
    const payload = normalizeCreatePayload(req.body);
    const actorIp = getClientIp(req);

    if (!patientAccountId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    if (!req.user?.id) {
        throw new AppError('Authenticated user is required', 401);
    }


    const saved = await withTransaction(async (connection) => {
        const [patientRows] = await connection.execute(
            `SELECT id, uuid, state_name, country_name
             FROM master_users
             WHERE id = ?
               AND role = ?
               AND is_active = 1
             LIMIT 1
             FOR UPDATE`,
            [patientAccountId, PATIENT_ROLE]
        );

        if (patientRows.length === 0) {
            throw new AppError('Patient not found', 404);
        }

        completeAddress(payload, patientRows[0]);

        if (!patientRows[0].uuid && payload.patient_uuid) {
            throw new AppError('Registration number will be assigned at first check-in', 400);
        }
        payload.patient_uuid = payload.patient_uuid || patientRows[0].uuid || null;

        const [mobileRows] = await connection.execute(
            `SELECT id, role, uuid, is_active, state_name, country_name
             FROM master_users
             WHERE mobile_no = ?
               AND id <> ?
             LIMIT 1
             FOR UPDATE`,
            [payload.mobile_no, patientAccountId]
        );

        if (mobileRows.length > 0) {
            throw new AppError('Mobile number already belongs to another user', 409);
        }

        await assertRegistrationIdAvailable(connection, payload.patient_uuid, patientAccountId);

        await connection.execute(
            `UPDATE master_users
             SET uuid = ?,
                 full_name = ?,
                 age = ?,
                 date_of_birth = ?,
                 gender = ?,
                 email = ?,
                 address = ?,
                 area_name = ?,
                 ward_no = ?,
                 vidhan_sabha = ?,
                 state_name = ?,
                 country_name = ?,
                 pincode = ?,
                 city = ?,
                 description = ?,
                 mobile_no = ?,
                 updated_by = ?,
                 updated_ip = ?
             WHERE id = ?`,
            [
                payload.patient_uuid,
                payload.full_name,
                payload.age,
                payload.date_of_birth,
                payload.gender,
                payload.email,
                payload.address,
                payload.area_name,
                payload.ward_no,
                payload.vidhan_sabha,
                payload.state_name ?? null,
                payload.country_name ?? null,
                payload.pincode,
                payload.city,
                payload.description,
                payload.mobile_no,
                req.user.id,
                actorIp,
                patientAccountId,
            ]
        );

        await rememberPatientAddress(connection, patientAccountId);
        await auditRegistrationIdChange(connection, {
            patientId: patientAccountId, oldUuid: patientRows[0].uuid,
            uuid: payload.patient_uuid, actor: req.user, ip: actorIp,
        });

        const [rows] = await connection.execute(
            `SELECT
                u.id AS patient_id,
                u.id AS linked_patient_id,
                u.full_name,
                u.uuid AS patient_uuid,
                u.age,
                u.date_of_birth,
                u.gender,
                u.mobile_no,
                u.email,
                u.address,
                u.area_name,
                u.ward_no,
                u.vidhan_sabha,
                u.state_name, u.country_name,
                u.pincode,
                u.city,
                u.description,
                NULL AS fk_branch_id,
                COALESCE(u.updated_by, u.created_by) AS entered_by_user_id,
                actor.role AS entered_by_role,
                actor.full_name AS entered_by_name,
                u.is_active,
                u.updated_at AS created_at,
                u.updated_at
             FROM master_users u
             LEFT JOIN master_users actor ON actor.id = COALESCE(u.updated_by, u.created_by)
             WHERE u.id = ?
             LIMIT 1`,
            [patientAccountId]
        );

        return rows[0];
    });

    return res.status(200).json({
        success: true,
        message: 'Patient updated successfully',
        data: saved,
    });
});

const listRegisteredPatients = asyncHandler(async (req, res) => {
    const search = req.query.search ? String(req.query.search).trim() : null;
    const page = toPositiveInt(req.query.page) || 1;
    const requestedPageSize = toPositiveInt(req.query.page_size) || 20;
    const pageSize = Math.min(requestedPageSize, 100);
    const offset = (page - 1) * pageSize;

    const conditions = ["u.role = 'PAT'", 'u.is_active = 1'];
    const params = [];

    if (search) {
        conditions.push(
            '(u.full_name LIKE ? OR u.uuid LIKE ? OR u.mobile_no LIKE ? OR u.email LIKE ?)'
        );
        params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const [countRows, rows] = await Promise.all([
        query(
            `SELECT COUNT(*) AS total
             FROM master_users u
             ${whereClause}`,
            params
        ),
        query(
            `SELECT
                u.id AS patient_id,
                u.id AS linked_patient_id,
                u.full_name,
                u.uuid AS patient_uuid,
                u.age,
                u.date_of_birth,
                u.gender,
                u.mobile_no,
                u.email,
                u.address,
                u.area_name,
                u.ward_no,
                u.vidhan_sabha,
                u.state_name, u.country_name,
                u.pincode,
                u.city,
                u.description,
                NULL AS fk_branch_id,
                COALESCE(u.updated_by, u.created_by) AS entered_by_user_id,
                actor.role AS entered_by_role,
                actor.full_name AS entered_by_name,
                u.is_active,
                u.updated_at AS created_at,
                u.updated_at
             FROM master_users u
             LEFT JOIN master_users actor ON actor.id = COALESCE(u.updated_by, u.created_by)
             ${whereClause}
             ORDER BY u.updated_at DESC, u.id DESC
             LIMIT ${pageSize} OFFSET ${offset}`,
            params
        ),
    ]);

    const total = Number(countRows[0]?.total || 0);

    return res.status(200).json({
        success: true,
        message: 'Patients fetched successfully',
        data: rows,
        meta: {
            search,
            page,
            page_size: pageSize,
            total,
            total_pages: Math.max(1, Math.ceil(total / pageSize)),
        },
    });
});

const getRegisteredPatientEntryLogs = asyncHandler(async (req, res) => {
    const patientAccountId = toPositiveInt(req.params.patient_id);
    if (!patientAccountId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    const patients = await query(
        `SELECT id
         FROM master_users
         WHERE id = ?
           AND role = 'PAT'
         LIMIT 1`,
        [patientAccountId]
    );

    if (patients.length === 0) {
        throw new AppError('Patient not found', 404);
    }

    return res.status(200).json({
        success: true,
        message: 'Patient entry logs are not enabled for this flow',
        data: [],
        meta: {
            patient_id: patientAccountId,
            total: 0,
        },
    });
});

module.exports = {
    createRegisteredPatient,
    updateRegisteredPatient,
    listRegisteredPatients,
    getRegisteredPatientEntryLogs,
};
