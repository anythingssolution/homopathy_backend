const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeLifestyleHistory, readLifestyleHistory } = require('../utils/lifestyleHistory');

test('lifestyle answers distinguish unanswered, No, and explicit clearing', () => {
    assert.equal(normalizeLifestyleHistory(undefined), undefined);
    assert.equal(normalizeLifestyleHistory(null), null);
    assert.equal(normalizeLifestyleHistory({}), null);
    const saved = normalizeLifestyleHistory({ sleep_disturbed: 'NO', thirst: 'LARGE' });
    assert.equal(saved.sleep_disturbed, 'NO');
    assert.equal(saved.stress, null);
    assert.equal(saved.thirst, 'LARGE');
    assert.deepEqual(readLifestyleHistory(JSON.stringify(saved)), saved);
});
test('family details are trimmed and retained only with Yes', () => {
    const data = { family_history: 'YES', father_details: ' Diabetes ', mother_details: ' Thyroid ' };
    const saved = normalizeLifestyleHistory(data);
    assert.equal(saved.father_details, 'Diabetes');
    assert.equal(saved.mother_details, 'Thyroid');
    assert.equal(normalizeLifestyleHistory({ ...data, family_history: 'NO' }).father_details, '');
    assert.equal(normalizeLifestyleHistory({ ...data, family_history: null }), null);
});
test('new quality and nature answers round-trip, including a mixture of legacy and new values', () => {
    for (const value of ['GOOD', 'AVERAGE', 'BAD']) {
        const saved = normalizeLifestyleHistory({ sleep_disturbed: value, appetite_disturbed: value });
        assert.equal(saved.sleep_disturbed, value);
        assert.equal(saved.appetite_disturbed, value);
        assert.deepEqual(readLifestyleHistory(JSON.stringify(saved)), saved);
    }
    for (const value of ['ANGRY', 'CALM', 'IRRITABLE', 'EMOTIONAL']) {
        assert.equal(normalizeLifestyleHistory({ irritable_nature: value }).irritable_nature, value);
    }
    const legacy = readLifestyleHistory(JSON.stringify({ sleep_disturbed: 'YES', appetite_disturbed: 'NO', irritable_nature: 'NO' }));
    assert.equal(legacy.sleep_disturbed, 'YES');
    assert.equal(legacy.appetite_disturbed, 'NO');
    assert.equal(legacy.irritable_nature, 'NO');
});
test('stress and overthinking details are optional and retained only for their own Yes answer', () => {
    const saved = normalizeLifestyleHistory({ stress: 'YES', stress_details: ' Work ', overthinking: 'YES', overthinking_details: ' Family ' });
    assert.equal(saved.stress_details, 'Work');
    assert.equal(saved.overthinking_details, 'Family');
    assert.deepEqual(readLifestyleHistory(JSON.stringify(saved)), saved);
    assert.equal(normalizeLifestyleHistory({ stress: 'YES' }).stress_details, '');
    assert.equal(normalizeLifestyleHistory({ ...saved, stress: 'NO' }).stress_details, '');
    assert.equal(normalizeLifestyleHistory({ ...saved, overthinking: null }).overthinking_details, '');
    assert.equal(normalizeLifestyleHistory({ ...saved, stress: 'NO' }).overthinking_details, 'Family');
    assert.throws(() => normalizeLifestyleHistory({ stress: 'YES', stress_details: {} }), { statusCode: 400 });
    assert.throws(() => normalizeLifestyleHistory({ overthinking: 'YES', overthinking_details: 'x'.repeat(5001) }), { statusCode: 400 });
});
test('invalid answers and unsafe payload shapes are rejected', () => {
    for (const data of [[], 'YES', { stress: false }, { thirst: 'YES' }, { periods_regular: 'MAYBE' }, { father_details: {} }, { father_details: 'x'.repeat(5001) }]) {
        assert.throws(() => normalizeLifestyleHistory(data), error => error.statusCode === 400);
    }
    assert.equal(readLifestyleHistory('bad legacy text'), null);
    assert.equal(readLifestyleHistory(null), null);
});

test('consultation API validation includes lifestyle-only detail and keeps old-client semantics', () => {
    require('dotenv').config();
    const { validateConsultationPayload } = require('../controllers/v1/doctor/shared');
    const body = { appointment_id: 1, medication_duration_days: 15, has_no_advice: true, medications: [], tests: [] };
    const answer = validateConsultationPayload({ ...body, lifestyle_history: { stress: 'NO' } });
    assert.equal(answer.lifestyleHistory.stress, 'NO');
    assert.equal(answer.lifestyleHistory.sleep_disturbed, null);
    const updated = validateConsultationPayload({ ...body, lifestyle_history: { sleep_disturbed: 'AVERAGE', appetite_disturbed: 'GOOD',
        irritable_nature: 'EMOTIONAL', stress: 'YES', stress_details: 'Work', overthinking: 'YES', overthinking_details: 'Family' } });
    assert.equal(updated.lifestyleHistory.irritable_nature, 'EMOTIONAL');
    assert.equal(updated.lifestyleHistory.stress_details, 'Work');
    assert.equal(updated.lifestyleHistory.overthinking_details, 'Family');
    const legacy = validateConsultationPayload({ ...body, symptoms: 'Existing history', family_history: 'Existing notes' });
    assert.equal(legacy.lifestyleHistory, undefined);
    assert.equal(legacy.familyHistory, 'Existing notes');
    const clear = validateConsultationPayload({ ...body, symptoms: 'Existing history', lifestyle_history: null });
    assert.equal(clear.lifestyleHistory, null);
});
