const express = require('express');
const {
    getDoctorDashboard,
    listPatientsForDoctor,
    getDoctorReports,
    getDoctorTextMedicineMasters,
    listDoctorFormulaSets,
    getDoctorFormulaSet,
    getDoctorFormulaBootstrap,
    createDoctorFormulaSet,
    updateDoctorFormulaSet,
    activateDoctorFormulaSet,
    removeDoctorFormulaSet,
    previewDoctorFormulaParse,
    listDoctorRemarkMaster,
    createDoctorRemarkMaster,
    updateDoctorRemarkMaster,
    listDoctorStaffAccess,
    updateDoctorStaffAccess,
    listAppointmentsForDoctor,
    listConsultationHistoryForDoctor,
    listBilledPrescriptionsForDoctor,
    getAppointmentDetailForDoctor,
    createConsultation,
    getConsultationByAppointmentId,
    saveConsultationTestFindings,
    getRepeatTreatmentDraft,
    getRepeatTreatmentOptions,
    getPrescriptionSuggestions,
    getDoctorHomepageCms,
    listHeroCms,
    createHeroCms,
    updateHeroCms,
    deleteHeroCms,
    listTestimonialsCms,
    createTestimonialsCms,
    updateTestimonialsCms,
    deleteTestimonialsCms,
    listGalleryCms,
    createGalleryCms,
    updateGalleryCms,
    deleteGalleryCms,
    listTreatmentsCms,
    createTreatmentsCms,
    updateTreatmentsCms,
    deleteTreatmentsCms,
    uploadDoctorCmsImage,
    uploadDoctorCmsVideo,
    updateDoctorPatient,
} = require('../../controllers/v1/doctorController');
const {
    uploadCmsImageFile,
    uploadCmsVideoFiles,
} = require('../../middleware/cmsUploadMiddleware');
const {
    getOwnSessionStatus,
    startSession,
    switchSessionSlot,
    startBreak,
    resumeBreak,
    pauseSession,
    listSessionLogs,
} = require('../../controllers/v1/doctorSessionController');
const {
    listDoctorLeaves,
    saveDoctorLeave,
    removeDoctorLeave,
    saveDoctorLeavesBulk,
    removeDoctorLeavesBulk,
} = require('../../controllers/v1/doctorLeaveController');
const {
    listSlotTimings,
    saveSlotTiming,
    resetSlotTiming,
} = require('../../controllers/v1/doctorSlotTimeOverrideController');
const {
    listDoctorScheduleRules,
    createDoctorScheduleRule,
    updateDoctorScheduleRule,
    removeDoctorScheduleRule,
} = require('../../controllers/v1/doctorScheduleRuleController');
const {
    getDoctorCallTune,
    saveDoctorCallTune,
} = require('../../controllers/v1/callTuneController');
const {
    authenticate,
    authorizeRoles,
    enforceSelectedBranchScope,
    authorizeAppointmentBranchScope,
} = require('../../middleware/authMiddleware');

const router = express.Router();
const { getDoctorConsultationPreferences, updateDoctorConsultationPreferences, getLastVisitPrefill } = require('../../controllers/v1/doctor/consultationPrefillController');
const { putConsultationDraft } = require('../../controllers/v1/doctor/consultationDraftController');

const { getBookingWeekdays, saveBookingWeekdays } = require('../../controllers/v1/bookingWeekdayController');
router.use(authenticate, authorizeRoles('doctor'));
router.get('/consultation-preferences', getDoctorConsultationPreferences);
router.put('/consultation-preferences', updateDoctorConsultationPreferences);
// This doctor-only matrix validates branch access per slot, independently of the working branch.
router.get('/booking-weekdays', getBookingWeekdays);
router.put('/booking-weekdays', saveBookingWeekdays);
router.use(enforceSelectedBranchScope);
const { listLabTests, saveLabTest } = require('../../controllers/v1/labTestMasterController');
router.get('/test-master', listLabTests);
router.post('/test-master', saveLabTest);
router.put('/test-master/:id', saveLabTest);

