// API tokens (tokens:manage, owner): personal read-only tokens for external research clients such
// as the Backtest Lab (docs/adr/0018-personal-api-tokens.md). The token is shown once, here, and
// never again: the server keeps only its hash.
import { type FormEvent, useCallback, useEffect, useState } from 'react';

import { type Column, LoadError, SkeletonTable, StatusLabel, Table } from '../../components/ui';
import { api, apiDelete, apiPost, errorMessage } from '../../lib/api';
import { dialog, toast } from '../../lib/feedback';
import { fmtAgo, fmtTime } from '../../lib/format';

interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  active: boolean;
}
type CreatedToken = ApiToken & { token: string };

const LIFETIMES = [7, 30, 60, 90] as const;
const MAX_ACTIVE = 5;

const tokenStatus = (t: ApiToken) =>
  t.revokedAt ? (
    <StatusLabel text="Revoked" />
  ) : !t.active ? (
    <StatusLabel dot="warning" text="Expired" />
  ) : (
    <StatusLabel dot="good" text="Active" />
  );

export default function ApiTokens() {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [created, setCreated] = useState<CreatedToken | null>(null);

  const load = useCallback(async () => {
    try {
      setTokens(await api<ApiToken[]>('auth/tokens'));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const revoke = (t: ApiToken) =>
    dialog({
      title: `Revoke "${t.name}"?`,
      body: <p>Any client using it gets 401 from its next request. This cannot be undone.</p>,
      ok: 'Revoke token',
      danger: true,
      onSubmit: async () => {
        await apiDelete(`auth/tokens/${t.id}`);
        toast(`Revoked ${t.name}.`);
      },
    }).then((done) => {
      if (done) void load();
    });

  const active = tokens?.filter((t) => t.active).length ?? 0;
  const cols: Column<ApiToken>[] = [
    {
      label: 'Token',
      render: (t) => (
        <div className="coin-text">
          <b>{t.name}</b>
          <span className="mono">{t.prefix}…</span>
        </div>
      ),
    },
    { label: 'Scope', render: (t) => t.scopes.join(', ') },
    { label: 'Status', render: tokenStatus },
    { label: 'Created', render: (t) => fmtTime(t.createdAt, { year: true }) },
    { label: 'Expires', render: (t) => fmtTime(t.expiresAt, { year: true }) },
    {
      label: 'Last used',
      render: (t) => (t.lastUsedAt ? fmtAgo(t.lastUsedAt) : <span className="muted">never</span>),
    },
    {
      label: '',
      render: (t) =>
        t.revokedAt ? null : (
          <div className="row-actions">
            <button type="button" className="btn small danger" onClick={() => void revoke(t)}>
              Revoke
            </button>
          </div>
        ),
    },
  ];

  return (
    <>
      {created ? <NewToken token={created} onDone={() => setCreated(null)} /> : null}
      <div className="panel">
        <div className="panel-head">
          <h2>Your API tokens</h2>
          <span className="hint">{tokens ? `${active} of ${MAX_ACTIVE} active` : ''}</span>
        </div>
        <div className="table-wrap">
          {error ? (
            <LoadError error={error} />
          ) : tokens ? (
            <Table cols={cols} rows={tokens} empty="No tokens yet." rowKey={(t) => t.id} />
          ) : (
            <SkeletonTable rows={2} />
          )}
        </div>
      </div>
      <div className="grid-2">
        <div className="panel">
          <div className="panel-head">
            <h2>Create a token</h2>
            <span className="hint">read-only: research:read</span>
          </div>
          <CreateForm
            disabled={active >= MAX_ACTIVE}
            onCreated={async (t) => {
              setCreated(t);
              await load();
            }}
          />
        </div>
        <div className="panel">
          <div className="panel-head">
            <h2>How a client uses it</h2>
          </div>
          <div className="stack-form">
            <p className="muted small">
              Send it as <span className="mono">Authorization: Bearer cpt_…</span> on GET requests
              over HTTPS, never in a URL. It reads only the research routes, with your current role:
              disable your account or lose the owner role and every token stops working. A browser
              client needs its origin in <span className="mono">API_TOKEN_CORS_ORIGINS</span>.
            </p>
            <pre className="mono small">
              {`curl -H "Authorization: Bearer $TOKEN" \\\n  ${window.location.origin}/api/observations/version`}
            </pre>
          </div>
        </div>
      </div>
    </>
  );
}

function NewToken({ token, onDone }: { token: CreatedToken; onDone: () => void }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token.token);
      toast('Copied. Store it like a password.');
    } catch {
      toast('Copy failed: select the token and copy it by hand.', 'error');
    }
  };
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Copy your new token now</h2>
        <span className="hint">it is not shown again</span>
      </div>
      <div className="stack-form">
        <label className="field">
          <span>
            {token.name}, expires {fmtTime(token.expiresAt, { year: true })}
          </span>
          <input
            readOnly
            className="mono"
            value={token.token}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="New API token"
          />
        </label>
        <div className="row-actions">
          <button type="button" className="btn primary" onClick={() => void copy()}>
            Copy token
          </button>
          <button type="button" className="btn" onClick={onDone}>
            I have stored it
          </button>
        </div>
      </div>
    </div>
  );
}

function CreateForm({
  disabled,
  onCreated,
}: {
  disabled: boolean;
  onCreated: (t: CreatedToken) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    setBusy(true);
    try {
      const t = await apiPost<CreatedToken>('auth/tokens', {
        name: String(fd.get('name') ?? '').trim(),
        expiresInDays: Number(fd.get('days')),
        scopes: ['research:read'],
      });
      form.reset();
      await onCreated(t);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack-form" autoComplete="off" onSubmit={submit}>
      <fieldset className="plain" disabled={busy || disabled}>
        {disabled ? (
          <p className="muted small">You have {MAX_ACTIVE} active tokens. Revoke one first.</p>
        ) : null}
        <label className="field">
          <span>Name</span>
          <input
            name="name"
            required
            maxLength={60}
            placeholder="Backtest Lab"
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>Expires after</span>
          <select name="days" defaultValue="30">
            {LIFETIMES.map((d) => (
              <option key={d} value={d}>
                {d} days
              </option>
            ))}
          </select>
        </label>
        <div className="row-actions">
          <button type="submit" className="btn primary">
            Create token
          </button>
        </div>
      </fieldset>
    </form>
  );
}
