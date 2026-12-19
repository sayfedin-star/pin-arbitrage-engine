/**
 * src/core/pinterest/pin-fetch-helpers.mjs
 *
 * Pure request-option parsing and PinResource/Hybrid response envelope builders
 * used by `src/core/pinterest/pins.mjs`.
 */

const VALID_PIN_FETCH_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{9,127}$/;

export function isValidPinFetchId(cleanId) {
  return Boolean(cleanId && !cleanId.startsWith('-') && VALID_PIN_FETCH_ID_RE.test(cleanId));
}

export function resolvePinResourceFetchArgs(dispatcherOrOptions, returnEnvelope) {
  const isOptionsObj = Boolean(
    dispatcherOrOptions &&
    typeof dispatcherOrOptions === 'object' &&
    typeof dispatcherOrOptions.dispatch !== 'function' &&
    (
      'dispatcher' in dispatcherOrOptions ||
      'timeoutMs' in dispatcherOrOptions ||
      'signal' in dispatcherOrOptions ||
      'returnEnvelope' in dispatcherOrOptions ||
      'circuitBreaker' in dispatcherOrOptions ||
      Object.keys(dispatcherOrOptions).length === 0
    )
  );
  const hasExplicitBreaker = Boolean(isOptionsObj && 'circuitBreaker' in dispatcherOrOptions);
  return {
    isOptionsObj,
    timeoutMs: (isOptionsObj && dispatcherOrOptions.timeoutMs) ? dispatcherOrOptions.timeoutMs : 10000,
    signal: isOptionsObj ? dispatcherOrOptions.signal : undefined,
    shouldReturnEnvelope: Boolean(returnEnvelope || (isOptionsObj && dispatcherOrOptions.returnEnvelope)),
    hasExplicitBreaker,
    explicitBreaker: hasExplicitBreaker ? dispatcherOrOptions.circuitBreaker : undefined
  };
}

export function buildPinSuccessEnvelope(pin, { fastPath = true, pinResourceChecked = true } = {}) {
  return {
    ok: true,
    status: 200,
    pin,
    data: pin,
    fastPath,
    pinResourceChecked,
    rate_limited: false,
    is_transient_error: false,
    confirmed_deleted: false
  };
}

export function buildPinFailureEnvelope({
  status = 0,
  rateLimited = false,
  isTransient = false,
  confirmedDeleted = false,
  retryAfter = undefined,
  error = undefined
} = {}) {
  return {
    ok: false,
    status,
    pin: null,
    data: null,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    rate_limited: Boolean(rateLimited),
    is_transient_error: Boolean(isTransient),
    confirmed_deleted: Boolean(confirmedDeleted),
    ...(error !== undefined ? { error } : {})
  };
}

export function parsePinResourceBodyOutcome(body, initialHttpStatus, { formatPin, attachPinExplicitFlagsAndStructure }) {
  const pinData = body?.resource_response?.data;
  if (pinData) {
    const taggedPinData = (pinData && typeof pinData === 'object')
      ? { ...pinData, _source: pinData._source || 'PinResource' }
      : pinData;
    const formattedPin = attachPinExplicitFlagsAndStructure(formatPin(taggedPinData), pinData);
    if (formattedPin && typeof formattedPin === 'object') {
      formattedPin._source = formattedPin._source || 'PinResource';
      formattedPin.pin_resource_checked = true;
      formattedPin._pin_resource_checked = true;
    }
    return { formattedPin, httpStatus: initialHttpStatus, confirmedDeleted: false };
  }

  const apiHttpStatus = Number(body?.resource_response?.http_status || 0);
  if (apiHttpStatus === 404 || apiHttpStatus === 410) {
    return { formattedPin: null, httpStatus: apiHttpStatus, confirmedDeleted: true };
  }
  if (apiHttpStatus === 429 || apiHttpStatus >= 500) {
    return { formattedPin: null, httpStatus: apiHttpStatus, confirmedDeleted: false };
  }
  if (body?.resource_response?.status === 'failure') {
    const resolvedStatus = apiHttpStatus || 404;
    return {
      formattedPin: null,
      httpStatus: resolvedStatus,
      confirmedDeleted: resolvedStatus === 404 || resolvedStatus === 410
    };
  }
  return { formattedPin: null, httpStatus: initialHttpStatus, confirmedDeleted: false };
}

export function hasExplicitPinMetrics(pin) {
  return Boolean(
    pin && (
      pin.has_explicit_saves ||
      pin._has_explicit_saves ||
      pin.has_explicit_repins ||
      pin._has_explicit_repins
    )
  );
}
