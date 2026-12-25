const { cancelPendingDispense } = require('../../services/dispenseCancellationService');
const { resolveRepeatBillTests } = require('../../services/repeatBillTests');
const { partitionMedicinePurchaseItems } = require('../../utils/medicinePurchaseItems');
const { saveAdditionalMedications } = require('../../services/additionalMedicationSaveService');
const { query, withTransaction } = require('../../config/db');
const { randomUUID } = require('crypto');
const AppError = require('../../utils/AppError');
const asyncHandler = require('../../utils/asyncHandler');
const { createNotificationsForRole, createNotificationForUser } = require('../../utils/notificationService');
const {
    createMedicationBillFromConsultation,
    createRepeatMedicineBill,
    getBillDetailById,
    getMedicationPaymentSummaries,
} = require('../../services/billingService');
const {
    ALLOCATION_ORDERS,
    applyMedicationReceipts,
    enrichMedicationReceipt,
    ensureValidAllocationOrder,
    filterOutstandingBills,
    getMedicationOutstandingMap,
    getPatientMedicationOutstanding,
    summarizeOutstandingBills,
} = require('../../services/patientCreditService');
const { decorateTokenFields } = require('../../utils/tokenDisplay');
const { getAppointmentPatientColumns, getAppointmentPatientJoin } = require('../../utils/patientFamily');
const {
    createMedicalProductTemplateWorkbook,
    importMedicalProductsFromWorkbook,
} = require('../../services/medicalProductImportService');
const {
    listMedicalProducts,
    getMedicalProductById,
    createMedicalProduct,
    updateMedicalProduct,
    deleteMedicalProduct,
    getMedicalProductSummary,
} = require('../../services/medicalProductMasterService');
const {
    calculateDispensingTotal,
    ensureDispensingMutationAllowed,
    projectDispensingStatus,
    resolveDispensingEventType,
    validatePrescribedDispensingItems,
    validatePrescribedTests,
} = require('../../services/dispensaryPricingService');
const { normalizeDiscounts, replaceBillDiscounts } = require('../../services/billingDiscountService');
const { getLastCourierDelivery } = require('../../services/courierDeliveryService');
const { resolveRepeatMedicineAmount } = require('../../utils/repeatMedicinePricing');

const { parsePagination, resolvePagination, buildPaginationMeta } = require('../../utils/pagination');

const toPositiveInt = (value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }

    return parsed;
};

const toPositiveAmount = (value) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return null;
    }

    return Number(parsed.toFixed(2));
};

const toBoolean = (value) => value === true || String(value).trim().toLowerCase() === 'true';

const isSplitPaymentPayload = (value) => (
    value?.split === true
    || String(value?.split || '').trim().toLowerCase() === 'true'
    || (Array.isArray(value?.payments) && value.payments.length > 0)
);

const normalizeMedicalPaymentPayload = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }

    const hasAnyPaymentField = [
        'payment_mode',
        'amount',
        'cash_amount',
        'online_amount',
        'split',
        'payments',
        'transaction_reference',
        'remark',
        'allocation_order',
    ].some((field) => value[field] !== undefined && value[field] !== null && String(value[field]).trim() !== '');

    if (!hasAnyPaymentField) {
        return null;
    }

    const transactionReference = value.transaction_reference ? String(value.transaction_reference).trim() : null;
    const remark = value.remark ? String(value.remark).trim() : null;
    const allocationOrder = value.allocation_order
        ? ensureValidAllocationOrder(value.allocation_order)
        : ALLOCATION_ORDERS.CURRENT_FIRST;

    if (isSplitPaymentPayload(value)) {
        const payments = Array.isArray(value.payments) && value.payments.length > 0
            ? value.payments.map((part) => {
                const mode = String(part?.payment_mode || '').trim().toUpperCase();
                const amount = toPositiveAmount(part?.amount);
                if (amount === null) {
                    throw new AppError('payment.payments amount must be a valid non-negative number', 400);
                }
                if (amount > 0 && !['CASH', 'ONLINE'].includes(mode)) {
                    throw new AppError('payment.payments payment_mode must be CASH or ONLINE', 400);
                }
                const partReference = part?.transaction_reference
                    ? String(part.transaction_reference).trim()
                    : (mode === 'ONLINE' ? transactionReference : null);
                if (mode === 'ONLINE' && amount > 0 && !partReference) {
                    throw new AppError('transaction_reference is required for online amount', 400);
                }
                return {
                    payment_mode: mode || 'CASH',
                    amount,
                    transaction_reference: mode === 'ONLINE' ? partReference : null,
                };
            }).filter((part) => part.amount > 0)
            : (() => {
                const cashAmount = toPositiveAmount(value.cash_amount ?? 0);
                const onlineAmount = toPositiveAmount(value.online_amount ?? 0);
                if (cashAmount === null || onlineAmount === null) {
                    throw new AppError('cash_amount and online_amount must be valid non-negative numbers', 400);
                }
                if (onlineAmount > 0 && !transactionReference) {
                    throw new AppError('transaction_reference is required for online amount', 400);
                }
                return [
                    cashAmount > 0 ? { payment_mode: 'CASH', amount: cashAmount, transaction_reference: null } : null,
                    onlineAmount > 0 ? { payment_mode: 'ONLINE', amount: onlineAmount, transaction_reference: transactionReference } : null,
                ].filter(Boolean);
            })();

        const amount = Number(payments.reduce((sum, part) => sum + Number(part.amount || 0), 0).toFixed(2));
        return {
            payment_mode: payments.length === 1 ? payments[0].payment_mode : 'CASH',
            amount,
            transaction_reference: transactionReference,
            remark,
            allocation_order: allocationOrder,
            payments,
        };
    }

    const paymentMode = value.payment_mode ? String(value.payment_mode).trim().toUpperCase() : '';
    const amount = toPositiveAmount(value.amount);

    if (amount === null) {
        throw new AppError('payment.amount must be a valid non-negative number', 400);
    }

    if (amount > 0 && !paymentMode) {
        throw new AppError('payment.payment_mode is required', 400);
    }

    return {
        payment_mode: paymentMode || 'CASH',
        amount,
        transaction_reference: transactionReference,
        remark,
        allocation_order: allocationOrder,
        payments: amount > 0
            ? [{
                payment_mode: paymentMode || 'CASH',
                amount,
                transaction_reference: paymentMode === 'ONLINE' ? transactionReference : null,
            }]
            : [],
    };
};

const notifyMedicalPrescriptionProcessed = async ({ consultationId, detail }) => {
    await createNotificationsForRole({
        roleCode: 'REC',
        branchId: detail?.fk_branch_id ? Number(detail.fk_branch_id) : null,
        type: 'PRESCRIPTION_PROCESSED_BY_MEDICAL',
        title: 'Prescription processed',
        message: `Medical processed prescription for patient ${detail?.patient_full_name || consultationId}.`,
        entityType: 'consultation',
        entityId: consultationId,
        emitEvent: 'prescription.processed',
        emitPayload: {
            consultation_id: consultationId,
            appointment_id: detail?.appointment_id || null,
            workflow_status: detail?.workflow_status || 'PROCESSED_BY_MEDICAL',
        },
    });

    if (detail?.doctor_id) {
        await createNotificationForUser({
            userId: detail.doctor_id,
            branchId: detail?.fk_branch_id ? Number(detail.fk_branch_id) : null,
            roleCode: 'DOC',
            type: 'PRESCRIPTION_PROCESSED_BY_MEDICAL',
            title: 'Prescription processed by medical',
            message: `Medical processed prescription for patient ${detail?.patient_full_name || consultationId}.`,
            entityType: 'consultation',
            entityId: consultationId,
            emitEvent: 'prescription.processed',
            emitPayload: {
                consultation_id: consultationId,
                appointment_id: detail?.appointment_id || null,
                workflow_status: detail?.workflow_status || 'PROCESSED_BY_MEDICAL',
            },
        });
    }
};

const finalizeMedicalPrescription = async ({
    connection,
    consultationId,
    medicalUserId,
    payment = null,
}) => {
    const [rows] = await connection.execute(
        `SELECT
            c.id,
            c.doctor_id,
            c.workflow_status,
            c.dispense_cancellation,
            a.fk_patient_id AS patient_id,
            a.fk_branch_id AS branch_id
         FROM tbl_consultations c
         JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
         WHERE c.id = ?
         LIMIT 1
         FOR UPDATE`,
        [consultationId]
    );

    if (rows.length === 0) {
        throw new AppError('Prescription not found', 404);
    }

    if (rows[0].workflow_status !== 'READY_FOR_MEDICAL' && rows[0].workflow_status !== 'PROCESSED_BY_MEDICAL') {
        throw new AppError('Only medical-ready or processed prescriptions can be processed', 409);
    }

    const billResult = await createMedicationBillFromConsultation({
        connection,
        consultationId,
        createdByUserId: medicalUserId,
    });

    let paymentResult = null;

    if (payment) {
        // After bill creation/update, check the actual pending amount on the bill
        const [billPendingRows] = await connection.execute(
            `SELECT pending_amount, paid_amount, payment_status
             FROM tbl_bills
             WHERE id = ?
             LIMIT 1`,
            [billResult.billId]
        );

        const actualPending = Number(billPendingRows[0]?.pending_amount || 0);

        // Only apply payment if there is actually something pending on the bill
        if (actualPending > 0) {
            // Cap the received amount to the actual pending so we don't overpay
            const cappedAmount = Math.min(Number(payment.amount || 0), actualPending);

            if (cappedAmount > 0) {
                paymentResult = await applyMedicationReceipts({
                    connection,
                    patientId: rows[0].patient_id,
                    currentBillId: billResult.billId,
                    receivedAmount: cappedAmount,
                    paymentMode: payment.payment_mode,
                    transactionReference: payment.transaction_reference,
                    remark: payment.remark,
                    collectedByUserId: medicalUserId,
                    collectedByRole: 'MED',
                    allocationOrder: payment.allocation_order || ALLOCATION_ORDERS.CURRENT_FIRST,
                    branchId: rows[0].branch_id,
                    sourceConsultationId: consultationId,
                    payments: payment.payments
                        ? payment.payments.map((p) => ({
                            ...p,
                            amount: Math.min(Number(p.amount || 0), actualPending),
                        }))
                        : payment.payments,
                });
            }
        }
    }

    await connection.execute(
        `UPDATE tbl_consultations
         SET workflow_status = 'PROCESSED_BY_MEDICAL',
             medical_processed_at = NOW(),
             medical_processed_by = ?
         WHERE id = ?`,
        [medicalUserId, consultationId]
    );

    return {
        doctorId: rows[0].doctor_id,
        billId: billResult.billId,
        billCreated: billResult.created,
        paymentStatus: paymentResult
            ? (paymentResult.current_remaining <= 0 ? 'PAID' : paymentResult.current_applied > 0 ? 'PARTIAL' : 'UNPAID')
            : null,
        paymentAllocation: paymentResult,
    };
};

