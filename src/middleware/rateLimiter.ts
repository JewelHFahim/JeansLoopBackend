import rateLimit from 'express-rate-limit';

/** General API limiter: 1,000 requests per 15 minutes per IP (supports multiple users on shared Wi-Fi) */
export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later', code: 'RATE_LIMITED' },
});

/** Auth limiter: 10 attempts per 15 minutes per IP */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again later', code: 'AUTH_RATE_LIMITED' },
  skipSuccessfulRequests: true,
});

/** Upload limiter: 30 uploads per hour */
export const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Upload limit reached, please try again in an hour', code: 'UPLOAD_RATE_LIMITED' },
});

/** Review action limiter: 15 review submissions/votes per hour per IP */
export const reviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many review requests, please try again later', code: 'REVIEW_RATE_LIMITED' },
});

/** Order tracking limiter: 30 lookups per 15 minutes per IP */
export const trackOrderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many tracking attempts, please try again later', code: 'TRACK_RATE_LIMITED' },
});
