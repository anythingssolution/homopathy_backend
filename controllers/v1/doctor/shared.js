const { normalizeLifestyleHistory, readLifestyleHistory } = require('../../../utils/lifestyleHistory');
const { consultationPositionSql } = require('../../../utils/consultationPosition');
const { query, withTransaction } = require('../../../config/db');
const AppError = require('../../../utils/AppError');
const asyncHandler = require('../../../utils/asyncHandler');
const { createNotificationsForRole } = require('../../../utils/notificationService');
const { markAppointmentQueueCompleted, emitLiveQueueEvent } = require('../../../services/liveQueueService');
const { decorateTokenFields } = require('../../../utils/tokenDisplay');
const { normalizeRoleCode } = require('../../../utils/roles');
const { getCrossModuleAccessFlag } = require('../../../utils/moduleAccess');
const { projectDispensingStatus } = require('../../../services/dispensaryPricingService');
const { getMedicationPaymentSummaries } = require('../../../services/billingService');
const {
    buildMedicalProductIdentityKey,
    hasSameMedicalProductIdentity,
} = require('../../../utils/medicalProductDedupe');
const {
    getAppointmentPatientColumns,
    getAppointmentPatientJoin,
    getBookingSubjectExpression,
} = require('../../../utils/patientFamily');
const { resolvePagination } = require('../../../utils/pagination');
const {
    listInvestigationsByAppointmentId,
} = require('../../../services/patientInvestigationService');

const NUMERIC_MEDICINE_MIN = 1;
const NUMERIC_MEDICINE_MAX = 200;
const NUMERIC_MEDICINE_VALUE_RE = /^(\d{1,3})(?:\[(\d{1,4}(?:\s*,\s*\d{1,4})*)\])?([A-Za-z]*)(?:\[(\d{1,4}(?:\s*,\s*\d{1,4})*)\])?$/;

const toPositiveInt = (value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }

    return parsed;
};

const normalizeNumericMedicinePower = (power) => {
    if (!power) {
        return null;
    }

    const parts = String(power)
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
            const parsed = Number(part);
            return Number.isInteger(parsed) ? String(parsed) : null;
        });

    if (parts.length === 0 || parts.some((part) => part == null)) {
        return null;
    }

    return parts.join(',');
};

const parseNumericMedicineValue = (rawValue) => {
    const source = String(rawValue ?? '').trim();
    const match = source.match(NUMERIC_MEDICINE_VALUE_RE);
    if (!match) {
        return null;
    }

    const medicineNo = Number(match[1]);
    if (!Number.isInteger(medicineNo) || medicineNo < NUMERIC_MEDICINE_MIN || medicineNo > NUMERIC_MEDICINE_MAX) {
        return null;
    }

    const power = normalizeNumericMedicinePower(match[2] || match[4] || null);
    const alpha = String(match[3] || '').trim();
    return {
        medicineNo,
        power,
        alpha: alpha || null,
        storedValue: `${medicineNo}${power ? `[${power}]` : ''}${alpha}`,
    };
};

const isValidDateString = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));

const normalizeAppointmentStatus = (status) => {
    const normalized = String(status || '').trim().toLowerCase();
    const allowed = {
        pending: 'Pending',
        confirmed: 'Confirmed',
        completed: 'Completed',
        cancelled: 'Cancelled',
    };

    return allowed[normalized] || null;
};

const DOCTOR_APPOINTMENT_SELECT = `SELECT
    a.appointment_id,
    a.auid,
    a.fk_patient_id,
    a.parent_appointment_id,
    a.fk_branch_id,
    b.branch_name,
    a.fk_treatment_id,
    t.treatment_name,
    t.treatment_code,
    a.assigned_visit_type_code,
    a.fk_slot_id,
    s.slot_name,
    COALESCE(sto.override_start_time, s.start_time) AS start_time,
    COALESCE(sto.override_end_time, s.end_time) AS end_time,
    s.default_consult_minutes,
    a.current_token_number AS token_number,
    ${consultationPositionSql} AS queue_position,
    a.appointment_date,
    a.original_token_number,
    a.current_token_number,
    a.is_shifted,
    a.shift_reason,
    a.not_available_at,
    a.booked_by_type,
    a.booked_by_user_id,
    a.rescheduled_from_appointment_id,
    a.reschedule_reason,
    a.queue_status,
    a.planned_start_at,
    a.planned_end_at,
    a.live_estimated_start_at,
    a.live_estimated_end_at,
    a.live_wait_minutes_snapshot,
    a.live_eta_updated_at,
    a.actual_called_at,
    a.actual_started_at,
    a.actual_completed_at,
    a.last_queue_event_at,
    a.checked_in_at,
    a.arrival_sequence,
    a.symptoms,
    a.status,
    a.reception_status,
    a.reception_approved_at,
    a.reception_approved_by,
    a.consultation_payment_status,
    a.consultation_bill_id,
    cb.id AS consultation_active_bill_id,
    cb.gross_amount AS consultation_gross_amount,
    cb.discount_amount AS consultation_discount_amount,
    cb.total_amount AS consultation_total_amount,
    cb.paid_amount AS consultation_paid_amount,
    cb.pending_amount AS consultation_pending_amount,
    cb.payment_status AS consultation_bill_payment_status,
    cb.payment_settlement_type AS consultation_bill_settlement_type,
    (SELECT CASE WHEN COUNT(DISTINCT UPPER(fee_payment.payment_mode)) > 1 THEN 'MIXED'
                 ELSE MAX(UPPER(fee_payment.payment_mode)) END
       FROM tbl_bill_payments fee_payment
       WHERE fee_payment.bill_id = cb.id AND fee_payment.status = 'SUCCESS') AS consultation_payment_mode,
    CASE
        WHEN cb.paid_amount > 0 OR a.reception_status = 'APPROVED_BY_RECEPTION'
        THEN cb.paid_amount
        ELSE NULL
    END AS consultation_collected_amount,
    a.payment_collected_at,
    a.payment_collected_by,
    a.reception_rejected_at,
    a.reception_rejected_by,
    a.reception_rejection_reason,
    a.cancelled_at,
    a.cancelled_by_user_id,
    a.cancelled_by_role,
    a.cancel_reason,
    a.is_active,
    a.created_at,
    a.updated_at,
    c.id AS consultation_id,
    c.workflow_status AS consultation_workflow_status,
    CASE WHEN c.id IS NULL THEN 0 ELSE 1 END AS has_consultation,
    CASE
        WHEN c.id IS NULL
         AND a.is_active = 1
         AND a.status <> 'Cancelled'
         AND a.reception_status = 'APPROVED_BY_RECEPTION'
         AND a.consultation_payment_status = 'PAID' THEN 1
        ELSE 0
    END AS can_consult,
    COALESCE(NULLIF(c.oxygen_saturation, ''), v.oxygen_saturation) AS oxygen_saturation,
    COALESCE(NULLIF(c.blood_pressure, ''), v.blood_pressure) AS blood_pressure,
    COALESCE(NULLIF(c.patient_height, ''), v.patient_height) AS patient_height,
    COALESCE(NULLIF(c.patient_weight, ''), v.patient_weight) AS patient_weight,
    COALESCE(NULLIF(c.occupation, ''), v.occupation) AS occupation,
    COALESCE(NULLIF(c.history_present_illness, ''), v.history_present_illness) AS history_present_illness,
    COALESCE(NULLIF(c.history_past_illness, ''), v.history_past_illness) AS history_past_illness,
    COALESCE(NULLIF(c.family_history, ''), v.family_history) AS family_history,
    COALESCE(NULLIF(c.allergies_history, ''), v.allergies_history) AS allergies_history,
    COALESCE(NULLIF(c.gynecological_history, ''), v.gynecological_history) AS gynecological_history,
    COALESCE(NULLIF(c.personal_social_history, ''), v.personal_social_history) AS personal_social_history,
    c.lifestyle_history,
    c.dispense_cancellation,
    COALESCE(NULLIF(c.general_examination, ''), v.general_examination) AS general_examination,
    COALESCE(NULLIF(c.systematic_examination, ''), v.systematic_examination) AS systematic_examination,
    COALESCE(NULLIF(c.differential_diagnosis, ''), v.differential_diagnosis) AS differential_diagnosis,
    COALESCE(NULLIF(c.follow_up, ''), v.follow_up) AS follow_up,
    COALESCE(NULLIF(c.disease, ''), v.disease) AS disease,
    COALESCE(NULLIF(c.mental_mind_status, ''), v.mental_mind_status) AS mental_mind_status,
    ${getAppointmentPatientColumns()}
 FROM tbl_appointments a
 JOIN master_clinic_branches b ON b.id = a.fk_branch_id
 JOIN master_treatments t ON t.id = a.fk_treatment_id
 JOIN master_slots s ON s.id = a.fk_slot_id
 LEFT JOIN tbl_bills cb
   ON cb.id = a.consultation_bill_id
  AND cb.appointment_id = a.appointment_id
  AND cb.bill_type = 'CONSULTATION'
  AND cb.status = 'ACTIVE'
 LEFT JOIN tbl_doctor_slot_time_overrides sto
   ON sto.fk_branch_id = a.fk_branch_id
  AND sto.fk_slot_id = a.fk_slot_id
  AND sto.appointment_date = a.appointment_date
  AND sto.status = 'ACTIVE'
 LEFT JOIN tbl_consultations c ON c.appointment_id = a.appointment_id
 LEFT JOIN tbl_appointment_vitals v ON v.appointment_id = a.appointment_id
 ${getAppointmentPatientJoin()}`;

