const AppError = require('../utils/AppError');
async function cancelPendingDispense(connection, { consultationId, branchId, actorId, deliveryMode, reason, courierDraftOnly = false }) {
    if (!['HAND_DELIVERY', 'COURIER'].includes(deliveryMode)) throw new AppError('Select Hand Delivery or Courier', 400);
    const reasonText = courierDraftOnly && reason == null ? '' : typeof reason === 'string' ? reason.trim() : null;
    if (reasonText === null || reasonText.length > 1000 || (!courierDraftOnly && !reasonText)) {
        throw new AppError(courierDraftOnly ? 'Cancellation reason must be text of up to 1000 characters' : 'Enter a cancellation reason (maximum 1000 characters)', 400);
    }
    // Same consultation-first lock order as pricing and processing.
    const [[consultation]] = await connection.execute(
        `SELECT c.id, c.appointment_id, c.workflow_status, a.fk_branch_id, a.is_active, a.status AS appointment_status
         FROM tbl_consultations c JOIN tbl_appointments a ON a.appointment_id = c.appointment_id
         WHERE c.id = ? FOR UPDATE`, [consultationId]);
    if (!consultation || (branchId && Number(branchId) !== Number(consultation.fk_branch_id))) throw new AppError('Prescription not found for selected branch', 404);
    if (consultation.workflow_status !== 'READY_FOR_MEDICAL') throw new AppError('Only pending, undispensed prescriptions can be cancelled. Refresh the list.', 409);
    const billScope = courierDraftOnly ? 'AND appointment_id = ?' : '';
    const billParams = courierDraftOnly ? [consultationId, consultation.appointment_id] : [consultationId];
    const [bills] = await connection.execute(
        `SELECT id, paid_amount FROM tbl_bills
         WHERE consultation_id = ? AND bill_type = 'MEDICATION' AND status = 'ACTIVE' ${billScope} FOR UPDATE`, billParams);
    if (bills.some(bill => Number(bill.paid_amount) > 0)) throw new AppError('This prescription has a recorded payment and cannot be cancelled here', 409);
    if (courierDraftOnly) {
        const [[draft]] = await connection.execute(
            'SELECT delivery_mode FROM tbl_medical_prescription_pricing WHERE consultation_id = ? FOR UPDATE', [consultationId]);
        if (draft?.delivery_mode !== 'COURIER' || Number(consultation.is_active) !== 1 || consultation.appointment_status === 'Cancelled' || bills.length) {
            throw new AppError('Only saved, unbilled courier drafts can be cancelled here. Refresh the list.', 409);
        }
    }
    const cancellation = { delivery_mode: deliveryMode, reason: reasonText || null, cancelled_by: actorId, cancelled_at: new Date().toISOString() };
    await connection.execute("UPDATE tbl_consultations SET workflow_status = 'DISPENSE_CANCELLED', dispense_cancellation = ? WHERE id = ?", [JSON.stringify(cancellation), consultationId]);
    // Any previously saved unpaid draft bill must stop contributing to pending dues/revenue.
    for (const bill of bills) await connection.execute("UPDATE tbl_bills SET status = 'CANCELLED' WHERE id = ?", [bill.id]);
    return cancellation;
}
module.exports = { cancelPendingDispense };