const getMedicalPricingByConsultationId = async (consultationId) => {
    const pricingRows = await query(
        `SELECT id AS pricing_id, consultation_id, total_amount, remark, discounts_json,
                delivery_mode, courier_charge, delivery_details_json,
                created_by, updated_by, created_at, updated_at
         FROM tbl_medical_prescription_pricing
         WHERE consultation_id = ?
         LIMIT 1`,
        [consultationId]
    );

    if (pricingRows.length === 0) {
        return null;
    }

    const items = await query(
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

    const events = await query(
        `SELECT
            e.id AS event_id,
            e.pricing_item_id,
            e.consultation_medication_id,
            e.event_type,
            e.old_amount,
            e.new_amount,
            e.old_status,
            e.new_status,
            e.reason,
            e.actor_user_id,
            e.actor_role,
            u.full_name AS actor_name,
            e.created_at
         FROM tbl_medical_dispensing_item_events e
         LEFT JOIN master_users u ON u.id = e.actor_user_id
         WHERE e.consultation_id = ?
         ORDER BY e.id ASC`,
        [consultationId]
    );

    const eventsByMedicationId = new Map();
    events.forEach((event) => {
        const medicationId = Number(event.consultation_medication_id);
        if (!eventsByMedicationId.has(medicationId)) {
            eventsByMedicationId.set(medicationId, []);
        }
        eventsByMedicationId.get(medicationId).push(event);
    });

    return {
        ...pricingRows[0],
        discounts: (() => {
            try {
                return typeof pricingRows[0].discounts_json === 'string'
                    ? JSON.parse(pricingRows[0].discounts_json)
                    : (pricingRows[0].discounts_json || []);
            } catch {
                return [];
            }
        })(),
        discounts_json: undefined,
        delivery_details: (() => {
            try {
                return typeof pricingRows[0].delivery_details_json === 'string'
                    ? JSON.parse(pricingRows[0].delivery_details_json)
                    : (pricingRows[0].delivery_details_json || null);
            } catch {
                return null;
            }
        })(),
        delivery_details_json: undefined,
        medications: items.map((item) => ({
            ...item,
            dispense_status: item.dispense_status || 'ACTIVE',
            events: eventsByMedicationId.get(Number(item.consultation_medication_id)) || [],
        })),
    };
};

const { correctMedicalReceivedAmount } = require('../../services/medicalPaymentCorrectionService');

const buildMedicalPrescriptionListItemResponse = (row, detail) => {
    const pricing = detail?.pricing || null;

    return {
        consultation_id: row.consultation_id,
        appointment_id: row.appointment_id,
        workflow_status: row.workflow_status,
        dispense_cancellation: row.dispense_cancellation ? JSON.parse(row.dispense_cancellation) : null,
        sent_to_medical_at: row.sent_to_medical_at,
        pricing_status: pricing ? 'PRICED' : 'UNPRICED',
        is_priced: Boolean(pricing),
        medication_bill: detail?.medication_bill || null,
        appointment: {
            appointment_id: row.appointment_id,
            auid: row.auid,
            appointment_date: row.appointment_date,
            ...decorateTokenFields({
                slot_name: row.slot_name,
                start_time: row.start_time,
                token_number: row.token_number,
                original_token_number: row.original_token_number,
                current_token_number: row.current_token_number,
            }),
            status: row.appointment_status,
            branch_name: row.branch_name,
            treatment_name: row.treatment_name,
            slot_name: row.slot_name,
            start_time: row.start_time,
            end_time: row.end_time,
        },
        patient: {
            patient_id: row.patient_id || null,
            patient_uuid: row.patient_uuid,
            full_name: row.patient_full_name,
            mobile_no: row.patient_mobile_no,
            email: row.patient_email,
            age: row.patient_age,
            gender: row.patient_gender,
            description: row.patient_description,
            booked_for_type: row.booked_for_type,
            family_member_relationship: row.family_member_relationship,
            primary_patient_full_name: row.primary_patient_full_name,
            is_family_member_booking: Boolean(row.is_family_member_booking),
        },
        doctor: {
            doctor_id: row.doctor_id,
            doctor_name: row.doctor_name,
        },
        prescription: {
            medication_duration_days: row.medication_duration_days,
            quick_formula_input: detail?.quick_formula_input ?? null,
            universal_remark: detail?.universal_remark ?? null,
            universal_remark_hi: detail?.universal_remark_hi ?? null,
            symptoms: row.symptoms,
            treatment_advice: row.treatment_advice,
            created_at: row.created_at,
            updated_at: row.updated_at,
            medications: detail?.medications || [],
            tests: detail?.tests || [],
            pricing,
        },
    };
};

const buildMedicalPrescriptionListItem = async (row) => {
    const detail = await getMedicalPrescriptionDetail(row.consultation_id, row.fk_branch_id || null);
    return buildMedicalPrescriptionListItemResponse(row, detail);
};

const attachAccountDuesToItems = async (items, rows, { branchId = null } = {}) => {
    const patientIds = rows
        .map((row) => Number(row.patient_id || row.fk_patient_id))
        .filter((id) => Number.isInteger(id) && id > 0);

    if (items.length === 0 || patientIds.length === 0) {
        return items.map((item) => ({
            ...item,
            account_dues: summarizeOutstandingBills([]),
        }));
    }

    const outstandingMap = await getMedicationOutstandingMap({
        patientIds,
        branchId,
    });

    return items.map((item, index) => {
        const row = rows[index] || {};
        const patientId = Number(row.patient_id || row.fk_patient_id || item?.patient?.patient_id);
        const bills = filterOutstandingBills(outstandingMap.get(patientId) || [], {
            excludeConsultationIds: [row.consultation_id || item.consultation_id],
            excludeBillIds: [row.bill_id || item.bill_id],
        });
        const accountDues = summarizeOutstandingBills(bills);
        const currentPending = Number(item?.medication_bill?.pending_amount ?? item?.prescription?.pending_amount ?? 0) || 0;
        const accountPendingAfterThisBill = Number((accountDues.total_pending + currentPending).toFixed(2));
        const paymentBreakdown = item?.medication_bill?.payment_breakdown
            ? {
                ...item.medication_bill.payment_breakdown,
                other_pending_amount: accountDues.total_pending,
                account_pending_after_this_bill: accountPendingAfterThisBill,
            }
            : item?.medication_bill?.payment_breakdown;

        return {
            ...item,
            account_dues: accountDues,
            medication_bill: item?.medication_bill
                ? {
                    ...item.medication_bill,
                    payment_breakdown: paymentBreakdown,
                }
                : item?.medication_bill,
        };
    });
};

const getMedicalPrescriptionDetail = async (consultationId, branchId = null) => {
    const params = [consultationId];
    const branchCondition = branchId ? ' AND a.fk_branch_id = ?' : '';

    if (branchId) {
        params.push(branchId);
    }

    const rows = await query(
        `SELECT
            c.id AS consultation_id,
            c.appointment_id,
            a.fk_branch_id,
            c.doctor_id,
            c.workflow_status,
            c.dispense_cancellation,
            c.medication_duration_days,
            c.follow_up_after_days,
            c.follow_up_chain_closed,
            c.is_repeat,
            c.is_same,
            c.repeat_months,
            c.same_months,
            c.quick_formula_input,
            c.universal_remark,
            c.universal_remark_hi,
            c.symptoms,
            c.treatment_advice,
            c.created_at,
            c.updated_at,
            c.sent_to_medical_at,
            c.medical_processed_at,
            a.appointment_date,
            ${getAppointmentPatientColumns()},
            d.full_name AS doctor_name,
            b.branch_name,
            t.treatment_name
         FROM tbl_consultations c
         JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
         ${getAppointmentPatientJoin()}
         JOIN master_users d ON d.id = c.doctor_id
         JOIN master_clinic_branches b ON b.id = a.fk_branch_id
         JOIN master_treatments t ON t.id = a.fk_treatment_id
         WHERE c.id = ?
         ${branchCondition}
         LIMIT 1`,
        params
    );

    if (rows.length === 0) {
        return null;
    }

    const medications = await query(
        `SELECT
            cm.id AS consultation_medication_id,
            cm.medicine_type,
            cm.medicine_value,
            cm.remark,
            cm.added_by_role,
            md.id AS medication_dosage_id,
            md.dose_label,
            md.sort_order,
            md.times_per_day,
            md.balls_per_dose,
            md.instructions
         FROM tbl_consultation_medications cm
         LEFT JOIN tbl_medication_dosages md ON md.consultation_medication_id = cm.id
         WHERE cm.consultation_id = ?
         ORDER BY cm.id ASC, COALESCE(md.sort_order, 999) ASC, md.id ASC`,
        [consultationId]
    );

    const medicationMap = new Map();

    medications.forEach((row) => {
        if (!medicationMap.has(row.consultation_medication_id)) {
            medicationMap.set(row.consultation_medication_id, {
                consultation_medication_id: row.consultation_medication_id,
                medicine_type: row.medicine_type,
                medicine_value: row.medicine_value,
                remark: row.remark,
                added_by_role: row.added_by_role || 'DOCTOR',
                doses: [],
            });
        }

        if (row.medication_dosage_id) {
            medicationMap.get(row.consultation_medication_id).doses.push({
                medication_dosage_id: row.medication_dosage_id,
                dose_label: row.dose_label,
                sort_order: row.sort_order,
                times_per_day: row.times_per_day,
                balls_per_dose: row.balls_per_dose,
                instructions: row.instructions,
            });
        }
    });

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
        [consultationId]
    );

    const pricing = await getMedicalPricingByConsultationId(consultationId);
    const billRows = await query(`SELECT id AS bill_id, total_amount, paid_amount, pending_amount, payment_status,
            delivery_mode, delivery_details_json, created_at AS dispensed_at
        FROM tbl_bills WHERE consultation_id = ? AND bill_type = 'MEDICATION' AND status = 'ACTIVE' LIMIT 1`, [consultationId]);
    const pricingByMedicationId = new Map(
        (pricing?.medications || []).map((item) => [Number(item.consultation_medication_id), item])
    );

    return {
        ...rows[0],
        medication_bill: billRows[0] || null,
        medications: Array.from(medicationMap.values()).map((medication) => projectDispensingStatus(
            medication,
            pricingByMedicationId.get(Number(medication.consultation_medication_id)) || null
        )),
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
        pricing,
    };
};

