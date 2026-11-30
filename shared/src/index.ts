export const APP_NAME = 'ErNation';
export { normalizeForSearch } from './search';
export { deriveClientKey, newSalt, KDF_ITERATIONS, KDF_KEY_BYTES, SALT_BYTES } from './kdf';
export { atLeast, effectiveLevel, isLevel, LEVELS, type Level } from './permissions';
export { between, betweenRandom, isPositionKey, MAX_POSITION_KEY } from './position';
export { ERRORS, errorMessage, fillParams, GOOGLE_REFUSALS, type ErrorCode, type ErrorParams, type GoogleRefusal } from './errors';
export { CONSENT_COLORS, CONSENT_PAIRS, CONSENT_TOKENS, type ConsentRole } from './consent-colors';
export * from './blocks';
export { COVER_COLORS, COVER_GRADIENT_COUNT, ICON_COLORS, type CoverColor, type IconColor } from './page-values';
