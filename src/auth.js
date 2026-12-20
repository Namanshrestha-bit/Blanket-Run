const USER_POOL_ID = import.meta.env.VITE_COGNITO_USER_POOL_ID;
const USER_POOL_CLIENT_ID = import.meta.env.VITE_COGNITO_CLIENT_ID;
export const isCloudAuthEnabled = Boolean(USER_POOL_ID && USER_POOL_CLIENT_ID);

function decodeJwtPayload(token) {
  const encoded = token.split('.')[1];
  if (!encoded) throw new Error('The authentication response did not contain a valid ID token.');
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return JSON.parse(decodeURIComponent(Array.from(atob(padded), (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')));
}

export async function signInWithCognito(username, password) {
  const region = USER_POOL_ID.split('_')[0];
  const response = await fetch(`https://cognito-idp.${region}.amazonaws.com/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': 'AWSCognitoIdentityProviderService.InitiateAuth',
    },
    body: JSON.stringify({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: USER_POOL_CLIENT_ID,
      AuthParameters: { USERNAME: username.trim(), PASSWORD: password },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.message || data.Message || 'Sign-in failed. Check your email and password.';
    throw new Error(message);
  }
  if (data.ChallengeName) {
    throw new Error(`Your account requires ${data.ChallengeName}. Ask the project administrator to set a permanent password before signing in.`);
  }

  const idToken = data.AuthenticationResult?.IdToken;
  if (!idToken) throw new Error('Cognito did not return an ID token.');
  const claims = decodeJwtPayload(idToken);
  const rawGroups = claims['cognito:groups'];
  const groups = Array.isArray(rawGroups) ? rawGroups : (typeof rawGroups === 'string' ? rawGroups.split(',') : []);
  const role = ['NGO', 'DISTRIBUTOR', 'VOLUNTEER', 'COORDINATOR'].find((candidate) => groups.includes(candidate));
  if (!role) throw new Error('Your account is not assigned to an application role. Ask an administrator to add you to NGO, DISTRIBUTOR, VOLUNTEER or COORDINATOR.');

  const user = {
    name: claims.name || claims.email || username,
    email: claims.email || username,
    role,
    organization: claims['custom:organization'] || role,
    region: claims['custom:region_id'] || 'Unassigned region',
  };
  sessionStorage.setItem('blanket_run_id_token', idToken);
  if (data.AuthenticationResult.RefreshToken) {
    sessionStorage.setItem('blanket_run_refresh_token', data.AuthenticationResult.RefreshToken);
  }
  sessionStorage.setItem('blanket_run_user', JSON.stringify(user));
  return user;
}

export async function getValidIdToken() {
  if (!isCloudAuthEnabled) return null;
  const token = sessionStorage.getItem('blanket_run_id_token');
  if (!token) throw new Error('Your session has expired. Sign in again.');
  const claims = decodeJwtPayload(token);
  if (Number(claims.exp) * 1000 > Date.now() + 60_000) return token;

  const refreshToken = sessionStorage.getItem('blanket_run_refresh_token');
  if (!refreshToken) {
    signOut();
    throw new Error('Your session has expired. Sign in again.');
  }
  const region = USER_POOL_ID.split('_')[0];
  const response = await fetch(`https://cognito-idp.${region}.amazonaws.com/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': 'AWSCognitoIdentityProviderService.InitiateAuth',
    },
    body: JSON.stringify({
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      ClientId: USER_POOL_CLIENT_ID,
      AuthParameters: { REFRESH_TOKEN: refreshToken },
    }),
  });
  const data = await response.json().catch(() => ({}));
  const refreshed = data.AuthenticationResult?.IdToken;
  if (!response.ok || !refreshed) {
    signOut();
    throw new Error('Your session could not be refreshed. Sign in again.');
  }
  sessionStorage.setItem('blanket_run_id_token', refreshed);
  return refreshed;
}

export function loadSavedUser() {
  try {
    const storage = isCloudAuthEnabled ? sessionStorage : localStorage;
    const token = isCloudAuthEnabled ? sessionStorage.getItem('blanket_run_id_token') : null;
    if (isCloudAuthEnabled && !token) return null;
    const saved = storage.getItem('blanket_run_user');
    return saved ? JSON.parse(saved) : null;
  } catch {
    return null;
  }
}

export function signOut() {
  localStorage.removeItem('blanket_run_user');
  sessionStorage.removeItem('blanket_run_user');
  sessionStorage.removeItem('blanket_run_id_token');
  sessionStorage.removeItem('blanket_run_refresh_token');
}