const listRepeatMedicinePatients = asyncHandler(async (req, res) => {
    const search = req.query.search ? String(req.query.search).trim() : '';

    if (search.length < 2) {
        throw new AppError('Search at least 2 characters to find a patient', 400);
    }

    const rows = await query(
        `SELECT
            id AS patient_id,
            uuid,
            full_name,
            mobile_no,
            age,
            gender
         FROM master_users
         WHERE is_active = 1
           AND role = 'PAT'
           AND (
                full_name LIKE ?
             OR mobile_no LIKE ?
             OR uuid LIKE ?
           )
         ORDER BY full_name ASC
         LIMIT 20`,
        [`%${search}%`, `%${search}%`, `%${search}%`]
    );

    const outstandingMap = await getMedicationOutstandingMap({
        patientIds: rows.map((row) => row.patient_id),
        branchId: req.selectedBranchId || null,
    });

    return res.status(200).json({
        success: true,
        message: 'Patients fetched successfully',
        data: rows.map((row) => ({
            ...row,
            account_dues: summarizeOutstandingBills(outstandingMap.get(Number(row.patient_id)) || []),
        })),
    });
});

const getRepeatMedicineLastPrescription = asyncHandler(async (req, res) => {
    const patientId = toPositiveInt(req.params.patient_id);
    const branchId = req.selectedBranchId || toPositiveInt(req.query.branch_id);
    const includePrevious = req.query.include_previous === '1';

    if (!patientId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    if (!branchId) {
        throw new AppError('Branch is required for repeat medicine', 400);
    }

    const patientRows = await query(
        `SELECT id AS patient_id, uuid, full_name, mobile_no, age, date_of_birth, gender
         FROM master_users
         WHERE id = ?
           AND is_active = 1
           AND role = 'PAT'
         LIMIT 1`,
        [patientId]
    );

    if (patientRows.length === 0) {
        throw new AppError('Patient not found', 404);
    }

    const consultationRows = await query(
        `SELECT
            c.id AS consultation_id,
            c.appointment_id,
            c.doctor_id,
            d.full_name AS doctor_name,
            c.medication_duration_days,
            c.symptoms,
            c.treatment_advice,
            c.workflow_status,
            c.dispense_cancellation,
            COALESCE(c.doctor_finalized_at, c.created_at) AS prescription_date,
            a.appointment_date,
            a.auid,
            a.current_token_number AS token_number,
            b.branch_name,
            t.treatment_name
         FROM tbl_consultations c
         JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
         JOIN master_users d ON d.id = c.doctor_id
         JOIN master_clinic_branches b ON b.id = a.fk_branch_id
         JOIN master_treatments t ON t.id = a.fk_treatment_id
         WHERE a.fk_patient_id = ?
           AND a.fk_branch_id = ?
           AND EXISTS (
                SELECT 1
                FROM tbl_consultation_medications cm
                WHERE cm.consultation_id = c.id
                  AND COALESCE(cm.added_by_role, 'DOCTOR') = 'DOCTOR'
           )
         ORDER BY COALESCE(c.doctor_finalized_at, c.created_at) DESC, c.id DESC
         LIMIT ${includePrevious ? 2 : 1}`,
        [patientId, branchId]
    );

    if (consultationRows.length === 0) {
        throw new AppError('No previous doctor prescription found for this patient in selected branch', 404);
    }

    const medicationRows = await query(
        `SELECT
            cm.consultation_id,
            cm.id AS consultation_medication_id,
            cm.medicine_type,
            cm.medicine_value,
            cm.remark,
            mppi.amount AS last_amount
         FROM tbl_consultation_medications cm
         LEFT JOIN tbl_medical_prescription_pricing mpp
           ON mpp.consultation_id = cm.consultation_id
         LEFT JOIN tbl_medical_prescription_pricing_items mppi
           ON mppi.pricing_id = mpp.id
          AND mppi.consultation_medication_id = cm.id
          AND mppi.dispense_status = 'ACTIVE'
         WHERE cm.consultation_id IN (${consultationRows.map(() => '?').join(',')})
           AND COALESCE(cm.added_by_role, 'DOCTOR') = 'DOCTOR'
         ORDER BY cm.id ASC`,
        consultationRows.map((consultation) => consultation.consultation_id)
    );

    const currentProducts = medicationRows.some((row) => row.medicine_type === 'TEXT')
        ? await query(
            `SELECT product_name, packing, size_or_weight, category, mrp_rate, price_min, price_max, is_active
             FROM master_medical_products WHERE is_active = 1`
        )
        : [];

    const accountDues = await getPatientMedicationOutstanding({
        patientId,
        branchId,
    });

    const prescriptions = consultationRows.map((consultation) => decorateTokenFields({
        ...consultation,
        medications: medicationRows
            .filter((row) => Number(row.consultation_id) === Number(consultation.consultation_id))
            .map((row) => ({
                ...row,
                last_amount: row.last_amount || 0,
                repeat_amount: resolveRepeatMedicineAmount(row, currentProducts),
            })),
    }));

    return res.status(200).json({
        success: true,
        message: 'Last prescription fetched successfully',
        data: {
            patient: patientRows[0],
            account_dues: accountDues,
            prescription: prescriptions[0],
            ...(includePrevious ? { prescriptions } : {}),
        },
    });
});

const listRepeatMedicineTests = asyncHandler(async (_req, res) => {
    const rows = await query('SELECT id, test_name, amount, test_type FROM master_lab_test_prices WHERE is_active = 1 ORDER BY test_name, id');
    return res.json({ success: true, data: rows });
});

const createRepeatMedicineBillController = asyncHandler(async (req, res) => {
    const patientId = toPositiveInt(req.body?.patient_id);
    const sourceConsultationId = toPositiveInt(req.body?.source_consultation_id);
    const branchId = req.selectedBranchId || toPositiveInt(req.body?.branch_id);
    const submittedTests = req.body?.tests ?? [];
    if (!Array.isArray(submittedTests)) throw new AppError('tests must be a list', 400);
    const submittedMedicines = Array.isArray(req.body?.medicines) ? req.body.medicines : [];
    const submittedAdditional = Array.isArray(req.body?.additional_medications) ? req.body.additional_medications : [];
    const remark = req.body?.remark ? String(req.body.remark).trim() : null;
    const payment = normalizeMedicalPaymentPayload(req.body?.payment);
    const discounts = normalizeDiscounts(req.body?.discounts) || [];
    const delivery = req.body?.delivery && typeof req.body.delivery === 'object' && !Array.isArray(req.body.delivery)
        ? req.body.delivery
        : {};
    const deliveryMode = String(delivery.delivery_mode || 'HAND_DELIVERY').trim().toUpperCase() === 'COURIER'
        ? 'COURIER'
        : 'HAND_DELIVERY';
    const courierCharge = toPositiveAmount(delivery.courier_charge || 0);
    const deliveryDetails = {
        received_by: delivery.received_by ? String(delivery.received_by).trim() : null,
        courier_address: delivery.courier_address ? String(delivery.courier_address).trim() : null,
        tracking_no: delivery.tracking_no ? String(delivery.tracking_no).trim() : null,
        delivery_remark: delivery.delivery_remark ? String(delivery.delivery_remark).trim() : null,
    };

    if (!patientId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    if (!sourceConsultationId && submittedMedicines.length > 0) {
        throw new AppError('Valid source_consultation_id is required', 400);
    }

    if (!branchId) {
        throw new AppError('Branch is required for repeat medicine', 400);
    }

    if (submittedMedicines.length === 0 && submittedAdditional.length === 0 && submittedTests.length === 0) {
        throw new AppError('Select at least one medicine or test', 400);
    }

    if (courierCharge === null) {
        throw new AppError('delivery.courier_charge must be a valid non-negative number', 400);
    }

    if (deliveryMode === 'COURIER' && !deliveryDetails.courier_address) {
        throw new AppError('Courier address is required for courier delivery', 400);
    }

    const normalizedAdditionalItems = submittedAdditional.map((item, index) => {
        const medicineValue = String(item?.medicine_value || '').trim();
        const reason = String(item?.reason || '').trim();
        const amount = toPositiveAmount(item?.amount);

        if (!medicineValue) {
            throw new AppError(`additional_medications[${index}].medicine_value is required`, 400);
        }

        if (amount === null || amount <= 0) {
            throw new AppError(`additional_medications[${index}].amount must be greater than 0`, 400);
        }

        return {
            medicine_value: medicineValue,
            reason: reason || null,
            amount,
        };
    });

    let billId = null;
    let paymentAllocation = null;

    await withTransaction(async (connection) => {
        if (sourceConsultationId) {
            const [consultationRows] = await connection.execute(
                `SELECT c.id, a.fk_patient_id, a.fk_branch_id
                 FROM tbl_consultations c
                 JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
                 WHERE c.id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [sourceConsultationId]
            );

            if (consultationRows.length === 0) {
                throw new AppError('Source prescription not found', 404);
            }

            if (Number(consultationRows[0].fk_patient_id) !== Number(patientId)) {
                throw new AppError('Source prescription does not belong to selected patient', 400);
            }

            if (Number(consultationRows[0].fk_branch_id) !== Number(branchId)) {
                throw new AppError('Repeat medicine is allowed only for selected branch prescription', 403);
            }
        }

        const requestedMedicineIds = submittedMedicines
            .map((item) => toPositiveInt(item?.consultation_medication_id))
            .filter(Boolean);

        const prescribedItems = [];
        if (requestedMedicineIds.length > 0) {
            const [medicineRows] = await connection.execute(
                `SELECT id AS consultation_medication_id, medicine_value
                 FROM tbl_consultation_medications
                 WHERE consultation_id = ?
                   AND COALESCE(added_by_role, 'DOCTOR') = 'DOCTOR'
                   AND id IN (${requestedMedicineIds.map(() => '?').join(',')})
                 FOR UPDATE`,
                [sourceConsultationId, ...requestedMedicineIds]
            );

            if (medicineRows.length !== requestedMedicineIds.length) {
                throw new AppError('One or more medicines are not part of the selected doctor prescription', 400);
            }

            const medicineMap = new Map(medicineRows.map((row) => [Number(row.consultation_medication_id), row]));
            for (const item of submittedMedicines) {
                const medicationId = toPositiveInt(item?.consultation_medication_id);
                if (!medicationId) continue;
                const amount = toPositiveAmount(item?.amount);
                if (amount === null || amount <= 0) {
                    throw new AppError('Selected medicine amount must be greater than 0', 400);
                }
                const medicine = medicineMap.get(medicationId);
                prescribedItems.push({
                    consultation_medication_id: medicationId,
                    medicine_value: medicine.medicine_value,
                    amount,
                });
            }
        }

        const tests = await resolveRepeatBillTests(connection, submittedTests);
        const billResult = await createRepeatMedicineBill({
            connection,
            patientId,
            branchId,
            sourceConsultationId,
            prescribedItems,
            additionalItems: normalizedAdditionalItems,
            tests,
            courierCharge: deliveryMode === 'COURIER' ? courierCharge : 0,
            deliveryMode,
            deliveryDetails: {
                mode: deliveryMode,
                ...deliveryDetails,
                courier_charge: deliveryMode === 'COURIER' ? courierCharge : 0,
            },
            createdByUserId: req.user.id,
            remark,
        });

        billId = billResult.billId;

        await replaceBillDiscounts({
            connection,
            billId,
            discounts,
            actorUserId: req.user.id,
        });

        if (payment && Number(payment.amount || 0) > 0) {
            paymentAllocation = await applyMedicationReceipts({
                connection,
                patientId,
                currentBillId: billId,
                receivedAmount: payment.amount,
                paymentMode: payment.payment_mode,
                transactionReference: payment.transaction_reference,
                remark: payment.remark,
                collectedByUserId: req.user.id,
                collectedByRole: req.user.role_code,
                allocationOrder: payment.allocation_order || ALLOCATION_ORDERS.CURRENT_FIRST,
                branchId,
                sourceConsultationId,
                payments: payment.payments,
            });
        }
    });

    const bill = await getBillDetailById(billId);
    const enrichedAllocation = paymentAllocation
        ? await enrichMedicationReceipt(paymentAllocation, {
            current_bill_number: bill?.bill_number || null,
        })
        : null;

    return res.status(201).json({
        success: true,
        message: 'Repeat medicine bill created successfully',
        data: {
            ...bill,
            payment_allocation: enrichedAllocation,
        },
    });
});

const createCancelDispenseHandler = (courierDraftOnly) => asyncHandler(async (req, res) => {
    const consultationId = Number(req.params.consultation_id);
    if (!Number.isSafeInteger(consultationId) || consultationId <= 0) throw new AppError('Invalid prescription', 400);
    const cancellation = await withTransaction(connection => cancelPendingDispense(connection, {
        consultationId, branchId: req.selectedBranchId || null,
        actorId: req.user.id, deliveryMode: courierDraftOnly ? 'COURIER' : req.body?.delivery_mode,
        reason: req.body?.reason, courierDraftOnly,
    }));
    res.json({ success: true, message: 'Dispensing cancelled', data: cancellation });
});
const cancelMedicalDispense = createCancelDispenseHandler(false);
const cancelCourierDraft = createCancelDispenseHandler(true);

const listMedicalPrescriptions = asyncHandler(async (req, res) => {
    const branchId = req.query.branch_id !== undefined ? toPositiveInt(req.query.branch_id) : null;
    const pricingStatus = String(req.query.pricing_status || 'all').trim().toLowerCase();
    const appointmentDate = req.query.appointment_date ? String(req.query.appointment_date).trim() : null;
    const workflowStatusFilter = req.query.status ? String(req.query.status).trim().toLowerCase() : 'all';
    const patientSearch = req.query.patient_search ? String(req.query.patient_search).trim() : null;

    if (!['all', 'priced', 'unpriced'].includes(pricingStatus)) {
        throw new AppError('pricing_status must be one of all, priced or unpriced', 400);
    }

    if (req.query.branch_id !== undefined && !branchId) {
        throw new AppError('branch_id must be a positive integer', 400);
    }

    if (appointmentDate && !/^\d{4}-\d{2}-\d{2}$/.test(appointmentDate)) {
        throw new AppError('appointment_date must be in YYYY-MM-DD format', 400);
    }

    if (!['pending', 'completed', 'cancelled', 'all'].includes(workflowStatusFilter)) {
        throw new AppError('status must be one of pending, completed or all', 400);
    }

    const pricingJoin =
        pricingStatus === 'priced'
            ? 'JOIN tbl_medical_prescription_pricing mpp ON mpp.consultation_id = c.id'
            : pricingStatus === 'unpriced'
                ? 'LEFT JOIN tbl_medical_prescription_pricing mpp ON mpp.consultation_id = c.id'
                : 'LEFT JOIN tbl_medical_prescription_pricing mpp ON mpp.consultation_id = c.id';

    const conditions = [];
    const params = [];

    if (pricingStatus === 'unpriced') {
        conditions.push('mpp.id IS NULL');
    }

    if (appointmentDate) {
        conditions.push('a.appointment_date = ?');
        params.push(appointmentDate);
    }

    if (workflowStatusFilter === 'pending') {
        conditions.push(`c.workflow_status = 'READY_FOR_MEDICAL'`);
    } else if (workflowStatusFilter === 'cancelled') {
        conditions.push(`c.workflow_status = 'DISPENSE_CANCELLED'`);
    } else if (workflowStatusFilter === 'completed') {
        conditions.push(`c.workflow_status = 'PROCESSED_BY_MEDICAL'`);
    } else {
        conditions.push(`c.workflow_status IN ('READY_FOR_MEDICAL', 'PROCESSED_BY_MEDICAL', 'DISPENSE_CANCELLED')`);
    }

    if (branchId) {
        conditions.push('a.fk_branch_id = ?');
        params.push(branchId);
    }

    if (patientSearch) {
        conditions.push('(COALESCE(fm.full_name, p.full_name) LIKE ? OR p.full_name LIKE ? OR p.mobile_no LIKE ? OR p.uuid LIKE ? OR a.auid LIKE ?)');
        params.push(`%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`);
    }

    const { page, pageSize } = parsePagination(req.query);
    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const fromSql = `FROM tbl_consultations c
         JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
         ${getAppointmentPatientJoin()}
         JOIN master_users d ON d.id = c.doctor_id
         JOIN master_clinic_branches b ON b.id = a.fk_branch_id
         JOIN master_treatments t ON t.id = a.fk_treatment_id
         JOIN master_slots s ON s.id = a.fk_slot_id
         LEFT JOIN tbl_doctor_slot_time_overrides sto
           ON sto.fk_branch_id = a.fk_branch_id
          AND sto.fk_slot_id = a.fk_slot_id
          AND sto.appointment_date = a.appointment_date
          AND sto.status = 'ACTIVE'
         ${pricingJoin}
         ${whereClause}`;

    const [countRows, rows] = await Promise.all([
        query(`SELECT COUNT(*) AS total ${fromSql}`, params),
        query(
            `SELECT
            c.id AS consultation_id,
            c.appointment_id,
            c.workflow_status,
            c.dispense_cancellation,
            c.sent_to_medical_at,
            c.medication_duration_days,
            c.symptoms,
            c.treatment_advice,
            c.created_at,
            c.updated_at,
            a.auid,
            ${getAppointmentPatientColumns()},
            d.full_name AS doctor_name,
            d.id AS doctor_id,
            a.appointment_date,
            a.current_token_number AS token_number,
            a.original_token_number,
            a.current_token_number,
            a.status AS appointment_status,
            b.branch_name,
            t.treatment_name,
            s.slot_name,
            COALESCE(sto.override_start_time, s.start_time) AS start_time,
            COALESCE(sto.override_end_time, s.end_time) AS end_time
         ${fromSql}
         ORDER BY c.sent_to_medical_at DESC, c.id DESC
         LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
            params
        ),
    ]);

    const pagination = resolvePagination({
        page,
        pageSize,
        total: Number(countRows[0]?.total || 0),
    });

    const data = await attachAccountDuesToItems(
        await Promise.all(rows.map(buildMedicalPrescriptionListItem)),
        rows,
        { branchId: req.selectedBranchId || branchId }
    );

    return res.status(200).json({
        success: true,
        message: 'Medical prescriptions fetched successfully',
        data,
        meta: {
            ...buildPaginationMeta(pagination),
            total: pagination.total,
            filters: {
                pricing_status: pricingStatus,
                branch_id: branchId,
                appointment_date: appointmentDate,
                status: workflowStatusFilter,
                patient_search: patientSearch,
            },
        },
    });
});

const listPricedMedicalPrescriptions = asyncHandler(async (req, res) => {
    const branchId = req.query.branch_id !== undefined ? toPositiveInt(req.query.branch_id) : null;
    const appointmentDate = req.query.appointment_date ? String(req.query.appointment_date).trim() : null;
    const patientSearch = req.query.patient_search ? String(req.query.patient_search).trim() : null;
    const page = toPositiveInt(req.query.page) || 1;
    const requestedPageSize = toPositiveInt(req.query.page_size) || 20;
    const pageSize = Math.min(requestedPageSize, 100);

    if (req.query.branch_id !== undefined && !branchId) {
        throw new AppError('branch_id must be a positive integer', 400);
    }

    if (appointmentDate && !/^\d{4}-\d{2}-\d{2}$/.test(appointmentDate)) {
        throw new AppError('appointment_date must be in YYYY-MM-DD format', 400);
    }

    const conditions = [`c.workflow_status IN ('READY_FOR_MEDICAL', 'PROCESSED_BY_MEDICAL')`];
    const params = [];
    const repeatConditions = [
        `b.status = 'ACTIVE'`,
        `b.bill_type = 'MEDICATION'`,
        `b.appointment_id IS NULL`,
    ];
    const repeatParams = [];

    if (branchId) {
        conditions.push('a.fk_branch_id = ?');
        params.push(branchId);
        repeatConditions.push('b.fk_branch_id = ?');
        repeatParams.push(branchId);
    }

    if (appointmentDate) {
        conditions.push(`(
            a.appointment_date = ?
            OR EXISTS (
                SELECT 1
                FROM tbl_bills mb
                JOIN tbl_bill_payments bp ON bp.bill_id = mb.id
                WHERE mb.consultation_id = c.id
                  AND mb.appointment_id = a.appointment_id
                  AND mb.bill_type = 'MEDICATION'
                  AND mb.status = 'ACTIVE'
                  AND bp.status = 'SUCCESS'
                  AND COALESCE(bp.allocation_kind, 'CURRENT') = 'PREVIOUS'
                  AND DATE(bp.collected_at) = ?
            )
        )`);
        params.push(appointmentDate, appointmentDate);
        repeatConditions.push(`(
            DATE(b.created_at) = ?
            OR EXISTS (
                SELECT 1
                FROM tbl_bill_payments bp
                WHERE bp.bill_id = b.id
                  AND bp.status = 'SUCCESS'
                  AND COALESCE(bp.allocation_kind, 'CURRENT') = 'PREVIOUS'
                  AND DATE(bp.collected_at) = ?
            )
        )`);
        repeatParams.push(appointmentDate, appointmentDate);
    }

    if (patientSearch) {
        conditions.push('(COALESCE(fm.full_name, p.full_name) LIKE ? OR p.full_name LIKE ? OR p.mobile_no LIKE ? OR p.uuid LIKE ? OR a.auid LIKE ?)');
        params.push(`%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`);
        repeatConditions.push('(p.full_name LIKE ? OR p.mobile_no LIKE ? OR p.uuid LIKE ? OR b.bill_number LIKE ?)');
        repeatParams.push(`%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`, `%${patientSearch}%`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const repeatWhereClause = `WHERE ${repeatConditions.join(' AND ')}`;
    const consultationFrom = `FROM tbl_consultations c
        JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
        ${getAppointmentPatientJoin()}
        JOIN master_users d ON d.id = c.doctor_id
        JOIN master_clinic_branches b ON b.id = a.fk_branch_id
        JOIN master_treatments t ON t.id = a.fk_treatment_id
        JOIN master_slots s ON s.id = a.fk_slot_id
        LEFT JOIN tbl_doctor_slot_time_overrides sto
          ON sto.fk_branch_id = a.fk_branch_id
         AND sto.fk_slot_id = a.fk_slot_id
         AND sto.appointment_date = a.appointment_date
         AND sto.status = 'ACTIVE'
        JOIN tbl_medical_prescription_pricing mpp ON mpp.consultation_id = c.id
        ${whereClause}`;
    const repeatFrom = `FROM tbl_bills b
        JOIN master_users p ON p.id = b.patient_id
        LEFT JOIN master_clinic_branches br ON br.id = b.fk_branch_id
        LEFT JOIN tbl_consultations c ON c.id = b.consultation_id
        LEFT JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
        LEFT JOIN master_users d ON d.id = c.doctor_id
        LEFT JOIN master_treatments t ON t.id = a.fk_treatment_id
        ${repeatWhereClause}`;
    const timelineSql = `SELECT 'CONSULTATION' AS record_type, c.id AS record_id,
            GREATEST(
                COALESCE(mpp.updated_at, c.updated_at, c.created_at, a.appointment_date),
                COALESCE((
                    SELECT MAX(bp.collected_at)
                    FROM tbl_bills activity_bill
                    JOIN tbl_bill_payments bp ON bp.bill_id = activity_bill.id
                    WHERE activity_bill.consultation_id = c.id
                      AND activity_bill.bill_type = 'MEDICATION'
                      AND activity_bill.status = 'ACTIVE'
                      AND bp.status = 'SUCCESS'
                ), '1000-01-01 00:00:00')
            ) AS event_at
        ${consultationFrom}
        UNION ALL
        SELECT 'MEDICINE_PURCHASE' AS record_type, b.id AS record_id,
            GREATEST(
                COALESCE(b.updated_at, b.created_at),
                COALESCE((
                    SELECT MAX(bp.collected_at)
                    FROM tbl_bill_payments bp
                    WHERE bp.bill_id = b.id
                      AND bp.status = 'SUCCESS'
                ), '1000-01-01 00:00:00')
            ) AS event_at
        ${repeatFrom}`;
    const timelineParams = [...params, ...repeatParams];
    const countRows = await query(`SELECT COUNT(*) AS total FROM (${timelineSql}) priced_history`, timelineParams);
    const total = Number(countRows[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(page, totalPages);
    const offset = (currentPage - 1) * pageSize;
    const timeline = await query(
        `SELECT * FROM (${timelineSql}) priced_history
         ORDER BY event_at DESC, record_type ASC, record_id DESC
         LIMIT ${pageSize} OFFSET ${offset}`,
        timelineParams
    );
    const consultationIds = timeline
        .filter((item) => item.record_type === 'CONSULTATION')
        .map((item) => Number(item.record_id));
    const repeatBillIds = timeline
        .filter((item) => item.record_type === 'MEDICINE_PURCHASE')
        .map((item) => Number(item.record_id));

    const [rows, repeatRows] = await Promise.all([
        consultationIds.length > 0 ? query(
            `SELECT
                c.id AS consultation_id,
                c.appointment_id,
                a.fk_branch_id,
                c.workflow_status,
            c.dispense_cancellation,
                c.sent_to_medical_at,
                c.medication_duration_days,
                c.symptoms,
                c.treatment_advice,
                c.created_at,
                c.updated_at,
                a.auid,
                ${getAppointmentPatientColumns()},
                d.full_name AS doctor_name,
                d.id AS doctor_id,
                a.appointment_date,
                a.current_token_number AS token_number,
                a.original_token_number,
                a.current_token_number,
                a.status AS appointment_status,
                b.branch_name,
                t.treatment_name,
                s.slot_name,
                COALESCE(sto.override_start_time, s.start_time) AS start_time,
                COALESCE(sto.override_end_time, s.end_time) AS end_time
             ${consultationFrom}
             AND c.id IN (${consultationIds.map(() => '?').join(',')})`,
            [...params, ...consultationIds]
        ) : [],
        repeatBillIds.length > 0 ? query(
            `SELECT
                b.id AS bill_id,
                b.bill_number,
                b.consultation_id,
                b.patient_id,
                b.fk_branch_id,
                b.total_amount,
                b.paid_amount,
                b.pending_amount,
                b.payment_status,
                b.remark,
                b.delivery_mode,
                b.delivery_details_json,
                b.created_at,
                b.updated_at,
                p.full_name AS patient_full_name,
                p.mobile_no AS patient_mobile_no,
                p.uuid AS patient_uuid,
                p.age AS patient_age,
                p.date_of_birth AS patient_date_of_birth,
                p.gender AS patient_gender,
                br.branch_name,
                c.doctor_id,
                d.full_name AS doctor_name,
                t.treatment_name
             ${repeatFrom}
             AND b.id IN (${repeatBillIds.map(() => '?').join(',')})`,
            [...repeatParams, ...repeatBillIds]
        ) : [],
    ]);
    const repeatItemRows = repeatBillIds.length > 0
        ? await query(
            `SELECT id AS bill_item_id, bill_id, consultation_medication_id, item_type, item_name, quantity, unit_price, amount
             FROM tbl_bill_items
             WHERE bill_id IN (${repeatBillIds.map(() => '?').join(',')})
             ORDER BY id ASC`,
            repeatBillIds
        )
        : [];
    const repeatItemsByBillId = new Map();
    repeatItemRows.forEach((item) => {
        const billItems = repeatItemsByBillId.get(item.bill_id) || [];
        billItems.push(item);
        repeatItemsByBillId.set(item.bill_id, billItems);
    });

    const prescriptionData = await attachAccountDuesToItems(
        await Promise.all(rows.map(buildMedicalPrescriptionListItem)),
        rows,
        { branchId: req.selectedBranchId || branchId }
    );
    const medicationBillRows = consultationIds.length > 0
        ? await query(
            `SELECT
                consultation_id,
                id AS bill_id,
                bill_number,
                total_amount,
                paid_amount,
                pending_amount,
                payment_status
             FROM tbl_bills
             WHERE bill_type = 'MEDICATION'
               AND status = 'ACTIVE'
               AND consultation_id IN (${consultationIds.map(() => '?').join(',')})`,
            consultationIds
        )
        : [];
    const medicationBillsByConsultationId = new Map(
        medicationBillRows.map((bill) => [Number(bill.consultation_id), bill])
    );
    const medicationBillDetails = await Promise.all(
        medicationBillRows.map((bill) => getBillDetailById(bill.bill_id))
    );
    const medicationBillDetailsById = new Map(
        medicationBillDetails
            .filter(Boolean)
            .map((bill) => [Number(bill.bill_id), bill])
    );
    const paymentSummaries = await getMedicationPaymentSummaries({
        consultationIds,
        billIds: repeatRows.map((row) => Number(row.bill_id)).filter(Boolean),
    });
    prescriptionData.forEach((item) => {
        const bill = medicationBillsByConsultationId.get(Number(item.consultation_id));
        if (bill) {
            const billDetail = medicationBillDetailsById.get(Number(bill.bill_id));
            item.medication_bill = {
                ...billDetail,
                ...bill,
                ...(paymentSummaries.byConsultationId.get(Number(item.consultation_id)) || {
                    cash_amount: 0,
                    online_amount: 0,
                    payment_mode: null,
                }),
                payments: billDetail?.payments || [],
                previous_pending_settlements: billDetail?.previous_pending_settlements || [],
                payment_breakdown: billDetail?.payment_breakdown || null,
                payment_allocation: billDetail?.payment_allocation || null,
            };
        }
    });

    const repeatBillDetails = await Promise.all(
        repeatRows.map((row) => getBillDetailById(row.bill_id))
    );
    const repeatBillDetailsById = new Map(
        repeatBillDetails
            .filter(Boolean)
            .map((bill) => [Number(bill.bill_id), bill])
    );

    const repeatData = repeatRows.map((row) => {
        const isDirectMedicine = !row.consultation_id || /Medical Only/i.test(row.remark || '');
        const billItems = repeatItemsByBillId.get(row.bill_id) || [];
        const billDetail = repeatBillDetailsById.get(Number(row.bill_id));
        const { medications: medicineItems, tests: billTests } = partitionMedicinePurchaseItems(billItems);
        const courierItem = billItems.find((item) => String(item.item_name || '').toLowerCase() === 'courier charge');
        let deliveryDetails = null;
        try {
            deliveryDetails = row.delivery_details_json
                ? (typeof row.delivery_details_json === 'string' ? JSON.parse(row.delivery_details_json) : row.delivery_details_json)
                : null;
        } catch (_error) {
            deliveryDetails = null;
        }

        return {
            record_type: isDirectMedicine ? 'DIRECT_MEDICINE' : 'REPEAT_MEDICINE',
            is_direct_medicine: isDirectMedicine,
            is_repeat_medicine: true,
            bill_id: row.bill_id,
            consultation_id: `repeat-${row.bill_id}`,
            doctor_name: row.doctor_name,
            doctor_id: row.doctor_id,
            patient: {
                patient_id: row.patient_id,
                full_name: row.patient_full_name,
                mobile_no: row.patient_mobile_no,
                uuid: row.patient_uuid,
                age: row.patient_age,
                gender: row.patient_gender,
            },
            appointment: {
                auid: row.bill_number,
                appointment_date: row.created_at,
                slot_name: isDirectMedicine ? 'Direct Medicine' : 'Repeat Medicine',
                branch_name: row.branch_name,
                token_number: null,
                display_token_display: 'Repeat',
            },
            prescription: {
                medications: medicineItems.map((item, index) => ({
                    consultation_medication_id: item.consultation_medication_id || `repeat-${row.bill_id}-${index}`,
                    medicine_type: 'TEXT',
                    medicine_value: item.item_name,
                    added_by_role: item.item_type === 'ADDITIONAL_MEDICATION' ? 'MEDICAL' : 'DOCTOR',
                })),
                tests: billTests,
                pricing: {
                    total_amount: row.total_amount,
                    remark: row.remark,
                    medications: medicineItems.map((item, index) => ({
                        consultation_medication_id: item.consultation_medication_id || `repeat-${row.bill_id}-${index}`,
                        medicine_value: item.item_name,
                        amount: item.amount,
                        dispense_status: 'ACTIVE',
                    })),
                },
                courier_charge: courierItem?.amount || 0,
                delivery_mode: row.delivery_mode,
                delivery_details: deliveryDetails,
                payment_status: row.payment_status,
                paid_amount: row.paid_amount,
                pending_amount: row.pending_amount,
            },
            medication_bill: {
                ...billDetail,
                bill_id: row.bill_id,
                bill_number: row.bill_number,
                total_amount: row.total_amount,
                paid_amount: row.paid_amount,
                pending_amount: row.pending_amount,
                payment_status: row.payment_status,
                ...(paymentSummaries.byBillId.get(Number(row.bill_id)) || {
                    cash_amount: 0,
                    online_amount: 0,
                    payment_mode: null,
                }),
                payments: billDetail?.payments || [],
                previous_pending_settlements: billDetail?.previous_pending_settlements || [],
                payment_breakdown: billDetail?.payment_breakdown || null,
                payment_allocation: billDetail?.payment_allocation || null,
            },
            updated_at: row.updated_at,
            created_at: row.created_at,
        };
    });
    const repeatWithDues = await attachAccountDuesToItems(repeatData, repeatRows, {
        branchId: req.selectedBranchId || branchId,
    });
    const prescriptionsById = new Map(
        prescriptionData.map((item) => [Number(item.consultation_id), item])
    );
    const medicinePurchasesById = new Map(
        repeatWithDues.map((item) => [Number(item.bill_id), item])
    );
    const data = timeline.map((event) => (
        event.record_type === 'CONSULTATION'
            ? prescriptionsById.get(Number(event.record_id))
            : medicinePurchasesById.get(Number(event.record_id))
    )).filter(Boolean);

    return res.status(200).json({
        success: true,
        message: 'Priced medical prescriptions fetched successfully',
        data,
        meta: {
            page: currentPage,
            page_size: pageSize,
            total,
            total_pages: totalPages,
            filters: {
                pricing_status: 'priced',
                branch_id: branchId,
                appointment_date: appointmentDate,
                patient_search: patientSearch,
            },
        },
    });
});

const getMedicalPrescription = asyncHandler(async (req, res) => {
    const consultationId = toPositiveInt(req.params.consultation_id);
    if (!consultationId) {
        throw new AppError('Valid consultation_id is required', 400);
    }

    const detail = await getMedicalPrescriptionDetail(consultationId, req.selectedBranchId || null);
    if (!detail) {
        throw new AppError('Prescription not found', 404);
    }

    const accountDues = detail.patient_id
        ? await getPatientMedicationOutstanding({
            patientId: detail.patient_id,
            branchId: req.selectedBranchId || detail.fk_branch_id || null,
            excludeConsultationIds: [consultationId],
        })
        : summarizeOutstandingBills([]);

    return res.status(200).json({
        success: true,
        message: 'Medical prescription fetched successfully',
        data: {
            ...detail,
            account_dues: accountDues,
        },
    });
});

const getPatientLastCourierDelivery = asyncHandler(async (req, res) => {
    const patientId = toPositiveInt(req.params.patient_id);
    if (!patientId) {
        throw new AppError('Valid patient_id is required', 400);
    }

    const delivery = await getLastCourierDelivery({
        patientId,
        branchId: req.selectedBranchId || null,
    });

    return res.status(200).json({
        success: true,
        message: delivery ? 'Last courier address fetched successfully' : 'No saved courier address found',
        data: delivery,
    });
});

const saveMedicalPrescriptionPricing = asyncHandler(async (req, res) => {
    const consultationId = toPositiveInt(req.params.consultation_id || req.body?.consultation_id);
    const remark = req.body?.remark ? String(req.body.remark).trim() : null;
    const medications = Array.isArray(req.body?.medications) ? req.body.medications : null;
    const additionalMedications = Array.isArray(req.body?.additional_medications) ? req.body.additional_medications : [];
    const submittedTests = Array.isArray(req.body?.tests) ? req.body.tests : null;
    const processAfterSave = toBoolean(req.body?.process_after_save);
    const receivedCorrection = req.body?.received_correction || null;
    const submittedDiscounts = normalizeDiscounts(req.body?.discounts);
    const submittedDelivery = req.body?.delivery && typeof req.body.delivery === 'object' && !Array.isArray(req.body.delivery)
        ? req.body.delivery
        : null;
    const payment = normalizeMedicalPaymentPayload(req.body?.payment);
    const submittedRequestKey = String(
        req.get('Idempotency-Key') || req.body?.request_key || randomUUID()
    ).trim().slice(0, 100);
    const requestKey = submittedRequestKey || randomUUID();

    if (!consultationId) {
        throw new AppError('Valid consultation_id is required', 400);
    }

    if (!medications) {
        throw new AppError('medications array is required', 400);
    }

    if (payment && !processAfterSave) {
        throw new AppError('payment can only be submitted when process_after_save is true', 400);
    }

    const normalizedAdditionalItems = additionalMedications.map((item, index) => {
        const medicineValue = String(item?.medicine_value || '').trim();
        const amount = toPositiveAmount(item?.amount);
        const consultationMedicationId = item?.consultation_medication_id ? toPositiveInt(item.consultation_medication_id) : null;

        if (!medicineValue) {
            throw new AppError(`additional_medications[${index}].medicine_value is required`, 400);
        }

        if (amount === null) {
            throw new AppError(`additional_medications[${index}].amount must be a valid non-negative number`, 400);
        }

        return {
            consultation_medication_id: consultationMedicationId,
            medicine_value: medicineValue,
            amount,
        };
    });

    let finalizedBillId = null;
    let finalizedPaymentStatus = null;
    let finalizedPaymentAllocation = null;
    let replayedRequest = false;

    await withTransaction(async (connection) => {
        const [consultationRows] = await connection.execute(
            `SELECT id, workflow_status
             FROM tbl_consultations
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [consultationId]
        );

        if (consultationRows.length === 0) {
            throw new AppError('Prescription not found', 404);
        }

        if (consultationRows[0].workflow_status === 'DISPENSE_CANCELLED') throw new AppError('Dispensing has been cancelled; this prescription cannot be priced or processed', 409);

        if (receivedCorrection && (consultationRows[0].workflow_status !== 'PROCESSED_BY_MEDICAL' || processAfterSave || payment)) {
            throw new AppError('Received correction is only allowed through Save Changes on a completed prescription', 400);
        }

        try {
            await connection.execute(
                `INSERT INTO tbl_medical_dispensing_requests
                 (consultation_id, request_key, request_type, created_by)
                 VALUES (?, ?, ?, ?)`,
                [consultationId, requestKey, processAfterSave ? 'PROCESS' : 'SAVE', req.user.id]
            );
        } catch (error) {
            if (error?.code === 'ER_DUP_ENTRY') {
                replayedRequest = true;
                return;
            }
            throw error;
        }

        const [paidBillRows] = await connection.execute(
            `SELECT id
             FROM tbl_bills
             WHERE consultation_id = ?
               AND bill_type = 'MEDICATION'
               AND status = 'ACTIVE'
               AND (payment_status = 'PAID' OR paid_amount > 0)
             LIMIT 1
             FOR UPDATE`,
            [consultationId]
        );

        ensureDispensingMutationAllowed({
            workflowStatus: consultationRows[0].workflow_status,
            hasPaidBill: paidBillRows.length > 0,
        });

        const [existingPricingRows] = await connection.execute(
            `SELECT id, delivery_mode, courier_charge, delivery_details_json
             FROM tbl_medical_prescription_pricing
             WHERE consultation_id = ?
             LIMIT 1
             FOR UPDATE`,
            [consultationId]
        );

        const [prescribedMedications] = await connection.execute(
            `SELECT id AS consultation_medication_id, medicine_value
             FROM tbl_consultation_medications
             WHERE consultation_id = ?
               AND added_by_role = 'DOCTOR'
             ORDER BY id ASC
             FOR UPDATE`,
            [consultationId]
        );

        let pricingId = existingPricingRows[0]?.id || null;
        let existingItems = [];

        if (pricingId) {
            [existingItems] = await connection.execute(
                `SELECT
                    mpi.id AS pricing_item_id,
                    mpi.consultation_medication_id,
                    mpi.medicine_value,
                    mpi.amount,
                    mpi.dispense_status,
                    mpi.void_reason,
                    mpi.voided_by,
                    mpi.voided_at,
                    mpi.version
                 FROM tbl_medical_prescription_pricing_items mpi
                 JOIN tbl_consultation_medications cm
                   ON cm.id = mpi.consultation_medication_id
                  AND cm.consultation_id = ?
                  AND cm.added_by_role = 'DOCTOR'
                 WHERE mpi.pricing_id = ?
                 ORDER BY mpi.id ASC
                 FOR UPDATE`,
                [consultationId, pricingId]
            );
        }

        const normalizedItems = validatePrescribedDispensingItems({
            submittedItems: medications,
            prescribedMedications,
            existingItems,
        });

        const [testRows] = await connection.execute(
            `SELECT
                id AS consultation_test_id,
                test_name,
                amount,
                COALESCE(dispense_status, 'ACTIVE') AS dispense_status,
                void_reason,
                COALESCE(version, 1) AS version
             FROM tbl_consultation_tests
             WHERE consultation_id = ?
             ORDER BY id ASC
             FOR UPDATE`,
            [consultationId]
        );

        const normalizedTests = submittedTests
            ? validatePrescribedTests({
                submittedTests,
                prescribedTests: testRows,
            })
            : testRows.map((row) => ({
                consultation_test_id: row.consultation_test_id,
                test_name: row.test_name,
                amount: row.amount,
                dispense_status: row.dispense_status || 'ACTIVE',
                void_reason: row.dispense_status === 'VOID' ? row.void_reason || null : null,
            }));

        const existingPricing = existingPricingRows[0] || null;
        let existingDeliveryDetails = {};
        try {
            existingDeliveryDetails = typeof existingPricing?.delivery_details_json === 'string'
                ? JSON.parse(existingPricing.delivery_details_json)
                : (existingPricing?.delivery_details_json || {});
        } catch {
            existingDeliveryDetails = {};
        }
        const deliveryMode = submittedDelivery
            ? (String(submittedDelivery.delivery_mode || 'HAND_DELIVERY').trim().toUpperCase() === 'COURIER' ? 'COURIER' : 'HAND_DELIVERY')
            : (String(existingPricing?.delivery_mode || 'HAND_DELIVERY').toUpperCase() === 'COURIER' ? 'COURIER' : 'HAND_DELIVERY');
        const courierCharge = deliveryMode === 'COURIER'
            ? toPositiveAmount(submittedDelivery ? submittedDelivery.courier_charge || 0 : existingPricing?.courier_charge || 0)
            : 0;
        const deliveryDetails = submittedDelivery ? {
            courier_address: submittedDelivery.courier_address ? String(submittedDelivery.courier_address).trim() : null,
            tracking_no: submittedDelivery.tracking_no ? String(submittedDelivery.tracking_no).trim() : null,
            delivery_remark: submittedDelivery.delivery_remark ? String(submittedDelivery.delivery_remark).trim() : null,
        } : existingDeliveryDetails;
        if (courierCharge === null) {
            throw new AppError('delivery.courier_charge must be a valid non-negative number', 400);
        }
        if (deliveryMode === 'COURIER' && !String(deliveryDetails.courier_address || '').trim()) {
            throw new AppError('Courier address is required for courier delivery', 400);
        }

        const dispensingSubtotal = calculateDispensingTotal({
            prescribedItems: normalizedItems,
            additionalItems: normalizedAdditionalItems,
            tests: normalizedTests,
        });
        const totalAmount = Number((dispensingSubtotal + Number(courierCharge || 0)).toFixed(2));
        const medicineGross = calculateDispensingTotal({
            prescribedItems: normalizedItems,
            additionalItems: normalizedAdditionalItems,
            tests: [],
        });
        const testGross = calculateDispensingTotal({ prescribedItems: [], additionalItems: [], tests: normalizedTests });
        const effectiveDiscounts = submittedDiscounts === null
            ? null
            : submittedDiscounts;
        for (const discount of effectiveDiscounts || []) {
            if (!['MEDICINE', 'TEST', 'COURIER'].includes(discount.category)) {
                throw new AppError('Regular dispensing supports only MEDICINE, TEST and COURIER discounts', 400);
            }
            const eligibleGross = discount.category === 'TEST'
                ? testGross
                : discount.category === 'COURIER'
                    ? Number(courierCharge || 0)
                    : medicineGross;
            if (discount.amount > eligibleGross) {
                throw new AppError(`${discount.category.toLowerCase()} discount cannot exceed ₹${eligibleGross.toFixed(2)}`, 400);
            }
        }
        const discountsJson = effectiveDiscounts === null ? null : JSON.stringify(effectiveDiscounts);

        if (existingPricingRows.length > 0) {
            await connection.execute(
                `UPDATE tbl_medical_prescription_pricing
                 SET total_amount = ?,
                     remark = ?,
                     discounts_json = COALESCE(?, discounts_json),
                     delivery_mode = ?,
                     courier_charge = ?,
                     delivery_details_json = ?,
                     updated_by = ?
                 WHERE id = ?`,
                [totalAmount, remark, discountsJson, deliveryMode, courierCharge,
                    JSON.stringify(deliveryDetails), req.user.id, pricingId]
            );
        } else {
            const [insertPricing] = await connection.execute(
                `INSERT INTO tbl_medical_prescription_pricing
                 (consultation_id, total_amount, remark, discounts_json, delivery_mode, courier_charge,
                  delivery_details_json, created_by, updated_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [consultationId, totalAmount, remark, discountsJson || JSON.stringify([]), deliveryMode,
                    courierCharge, JSON.stringify(deliveryDetails), req.user.id, req.user.id]
            );
            pricingId = insertPricing.insertId;
        }

        for (const item of normalizedItems) {
            const existing = item.existing;
            const eventType = resolveDispensingEventType({
                existing,
                amount: item.amount,
                dispenseStatus: item.dispense_status,
                voidReason: item.void_reason,
            });
            let pricingItemId = existing?.pricing_item_id || null;

            console.log('[MEDICAL_EDIT_DEBUG]', {
                consultation_medication_id: item.consultation_medication_id,
                submittedAmount: item.amount,
                existingAmount: existing?.amount,
                existingVersion: existing?.version,
                eventType,
                hasPricingItemId: !!pricingItemId,
                willUpdate: !!(existing && eventType),
                willInsert: !existing,
            });

            if (existing && eventType) {
                const [updateResult] = await connection.execute(
                    `UPDATE tbl_medical_prescription_pricing_items
                     SET amount = ?,
                         medicine_value = ?,
                         dispense_status = ?,
                         void_reason = ?,
                         voided_by = CASE WHEN ? = 'VOID' THEN ? ELSE NULL END,
                         voided_at = CASE WHEN ? = 'VOID' THEN NOW() ELSE NULL END,
                         version = version + 1
                     WHERE id = ?
                       AND version = ?`,
                    [
                        item.amount,
                        item.medicine_value,
                        item.dispense_status,
                        item.void_reason,
                        item.dispense_status,
                        req.user.id,
                        item.dispense_status,
                        existing.pricing_item_id,
                        existing.version,
                    ]
                );

                if (updateResult.affectedRows !== 1) {
                    throw new AppError(`Medication ${item.consultation_medication_id} was changed by another user. Please reload.`, 409);
                }
            } else if (!existing) {
                const [insertItem] = await connection.execute(
                    `INSERT INTO tbl_medical_prescription_pricing_items
                     (pricing_id, consultation_medication_id, medicine_value, amount,
                      dispense_status, void_reason, voided_by, voided_at, version)
                     VALUES (?, ?, ?, ?, ?, ?,
                             CASE WHEN ? = 'VOID' THEN ? ELSE NULL END,
                             CASE WHEN ? = 'VOID' THEN NOW() ELSE NULL END, 1)`,
                    [
                        pricingId,
                        item.consultation_medication_id,
                        item.medicine_value,
                        item.amount,
                        item.dispense_status,
                        item.void_reason,
                        item.dispense_status,
                        req.user.id,
                        item.dispense_status,
                    ]
                );
                pricingItemId = insertItem.insertId;
            }

            if (eventType) {
                await connection.execute(
                    `INSERT INTO tbl_medical_dispensing_item_events
                     (pricing_item_id, consultation_id, consultation_medication_id, medicine_value,
                      event_type, old_amount, new_amount, old_status, new_status, reason,
                      actor_user_id, actor_role, request_key)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        pricingItemId,
                        consultationId,
                        item.consultation_medication_id,
                        item.medicine_value,
                        eventType,
                        existing?.amount ?? null,
                        item.amount,
                        existing?.dispense_status || null,
                        item.dispense_status,
                        item.void_reason,
                        req.user.id,
                        req.user.role_code,
                        requestKey,
                    ]
                );
            }
        }

        await saveAdditionalMedications({
            connection, consultationId, pricingId, items: normalizedAdditionalItems,
        });

        if (submittedTests) {
            for (const test of normalizedTests) {
                const [updateTest] = await connection.execute(
                    `UPDATE tbl_consultation_tests
                     SET dispense_status = ?,
                         void_reason = ?,
                         voided_by = CASE WHEN ? = 'VOID' THEN ? ELSE NULL END,
                         voided_at = CASE WHEN ? = 'VOID' THEN NOW() ELSE NULL END,
                         version = version + 1
                     WHERE id = ?
                       AND consultation_id = ?
                       AND version = ?`,
                    [
                        test.dispense_status,
                        test.void_reason,
                        test.dispense_status,
                        req.user.id,
                        test.dispense_status,
                        test.consultation_test_id,
                        consultationId,
                        test.existing_version,
                    ]
                );

                if (updateTest.affectedRows !== 1) {
                    throw new AppError(`Test ${test.consultation_test_id} was changed by another user. Please reload.`, 409);
                }
            }
        }

        if (!processAfterSave) {
            const [existingBillRows] = await connection.execute(
                `SELECT id
                 FROM tbl_bills
                 WHERE consultation_id = ?
                   AND bill_type = 'MEDICATION'
                   AND status = 'ACTIVE'
                 LIMIT 1
                 FOR UPDATE`,
                [consultationId]
            );

            if (existingBillRows.length > 0) {
                const refreshedBill = await createMedicationBillFromConsultation({
                    connection,
                    consultationId,
                    createdByUserId: req.user.id,
                });
                finalizedBillId = refreshedBill.billId;
                if (receivedCorrection) {
                    await correctMedicalReceivedAmount({ connection, billId: finalizedBillId,
                        received: receivedCorrection.amount, expectedPaid: receivedCorrection.expected_paid_amount,
                        userId: req.user.id, requestKey });
                }
            } else if (receivedCorrection) {
                throw new AppError('Existing medicine bill not found for correction', 409);
            }
        }

        if (processAfterSave) {
            const finalized = await finalizeMedicalPrescription({
                connection,
                consultationId,
                medicalUserId: req.user.id,
                payment,
            });

            finalizedBillId = finalized.billId;
            finalizedPaymentStatus = finalized.paymentStatus;
            finalizedPaymentAllocation = finalized.paymentAllocation || null;
        }
    });

    if (replayedRequest && processAfterSave) {
        const existingBillRows = await query(
            `SELECT id
             FROM tbl_bills
             WHERE consultation_id = ?
               AND bill_type = 'MEDICATION'
               AND status = 'ACTIVE'
             LIMIT 1`,
            [consultationId]
        );
        finalizedBillId = existingBillRows[0]?.id || null;
    }

    const detail = await getMedicalPrescriptionDetail(consultationId, req.selectedBranchId || null);
    const bill = finalizedBillId ? await getBillDetailById(finalizedBillId) : null;

    if (processAfterSave && !replayedRequest) {
        await notifyMedicalPrescriptionProcessed({ consultationId, detail });
    }

    return res.status(200).json({
        success: true,
        message: replayedRequest
            ? 'Dispensing request already completed'
            : processAfterSave
            ? 'Medical prescription priced, processed and payment updated successfully'
            : 'Medical prescription pricing saved successfully',
        data: {
            ...detail,
            bill,
            payment_status: finalizedPaymentStatus,
            payment_allocation: finalizedPaymentAllocation,
        },
    });
});

const processMedicalPrescription = asyncHandler(async (req, res) => {
    const consultationId = toPositiveInt(req.params.consultation_id);
    if (!consultationId) {
        throw new AppError('Valid consultation_id is required', 400);
    }

    let finalizedBillId = null;

    await withTransaction(async (connection) => {
        const finalized = await finalizeMedicalPrescription({
            connection,
            consultationId,
            medicalUserId: req.user.id,
        });
        finalizedBillId = finalized.billId;
    });

    const detail = await getMedicalPrescriptionDetail(consultationId, req.selectedBranchId || null);
    const bill = finalizedBillId ? await getBillDetailById(finalizedBillId) : null;
    await notifyMedicalPrescriptionProcessed({ consultationId, detail });

    return res.status(200).json({
        success: true,
        message: 'Prescription processed successfully',
        data: {
            ...detail,
            bill,
        },
    });
});

const downloadMedicalProductImportTemplate = asyncHandler(async (_req, res) => {
    const buffer = await createMedicalProductTemplateWorkbook();

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="medical_products_import_template.xlsx"');
    return res.status(200).send(Buffer.from(buffer));
});

const importMedicalProducts = asyncHandler(async (req, res) => {
    if (!req.file?.buffer) {
        throw new AppError('Excel file is required', 400);
    }

    const result = await importMedicalProductsFromWorkbook(req.file.buffer);

    return res.status(200).json({
        success: true,
        message: 'Medical products import completed',
        data: {
            ...result,
            total_skipped_rows: result.skipped_rows.length,
        },
    });
});

const listMedicalProductMasters = asyncHandler(async (req, res) => {
    const result = await listMedicalProducts({
        sortBy: req.query.sort_by || 'product',
        sortOrder: req.query.sort_order || 'asc',
        page: req.query.page,
        limit: req.query.limit,
        search: req.query.search,
        sourceType: req.query.source_type,
        status: req.query.status,
    });

    return res.status(200).json({
        success: true,
        message: 'Medical products fetched successfully',
        data: result.rows,
        pagination: result.pagination,
    });
});

const getMedicalProductMasterSummary = asyncHandler(async (_req, res) => {
    const summary = await getMedicalProductSummary();

    return res.status(200).json({
        success: true,
        message: 'Medical product summary fetched successfully',
        data: summary,
    });
});

const getMedicalProductMaster = asyncHandler(async (req, res) => {
    const productId = toPositiveInt(req.params.id);
    if (!productId) {
        throw new AppError('Valid product id is required', 400);
    }

    const product = await getMedicalProductById(productId);
    if (!product) {
        throw new AppError('Medical product not found', 404);
    }

    return res.status(200).json({
        success: true,
        message: 'Medical product fetched successfully',
        data: product,
    });
});

const createMedicalProductMaster = asyncHandler(async (req, res) => {
    const product = await createMedicalProduct(req.body);

    return res.status(201).json({
        success: true,
        message: 'Medical product created successfully',
        data: product,
    });
});

const updateMedicalProductMaster = asyncHandler(async (req, res) => {
    const productId = toPositiveInt(req.params.id);
    if (!productId) {
        throw new AppError('Valid product id is required', 400);
    }

    const product = await updateMedicalProduct(productId, req.body);

    return res.status(200).json({
        success: true,
        message: 'Medical product updated successfully',
        data: product,
    });
});

const deleteMedicalProductMaster = asyncHandler(async (req, res) => {
    const productId = toPositiveInt(req.params.id);
    if (!productId) {
        throw new AppError('Valid product id is required', 400);
    }

    const product = await deleteMedicalProduct(productId);

    return res.status(200).json({
        success: true,
        message: 'Medical product deleted successfully',
        data: product,
    });
});

module.exports = {
    cancelCourierDraft,
    cancelMedicalDispense,
    buildMedicalPrescriptionListItemResponse,
    listRepeatMedicinePatients,
    getRepeatMedicineLastPrescription,
    createRepeatMedicineBillController,
    listRepeatMedicineTests,
    listMedicalPrescriptions,
    listPricedMedicalPrescriptions,
    getMedicalPrescription,
    getPatientLastCourierDelivery,
    saveMedicalPrescriptionPricing,
    processMedicalPrescription,
    downloadMedicalProductImportTemplate,
    importMedicalProducts,
    listMedicalProductMasters,
    getMedicalProductMasterSummary,
    getMedicalProductMaster,
    createMedicalProductMaster,
    updateMedicalProductMaster,
    deleteMedicalProductMaster,
};
