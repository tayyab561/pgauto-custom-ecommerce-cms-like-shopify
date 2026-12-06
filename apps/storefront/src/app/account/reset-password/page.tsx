'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { callApi, fieldErrors } from '../../../lib/client-api';
import { readFragmentToken } from '../../../lib/fragment-token';

/** `/account/reset-password#token=…` — the token never leaves the browser except in the confirm call. */
export default function ResetPasswordPage() {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [password, setPassword] = useState('');
  const [state, setState] = useState<'form' | 'done'>('form');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setToken(readFragmentToken(window.location.hash));
    // Keep the token out of history and anything that reads the URL later.
    window.history.replaceState(null, '', window.location.pathname);
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setError(null);
    const result = await callApi('/auth/customer/password-reset/confirm', {
      method: 'POST',
      body: { token, newPassword: password },
    });
    if (result.ok) setState('done');
    else if (result.status === 400 && fieldErrors(result).newPassword)
      setError(fieldErrors(result).newPassword!);
    else setError('This reset link is invalid or has expired. Please request a new one.');
  };

  if (token === undefined) return <p>Loading…</p>;
  return (
    <>
      <h1>Choose a new password</h1>
      {!token ? (
        <p className="error">
          This reset link is incomplete.{' '}
          <Link href="/account/forgot-password">Request a new one</Link>.
        </p>
      ) : state === 'done' ? (
        <p className="notice">
          Your password has been changed and you’ve been signed out everywhere.{' '}
          <Link href="/account/login">Sign in</Link>
        </p>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="auth">
          <label>
            New password
            <input
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <span className="rule">At least 12 characters.</span>
          </label>
          <button type="submit">Change password</button>
          {error && (
            <p className="error">
              {error} <Link href="/account/forgot-password">Request a new link</Link>
            </p>
          )}
        </form>
      )}
    </>
  );
}
