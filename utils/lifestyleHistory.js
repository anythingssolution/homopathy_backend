const AppError = require('./AppError');
const EMPTY_EXTENDED_HISTORY_SNAPSHOT = JSON.stringify({ version: 1, extended_history_recorded: true });
const choices = {
    // Accept legacy disturbance answers from existing records and older clients.
    sleep_disturbed: ['GOOD', 'AVERAGE', 'BAD', 'YES', 'NO'], appetite_disturbed: ['GOOD', 'AVERAGE', 'BAD', 'YES', 'NO'],
    irritable_nature: ['ANGRY', 'CALM', 'IRRITABLE', 'EMOTIONAL', 'YES', 'NO'], stress: ['YES', 'NO'], overthinking: ['YES', 'NO'],
    thirst: ['LOW', 'NORMAL', 'LARGE'], thermal_sensitivity: ['HEAT', 'COLD', 'NEITHER'],
    periods_regular: ['YES', 'NO', 'NOT_APPLICABLE'], family_history: ['YES', 'NO'],
};
const detailQuestions = {
    father_details: 'family_history', mother_details: 'family_history',
    stress_details: 'stress', overthinking_details: 'overthinking',
};
function normalizeLifestyleHistory(value) {
    if (value === undefined) return undefined; // Older clients must not erase saved answers.
    if (value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) throw new AppError('Invalid lifestyle history', 400);
    const result = { version: 1 };
    for (const [key, allowed] of Object.entries(choices)) {
        const answer = value[key] ?? null;
        if (answer !== null && !allowed.includes(answer)) throw new AppError(`Invalid lifestyle answer: ${key}`, 400);
        result[key] = answer;
    }
    for (const [key, question] of Object.entries(detailQuestions)) {
        if (value[key] != null && typeof value[key] !== 'string') throw new AppError(`Invalid ${key}`, 400);
        const detail = (value[key] || '').trim();
        if (detail.length > 5000) throw new AppError(`${key} must be within 5000 characters`, 400);
        result[key] = result[question] === 'YES' ? detail : '';
    }
    // The existing lifestyle_history column is TEXT, including multibyte characters and JSON escapes.
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 65535) throw new AppError('Lifestyle history exceeds the available storage size', 400);
    return Object.keys(choices).some(key => result[key] !== null) ? result : null;
}
function readLifestyleHistory(value) {
    if (!value) return null;
    try { return normalizeLifestyleHistory(typeof value === 'string' ? JSON.parse(value) : value); }
    catch { return null; }
}
module.exports = { normalizeLifestyleHistory, readLifestyleHistory, EMPTY_EXTENDED_HISTORY_SNAPSHOT };
