const { asyncHandler, AppError, toPositiveInt } = require('./shared');
const { saveConsultationDraft, isMissingTable } = require('../../../services/consultationDraftService');

const putConsultationDraft = asyncHandler(async (req, res) => {
    const appointmentId = toPositiveInt(req.params.appointment_id);
    if (!appointmentId) throw new AppError('Valid appointment_id is required', 400);
    try {
        const data = await saveConsultationDraft({ appointmentId, doctorId: req.user.id,
            branchId: req.selectedBranchId, body: req.body });
        return res.set('Cache-Control', 'no-store').json({ success: true, data });
    } catch (error) {
        if (isMissingTable(error)) throw new AppError('Consultation draft sync is temporarily unavailable', 503);
        if (error instanceof AppError) throw error;
        console.warn('Consultation draft write failed:', error.code || error.name);
        throw new AppError('Consultation draft sync is temporarily unavailable', 503);
    }
});

module.exports = { putConsultationDraft };
