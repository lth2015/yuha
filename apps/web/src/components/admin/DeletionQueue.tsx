import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { formatJst, useSession } from '../../lib/session';
import { Badge, ErrorNotice } from '../common';

type Status = 'requested' | 'verified' | 'executing' | 'executed' | 'failed' | 'cancelled';

interface Item {
  id: string;
  ticket: string;
  status: Status;
  userId: string;
  email: string | null;
  reason: string | null;
  requestedAt: string;
  verifiedAt: string | null;
  executedAt: string | null;
  failure: string | null;
}

/** The server's floor for an audited reason (`reasoned` in routes/admin.ts). */
const REASON_MIN = 5;
const OPEN: ReadonlySet<Status> = new Set(['requested', 'verified', 'executing', 'failed']);

/**
 * Account deletion requests (SEC-11), the queue nobody could see.
 *
 * `POST /v1/me/deletion-request` tells the person "deletion runs after
 * identity verification". That verification is a person here, and until this
 * panel the queue it lands in was shown to nobody (OPEN_ITEMS, "The
 * operations console renders two endpoints out of eleven"). Two steps, both
 * admin-only and both audited with a reason: confirm the requester owns the
 * account, then run the erasure — which cannot be undone, so it asks once
 * more before it goes.
 */
export function DeletionQueue() {
  const { t } = useI18n();
  const { me } = useSession();
  const isAdmin = me?.role === 'admin';
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [acting, setActing] = useState<{ id: string; step: 'verify' | 'execute'; reason: string; sure: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems((await apiFetch<{ items: Item[] }>('/v1/admin/deletions?limit=100')).items);
    } catch (err) {
      setError(err);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const submit = async () => {
    if (!acting || [...acting.reason.trim()].length < REASON_MIN) return;
    if (acting.step === 'execute' && !acting.sure) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/v1/admin/deletions/${acting.id}/${acting.step}`, {
        method: 'POST',
        body: { reason: acting.reason.trim() },
      });
      setActing(null);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const open = items?.filter((i) => OPEN.has(i.status)) ?? [];
  const closed = items?.filter((i) => !OPEN.has(i.status)) ?? [];
  const short = acting ? [...acting.reason.trim()].length < REASON_MIN : true;

  return (
    <section className="stack deletion-queue" aria-labelledby="deletion-queue-h">
      <h2 id="deletion-queue-h" style={{ fontSize: 18, margin: 0 }}>{t('admin.del.h2')}</h2>
      <p className="small muted" style={{ margin: 0 }}>{t('admin.del.note')}</p>
      <ErrorNotice error={error} />
      {items === null ? null : open.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>{t('admin.del.none')}</p>
      ) : (
        <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {open.map((d) => (
            <li key={d.id} className="panel stack" style={{ gap: 'var(--s2)' }}>
              <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--s2)' }}>
                <span className="num small">{d.ticket}</span>
                <Badge tone={d.status === 'failed' ? 'badge--danger' : 'badge--warn'}>{t(`admin.del.status.${d.status}`)}</Badge>
                <span className="small muted">{formatJst(d.requestedAt, true)}</span>
              </div>
              <div className="small" style={{ overflowWrap: 'anywhere' }}>{d.email ?? d.userId}</div>
              {d.reason && <p style={{ margin: 0, overflowWrap: 'anywhere' }}>「{d.reason}」</p>}
              {d.failure && <p className="small" style={{ margin: 0, overflowWrap: 'anywhere' }}>{t('admin.del.failure')} {d.failure}</p>}
              {isAdmin && acting?.id !== d.id && (
                <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--s2)' }}>
                  {d.status === 'requested' && (
                    <button type="button" className="btn btn--sm" onClick={() => setActing({ id: d.id, step: 'verify', reason: '', sure: false })}>
                      {t('admin.del.verify')}
                    </button>
                  )}
                  {(d.status === 'verified' || d.status === 'failed' || d.status === 'executing') && (
                    <button type="button" className="btn btn--sm btn--danger" onClick={() => setActing({ id: d.id, step: 'execute', reason: '', sure: false })}>
                      {t(d.status === 'verified' ? 'admin.del.execute' : 'admin.del.retry')}
                    </button>
                  )}
                </div>
              )}
              {isAdmin && acting?.id === d.id && (
                <form
                  className="stack"
                  style={{ gap: 'var(--s2)' }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit();
                  }}
                >
                  <label htmlFor={`del-${d.id}`} className="small">
                    {t(acting.step === 'verify' ? 'admin.del.verifyPrompt' : 'admin.del.executePrompt')}
                  </label>
                  <textarea
                    id={`del-${d.id}`}
                    rows={2}
                    maxLength={500}
                    value={acting.reason}
                    aria-describedby={`del-${d.id}-min`}
                    onChange={(e) => setActing({ ...acting, reason: e.target.value })}
                  />
                  <span id={`del-${d.id}-min`} className="small muted">{t('admin.del.reasonMin', { n: REASON_MIN })}</span>
                  {acting.step === 'execute' && (
                    <label className="issue-report__consent">
                      <input type="checkbox" checked={acting.sure} onChange={(e) => setActing({ ...acting, sure: e.target.checked })} />
                      <span>{t('admin.del.sure')}</span>
                    </label>
                  )}
                  <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--s2)' }}>
                    <button
                      type="submit"
                      className={`btn btn--sm ${acting.step === 'execute' ? 'btn--danger' : 'btn--primary'}`}
                      disabled={busy || short || (acting.step === 'execute' && !acting.sure)}
                    >
                      {t(acting.step === 'verify' ? 'admin.del.verifyConfirm' : 'admin.del.executeConfirm')}
                    </button>
                    <button type="button" className="btn btn--sm" onClick={() => setActing(null)} disabled={busy}>
                      {t('common.cancel')}
                    </button>
                  </div>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
      {!isAdmin && open.length > 0 && <p className="small muted" style={{ margin: 0 }}>{t('admin.del.adminOnly')}</p>}
      {closed.length > 0 && (
        <details>
          <summary className="small">{t('admin.del.closed', { n: closed.length })}</summary>
          <ul className="small" style={{ paddingLeft: 'var(--s4)' }}>
            {closed.map((d) => (
              <li key={d.id}>
                <span className="num">{d.ticket}</span> · {t(`admin.del.status.${d.status}`)} · {formatJst(d.executedAt ?? d.requestedAt, true)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
