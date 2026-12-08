const AppError = require('./AppError');

// Undefined preserves stored data; an explicit empty value clears an optional field.
const normalizeOptionalAddressFields = (body) => {
    for (const field of ['state_name', 'city', 'area_name']) {
        if (body[field] !== undefined && (typeof body[field] !== 'string' || !body[field].trim())) {
            throw new AppError(`${field} is required`, 400);
        }
    }
    const result = {};
    for (const [field, maxLength] of [['ward_no', 50], ['vidhan_sabha', 150], ['state_name', 100], ['country_name', 100]]) {
        if (body[field] === undefined) continue;
        if (body[field] !== null && typeof body[field] !== 'string') {
            throw new AppError(`${field} must be text`, 400);
        }
        const value = body[field] == null ? null : body[field].trim() || null;
        if (value && value.length > maxLength) throw new AppError(`${field} must be at most ${maxLength} characters`, 400);
        result[field] = value;
    }
    return result;
};
function validatePostalCode(code, country) {
    if (!code) return;
    // Older clients omit country entirely and use the Indian PIN contract.
    if (country === undefined || String(country || '').normalize('NFKC').trim().toLowerCase() === 'india') {
        if (!/^\d{6}$/.test(code)) throw new AppError('pincode must contain exactly 6 digits', 400);
    } else if (!/^[\p{L}\p{N}][\p{L}\p{N} -]{0,19}$/u.test(code)) {
        throw new AppError('Postal code must be at most 20 letters, digits, spaces or hyphens', 400);
    }
}
module.exports = { normalizeOptionalAddressFields, validatePostalCode };