const ALLOWED_DURATION_DAYS = new Set([7, 15, 30, 45, 60, 90, 180]);

const parseBooleanFlag = (body, ...keys) => {
    for (const key of keys) {
        const value = body?.[key];
        if (value === true || value === 1 || String(value || '').trim().toLowerCase() === 'true') {
            return true;
        }
        if (value === false || value === 0 || String(value || '').trim().toLowerCase() === 'false') {
            return false;
        }
    }

    return false;
};
const ALLOWED_MEDICINE_TYPES = new Set(['NUMERIC', 'TEXT']);
const ALLOWED_CONSULTATION_MODES = new Set(['PHYSICAL_PRESENT', 'ON_CALL']);
const normalizeMasterValue = (value) => String(value || '').trim().toLowerCase();

const parseTextMedicineVariantPair = (medicineValue) => {
    const normalizedMedicineValue = String(medicineValue || '').trim();
    const separator = ' - ';
    const separatorIndex = normalizedMedicineValue.indexOf(separator);

    if (separatorIndex <= 0 || separatorIndex === normalizedMedicineValue.length - separator.length) {
        return null;
    }

    const medicineName = normalizedMedicineValue.slice(0, separatorIndex).trim();
    const variantName = normalizedMedicineValue.slice(separatorIndex + separator.length).trim();

    if (!medicineName || !variantName) {
        return null;
    }

    return {
        medicine_value: medicineName,
        variant_value: variantName,
        selection_value: normalizedMedicineValue,
        normalized_medicine_value: normalizeMasterValue(medicineName),
        normalized_variant_value: normalizeMasterValue(variantName),
        normalized_selection_value: normalizeMasterValue(normalizedMedicineValue),
    };
};

const buildTextMedicineSuggestionKey = (medicineValue) => {
    const pair = parseTextMedicineVariantPair(medicineValue);
    if (pair) {
        return pair;
    }

    const selectionValue = String(medicineValue || '').trim();
    if (!selectionValue) {
        return null;
    }

    return {
        medicine_value: selectionValue,
        variant_value: '',
        selection_value: selectionValue,
        normalized_medicine_value: normalizeMasterValue(selectionValue),
        normalized_variant_value: '',
        normalized_selection_value: normalizeMasterValue(selectionValue),
    };
};

const queryOptionalMasterTable = async (sql, params = []) => {
    try {
        return await query(sql, params);
    } catch (error) {
        if (error?.code === 'ER_NO_SUCH_TABLE' || error?.code === 'ER_BAD_FIELD_ERROR') {
            return [];
        }

        throw error;
    }
};

const parseTextMedicineDisplayParts = (medicineValue) => {
    let remaining = String(medicineValue || '').trim();
    let quantity = 1;

    const suffixMatch = remaining.match(/^(.*?)\s*[*xX]\s*(\d+)$/);
    const prefixMatch = remaining.match(/^(\d+)\s*[*xX]\s*(.*)$/);
    if (suffixMatch) {
        remaining = suffixMatch[1].trim();
        quantity = Number(suffixMatch[2]) || 1;
    } else if (prefixMatch) {
        remaining = prefixMatch[2].trim();
        quantity = Number(prefixMatch[1]) || 1;
    }

    const pair = parseTextMedicineVariantPair(remaining);
    if (pair) {
        return {
            medicine_value: pair.medicine_value,
            variant_value: pair.variant_value,
            quantity,
        };
    }

    return {
        medicine_value: remaining,
        variant_value: '',
        quantity,
    };
};

const buildConsistentHistoricalManualProducts = (rows = []) => {
    const grouped = new Map();

    rows.forEach((row) => {
        const parts = parseTextMedicineDisplayParts(row?.medicine_value);
        const medicineValue = String(parts.medicine_value || '').trim().toUpperCase();
        const variantValue = String(parts.variant_value || '').trim();
        const quantity = Number(parts.quantity) > 0 ? Number(parts.quantity) : 1;
        const amount = Number(row?.amount);
        const normalizedMedicine = normalizeMasterValue(medicineValue);
        const normalizedVariant = normalizeMasterValue(variantValue);

        if (!normalizedMedicine || !Number.isFinite(amount) || amount <= 0) {
            return;
        }

        const unitPrice = Number((amount / quantity).toFixed(2));
        const key = `${normalizedMedicine}|${normalizedVariant || 'n/a'}`;
        if (!grouped.has(key)) {
            grouped.set(key, {
                medicine_value: medicineValue,
                variant_value: variantValue,
                normalized_medicine_value: normalizedMedicine,
                normalized_variant_value: normalizedVariant,
                prices: new Set(),
            });
        }
        grouped.get(key).prices.add(unitPrice);
    });

    return Array.from(grouped.values()).map((entry) => ({
        medicine_value: entry.medicine_value,
        variant_value: entry.variant_value,
        normalized_medicine_value: entry.normalized_medicine_value,
        normalized_variant_value: entry.normalized_variant_value,
        historical_unit_price: entry.prices.size === 1
            ? Array.from(entry.prices)[0]
            : null,
        historical_price_conflict: entry.prices.size > 1,
    }));
};

const buildTextMedicineSuggestionKeyFromMedication = (medication) => {
    const displayParts = parseTextMedicineDisplayParts(medication?.medicine_value);
    const medicineValue = String(
        medication?.master_medicine_value || displayParts.medicine_value || ''
    ).trim();
    const variantValue = String(
        medication?.variant_value || displayParts.variant_value || ''
    ).trim();

    if (!medicineValue) {
        return null;
    }

    const selectionValue = variantValue
        ? `${medicineValue} - ${variantValue}`
        : medicineValue;

    return {
        medicine_value: medicineValue,
        variant_value: variantValue,
        selection_value: selectionValue,
        normalized_medicine_value: normalizeMasterValue(medicineValue),
        normalized_variant_value: normalizeMasterValue(variantValue),
        normalized_selection_value: normalizeMasterValue(selectionValue),
    };
};

const upsertMasterTextMedicine = async (connection, medicineValue, isDoctorManual = false) => {
    const trimmedValue = String(medicineValue || '').trim().toUpperCase();
    const normalizedValue = normalizeMasterValue(trimmedValue);
    if (!trimmedValue || !normalizedValue) {
        return null;
    }

    const [existingRows] = await connection.execute(
        `SELECT id, is_doctor_manual
         FROM master_text_medicines
         WHERE normalized_value = ?
         LIMIT 1`,
        [normalizedValue]
    );

    if (existingRows.length > 0) {
        if (!isDoctorManual && Number(existingRows[0].is_doctor_manual) === 1) {
            await connection.execute(
                `UPDATE master_text_medicines
                 SET medicine_value = ?, is_doctor_manual = 0, is_active = 1
                 WHERE id = ?`,
                [trimmedValue, existingRows[0].id]
            );
        } else {
            await connection.execute(
                `UPDATE master_text_medicines SET medicine_value = ?, is_active = 1 WHERE id = ?`,
                [trimmedValue, existingRows[0].id]
            );
        }

        return existingRows[0].id;
    }

    const [insertResult] = await connection.execute(
        `INSERT INTO master_text_medicines
         (medicine_value, normalized_value, is_doctor_manual, is_active)
         VALUES (?, ?, ?, 1)`,
        [trimmedValue, normalizedValue, isDoctorManual ? 1 : 0]
    );

    return insertResult.insertId;
};

