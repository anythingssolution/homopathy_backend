const { buildTimestampDateRangeScope, query } = require('../shared');
const { buildAgeDisplaySql } = require('../../../utils/age');

const getPendingCourierRows = (filters) => {
    const { whereClause, params } = buildTimestampDateRangeScope({
        alias: 'mpp', column: 'updated_at', branchAlias: 'a',
        fromDate: filters.fromDate, toDate: filters.toDate, branchId: filters.branchId, branchIds: filters.branchIds,
    });
    return query(`SELECT c.id AS consultation_id, c.appointment_id,
            DATE_FORMAT(a.appointment_date, '%Y-%m-%d') AS appointment_date,
            a.fk_patient_id, a.fk_branch_id, a.auid, p.uuid AS patient_uuid,
            COALESCE(fm.full_name, p.full_name) AS patient_full_name, p.mobile_no AS patient_mobile_no,
            br.branch_name, d.full_name AS doctor_name, mpp.updated_at AS booked_at,
            NULLIF(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(mpp.delivery_details_json, '$.courier_address'))), 'null'), '') AS courier_address,
            NULLIF(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(mpp.delivery_details_json, '$.tracking_no'))), 'null'), '') AS tracking_no,
            NULLIF(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(mpp.delivery_details_json, '$.courier_partner'))), 'null'), '') AS courier_partner,
            NULLIF(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(mpp.delivery_details_json, '$.delivery_remark'))), 'null'), '') AS delivery_remark,
            (SELECT COUNT(*) FROM tbl_medical_prescription_pricing_items item
             WHERE item.pricing_id = mpp.id AND item.dispense_status = 'ACTIVE') AS medicine_count,
            (SELECT GROUP_CONCAT(item.medicine_value ORDER BY item.id SEPARATOR ', ')
             FROM tbl_medical_prescription_pricing_items item
             WHERE item.pricing_id = mpp.id AND item.dispense_status = 'ACTIVE') AS medicine_names
        FROM tbl_medical_prescription_pricing mpp
        JOIN tbl_consultations c ON c.id = mpp.consultation_id
        JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
        JOIN master_users p ON p.id = a.fk_patient_id
        JOIN master_clinic_branches br ON br.id = a.fk_branch_id
        LEFT JOIN tbl_patient_family_members fm ON fm.id = a.fk_patient_family_member_id
        LEFT JOIN master_users d ON d.id = c.doctor_id
        ${whereClause}
          AND mpp.delivery_mode = 'COURIER' AND c.workflow_status = 'READY_FOR_MEDICAL'
          AND a.is_active = 1 AND a.status <> 'Cancelled'
          AND NOT EXISTS (SELECT 1 FROM tbl_bills b
              WHERE b.consultation_id = c.id AND b.appointment_id = a.appointment_id
                AND b.bill_type = 'MEDICATION' AND b.status = 'ACTIVE')`, params);
};

