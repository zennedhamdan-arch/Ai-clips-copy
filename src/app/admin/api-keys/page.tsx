"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

type ApiKeyInfo = {
  id: string;
  name: string;
  keyPrefix: string;
  disabled: boolean;
  createdAt: string;
  lastUsedAt: string | null;
};

/**
 * Admin: API keys for the external /api/v1 surface.
 * Keys are created here (the full key is shown ONCE), listed by prefix, and
 * revoked instantly. The database stores only a hash — never the key itself.
 */
export default function ApiKeysAdminPage() {
  const [password, setPassword] = useState("");
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [keys, setKeys] = useState<ApiKeyInfo[] | null>(null);
  const [name, setName] = useState("");
  const [newKey, setNewKey] = useState<ApiKeyInfo & { key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setError(null);
    const response = await fetch("/api/admin/api-keys", { cache: "no-store" });
    const result = (await response.json().catch(() => ({}))) as { keys?: ApiKeyInfo[]; error?: string };
    if (response.status === 401) {
      setAuthenticated(false);
      setKeys(null);
      return;
    }
    if (!response.ok) throw new Error(result.error || `Load failed (${response.status})`);
    setAuthenticated(true);
    setKeys(result.keys ?? []);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh().catch((err: Error) => setError(err.message)), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  async function login(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const response = await fetch("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) return setError(result.error || "Login failed.");
    setPassword("");
    setAuthenticated(true);
    await refresh();
  }

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/api-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: name.trim() }) });
      const result = (await response.json().catch(() => ({}))) as { key?: ApiKeyInfo & { key: string }; error?: string };
      if (!response.ok) throw new Error(result.error || `Create failed (${response.status})`);
      if (result.key) {
        setNewKey(result.key);
        setName("");
        setCopied(false);
      }
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    if (!window.confirm("Revoke this API key? Requests using it will fail immediately.")) return;
    setError(null);
    const response = await fetch(`/api/admin/api-keys/${id}`, { method: "DELETE" });
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) return setError(result.error || `Revoke failed (${response.status})`);
    await refresh();
  }

  if (authenticated === false) {
    return (
      <main className="mx-auto min-h-screen max-w-md p-6 pt-20 text-slate-100">
        <Link href="/" className="text-xs text-indigo-300">← ClipForge</Link>
        <form onSubmit={login} className="mt-8 space-y-4 rounded-2xl border border-white/10 bg-white/[0.03] p-6">
          <h1 className="text-xl font-bold">Admin API keys login</h1>
          <p className="text-xs text-slate-400">Enter the server-side ADMIN_PASSWORD. It is exchanged for an HttpOnly cookie and never stored in browser JavaScript.</p>
          <input autoFocus type="password" value={password} onChange={(event) => setPassword(event.target.value)} className="w-full rounded-xl border border-white/10 bg-slate-950 p-3 text-sm" placeholder="Admin password" />
          <button className="w-full rounded-xl bg-indigo-500 p-3 text-sm font-semibold">Sign in</button>
          {error ? <p className="text-xs text-red-300">{error}</p> : null}
        </form>
      </main>
    );
  }

  return (
    <main className="mx-auto min-h-screen max-w-5xl space-y-5 p-4 text-slate-100 sm:p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/" className="text-xs text-indigo-300">← ClipForge</Link>
          <h1 className="mt-1 text-2xl font-bold">API keys</h1>
          <p className="text-xs text-slate-400">Programmatic access to the external <span className="font-mono">/api/v1</span> surface</p>
        </div>
        <div className="flex gap-2">
          <Link href="/admin/storage" className="rounded-lg border border-white/10 px-3 py-2 text-xs">Storage</Link>
          <button onClick={() => void refresh()} className="rounded-lg border border-white/10 px-3 py-2 text-xs">Refresh</button>
          <button
            onClick={async () => {
              await fetch("/api/admin/login", { method: "DELETE" });
              setAuthenticated(false);
            }}
            className="rounded-lg border border-white/10 px-3 py-2 text-xs"
          >
            Sign out
          </button>
        </div>
      </header>

      {error ? <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div> : null}

      <section className="space-y-3 rounded-xl border border-white/10 bg-white/[0.03] p-4">
        <h2 className="text-sm font-semibold">Create a key</h2>
        <p className="text-xs text-slate-400">
          The key is shown <span className="font-semibold text-slate-200">once</span>. Only its SHA-256 hash is stored — if you lose it, create a new key.
          Use it as <span className="font-mono text-slate-300">Authorization: Bearer ck_…</span> on any <span className="font-mono">/api/v1</span> endpoint.
        </p>
        <div className="flex gap-2">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Key name (e.g. My other project)"
            className="min-w-0 flex-1 rounded-lg bg-slate-950 p-2.5 text-xs"
          />
          <button onClick={() => void create()} disabled={!name.trim() || busy} className="rounded-lg bg-indigo-500 px-4 py-2 text-xs font-semibold disabled:opacity-50">
            {busy ? "Creating…" : "Create key"}
          </button>
        </div>
      </section>

      {newKey ? (
        <section className="space-y-2 rounded-xl border border-emerald-400/30 bg-emerald-500/[0.06] p-4">
          <h2 className="text-sm font-semibold text-emerald-200">New key “{newKey.name}” — copy it now, it will not be shown again</h2>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded-lg bg-black/60 p-2.5 font-mono text-xs text-emerald-100">{newKey.key}</code>
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(newKey.key);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }}
              className="shrink-0 rounded-lg border border-emerald-400/40 px-3 py-2 text-xs text-emerald-200"
            >
              {copied ? "Copied ✓" : "Copy"}
            </button>
          </div>
          <button onClick={() => setNewKey(null)} className="text-xs text-slate-400 underline">Dismiss</button>
        </section>
      ) : null}

      <section className="overflow-x-auto rounded-xl border border-white/10">
        <table className="w-full min-w-[640px] text-left text-xs">
          <thead className="bg-white/5 text-slate-400">
            <tr>
              <th className="p-3">Name</th>
              <th>Prefix</th>
              <th>Created</th>
              <th>Last used</th>
              <th>Status</th>
              <th className="p-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {keys?.length ? (
              keys.map((item) => (
                <tr key={item.id} className="border-t border-white/5">
                  <td className="p-3 font-medium">{item.name}</td>
                  <td className="font-mono text-[11px] text-slate-300">{item.keyPrefix}…</td>
                  <td>{new Date(item.createdAt).toLocaleString()}</td>
                  <td>{item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString() : "never"}</td>
                  <td>
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${item.disabled ? "bg-red-500/15 text-red-300" : "bg-emerald-500/15 text-emerald-300"}`}>
                      {item.disabled ? "REVOKED" : "ACTIVE"}
                    </span>
                  </td>
                  <td className="p-3">
                    {!item.disabled ? (
                      <button onClick={() => void revoke(item.id)} className="text-red-300 hover:text-red-200">
                        Revoke
                      </button>
                    ) : (
                      <span className="text-slate-600">—</span>
                    )}
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={6} className="p-6 text-center text-slate-500">
                  {keys === null ? "Loading…" : "No API keys yet — create your first one above."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>

      <section className="rounded-xl border border-white/10 bg-white/[0.03] p-4 text-xs text-slate-400">
        <h2 className="mb-2 text-sm font-semibold text-slate-200">External API</h2>
        <ul className="list-inside list-disc space-y-1">
          <li>
            <span className="font-mono">POST /api/v1/jobs</span> — create a job (clips / movie_explainer / documentary)
          </li>
          <li>
            <span className="font-mono">GET /api/v1/jobs?limit=20</span> — list recent jobs
          </li>
          <li>
            <span className="font-mono">GET /api/v1/jobs/{`{id}`}</span> — status, progress, and result clips (playback + download URLs)
          </li>
          <li>
            <span className="font-mono">GET /api/v1/health</span> — verify your key works
          </li>
        </ul>
        <p className="mt-2">Full documentation with curl examples is in the repository README (“External API” section).</p>
      </section>
    </main>
  );
}