const upsertDoctorManualVariant = async (connection, medicineTextId, medicineValue, variantLabel, unitPrice) => {
    const packing = String(variantLabel || '').trim() || 'N/A';
    if (!medicineTextId) {
        return;
    }

    const productName = String(medicineValue || packing).trim().toUpperCase();
    const normalizedProductName = normalizeMasterValue(productName);
    const productIdentity = {
        normalized_product_name: normalizedProductName,
        product_name: productName,
        packing,
        size_or_weight: null,
    };
    const dedupeKey = buildMedicalProductIdentityKey(productIdentity);
    const parsedUnitPrice = Number(unitPrice);
    const mrpRate = Number.isFinite(parsedUnitPrice) && parsedUnitPrice > 0
        ? Number(parsedUnitPrice.toFixed(2))
        : null;

    const existingResult = await connection.execute(
        `SELECT id, medicine_text_id, source_type, product_name, normalized_product_name, packing, size_or_weight, is_active
         FROM master_medical_products
         WHERE medicine_text_id = ? OR normalized_product_name = ?`,
        [medicineTextId, normalizedProductName]
    );
    const existingRows = Array.isArray(existingResult?.[0]) ? existingResult[0] : existingResult;
    const products = Array.isArray(existingRows) ? existingRows : [];

    // A stale consultation or repeat must not undo a Product Master deletion.
    // Restoring an entirely inactive medicine is an explicit master edit.
    if (products.length && products.every((row) => Number(row.is_active) !== 1)) {
        return;
    }

    const existingProduct = products
        .find((row) => hasSameMedicalProductIdentity(row, productIdentity));
    if (existingProduct) {
        if (existingProduct.source_type === 'DOCTOR_MANUAL' && Number(existingProduct.is_active) === 1) {
            await connection.execute(
                `UPDATE master_medical_products
                 SET medicine_text_id = ?,
                     product_name = ?,
                     packing = ?,
                     mrp_rate = COALESCE(?, mrp_rate)
                 WHERE id = ? AND is_active = 1`,
                [medicineTextId, productName, packing, mrpRate, existingProduct.id]
            );
        }
        return;
    }

    await connection.execute(
        `INSERT INTO master_medical_products
         (medicine_text_id, source_type, product_name, packing, mrp_rate,
          normalized_product_name, dedupe_key, is_active)
         VALUES (?, 'DOCTOR_MANUAL', ?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
             id = LAST_INSERT_ID(id)`,
        [medicineTextId, productName, packing, mrpRate, normalizedProductName, dedupeKey]
    );
};

const UNIVERSAL_REMARK_SELECTION_VALUE = '__UNIVERSAL_REMARK__';

const saveUniversalRemarkSuggestion = async (connection, remarkValue) => {
    const trimmedRemark = String(remarkValue || '').trim();
    if (!trimmedRemark) {
        return;
    }

    const normalizedRemark = normalizeMasterValue(trimmedRemark);
    if (!normalizedRemark) {
        return;
    }

    await connection.execute(
        `INSERT INTO master_text_medicine_remarks
         (remark_value, normalized_value, selection_value, normalized_selection_value,
          medicine_value, variant_value, normalized_medicine_value, normalized_variant_value)
         VALUES (?, ?, ?, ?, '', '', '', '')
         ON DUPLICATE KEY UPDATE
             remark_value = VALUES(remark_value),
             is_active = 1`,
        [
            trimmedRemark,
            normalizedRemark,
            UNIVERSAL_REMARK_SELECTION_VALUE,
            normalizeMasterValue(UNIVERSAL_REMARK_SELECTION_VALUE),
        ]
    );
};

const saveTextMedicineRemarkSuggestion = async (connection, medication) => {
    if (medication?.medicine_type !== 'TEXT' || !medication?.remark) {
        return;
    }

    const suggestionKey = buildTextMedicineSuggestionKeyFromMedication(medication);
    if (!suggestionKey) {
        return;
    }

    await connection.execute(
        `INSERT INTO master_text_medicine_remarks
         (remark_value, normalized_value, selection_value, normalized_selection_value,
          medicine_value, variant_value, normalized_medicine_value, normalized_variant_value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
             remark_value = VALUES(remark_value),
             selection_value = VALUES(selection_value),
             medicine_value = VALUES(medicine_value),
             variant_value = VALUES(variant_value),
             normalized_medicine_value = VALUES(normalized_medicine_value),
             normalized_variant_value = VALUES(normalized_variant_value),
             is_active = 1`,
        [
            medication.remark,
            normalizeMasterValue(medication.remark),
            suggestionKey.selection_value,
            suggestionKey.normalized_selection_value,
            suggestionKey.medicine_value,
            suggestionKey.variant_value,
            suggestionKey.normalized_medicine_value,
            suggestionKey.normalized_variant_value,
        ]
    );
};

const groupRowsByTextMedicine = (textMedicines, rows) => {
    const groupedRows = new Map(textMedicines.map((medicine) => [medicine.id, []]));
    const normalizedIdMap = new Map(textMedicines.map((medicine) => [medicine.normalized_value, medicine.id]));

    rows.forEach(({ normalized_product_name: normalizedProductName, ...row }) => {
        const medicineId = row.medicine_text_id || normalizedIdMap.get(normalizedProductName);

        if (!medicineId || !groupedRows.has(medicineId)) {
            return;
        }

        groupedRows.get(medicineId).push({ ...row, product_name: String(row.product_name || '').toUpperCase() });
    });

    return groupedRows;
};

const splitMedicalProductRows = (textMedicines, rows) => {
    const medicalProducts = groupRowsByTextMedicine(textMedicines, rows);
    const products = new Map(textMedicines.map((medicine) => [medicine.id, []]));
    const radientPharmaProducts = new Map(textMedicines.map((medicine) => [medicine.id, []]));
    const handwrittenProductPrices = new Map(textMedicines.map((medicine) => [medicine.id, []]));

    medicalProducts.forEach((medicineProducts, medicineId) => {
        medicineProducts.forEach((product) => {
            const sourceType = String(product.source_type || '').toUpperCase();

            if (sourceType === 'REGULAR_PRODUCT') {
                products.get(medicineId).push(product);
                return;
            }

            if (sourceType === 'RADIENT_PHARMA') {
                radientPharmaProducts.get(medicineId).push({
                    ...product,
                    net_weight_or_size: product.size_or_weight,
                });
                return;
            }

            if (sourceType === 'MEDICAL_PRODUCT_PRICE') {
                handwrittenProductPrices.get(medicineId).push(product);
            }
        });
    });

    return {
        medicalProducts,
        products,
        radientPharmaProducts,
        handwrittenProductPrices,
    };
};

const buildTextMedicineProductMasters = async (textMedicines) => {
    const medicalProductRows = await queryOptionalMasterTable(
        `SELECT id, medicine_text_id, source_type, source_old_id, product_name,
                product_type, category, packing, size_or_weight, mrp_rate,
                price_min, price_max, shipper_size_pcs, description,
                formula_composition, normalized_category, normalized_product_name,
                is_active, created_at, updated_at
         FROM master_medical_products
         WHERE is_active = 1
         ORDER BY source_type ASC, product_name ASC, packing ASC, size_or_weight ASC, category ASC`
    );

    return splitMedicalProductRows(textMedicines, medicalProductRows);
};

const parseMedicineType = (value) => {
    const normalized = String(value || '').trim().toUpperCase();
    return ALLOWED_MEDICINE_TYPES.has(normalized) ? normalized : null;
};

const getDoctorAppointmentById = async (appointmentId, branchId = null) => {
    const params = [appointmentId];
    const branchCondition = branchId ? ' AND a.fk_branch_id = ?' : '';

    if (branchId) {
        params.push(branchId);
    }

    const appointments = await query(
        `${DOCTOR_APPOINTMENT_SELECT}
         WHERE a.appointment_id = ?
         ${branchCondition}
         LIMIT 1`,
        params
    );

    const appointment = decorateTokenFields(appointments[0] || null);
    if (!appointment) {
        return null;
    }

    appointment.investigations = await listInvestigationsByAppointmentId(query, appointmentId);
    return appointment;
};