router.get('/dashboard', getDoctorDashboard);
router.get('/patient', listPatientsForDoctor);
router.get('/reports', getDoctorReports);
router.get('/masters/text-medicines', getDoctorTextMedicineMasters);
router.get('/formula-master/bootstrap', getDoctorFormulaBootstrap);
router.post('/formula-master/preview-parse', previewDoctorFormulaParse);
router.get('/formula-master', listDoctorFormulaSets);
router.post('/formula-master', createDoctorFormulaSet);
router.get('/formula-master/:set_id', getDoctorFormulaSet);
router.put('/formula-master/:set_id', updateDoctorFormulaSet);
router.delete('/formula-master/:set_id', removeDoctorFormulaSet);
router.post('/formula-master/:set_id/activate', activateDoctorFormulaSet);
router.get('/remark-master', listDoctorRemarkMaster);
router.post('/remark-master', createDoctorRemarkMaster);
router.put('/remark-master/:remark_id', updateDoctorRemarkMaster);
router.get('/cms/homepage', getDoctorHomepageCms);
router.post('/cms/uploads/image', uploadCmsImageFile, uploadDoctorCmsImage);
router.post('/cms/uploads/video', uploadCmsVideoFiles, uploadDoctorCmsVideo);
router.get('/cms/hero', listHeroCms);
router.post('/cms/hero', createHeroCms);
router.put('/cms/hero/:id', updateHeroCms);
router.delete('/cms/hero/:id', deleteHeroCms);
router.get('/cms/testimonials', listTestimonialsCms);
router.post('/cms/testimonials', createTestimonialsCms);
router.put('/cms/testimonials/:id', updateTestimonialsCms);
router.delete('/cms/testimonials/:id', deleteTestimonialsCms);
router.get('/cms/gallery', listGalleryCms);
router.post('/cms/gallery', createGalleryCms);
router.put('/cms/gallery/:id', updateGalleryCms);
router.delete('/cms/gallery/:id', deleteGalleryCms);
router.get('/cms/treatments', listTreatmentsCms);
router.post('/cms/treatments', createTreatmentsCms);
router.put('/cms/treatments/:id', updateTreatmentsCms);
router.delete('/cms/treatments/:id', deleteTreatmentsCms);
router.get('/staff-access', listDoctorStaffAccess);
router.put('/staff-access', updateDoctorStaffAccess);
router.get('/appointments', listAppointmentsForDoctor);
router.get('/appointments/:appointment_id', authorizeAppointmentBranchScope, getAppointmentDetailForDoctor);
router.get('/consultations-history', listConsultationHistoryForDoctor);
router.get('/billed-prescriptions', listBilledPrescriptionsForDoctor);
router.get('/session/status', getOwnSessionStatus);
router.post('/session/start', startSession);
router.post('/session/select-slot', switchSessionSlot);
router.post('/session/break', startBreak);
router.post('/session/resume-break', resumeBreak);
router.post('/session/pause', pauseSession);
router.get('/session/logs', listSessionLogs);
router.get('/leaves', listDoctorLeaves);
router.get('/slot-time-overrides', listSlotTimings);
router.put('/slot-time-overrides', saveSlotTiming);
router.post('/slot-time-overrides/reset', resetSlotTiming);
router.get('/schedule-rules', listDoctorScheduleRules);
router.post('/schedule-rules', createDoctorScheduleRule);
router.put('/schedule-rules/:rule_id', updateDoctorScheduleRule);
router.delete('/schedule-rules/:rule_id', removeDoctorScheduleRule);
router.get('/call-tune', getDoctorCallTune);
router.put('/call-tune', saveDoctorCallTune);
router.post('/leaves/bulk', saveDoctorLeavesBulk);
router.post('/leaves/bulk-cancel', removeDoctorLeavesBulk);
router.post('/leaves', saveDoctorLeave);
router.delete('/leaves/:leave_id', removeDoctorLeave);
router.patch('/patients/:patient_id', updateDoctorPatient);
router.post('/consultations', createConsultation);
router.put('/consultations/:appointment_id/draft', authorizeAppointmentBranchScope, putConsultationDraft);
router.get('/consultations/:appointment_id/repeat-draft', authorizeAppointmentBranchScope, getRepeatTreatmentDraft);
router.get('/consultations/:appointment_id/last-visit-prefill', authorizeAppointmentBranchScope, getLastVisitPrefill);
router.get('/consultations/:appointment_id/repeat-options', authorizeAppointmentBranchScope, getRepeatTreatmentOptions);
router.put('/consultations/:appointment_id/test-findings', authorizeAppointmentBranchScope, saveConsultationTestFindings);
router.get('/consultations/prescription-suggestions', getPrescriptionSuggestions);
router.get('/consultations/:appointment_id', authorizeAppointmentBranchScope, getConsultationByAppointmentId);

module.exports = router;
