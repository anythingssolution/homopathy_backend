const rateLimit = require('express-rate-limit');
const { env } = require('../config/env');

const buildRateLimiter = ({ windowMs, max, message, skip }) => rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(skip ? { skip } : {}),
    message: {
        success: false,
        message,
    },
});

const isConsultationDraftWrite = req => req.method === 'PUT'
    && /^\/doctors\/consultations\/[^/]+\/draft\/?$/i.test(req.path);

// Global Rate Limiter for general APIs
const globalRateLimiter = buildRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 500, // limit each IP to 100 requests per windowMs
    message: 'Too many requests from this IP. Please try again after 15 minutes.',
    skip: isConsultationDraftWrite,
});

// Background writes have their own bounded IP quota, so they do not consume normal API capacity.
const consultationDraftRateLimiter = buildRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 500,
    message: 'Consultation draft sync is temporarily rate limited. Your local draft is safe.',
    skip: req => !isConsultationDraftWrite(req),
});

const authRateLimiter = buildRateLimiter({
    windowMs: env.rateLimit.authWindowMs,
    max: env.rateLimit.authMaxRequests,
    message: 'Too many authentication attempts. Please try again later.',
});

const otpRateLimiter = buildRateLimiter({
    windowMs: env.rateLimit.otpWindowMs,
    max: env.rateLimit.otpMaxRequests,
    message: 'Too many OTP requests. Please wait before trying again.',
});

module.exports = {
    globalRateLimiter,
    consultationDraftRateLimiter,
    authRateLimiter,
    otpRateLimiter,
};