const STAFF_ACCESS_ROLE_MAP = {
    REC: {
        role_label: 'Receptionist',
        primary_module: 'RECEPTION',
        granted_module: 'MEDICAL',
        permission_label: 'Medical Module',
    },
    MED: {
        role_label: 'Medical',
        primary_module: 'MEDICAL',
        granted_module: 'RECEPTION',
        permission_label: 'Reception Module',
    },
};

const buildStaffAccessResponseRows = (rows = []) => {
    const rowMap = new Map(rows.map((row) => [normalizeRoleCode(row.role_code), row]));

    return ['REC', 'MED'].map((roleCode) => {
        const row = rowMap.get(roleCode) || {};
        const meta = STAFF_ACCESS_ROLE_MAP[roleCode];

        return {
            role_code: roleCode,
            role_label: meta.role_label,
            primary_module: meta.primary_module,
            granted_module: meta.granted_module,
            permission_label: meta.permission_label,
            total_users: Number(row.total_users) || 0,
            has_cross_module_access: getCrossModuleAccessFlag(row.has_cross_module_access),
        };
    });
};

const mapConsultationResponse = (consultationRow, medicationRows, testRows = []) => {
    const medicationMap = new Map();

    medicationRows.forEach((medication) => {
        if (!medicationMap.has(medication.consultation_medication_id)) {
            medicationMap.set(medication.consultation_medication_id, projectDispensingStatus({
                consultation_medication_id: medication.consultation_medication_id,
                medicine_type: medication.medicine_type,
                medicine_value: medication.medicine_value,
                remark: medication.remark,
                remark_hi: medication.remark_hi || null,
                is_manual_entry: Number(medication.is_manual_entry) === 1,
                added_by_role: medication.added_by_role || 'DOCTOR',
                doses: [],
            }, medication));
        }

        if (medication.medication_dosage_id) {
            medicationMap.get(medication.consultation_medication_id).doses.push({
                medication_dosage_id: medication.medication_dosage_id,
                dose_label: medication.dose_label,
                sort_order: medication.sort_order,
                times_per_day: medication.times_per_day,
                balls_per_dose: medication.balls_per_dose,
                instructions: medication.instructions,
            });
        }
    });

    return {
        consultation_id: consultationRow.consultation_id,
        appointment_id: consultationRow.appointment_id,
        doctor_id: consultationRow.doctor_id,
        doctor_uuid: consultationRow.doctor_uuid,
        doctor_name: consultationRow.doctor_name,
        medication_duration_days: consultationRow.medication_duration_days,
        follow_up_chain_closed: consultationRow.follow_up_chain_closed,
        follow_up_after_days: consultationRow.follow_up_after_days,
        repeated_from_consultation_id: consultationRow.repeated_from_consultation_id,
        is_repeat: Boolean(Number(consultationRow.is_repeat)),
        is_same: Boolean(Number(consultationRow.is_same)),
        repeat_months: Number(consultationRow.repeat_months || 0),
        same_months: Number(consultationRow.same_months || 0),
        consultation_mode: consultationRow.consultation_mode,
        oxygen_saturation: consultationRow.oxygen_saturation,
        blood_pressure: consultationRow.blood_pressure,
        patient_height: consultationRow.patient_height,
        patient_weight: consultationRow.patient_weight,
        occupation: consultationRow.occupation,
        history_present_illness: consultationRow.history_present_illness,
        history_past_illness: consultationRow.history_past_illness,
        family_history: consultationRow.family_history,
        allergies_history: consultationRow.allergies_history,
        gynecological_history: consultationRow.gynecological_history,
        personal_social_history: consultationRow.personal_social_history,
        lifestyle_history: readLifestyleHistory(consultationRow.lifestyle_history),
        dispense_cancellation: consultationRow.dispense_cancellation ? JSON.parse(consultationRow.dispense_cancellation) : null,
        general_examination: consultationRow.general_examination,
        systematic_examination: consultationRow.systematic_examination,
        differential_diagnosis: consultationRow.differential_diagnosis,
        follow_up: consultationRow.follow_up,
        disease: consultationRow.disease,
        diagnosis: consultationRow.diagnosis,
        mental_mind_status: consultationRow.mental_mind_status,
        formula_set_id: consultationRow.formula_set_id,
        formula_version_used: consultationRow.formula_version_used,
        quick_formula_input: consultationRow.quick_formula_input,
        universal_remark: consultationRow.universal_remark || null,
        universal_remark_hi: consultationRow.universal_remark_hi || null,
        workflow_status: consultationRow.workflow_status,
        doctor_finalized_at: consultationRow.doctor_finalized_at,
        reception_notified_at: consultationRow.reception_notified_at,
        reception_approved_at: consultationRow.reception_approved_at,
        reception_rejected_at: consultationRow.reception_rejected_at,
        reception_rejection_reason: consultationRow.reception_rejection_reason,
        sent_to_medical_at: consultationRow.sent_to_medical_at,
        medical_processed_at: consultationRow.medical_processed_at,
        symptoms: consultationRow.symptoms,
        treatment_advice: consultationRow.treatment_advice,
        created_at: consultationRow.created_at,
        updated_at: consultationRow.updated_at,
        medications: Array.from(medicationMap.values()),
        tests: testRows.map((test) => ({
            consultation_test_id: test.consultation_test_id,
            test_name: test.test_name,
            amount: test.amount,
            dispense_status: test.dispense_status || 'ACTIVE',
            void_reason: test.dispense_status === 'VOID' ? test.void_reason || null : null,
            voided_by: test.dispense_status === 'VOID' ? test.voided_by || null : null,
            voided_at: test.dispense_status === 'VOID' ? test.voided_at || null : null,
            version: Number(test.version || 1),
            finding_id: test.finding_id || null,
            finding_text: test.finding_text || null,
            finding_notes: test.finding_notes || null,
            interpreted_by: test.interpreted_by || null,
            interpreted_at: test.interpreted_at || null,
        })),
    };
};