const getCourierRegisterReport = async (filters) => {
    const { whereClause, params } = buildTimestampDateRangeScope({
        alias: 'b',
        column: 'created_at',
        fromDate: filters.fromDate,
        toDate: filters.toDate,
        branchAlias: 'b',
        branchId: filters.branchId,
        branchIds: filters.branchIds,
    });

    const pending = await getPendingCourierRows(filters);
    const dispensed = await query(
        `SELECT
            b.id AS bill_id,
            b.bill_number,
            b.appointment_id,
            DATE_FORMAT(a.appointment_date, '%Y-%m-%d') AS appointment_date,
            b.consultation_id,
            b.patient_id AS fk_patient_id,
            b.fk_branch_id,
            b.gross_amount,
            b.discount_amount,
            b.total_amount,
            b.paid_amount,
            b.pending_amount,
            b.payment_status,
            b.remark AS bill_remark,
            b.delivery_mode,
            b.created_at AS booked_at,
            CASE WHEN c.appointment_id = b.appointment_id THEN c.medical_processed_at END AS dispensed_at,
            NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(b.delivery_details_json, '$.courier_address'))), '') AS courier_address,
            CASE
                WHEN LOWER(TRIM(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(b.delivery_details_json, '$.tracking_no')), ''))) IN ('', 'null', 'undefined') THEN NULL
                ELSE TRIM(JSON_UNQUOTE(JSON_EXTRACT(b.delivery_details_json, '$.tracking_no')))
            END AS tracking_no,
            NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(b.delivery_details_json, '$.courier_partner'))), '') AS courier_partner,
            NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(b.delivery_details_json, '$.delivery_remark'))), '') AS delivery_remark,
            COALESCE(fm.full_name, p.full_name) AS patient_full_name,
            p.mobile_no AS patient_mobile_no,
            p.uuid AS patient_uuid,
            COALESCE(fm.age, p.age) AS patient_age,
            COALESCE(fm.date_of_birth, p.date_of_birth) AS patient_date_of_birth,
            ${buildAgeDisplaySql('COALESCE(fm.date_of_birth, p.date_of_birth)', 'COALESCE(fm.age, p.age)')} AS patient_age_display,
            COALESCE(fm.gender, p.gender) AS patient_gender,
            a.auid,
            br.branch_name,
            br.address AS branch_address,
            br.contact_no AS branch_contact_no,
            d.full_name AS doctor_name,
            COALESCE(items.medicine_count, 0) AS medicine_count,
            items.medicine_names,
            GREATEST(0, COALESCE(b.gross_amount, b.total_amount, 0) - COALESCE(items.test_gross, 0) - COALESCE(items.courier_gross, 0)) AS medicine_gross,
            COALESCE(discounts.medicine_discount, 0) AS medicine_discount,
            COALESCE(items.courier_gross, 0) AS courier_gross,
            COALESCE(discounts.courier_discount, 0) AS courier_discount,
            GREATEST(0, COALESCE(items.courier_gross, 0) - COALESCE(discounts.courier_discount, 0)) AS courier_net,
            CASE
                WHEN b.appointment_id IS NOT NULL THEN 'REGULAR'
                WHEN b.consultation_id IS NULL OR b.remark LIKE '%Medical Only%' THEN 'DIRECT'
                ELSE 'REPEAT'
            END AS medicine_type
         FROM tbl_bills b
         JOIN master_users p ON p.id = b.patient_id
         JOIN master_clinic_branches br ON br.id = b.fk_branch_id
         LEFT JOIN tbl_appointments a ON a.appointment_id = b.appointment_id
         LEFT JOIN tbl_patient_family_members fm ON fm.id = a.fk_patient_family_member_id
         LEFT JOIN tbl_consultations c ON c.id = b.consultation_id
         LEFT JOIN master_users d ON d.id = c.doctor_id
         LEFT JOIN (
            SELECT
                bill_id,
                SUM(CASE
                    WHEN item_type IN ('MEDICATION', 'ADDITIONAL_MEDICATION')
                     AND LOWER(COALESCE(item_name, '')) <> 'courier charge' THEN 1
                    ELSE 0
                END) AS medicine_count,
                GROUP_CONCAT(
                    CASE
                        WHEN item_type IN ('MEDICATION', 'ADDITIONAL_MEDICATION')
                         AND LOWER(COALESCE(item_name, '')) <> 'courier charge' THEN item_name
                    END
                    ORDER BY id ASC SEPARATOR ', '
                ) AS medicine_names,
                SUM(CASE WHEN item_type = 'DELIVERY' OR LOWER(item_name) = 'courier charge' THEN amount ELSE 0 END) AS courier_gross,
                SUM(CASE WHEN UPPER(item_type) = 'TEST' THEN amount ELSE 0 END) AS test_gross
            FROM tbl_bill_items
            GROUP BY bill_id
         ) items ON items.bill_id = b.id
         LEFT JOIN (
            SELECT bill_id,
                SUM(CASE WHEN discount_category = 'COURIER' THEN discount_amount ELSE 0 END) AS courier_discount,
                SUM(CASE WHEN discount_category = 'MEDICINE' THEN discount_amount ELSE 0 END) AS medicine_discount
            FROM tbl_bill_discounts
            WHERE status = 'ACTIVE' AND discount_category IN ('COURIER', 'MEDICINE')
            GROUP BY bill_id
         ) discounts ON discounts.bill_id = b.id
         ${whereClause}
           AND b.bill_type = 'MEDICATION'
           AND b.delivery_mode = 'COURIER'
           AND b.status = 'ACTIVE'
         ORDER BY b.created_at DESC, b.id DESC`,
        params
    );
    const scope = buildTimestampDateRangeScope({ alias: 'c', column: 'updated_at', fromDate: filters.fromDate, toDate: filters.toDate, branchAlias: 'a', branchId: filters.branchId, branchIds: filters.branchIds });
    const cancelled = await query(`SELECT c.id AS consultation_id, c.appointment_id,
        DATE_FORMAT(a.appointment_date, '%Y-%m-%d') AS appointment_date,
        a.fk_patient_id, a.fk_branch_id, a.auid, p.uuid AS patient_uuid,
        COALESCE(fm.full_name, p.full_name) AS patient_full_name, p.mobile_no AS patient_mobile_no,
        br.branch_name, d.full_name AS doctor_name, c.dispense_cancellation,
        c.updated_at AS booked_at
        FROM tbl_consultations c JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
        JOIN master_users p ON p.id = a.fk_patient_id
        JOIN master_clinic_branches br ON br.id = a.fk_branch_id
        LEFT JOIN tbl_patient_family_members fm ON fm.id = a.fk_patient_family_member_id
        LEFT JOIN master_users d ON d.id = c.doctor_id
        ${scope.whereClause} AND c.workflow_status = 'DISPENSE_CANCELLED'
        AND JSON_UNQUOTE(JSON_EXTRACT(c.dispense_cancellation, '$.delivery_mode')) = 'COURIER'`, scope.params);
    const cancelledRows = cancelled.map(row => {
        const cancellation = typeof row.dispense_cancellation === 'string' ? JSON.parse(row.dispense_cancellation) : row.dispense_cancellation;
        return { ...row, bill_id: -Number(row.consultation_id), bill_number: 'Cancelled — no dispatch',
            medicine_type: 'REGULAR', delivery_mode: 'COURIER', is_cancelled: true,
            booked_at: cancellation.cancelled_at, delivery_remark: cancellation.reason,
            total_amount: 0, paid_amount: 0, pending_amount: 0, medicine_gross: 0, medicine_discount: 0,
            courier_gross: 0, courier_discount: 0, courier_net: 0, medicine_count: 0 };
    });
    // Pending is read first. If an order is finalized during the report load, prefer the final row.
    const finalizedConsultations = new Set([...dispensed.filter(row => row.appointment_id != null), ...cancelledRows]
        .map(row => String(row.consultation_id)));
    const pendingRows = pending.filter(row => !finalizedConsultations.has(String(row.consultation_id))).map(row => ({
        ...row, bill_id: null, bill_number: '', medicine_type: 'REGULAR', delivery_mode: 'COURIER', is_pending: true,
        total_amount: 0, paid_amount: 0, pending_amount: 0, payment_status: '',
        medicine_gross: 0, medicine_discount: 0, courier_gross: 0, courier_discount: 0, courier_net: 0,
    }));
    return [...dispensed, ...cancelledRows, ...pendingRows].sort((a, b) => new Date(b.booked_at) - new Date(a.booked_at));
};

module.exports = getCourierRegisterReport;
