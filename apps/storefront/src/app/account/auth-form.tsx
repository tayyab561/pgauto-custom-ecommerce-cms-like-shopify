'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { callApi, fieldErrors } from '../../lib/client-api';

/** Sign in or create an account. The session cookie is set by the API (httpOnly). */
export function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setFields({});
    const result = await callApi(`/auth/customer/${mode}`, {
      method: 'POST',
      body: { email: email.trim(), password },
    });
    setBusy(false);
    if (result.ok) {
      router.push('/account');
      router.refresh();
      return;
    }
    if (result.status === 401) setError('That email and password don’t match.');
    else if (result.status === 409)
      setError('An account with that email already exists. Try signing in.');
    else {
      setFields(fieldErrors(result));
      setError(result.message);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="auth">
      <label>
        Email
        <input
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        {fields.email && <span className="error">{fields.email}</span>}
      </label>
      <label>
        Password
        <input
          type="password"
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          required
          minLength={mode === 'register' ? 12 : 1}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {mode === 'register' && <span className="rule">At least 12 characters.</span>}
        {fields.password && <span className="error">{fields.password}</span>}
      </label>
      <button type="submit" disabled={busy}>
        {mode === 'login' ? 'Sign in' : 'Create account'}
      </button>
      <div aria-live="polite">{error && <p className="error">{error}</p>}</div>
      {mode === 'login' ? (
        <p>
          <Link href="/account/forgot-password">Forgot your password?</Link> ·{' '}
          <Link href="/account/register">Create an account</Link>
        </p>
      ) : (
        <p>
          Already have an account? <Link href="/account/login">Sign in</Link>
        </p>
      )}
    </form>
  );
}
