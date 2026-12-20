import { getValidIdToken, isCloudAuthEnabled } from './auth.js';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export async function apiRequest(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (isCloudAuthEnabled) {
    try {
      const token = await getValidIdToken();
      if (token) headers.set('authorization', `Bearer ${token}`);
    } catch (error) {
      throw new ApiError(error.message || 'Your session expired. Sign in again.', 401, 'AUTH_REQUIRED');
    }
  } else {
    try {
      const user = JSON.parse(localStorage.getItem('blanket_run_user') || 'null');
      if (user?.role) {
        headers.set('x-demo-role', user.role);
        headers.set('x-demo-email', user.email || '');
        headers.set('x-demo-name', user.name || 'Local demo user');
      }
    } catch { /* Local demo mode has no authenticated user yet. */ }
  }

  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      signal: options.signal || AbortSignal.timeout(12000),
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new ApiError('The server took too long to respond. Please try again.', 0, 'REQUEST_TIMEOUT');
    if (error.name === 'AbortError') throw new ApiError('The request was cancelled.', 0, 'REQUEST_ABORTED');
    throw new ApiError('Cannot connect to the API. Check that the backend is running and the API URL is correct.', 0, 'NETWORK_ERROR');
  }

  const data = await response.json().catch(() => ({ error: 'The server returned an invalid response.' }));
  if (!response.ok) {
    throw new ApiError(data.error || `Request failed with HTTP ${response.status}.`, response.status, data.code || 'HTTP_ERROR');
  }
  return data;
}