const getConsultationAggregateByAppointmentId = async (appointmentId) => {
    const consultationRows = await query(
        `SELECT
            c.id AS consultation_id,
            c.appointment_id,
            c.doctor_id,
            d.uuid AS doctor_uuid,
            d.full_name AS doctor_name,
            c.symptoms,
            c.treatment_advice,
            c.medication_duration_days,
            c.follow_up_chain_closed,
            c.follow_up_after_days,
            c.repeated_from_consultation_id,
            c.is_repeat,
            c.is_same,
            c.repeat_months,
            c.same_months,
            c.consultation_mode,
            COALESCE(NULLIF(c.oxygen_saturation, ''), v.oxygen_saturation) AS oxygen_saturation,
            COALESCE(NULLIF(c.blood_pressure, ''), v.blood_pressure) AS blood_pressure,
            COALESCE(NULLIF(c.patient_height, ''), v.patient_height) AS patient_height,
            COALESCE(NULLIF(c.patient_weight, ''), v.patient_weight) AS patient_weight,
            COALESCE(NULLIF(c.occupation, ''), v.occupation) AS occupation,
            COALESCE(NULLIF(c.history_present_illness, ''), v.history_present_illness) AS history_present_illness,
            COALESCE(NULLIF(c.history_past_illness, ''), v.history_past_illness) AS history_past_illness,
            COALESCE(NULLIF(c.family_history, ''), v.family_history) AS family_history,
            COALESCE(NULLIF(c.allergies_history, ''), v.allergies_history) AS allergies_history,
            COALESCE(NULLIF(c.gynecological_history, ''), v.gynecological_history) AS gynecological_history,
            COALESCE(NULLIF(c.personal_social_history, ''), v.personal_social_history) AS personal_social_history,
    c.lifestyle_history,
    c.dispense_cancellation,
            COALESCE(NULLIF(c.general_examination, ''), v.general_examination) AS general_examination,
            COALESCE(NULLIF(c.systematic_examination, ''), v.systematic_examination) AS systematic_examination,
            COALESCE(NULLIF(c.differential_diagnosis, ''), v.differential_diagnosis) AS differential_diagnosis,
            COALESCE(NULLIF(c.follow_up, ''), v.follow_up) AS follow_up,
            COALESCE(NULLIF(c.disease, ''), v.disease) AS disease,
            c.diagnosis,
            COALESCE(NULLIF(c.mental_mind_status, ''), v.mental_mind_status) AS mental_mind_status,
            c.formula_set_id,
            c.formula_version_used,
            c.quick_formula_input,
            c.universal_remark,
            c.universal_remark_hi,
            c.workflow_status,
            c.doctor_finalized_at,
            c.reception_notified_at,
            c.reception_approved_at,
            c.reception_rejected_at,
            c.reception_rejection_reason,
            c.sent_to_medical_at,
            c.medical_processed_at,
            mb.id AS medication_bill_id,
            mb.delivery_mode,
            mb.delivery_details_json,
            mb.created_at AS dispensed_at,
            c.created_at,
            c.updated_at
         FROM tbl_consultations c
         JOIN master_users d ON d.id = c.doctor_id
         LEFT JOIN tbl_appointment_vitals v ON v.appointment_id = c.appointment_id
         LEFT JOIN (
            SELECT consultation_id, MAX(id) AS bill_id
            FROM tbl_bills
            WHERE bill_type = 'MEDICATION' AND status = 'ACTIVE' AND consultation_id IS NOT NULL
            GROUP BY consultation_id
         ) medication_bill_ref ON medication_bill_ref.consultation_id = c.id
         LEFT JOIN tbl_bills mb ON mb.id = medication_bill_ref.bill_id
         WHERE c.appointment_id = ?
         LIMIT 1`,
        [appointmentId]
    );

    if (consultationRows.length === 0) {
        return null;
    }

    const medicationRows = await query(
        `SELECT
            cm.id AS consultation_medication_id,
            cm.medicine_type,
            cm.medicine_value,
            cm.remark,
            cm.remark_hi,
            cm.is_manual_entry,
            cm.added_by_role,
            mppi.dispense_status,
            mppi.void_reason,
            mppi.voided_by,
            mppi.voided_at,
            mppi.version,
            md.id AS medication_dosage_id,
            md.dose_label,
            md.sort_order,
            md.times_per_day,
            md.balls_per_dose,
            md.instructions
         FROM tbl_consultation_medications cm
         LEFT JOIN tbl_medical_prescription_pricing mpp
           ON mpp.consultation_id = cm.consultation_id
         LEFT JOIN tbl_medical_prescription_pricing_items mppi
           ON mppi.pricing_id = mpp.id
          AND mppi.consultation_medication_id = cm.id
         LEFT JOIN tbl_medication_dosages md
           ON md.consultation_medication_id = cm.id
         WHERE cm.consultation_id = ?
         ORDER BY cm.id ASC, COALESCE(md.sort_order, 999) ASC, md.id ASC`,
        [consultationRows[0].consultation_id]
    );

    const testRows = await query(
        `SELECT
            t.id AS consultation_test_id,
            t.test_name,
            t.amount,
            COALESCE(t.dispense_status, 'ACTIVE') AS dispense_status,
            t.void_reason,
            t.voided_by,
            t.voided_at,
            COALESCE(t.version, 1) AS version,
            f.id AS finding_id,
            f.finding_text,
            f.notes AS finding_notes,
            f.interpreted_by,
            f.interpreted_at
         FROM tbl_consultation_tests t
         LEFT JOIN tbl_consultation_test_findings f ON f.consultation_test_id = t.id
         WHERE t.consultation_id = ?
         ORDER BY t.id ASC`,
        [consultationRows[0].consultation_id]
    );

    const response = mapConsultationResponse(consultationRows[0], medicationRows, testRows);
    response.investigations = await listInvestigationsByAppointmentId(query, appointmentId);
    let deliveryDetails = null;
    try {
        deliveryDetails = consultationRows[0].delivery_details_json
            ? (typeof consultationRows[0].delivery_details_json === 'string'
                ? JSON.parse(consultationRows[0].delivery_details_json)
                : consultationRows[0].delivery_details_json)
            : null;
    } catch {
        deliveryDetails = null;
    }
    return {
        ...response,
        dispensing: consultationRows[0].medication_bill_id ? {
            medication_bill_id: Number(consultationRows[0].medication_bill_id),
            delivery_mode: consultationRows[0].delivery_mode || null,
            delivery_details: deliveryDetails,
            dispensed_at: consultationRows[0].dispensed_at || null,
        } : null,
    };
};

const getMedicalPricingAggregateByConsultationId = async (consultationId) => {
    const pricingRows = await query(
        `SELECT
            id AS pricing_id,
            consultation_id,
            total_amount,
            remark,
            created_by,
            updated_by,
            created_at,
            updated_at
         FROM tbl_medical_prescription_pricing
         WHERE consultation_id = ?
         LIMIT 1`,
        [consultationId]
    );

    if (pricingRows.length === 0) {
        return null;
    }

    const itemRows = await query(
        `SELECT
            id AS pricing_item_id,
            consultation_medication_id,
            medicine_value,
            amount,
            dispense_status,
            void_reason,
            voided_by,
            voided_at,
            version,
            created_at,
            updated_at
         FROM tbl_medical_prescription_pricing_items
         WHERE pricing_id = ?
         ORDER BY id ASC`,
        [pricingRows[0].pricing_id]
    );

    return {
        ...pricingRows[0],
        medications: itemRows,
    };
};

const enrichAppointmentChainWithConsultationData = async (chainRows = []) => {
    const enriched = await Promise.all(
        chainRows.map(async (row) => {
            if (!row.consultation_id) {
                return {
                    ...row,
                    consultation: null,
                    pricing: null,
                    payment_summary: { cash_amount: 0, online_amount: 0, payment_mode: null },
                };
            }

            const consultation = await getConsultationAggregateByAppointmentId(row.appointment_id);
            const pricing = await getMedicalPricingAggregateByConsultationId(row.consultation_id);

            return {
                ...row,
                consultation,
                pricing,
            };
        })
    );

    const consultationIds = enriched.map((row) => Number(row.consultation_id)).filter(Boolean);
    const paymentSummaries = await getMedicationPaymentSummaries({ consultationIds });

    return enriched.map((row) => ({
        ...row,
        payment_summary: paymentSummaries.byConsultationId.get(Number(row.consultation_id))
            || { cash_amount: 0, online_amount: 0, payment_mode: null },
    }));
};

