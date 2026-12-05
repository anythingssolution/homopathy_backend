const test = require('node:test');
const assert = require('node:assert/strict');
require('dotenv').config();
const { decorateTokenFields } = require('../utils/tokenDisplay');

test('extra token exposes its persisted planned time to dashboard consumers', () => {
    const result = decorateTokenFields({
        appointment_id: 5821,
        fk_branch_id: 1,
        fk_slot_id: 1,
        appointment_date: '2026-09-19',
        slot_name: 'Morning Session',
        start_time: '08:00:00',
        token_number: 46,
        current_token_number: 46,
        planned_start_at: new Date(2026, 8, 19, 14, 57, 0),
        planned_end_at: new Date(2026, 8, 19, 15, 1, 30),
    });

    assert.equal(result.template_start_time, '14:57:00');
    assert.equal(result.scheduled_start_time, '14:57:00');
    assert.equal(result.display_token_display, 'M-46');
});

test('base token keeps its configured template time ahead of a persisted plan', () => {
    const result = decorateTokenFields({
        fk_branch_id: 1,
        fk_slot_id: 1,
        appointment_date: '2026-09-19',
        slot_name: 'Morning Session',
        start_time: '08:00:00',
        token_number: 1,
        current_token_number: 1,
        planned_start_at: '2026-09-19 23:59:00',
    });

    assert.notEqual(result.template_start_time, '23:59:00');
    assert.match(result.template_start_time, /^\d{2}:\d{2}(?::\d{2})?$/);
});


test('booked token supplies planned time even when dashboard token_number aliases internal queue number', () => {
 const base={fk_branch_id:1,fk_slot_id:2,appointment_date:'2026-12-05',slot_name:'Evening Session',start_time:'18:00:00',original_token_number:16};
 const original=decorateTokenFields({...base,token_number:16,current_token_number:16});
 const shifted=decorateTokenFields({...base,token_number:4,current_token_number:4});
 assert.equal(shifted.display_token_display,'E-16');
 assert.equal(shifted.template_start_time,original.template_start_time);
 assert.equal(shifted.current_token_number,4);
 assert.equal(shifted.current_token_display,'E-4');
 assert.equal(shifted.token_number,4);
 const internal=decorateTokenFields({...base,original_token_number:4,token_number:4});
 assert.notEqual(shifted.template_start_time,internal.template_start_time);
});
