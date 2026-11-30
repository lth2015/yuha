import { useEffect, useState } from 'react';
import type { OfficialBgmLicenceView } from '@yuha/contracts';
import { apiFetch } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { OFFICIAL_BGM_CATALOG } from '../lib/official-bgm-catalog';
import { catalogTitle } from '../lib/official-bgm-copy';
import { formatJst } from '../lib/session';
import { Badge } from './common';

/**
 * The full master for a licence holder (GET /v1/marketplace/bgm/:id/master),
 * signed for ten minutes. Used in the library and in "my songs": the same
 * button wherever a licence is shown.
 */
export function BgmMasterDownload({ bgmId, title }: { bgmId: string; title: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  return (
    <div className="market-track__buy">
      <button type="button" className="btn btn--primary" disabled={state === 'busy'}
        aria-label={t('market.downloadTrack', { title })}
        onClick={async () => {
          setState('busy');
          try {
            const { url } = await apiFetch<{ url: string }>(`${OFFICIAL_BGM_CATALOG}/${bgmId}/master`);
            window.location.assign(url);
            setState('idle');
          } catch {
            setState('failed');
          }
        }}>{t(state === 'busy' ? 'market.downloading' : 'market.download')}</button>
      {state === 'failed' && <p className="small market-admin__problem" role="alert">{t('market.downloadError')}</p>}
    </div>
  );
}

/**
 * Every official BGM licence this person holds (product owner, 2026-11-30: a
 * purchase must be findable and downloadable again from the account, even
 * after the track leaves the library). Shows nothing when there are none.
 */
export function BgmLicences() {
  const { t, lang } = useI18n();
  const [items, setItems] = useState<OfficialBgmLicenceView[]>([]);
  useEffect(() => {
    apiFetch<{ items: OfficialBgmLicenceView[] }>('/v1/me/bgm-licences')
      .then((r) => setItems(r.items))
      .catch(() => setItems([]));
  }, []);
  if (!items.length) return null;
  return (
    <section className="bgm-licences" aria-labelledby="bgm-licences-title">
      <h2 id="bgm-licences-title">{t('lib.bgmLicences')}</h2>
      <p className="small muted">{t('lib.bgmLicences.note')}</p>
      <ul className="bgm-licences__list">
        {items.map((item) => {
          const title = catalogTitle(item, lang);
          return (
            <li key={item.id} className="bgm-licences__item panel">
              <div className="bgm-licences__text">
                <strong>{title}</strong>
                <span className="small muted">{t('lib.bgmLicences.since', { date: formatJst(item.licensedAt, false) })}</span>
                {!item.listed && <Badge>{t('lib.bgmLicences.unlisted')}</Badge>}
              </div>
              <BgmMasterDownload bgmId={item.id} title={title} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