const getConsultationHistoryRows = async ({
    branchId = null,
    fromDate = null,
    toDate = null,
    patientSearch = null,
    status = null,
    sessionType = 'all',
    page = 1,
    pageSize = 8,
}) => {
    const conditions = ['a.is_active = 1'];
    const params = [];

    if (branchId) {
        conditions.push('a.fk_branch_id = ?');
        params.push(branchId);
    }

    if (fromDate) {
        conditions.push('a.appointment_date >= ?');
        params.push(fromDate);
    }

    if (toDate) {
        conditions.push('a.appointment_date <= ?');
        params.push(toDate);
    }

    if (status && status !== 'all') {
        conditions.push('a.status = ?');
        params.push(status);
    }

    if (sessionType !== 'all') {
        conditions.push(`(CASE
            WHEN LOWER(s.slot_name) LIKE '%morning%' THEN 'morning'
            WHEN LOWER(s.slot_name) LIKE '%evening%'
              OR LOWER(s.slot_name) LIKE '%afternoon%'
              OR LOWER(s.slot_name) LIKE '%night%' THEN 'evening'
            WHEN HOUR(s.start_time) < 12 THEN 'morning'
            ELSE 'evening'
        END) = ?`);
        params.push(sessionType);
    }

    if (patientSearch) {
        conditions.push('(COALESCE(fm.full_name, p.full_name) LIKE ? OR p.full_name LIKE ? OR p.mobile_no LIKE ? OR p.uuid LIKE ?)');
        params.push(`%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const fromSql = `FROM tbl_appointments a
         LEFT JOIN tbl_consultations c ON c.appointment_id = a.appointment_id
         LEFT JOIN master_users d ON d.id = c.doctor_id
         JOIN master_clinic_branches b ON b.id = a.fk_branch_id
         JOIN master_treatments t ON t.id = a.fk_treatment_id
         JOIN master_slots s ON s.id = a.fk_slot_id
         LEFT JOIN tbl_doctor_slot_time_overrides sto
           ON sto.fk_branch_id = a.fk_branch_id
          AND sto.fk_slot_id = a.fk_slot_id
          AND sto.appointment_date = a.appointment_date
          AND sto.status = 'ACTIVE'
         ${getAppointmentPatientJoin()}
         ${whereClause}`;

    const includePayments = !status || status === 'all' || status === 'Completed';
    const payConditions = ["bp.status = 'SUCCESS'", "(bp.allocation_kind = 'PREVIOUS' OR DATE(bp.collected_at) > COALESCE(pa.appointment_date, DATE(pb.created_at)))"];
    const payParams = [];
    if (branchId) { payConditions.push('pb.fk_branch_id = ?'); payParams.push(branchId); }
    if (fromDate) { payConditions.push('DATE(bp.collected_at) >= ?'); payParams.push(fromDate); }
    if (toDate) { payConditions.push('DATE(bp.collected_at) <= ?'); payParams.push(toDate); }
    if (sessionType !== 'all') {
        payConditions.push("(CASE WHEN HOUR(bp.collected_at) < 12 THEN 'morning' ELSE 'evening' END) = ?");
        payParams.push(sessionType);
    }
    if (patientSearch) {
        payConditions.push('(COALESCE(pfm.full_name, pp.full_name) LIKE ? OR pp.full_name LIKE ? OR pp.mobile_no LIKE ? OR pp.uuid LIKE ?)');
        payParams.push(...Array(4).fill(`%${patientSearch}%`));
    }
    const payFrom = `FROM tbl_bill_payments bp
        JOIN tbl_bills pb ON pb.id = bp.bill_id
        LEFT JOIN tbl_appointments pa ON pa.appointment_id = pb.appointment_id
        LEFT JOIN master_users pp ON pp.id = pb.patient_id
        LEFT JOIN tbl_patient_family_members pfm ON pfm.id = pa.fk_patient_family_member_id
        JOIN master_clinic_branches pbr ON pbr.id = pb.fk_branch_id
        WHERE ${payConditions.join(' AND ')}`;
    const repeatConditions = ["rb.bill_type = 'MEDICATION'", 'rb.appointment_id IS NULL',
        "rb.status = 'ACTIVE'"];
    const repeatParams = [];
    if (branchId) { repeatConditions.push('rb.fk_branch_id = ?'); repeatParams.push(branchId); }
    if (fromDate) { repeatConditions.push('DATE(rb.created_at) >= ?'); repeatParams.push(fromDate); }
    if (toDate) { repeatConditions.push('DATE(rb.created_at) <= ?'); repeatParams.push(toDate); }
    if (sessionType !== 'all') {
        repeatConditions.push("(CASE WHEN HOUR(rb.created_at) < 12 THEN 'morning' ELSE 'evening' END) = ?");
        repeatParams.push(sessionType);
    }
    if (patientSearch) {
        repeatConditions.push('(rp.full_name LIKE ? OR rp.mobile_no LIKE ? OR rp.uuid LIKE ?)');
        repeatParams.push(...Array(3).fill(`%${patientSearch}%`));
    }
    const repeatFrom = `FROM tbl_bills rb
        JOIN master_users rp ON rp.id = rb.patient_id
        JOIN master_clinic_branches rbr ON rbr.id = rb.fk_branch_id
        WHERE ${repeatConditions.join(' AND ')}`;
    const timelineSql = `SELECT 'APPOINTMENT' AS event_type, a.appointment_id AS event_id,
        ${includePayments ? 'a.actual_completed_at' : 'a.appointment_date'} AS event_at,
        a.appointment_date AS event_date ${fromSql}
        ${includePayments ? `UNION ALL SELECT 'PAYMENT', bp.id, bp.collected_at, DATE(bp.collected_at) ${payFrom}
        UNION ALL SELECT 'REPEAT_MEDICINE', rb.id, rb.created_at, DATE(rb.created_at) ${repeatFrom}` : ''}`;
    const timelineParams = includePayments ? [...params, ...payParams, ...repeatParams] : params;
    const countRows = await query(`SELECT COUNT(*) AS total FROM (${timelineSql}) timeline`, timelineParams);
    const pagination = resolvePagination({ page, pageSize, total: Number(countRows[0]?.total || 0) });
    const timeline = await query(`SELECT * FROM (${timelineSql}) timeline
        ORDER BY event_at DESC, event_date DESC, event_type ASC, event_id DESC
        LIMIT ${pagination.pageSize} OFFSET ${pagination.offset}`, timelineParams);
    const appointmentIds = timeline.filter((event) => event.event_type === 'APPOINTMENT').map((event) => Number(event.event_id));
    const paymentIds = timeline.filter((event) => event.event_type === 'PAYMENT').map((event) => Number(event.event_id));
    const paymentRows = paymentIds.length ? await query(`SELECT
        bp.id AS payment_id, bp.collected_at, bp.amount, bp.payment_mode, bp.pending_after,
        pb.id AS bill_id, pb.bill_number, pb.appointment_id AS original_appointment_id,
        COALESCE(pa.appointment_date, DATE(pb.created_at)) AS original_bill_date,
        COALESCE(pfm.full_name, pp.full_name) AS patient_full_name,
        pp.mobile_no AS patient_mobile_no, pbr.branch_name
        ${payFrom} AND bp.id IN (${paymentIds.map(() => '?').join(',')})`, [...payParams, ...paymentIds]) : [];
    const repeatIds = timeline.filter((event) => event.event_type === 'REPEAT_MEDICINE').map((event) => Number(event.event_id));
    const repeatRows = repeatIds.length ? await query(`SELECT rb.id AS bill_id, rb.bill_number,
        rb.created_at, rb.total_amount, rb.paid_amount, rb.pending_amount, rb.payment_status,
        (rb.consultation_id IS NULL OR COALESCE(rb.remark, '') LIKE '%Medical Only%') AS is_direct_medicine,
        rb.consultation_id AS original_consultation_id, rp.full_name AS patient_full_name,
        rp.mobile_no AS patient_mobile_no, rbr.branch_name
        ${repeatFrom} AND rb.id IN (${repeatIds.map(() => '?').join(',')})`, [...repeatParams, ...repeatIds]) : [];
    const orderByClause = 'ORDER BY a.actual_completed_at DESC, a.appointment_id DESC';

    const rows = appointmentIds.length ? await query(
        `SELECT
            c.id AS consultation_id,
            a.appointment_id,
            c.doctor_id,
            d.uuid AS doctor_uuid,
            d.full_name AS doctor_name,
            c.symptoms AS consultation_symptoms,
            c.treatment_advice,
            c.medication_duration_days,
            c.follow_up_chain_closed,
            c.created_at AS consultation_created_at,
            c.updated_at AS consultation_updated_at,
            a.auid,
            a.fk_patient_id,
            a.parent_appointment_id,
            a.fk_branch_id,
            b.branch_name,
            a.fk_treatment_id,
            t.treatment_name,
            a.fk_slot_id,
            s.slot_name,
            COALESCE(sto.override_start_time, s.start_time) AS start_time,
            COALESCE(sto.override_end_time, s.end_time) AS end_time,
            a.current_token_number AS token_number,
            a.original_token_number,
            a.current_token_number,
            a.is_shifted,
            a.shift_reason,
            a.not_available_at,
            a.booked_by_type,
            a.booked_by_user_id,
            a.rescheduled_from_appointment_id,
            a.reschedule_reason,
            a.appointment_date,
            a.symptoms AS appointment_symptoms,
            a.status AS appointment_status,
            a.actual_completed_at,
            ${consultationPositionSql} AS history_queue_position,
            a.cancelled_at,
            a.cancelled_by_user_id,
            a.cancelled_by_role,
            a.cancel_reason,
            a.is_active,
            a.created_at AS appointment_created_at,
            a.updated_at AS appointment_updated_at,
            ${getAppointmentPatientColumns()}
         ${fromSql} AND a.appointment_id IN (${appointmentIds.map(() => '?').join(',')})
         ${orderByClause}
         LIMIT ${pagination.pageSize} OFFSET 0`,
        [...params, ...appointmentIds]
    ) : [];

    return { rows, pagination, timeline, paymentRows, repeatRows };
};

const validateConsultationPayload = (body) => {
    const toNonNegativeAmount = (value) => {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) {
            return null;
        }

        return Number(parsed.toFixed(2));
    };

    const toNullableText = (value) => {
        if (value === undefined || value === null) {
            return null;
        }

        const parsed = String(value).trim();
        return parsed ? parsed : null;
    };

    const toNullableVarchar = (value, maxLength, fieldLabel) => {
        const parsed = toNullableText(value);
        if (!parsed) {
            return null;
        }

        if (parsed.length > maxLength) {
            throw new AppError(`${fieldLabel} must be at most ${maxLength} characters`, 400);
        }

        return parsed;
    };

    const appointmentId = toPositiveInt(body?.appointment_id);
    const medicationDurationDays = toPositiveInt(body?.medication_duration_days);
    const followUpAfterDays = toPositiveInt(body?.follow_up_after_days ?? body?.followUpAfterDays ?? 15);
    const repeatedFromConsultationId = toPositiveInt(
        body?.repeated_from_consultation_id ?? body?.repeatedFromConsultationId
    );
    const hasRepeatedFromConsultationId = body?.repeated_from_consultation_id !== undefined
        || body?.repeatedFromConsultationId !== undefined;
    const consultationMode = String(body?.consultation_mode || 'PHYSICAL_PRESENT').trim().toUpperCase();
    const hasNoAdvice = body?.has_no_advice === true
        || body?.hasNoAdvice === true
        || body?.allow_no_prescription === true
        || body?.allowNoPrescription === true
        || body?.has_no_advice === 1
        || body?.hasNoAdvice === 1
        || body?.allow_no_prescription === 1
        || body?.allowNoPrescription === 1
        || String(
            body?.has_no_advice
            || body?.hasNoAdvice
            || body?.allow_no_prescription
            || body?.allowNoPrescription
            || ''
        ).trim().toLowerCase() === 'true';
    const isRepeatFlag = parseBooleanFlag(body, 'is_repeat', 'isRepeat');
    const isSameFlag = parseBooleanFlag(body, 'is_same', 'isSame');
    const oxygenSaturation = body?.oxygen_saturation ? String(body.oxygen_saturation).trim() : null;
    const bloodPressure = body?.blood_pressure ? String(body.blood_pressure).trim() : null;
    const patientHeight = body?.patient_height ? String(body.patient_height).trim() : null;
    const patientWeight = body?.patient_weight ? String(body.patient_weight).trim() : null;
    const symptoms = String(body?.symptoms || '').trim();
    let treatmentAdvice = toNullableText(body?.treatment_advice);
    const followUpChainClosed = body?.follow_up_chain_closed === true
        || body?.followUpChainClosed === true
        || body?.follow_up_chain_closed === 1
        || body?.followUpChainClosed === 1
        || String(body?.follow_up_chain_closed || body?.followUpChainClosed || '').trim().toLowerCase() === 'true';
    let diagnosis = toNullableText(body?.diagnosis);
    if (!diagnosis && treatmentAdvice && treatmentAdvice.startsWith('Diagnosis: ')) {
        const parts = treatmentAdvice.split('\n\n');
        diagnosis = toNullableText(parts[0].replace('Diagnosis: ', ''));
        treatmentAdvice = parts.slice(1).join('\n\n').trim() || treatmentAdvice;
    }
    const occupation = toNullableText(body?.occupation);
    const historyPresentIllness = toNullableText(body?.history_present_illness ?? body?.historyPresentIllness);
    const historyPastIllness = toNullableText(body?.history_past_illness ?? body?.historyPastIllness);
    const familyHistory = toNullableText(body?.family_history ?? body?.familyHistory);
    const allergiesHistory = toNullableText(body?.allergies_history ?? body?.allergiesHistory);
    const gynecologicalHistory = toNullableText(body?.gynecological_history ?? body?.gynecologicalHistory);
    const lifestyleHistory = normalizeLifestyleHistory(body?.lifestyle_history);
    const personalSocialHistory = toNullableText(body?.personal_social_history ?? body?.personalSocialHistory);
    const generalExamination = toNullableText(body?.general_examination ?? body?.generalExamination);
    const systematicExamination = toNullableText(body?.systematic_examination ?? body?.systematicExamination);
    const differentialDiagnosis = toNullableText(body?.differential_diagnosis ?? body?.differentialDiagnosis);
    const followUp = toNullableText(body?.follow_up ?? body?.followUp);
    const disease = toNullableVarchar(body?.disease, 255, 'Disease');
    const mentalMindStatus = toNullableText(body?.mental_mind_status ?? body?.mentalMindStatus);
    const formulaSetId = toPositiveInt(body?.formula_set_id ?? body?.formulaSetId);
    const formulaVersionUsed = toPositiveInt(body?.formula_version_used ?? body?.formulaVersionUsed);
    const quickFormulaInput = toNullableText(body?.quick_formula_input ?? body?.quickFormulaInput);
    const universalRemark = toNullableVarchar(body?.universal_remark ?? body?.universalRemark, 255, 'Universal remark');
    const universalRemarkHi = toNullableVarchar(body?.universal_remark_hi ?? body?.universalRemarkHi, 255, 'Universal remark Hindi');
    const medicationsInput = Array.isArray(body?.medications) ? body.medications : null;
    const testsInput = Array.isArray(body?.tests) ? body.tests : [];
    const investigationsInput = Array.isArray(body?.investigations) ? body.investigations : [];

    if (!appointmentId) {
        throw new AppError('Please select a valid appointment', 400);
    }

    if (!ALLOWED_DURATION_DAYS.has(medicationDurationDays)) {
        throw new AppError('Please select medication duration (7, 15, 30, 45, 60, 90 or 180 days)', 400);
    }

    const durationMonths = medicationDurationDays === 60
        ? 2
        : medicationDurationDays === 90
            ? 3
            : medicationDurationDays === 180
                ? 6
                : 0;
    const parsedRepeatMonths = Number(body?.repeat_months ?? body?.repeatMonths ?? 0);
    const parsedSameMonths = Number(body?.same_months ?? body?.sameMonths ?? 0);
    const repeatMonths = Number.isInteger(parsedRepeatMonths) && parsedRepeatMonths >= 0
        ? parsedRepeatMonths
        : 0;
    const sameMonths = Number.isInteger(parsedSameMonths) && parsedSameMonths >= 0
        ? parsedSameMonths
        : 0;

    let isRepeat = isRepeatFlag;
    let isSame = isSameFlag;

    if (durationMonths > 0) {
        if (repeatMonths + sameMonths > durationMonths) {
            throw new AppError(`Repeat and Same months cannot exceed ${durationMonths} months`, 400);
        }
        isRepeat = repeatMonths > 0;
        isSame = sameMonths > 0;
    } else if (isRepeat && isSame) {
        throw new AppError('Repeat and Same cannot both be selected', 400);
    }

    if (!followUpAfterDays || followUpAfterDays > 365) {
        throw new AppError('follow_up_after_days must be between 1 and 365', 400);
    }

    if (hasRepeatedFromConsultationId
        && body?.repeated_from_consultation_id !== null
        && body?.repeatedFromConsultationId !== null
        && !repeatedFromConsultationId) {
        throw new AppError('repeated_from_consultation_id must be a positive integer', 400);
    }

    if (!ALLOWED_CONSULTATION_MODES.has(consultationMode)) {
        throw new AppError('Consultation mode must be PHYSICAL_PRESENT or ON_CALL', 400);
    }

    const medicationsSource = medicationsInput || [];

    if (!hasNoAdvice && !symptoms) {
        throw new AppError('Symptoms are required', 400);
    }

    if (!hasNoAdvice && medicationsSource.length === 0) {
        throw new AppError('Please add at least one medication', 400);
    }

    const medications = medicationsSource.map((medication, index) => {
        const medicineType = parseMedicineType(medication?.medicine_type);
        const rawMedicineValue = medication?.medicine_value;
        if (!medicineType) {
            throw new AppError(`medications[${index}].medicine_type must be NUMERIC or TEXT`, 400);
        }

        let medicineValue = null;
        const amount = toNonNegativeAmount(medication?.amount);

        if (medication?.amount === undefined || medication?.amount === null || medication?.amount === '') {
            throw new AppError('Please enter amount for each medication', 400);
        }

        if (amount === null) {
            throw new AppError('Medication amount must be a valid non-negative number', 400);
        }

        if (medicineType === 'NUMERIC') {
            const parsedNumericMedicine = parseNumericMedicineValue(rawMedicineValue);

            if (!parsedNumericMedicine) {
                throw new AppError(`medications[${index}].medicine_value must be between ${NUMERIC_MEDICINE_MIN} and ${NUMERIC_MEDICINE_MAX} for NUMERIC type (optional [power] and alpha allowed, e.g. 12[14], 2[5,12,34], 57q)`, 400);
            }

            medicineValue = parsedNumericMedicine.storedValue;
        } else {
            medicineValue = String(rawMedicineValue || '').trim();

            if (!medicineValue) {
                throw new AppError(`medications[${index}].medicine_value is required for TEXT type`, 400);
            }
        }

        const remark = medication?.remark ? String(medication.remark).trim() : null;
        const remarkHi = medication?.remark_hi ? String(medication.remark_hi).trim() : null;
        const isManualEntry = medicineType === 'TEXT' && (
            medication?.is_manual_entry === true
            || medication?.is_manual_entry === 1
            || String(medication?.is_manual_entry || '').toLowerCase() === 'true'
        );
        let dosesInput = Array.isArray(medication?.doses) ? medication.doses : null;

        if ((!dosesInput || dosesInput.length === 0) && medication?.dosage) {
            dosesInput = [
                {
                    dose_label: 'DOSE_1',
                    sort_order: 1,
                    times_per_day: medication.dosage.times_per_day,
                    balls_per_dose: medication.dosage.balls_per_dose,
                    instructions: medication.dosage.instructions,
                },
            ];
        }

        if ((!dosesInput || dosesInput.length === 0) && medicineType === 'NUMERIC') {
            throw new AppError(`medications[${index}].doses must contain at least one row for NUMERIC type`, 400);
        }

        const doses = (dosesInput || []).map((dose, doseIndex) => {
            const timesPerDay = toPositiveInt(dose?.times_per_day);
            const ballsPerDose = toPositiveInt(dose?.balls_per_dose);
            const doseLabel = String(dose?.dose_label || `DOSE_${doseIndex + 1}`).trim();
            const sortOrder = toPositiveInt(dose?.sort_order) || (doseIndex + 1);
            const instructions = dose?.instructions ? String(dose.instructions).trim() : null;

            if (!timesPerDay) {
                throw new AppError(`medications[${index}].doses[${doseIndex}].times_per_day must be a positive integer`, 400);
            }

            if (!ballsPerDose) {
                throw new AppError(`medications[${index}].doses[${doseIndex}].balls_per_dose must be a positive integer`, 400);
            }

            return {
                dose_label: doseLabel,
                sort_order: sortOrder,
                times_per_day: timesPerDay,
                balls_per_dose: ballsPerDose,
                instructions,
            };
        });

        const masterMedicineValue = medicineType === 'TEXT'
            ? (String(medication?.master_medicine_value || '').trim() || null)
            : null;
        const variantValue = medicineType === 'TEXT'
            ? (String(medication?.variant_value || medication?.selected_variant || '').trim() || null)
            : null;
        const quantity = medicineType === 'TEXT'
            ? (toPositiveInt(medication?.quantity) || 1)
            : null;
        const variantUnitPrice = medicineType === 'TEXT'
            ? toNonNegativeAmount(medication?.variant_unit_price)
            : null;
        const persistManualMaster = medicineType === 'TEXT' && (
            medication?.persist_manual_master === true
            || medication?.persist_manual_master === 1
            || String(medication?.persist_manual_master || '').toLowerCase() === 'true'
        );

        return {
            medicine_type: medicineType,
            medicine_value: medicineValue,
            master_medicine_value: masterMedicineValue,
            variant_value: variantValue,
            quantity,
            variant_unit_price: variantUnitPrice,
            persist_manual_master: persistManualMaster,
            remark: medicineType === 'TEXT' ? remark : null,
            remark_hi: medicineType === 'TEXT' ? remarkHi : null,
            is_manual_entry: medicineType === 'TEXT' ? isManualEntry : false,
            doses,
            amount,
        };
    });

    const tests = testsInput.map((test) => {
        const testName = String(test?.test_name || '').trim();
        const amount = toNonNegativeAmount(test?.amount);

        if (!testName) {
            throw new AppError('Test name is required', 400);
        }

        if (test?.amount === undefined || test?.amount === null || test?.amount === '') {
            throw new AppError('Please enter amount for each test', 400);
        }

        if (amount === null) {
            throw new AppError('Test amount must be a valid non-negative number', 400);
        }

        return {
            test_name: testName,
            amount,
        };
    });

    const computedTotalAmount = Number(
        (
            medications.reduce((sum, medication) => sum + (Number(medication.amount) || 0), 0)
            + tests.reduce((sum, test) => sum + (Number(test.amount) || 0), 0)
        ).toFixed(2)
    );

    const hasMeaningfulTextField = [
        symptoms,
        diagnosis,
        treatmentAdvice,
        occupation,
        historyPresentIllness,
        historyPastIllness,
        familyHistory,
        allergiesHistory,
        gynecologicalHistory,
        personalSocialHistory,
        generalExamination,
        systematicExamination,
        differentialDiagnosis,
        followUp,
        disease,
        mentalMindStatus,
        universalRemark,
        universalRemarkHi,
    ].some(Boolean);

    const hasMeaningfulStructuredData = medications.length > 0 || tests.length > 0 || Boolean(lifestyleHistory);

    if (hasNoAdvice && !hasMeaningfulTextField && !hasMeaningfulStructuredData) {
        throw new AppError('Please enter at least one consultation detail before saving', 400);
    }

    return {
        appointmentId,
        medicationDurationDays,
        followUpAfterDays,
        repeatedFromConsultationId,
        followUpChainClosed,
        consultationMode,
        hasNoAdvice,
        isRepeat,
        isSame,
        repeatMonths: durationMonths > 0 ? repeatMonths : 0,
        sameMonths: durationMonths > 0 ? sameMonths : 0,
        oxygenSaturation,
        bloodPressure,
        patientHeight,
        patientWeight,
        symptoms,
        diagnosis,
        treatmentAdvice,
        occupation,
        historyPresentIllness,
        historyPastIllness,
        familyHistory,
        allergiesHistory,
        gynecologicalHistory,
        personalSocialHistory,
        lifestyleHistory,
        generalExamination,
        systematicExamination,
        differentialDiagnosis,
        followUp,
        disease,
        mentalMindStatus,
        formulaSetId,
        formulaVersionUsed,
        quickFormulaInput,
        universalRemark,
        universalRemarkHi,
        medications,
        tests,
        investigations: investigationsInput,
        totalAmount: computedTotalAmount,
    };
};

module.exports = {
    query,
    withTransaction,
    AppError,
    asyncHandler,
    createNotificationsForRole,
    markAppointmentQueueCompleted,
    emitLiveQueueEvent,
    decorateTokenFields,
    normalizeRoleCode,
    getCrossModuleAccessFlag,
    getAppointmentPatientColumns,
    getAppointmentPatientJoin,
    getBookingSubjectExpression,
    toPositiveInt,
    isValidDateString,
    normalizeAppointmentStatus,
    DOCTOR_APPOINTMENT_SELECT,
    normalizeMasterValue,
    parseTextMedicineVariantPair,
    buildTextMedicineSuggestionKey,
    buildTextMedicineProductMasters,
    saveTextMedicineRemarkSuggestion,
    saveUniversalRemarkSuggestion,
    UNIVERSAL_REMARK_SELECTION_VALUE,
    parseTextMedicineDisplayParts,
    buildConsistentHistoricalManualProducts,
    buildTextMedicineSuggestionKeyFromMedication,
    upsertMasterTextMedicine,
    upsertDoctorManualVariant,
    getDoctorAppointmentById,
    STAFF_ACCESS_ROLE_MAP,
    buildStaffAccessResponseRows,
    getConsultationAggregateByAppointmentId,
    getMedicalPricingAggregateByConsultationId,
    enrichAppointmentChainWithConsultationData,
    getConsultationHistoryRows,
    validateConsultationPayload,
};
