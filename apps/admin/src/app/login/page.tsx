'use client';

import { useLogin } from '@refinedev/core';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Alert } from '../../components/ui/alert';
import { Button } from '../../components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { Field } from '../../components/field';
import { ADMIN_APP_NAME } from '../../lib/admin';
import type { LoginParams } from '../../lib/auth-provider';

type LoginResult = {
  success: boolean;
  totpRequired?: boolean;
  challengeToken?: string;
  error?: { message: string };
};

function LoginForm() {
  const to = useSearchParams().get('to') ?? undefined;
  const { mutateAsync, isPending } = useLogin<LoginParams & { to?: string }>();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const params: LoginParams = challengeToken
      ? { challengeToken, code: code.trim() }
      : { email: email.trim(), password };
    const result = (await mutateAsync({ ...params, to }).catch(() => ({
      success: false,
      error: { message: 'Sign-in failed. Try again.' },
    }))) as LoginResult;
    if (result.success) return; // Refine redirects.
    if (result.totpRequired && result.challengeToken) {
      setChallengeToken(result.challengeToken);
      setPassword('');
      return;
    }
    setError(result.error?.message ?? 'Sign-in failed.');
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <CardTitle>{ADMIN_APP_NAME}</CardTitle>
        <CardDescription>
          {challengeToken
            ? 'Enter the 6-digit code from your authenticator app, or a recovery code.'
            : 'Sign in to manage the store.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {challengeToken ? (
            <Field id="code" label="Authentication code">
              <Input
                id="code"
                name="code"
                autoComplete="one-time-code"
                inputMode="text"
                autoFocus
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
          ) : (
            <>
              <Field id="email" label="Email">
                <Input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  autoFocus
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </Field>
              <Field id="password" label="Password">
                <Input
                  id="password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
            </>
          )}
          <Button type="submit" disabled={isPending}>
            {isPending ? 'Signing in…' : challengeToken ? 'Verify' : 'Sign in'}
          </Button>
          {challengeToken ? (
            <Button
              variant="link"
              onClick={() => {
                setChallengeToken(null);
                setCode('');
                setError(null);
              }}
            >
              Start over
            </Button>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

export default function LoginPage() {
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Suspense>
        <LoginForm />
      </Suspense>
    </main>
  );
}
