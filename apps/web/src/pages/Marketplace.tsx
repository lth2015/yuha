import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { BGM_GENRES, type OfficialBgmItem, type OfficialBgmShopItem, type ProductView } from '@yuha/contracts';
import { apiFetch } from '../lib/api';
import { LOCALES, formatMoney } from '../lib/money';
import { CoverArt } from '../components/CoverArt';
import { PaperRecord } from '../components/PaperArt';
import { Loading } from '../components/common';
import { OfficialBgmPreview } from '../components/OfficialBgmPreview';
import { useI18n } from '../lib/i18n';
import { OFFICIAL_BGM_CATALOG, useOfficialBgmCatalog } from '../lib/official-bgm-catalog';
import { formatTime } from '../lib/player';
import { useSession } from '../lib/session';
import { catalogIntro, catalogRating, catalogTitle } from '../lib/official-bgm-copy';

/**
 * Buy, or download once bought (docs/PAYMENTS_DESIGN.md §1). Buying goes
 * through the final confirmation screen, which names the track and the
 * licence; the download is the master, signed for ten minutes.
 */
function TrackPurchase({ track, title, price }: { track: OfficialBgmShopItem; title: string; price: string | null }) {
  const { t } = useI18n();
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  if (track.licensed) {
    return (
      <div className="market-track__buy">
        <button type="button" className="btn btn--primary" disabled={state === 'busy'} onClick={async () => {
          setState('busy');
          try {
            const { url } = await apiFetch<{ url: string }>(`${OFFICIAL_BGM_CATALOG}/${track.id}/master`);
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
  if (!track.onSale || !price) return null;
  return (
    <Link className="btn btn--primary market-track__buy"
      to={`/checkout/confirm?price=official_bgm_license&track=${encodeURIComponent(track.id)}`}
      aria-label={t('market.buyTrack', { title, price })}>{t('market.buy', { price })}</Link>
  );
}

function Tracks({ query, selected, onSelect, price }: {
  query: string;
  selected: string | undefined;
  onSelect: (track: OfficialBgmItem, button: HTMLButtonElement) => void;
  price: string | null;
}) {
  const { t, lang } = useI18n();
  const { items, pending, failed, nextOffset, retry, loadMore } = useOfficialBgmCatalog<OfficialBgmShopItem>(OFFICIAL_BGM_CATALOG, query);
  const rated = items.some((track) => typeof track.rating === 'number');

  return (
    <div className="stack">
      {!items.length && pending && <Loading />}
      {!items.length && !pending && !failed && (
        <p role="status" className="market-empty">{t(query ? 'market.noMatches' : 'market.empty')}</p>
      )}
      {items.length > 0 && (
        <ul className="market-tracks" aria-label={t('market.catalog')}>
          {items.map((track) => {
            const title = catalogTitle(track, lang);
            const rating = catalogRating(track.rating);
            return (
            <li key={track.id} className={`market-track${selected === track.id ? ' is-active' : ''}`}>
              <div className="market-track__sleeve" aria-hidden="true">
                <CoverArt title={title} seed={Number.parseInt(track.id.slice(0, 8), 16)} styles={[track.genre]} size={76} />
              </div>
              <div className="market-track__text">
                <h2>{title}</h2>
                {rating && (
                  <p className="market-track__rating small" title={t('market.rating.note')}>
                    <span className="market-stars" style={{ '--rating': rating } as React.CSSProperties} aria-hidden="true" />
                    <span>{t('market.rating', { score: rating })}</span>
                  </p>
                )}
                <p className="market-track__intro small">{catalogIntro(track, lang, t)}</p>
                <ul className="market-tags" aria-label={t('market.tags')}>
                  {[t(`bgm.genre.${track.genre}`), t(`bgm.mood.${track.mood}`), t(`bgm.scenario.${track.scenario}`), ...(track.tags ?? [])]
                    .filter((tag, i, all) => all.findIndex((x) => x.toLowerCase() === tag.toLowerCase()) === i)
                    .map((tag) => <li key={tag} className="market-tag">{tag}</li>)}
                </ul>
                <span className="small muted">{formatTime(track.durationSeconds)}{track.licensed ? ` · ${t('market.licensed')}` : ''}</span>
                <TrackPurchase track={track} title={title} price={price} />
              </div>
              <button type="button" className="btn market-track__play"
                aria-pressed={selected === track.id}
                aria-label={t('market.previewTrack', { title })}
                onClick={(event) => onSelect(track, event.currentTarget)}>{t('market.preview')}</button>
            </li>
            );
          })}
        </ul>
      )}
      {rated && <p className="small muted market-rating-note">{t('market.rating.note')}</p>}
      {failed ? (
        <div className="market-empty">
          <p role="alert">{t('market.catalogError')}</p>
          <button type="button" className="btn" onClick={retry}>{t('market.retry')}</button>
        </div>
      ) : nextOffset !== null && (
        <button type="button" className="btn market-more" disabled={pending} onClick={loadMore}>
          {t(pending ? 'market.loadingMore' : 'market.more')}
        </button>
      )}
    </div>
  );
}

export default function Marketplace() {
  const { t } = useI18n();
  const { runtime, loading } = useSession();
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  const [genre, setGenre] = useState('');
  const [selected, setSelected] = useState<OfficialBgmItem | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const previewButton = useRef<HTMLButtonElement | null>(null);
  const { lang } = useI18n();
  const selling = Boolean(runtime?.features?.officialBgmSales);
  const [product, setProduct] = useState<ProductView | null>(null);
  useEffect(() => {
    if (!selling) return;
    apiFetch<{ items: ProductView[] }>('/v1/products')
      .then((r) => setProduct(r.items.find((p) => p.priceKey === 'official_bgm_license') ?? null))
      .catch(() => setProduct(null));
  }, [selling]);
  const price = product ? formatMoney(product.amountMinor, product.currency, LOCALES[lang]) : null;
  const params = new URLSearchParams();
  if (search) params.set('q', search);
  if (genre) params.set('genre', genre);
  const query = params.toString();

  return (
    <div className="market stack stack--loose">
      {/* Paper collage (product owner, 2026-11-30): a taped dusk photograph and a
          record half out of a torn sleeve, on warm paper (components/PaperArt.tsx). */}
      <header className="market-hero">
        <div className="market-hero__text">
          <p className="market-hero__kicker">{t('market.kicker')}</p>
          <h1>{t('market.catalog')}</h1>
          <p>{t('market.lede')}</p>
          {runtime?.features?.officialBgmMarketplace &&
            <p className="market-hero__note">{t(selling && price ? 'market.onSaleNote' : 'market.listeningOnly')}</p>}
        </div>
        <PaperRecord className="market-hero__art" />
      </header>
      {runtime?.features?.officialBgmMarketplace ? (
        <>
          <form className="market-filters" onSubmit={(event) => { event.preventDefault(); setSearch(text.trim()); }}>
            <label className="field">
              <span>{t('market.searchLabel')}</span>
              <input ref={searchInput} type="search" maxLength={120} value={text} placeholder={t('market.searchPlaceholder')}
                onChange={(event) => { setText(event.target.value); if (!event.target.value) setSearch(''); }} />
            </label>
            <label className="field">
              <span>{t('bgm.genre')}</span>
              <select value={genre} onChange={(event) => setGenre(event.target.value)}>
                <option value="">{t('market.allGenres')}</option>
                {BGM_GENRES.map((value) => <option key={value} value={value}>{t(`bgm.genre.${value}`)}</option>)}
              </select>
            </label>
            <button type="submit" className="btn">{t('market.search')}</button>
          </form>
          {selected && <OfficialBgmPreview key={selected.id} track={selected}
            endpoint={OFFICIAL_BGM_CATALOG} onClose={() => {
              setSelected(null);
              const focusTarget = previewButton.current?.isConnected ? previewButton.current : searchInput.current;
              focusTarget?.focus();
            }} />}
          <Tracks key={query} query={query} selected={selected?.id} price={price} onSelect={(track, button) => {
            previewButton.current = button;
            setSelected((current) => current?.id === track.id ? null : track);
          }} />
        </>
      ) : loading ? <Loading /> : <p className="market-empty">{t('market.unavailable')}</p>}
    </div>
  );
}
