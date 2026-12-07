const { getTimingChangeDraft } = require('../../controllers/v1/slotTimingNoticeController');
const express = require('express');
const {
    createAppointmentByReceptionist,
    listReceptionistAppointments,
    approveReceptionistAppointment,
    rejectReceptionistAppointment,
    getReceptionistFormData,
    listReceptionistPatients,
    getReceptionistPatientDetail,
    updateReceptionistPatient,
    resetReceptionistPatientPassword,
    listReceptionistPatientUpdateHistory,
    createReceptionistPatientFamilyMember,
    deactivateReceptionistPatient,
    deactivateReceptionistPatientFamilyMember,
    listRecentlyDeletedReceptionistPatients,
    restoreReceptionistPatient,
    restoreReceptionistPatientFamilyMember,
    saveReceptionistAppointmentVitals,
    markAppointmentNotAvailable,
    rescheduleAppointmentByReceptionist,
    listReceptionistPrescriptions,
    getReceptionistPrescriptionDetail,
    getBranchTokenLayout,
    updateBranchTokenLayout,
    getBranchExtensionTokenLayout,
    updateBranchExtensionTokenLayout,
    bulkRejectReceptionistAppointments,
    transferAppointmentByReceptionist,
} = require('../../controllers/v1/receptionistController');
const { getReceptionistBookingTokenPlate } = require('../../controllers/v1/appointmentController');
const {
    getExtensionPreview,
    createExtension,
    listExtensions,
    getExtensionDetail,
    cancelExtension,
} = require('../../controllers/v1/slotTokenExtensionController');
const {
    startSessionByReceptionist,
    pauseSessionByReceptionist,
    getSessionStatusForReceptionist,
} = require('../../controllers/v1/doctorSessionController');
const {
    authenticate,
    authorizeRoles,
    authorizeRolesOrModuleAccess,
    enforceSelectedBranchScope,
    authorizeAppointmentBranchScope,
    authorizeConsultationBranchScope,
} = require('../../middleware/authMiddleware');

const router = express.Router();
const discoverySource = require('../../controllers/v1/patientDiscoverySourceController');

router.use(authenticate, authorizeRolesOrModuleAccess(['doctor'], 'RECEPTION'));

// Booking may target any active clinic; operational access stays branch scoped below.
router.post('/book-appointment', createAppointmentByReceptionist);
router.get('/booking-discovery/pending', discoverySource.pendingStaffSource);
router.get('/booking-discovery/:appointment_id', discoverySource.getStaffSource);
router.post('/booking-discovery/:appointment_id', discoverySource.saveStaffSource);
router.get('/booking-form-data', getReceptionistFormData);
router.get('/booking-patients', listReceptionistPatients);
router.get('/token-plate', getReceptionistBookingTokenPlate);

// Patient accounts are shared across clinics, including patients without a visit.
router.get('/patients', listReceptionistPatients);
router.patch('/patients/:patient_id', updateReceptionistPatient);
router.post('/patients/:patient_id/reset-password', resetReceptionistPatientPassword);
router.get('/patients/:patient_id/update-history', listReceptionistPatientUpdateHistory);
router.post('/patients/:patient_id/family-members', createReceptionistPatientFamilyMember);
router.get('/patients/recently-deleted', authorizeRoles('doctor'), listRecentlyDeletedReceptionistPatients);
router.delete('/patients/:patient_id', authorizeRoles('doctor'), deactivateReceptionistPatient);
router.post('/patients/:patient_id/restore', authorizeRoles('doctor'), restoreReceptionistPatient);
router.delete('/patients/:patient_id/family-members/:family_member_id', authorizeRoles('doctor'), deactivateReceptionistPatientFamilyMember);
router.post('/patients/:patient_id/family-members/:family_member_id/restore', authorizeRoles('doctor'), restoreReceptionistPatientFamilyMember);

router.use(enforceSelectedBranchScope);
router.get('/check-in-discovery/pending', discoverySource.pendingCheckInSource);
router.get('/appointments/:appointment_id/discovery-source', authorizeAppointmentBranchScope, discoverySource.getStaffSource);
router.post('/appointments/:appointment_id/discovery-source', authorizeAppointmentBranchScope, discoverySource.saveStaffSource);
router.get('/form-data', getReceptionistFormData);
router.get('/appointments', listReceptionistAppointments);
router.get('/appointments/:appointment_id/timing-change', authorizeAppointmentBranchScope, getTimingChangeDraft);
router.get('/session/status', getSessionStatusForReceptionist);
router.post('/session/start', startSessionByReceptionist);
router.post('/session/pause', pauseSessionByReceptionist);
router.post('/appointments/:appointment_id/approve-and-collect-payment', authorizeAppointmentBranchScope, approveReceptionistAppointment);
router.post('/appointments/:appointment_id/approve', authorizeAppointmentBranchScope, approveReceptionistAppointment);
router.post('/appointments/:appointment_id/reject', authorizeAppointmentBranchScope, rejectReceptionistAppointment);
router.post('/appointments/bulk-reject', bulkRejectReceptionistAppointments);
router.put('/appointments/:appointment_id/vitals', authorizeAppointmentBranchScope, saveReceptionistAppointmentVitals);
router.get('/patients/:patient_id', getReceptionistPatientDetail);
router.post('/appointments/:appointment_id/not-available', authorizeAppointmentBranchScope, markAppointmentNotAvailable);
router.post('/appointments/:appointment_id/reschedule', authorizeAppointmentBranchScope, rescheduleAppointmentByReceptionist);
router.post('/appointments/:appointment_id/transfer', authorizeAppointmentBranchScope, transferAppointmentByReceptionist);
router.get('/prescriptions', listReceptionistPrescriptions);
router.get('/prescriptions/:consultation_id', authorizeConsultationBranchScope, getReceptionistPrescriptionDetail);
router.get('/token-layout', getBranchTokenLayout);
router.post('/token-layout', updateBranchTokenLayout);
router.get('/extra-token-layout', getBranchExtensionTokenLayout);
router.post('/extra-token-layout', updateBranchExtensionTokenLayout);
router.get('/token-extensions/preview', getExtensionPreview);
router.get('/token-extensions', listExtensions);
router.post('/token-extensions', createExtension);
router.get('/token-extensions/:extension_id', getExtensionDetail);
router.post('/token-extensions/:extension_id/cancel', cancelExtension);

module.exports = router;
