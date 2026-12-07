import { useState, type FormEvent } from "react";

export function AdminLogin({ unavailable = false }: { unavailable?: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password, rememberMe: false }),
      });
      if (response.status === 429) {
        setMessage("Too many attempts. Wait and try again.");
        return;
      }
      if (!response.ok) {
        setMessage("Those credentials were not accepted.");
        return;
      }
      window.location.assign("/");
    } catch {
      setMessage("Sign-in failed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto grid min-h-screen max-w-md place-items-center px-4 py-10">
      <form onSubmit={onSubmit} className="w-full rounded-desk border border-line bg-surface p-6">
        <p className="font-mono text-xs tracking-widest text-gold uppercase">Shortline</p>
        <h1 className="mt-2 text-2xl font-semibold">Administrator</h1>
        <p className="mt-2 text-sm text-muted">
          One private account. There is no public registration. Paper trading stays the default.
        </p>
        {unavailable ? (
          <p className="mt-4 text-sm text-short">Private admin is misconfigured. The desk stays locked.</p>
        ) : (
          <div className="mt-5 flex flex-col gap-3">
            <label className="text-sm text-muted" htmlFor="admin-email">
              Email
              <input
                id="admin-email"
                name="email"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-desk border border-line bg-bg px-3 text-fg"
              />
            </label>
            <label className="text-sm text-muted" htmlFor="admin-password">
              Password
              <input
                id="admin-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                minLength={12}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-desk border border-line bg-bg px-3 text-fg"
              />
            </label>
            <button
              type="submit"
              disabled={pending}
              className="min-h-11 rounded-full bg-gold px-4 text-sm font-medium text-bg disabled:opacity-60"
            >
              {pending ? "Checking…" : "Sign in"}
            </button>
          </div>
        )}
        {message ? <p className="mt-4 text-sm text-short">{message}</p> : null}
      </form>
    </main>
  );
}
