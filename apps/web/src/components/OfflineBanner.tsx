import { useI18n } from '../lib/i18n';
import { useOnline } from '../lib/online';

/**
 * One app-level notice while the device has no network. Sticky, so it is in
 * view wherever the page is scrolled; a status, so a screen reader hears it
 * once when the connection drops. It goes away by itself when the browser
 * reports the network back.
 */
export function OfflineBanner() {
  const online = useOnline();
  const { t } = useI18n();
  return (
    <div className="offline-banner" role="status" aria-live="polite">
      {!online && (
        <div className="alert alert--warn">
          <div className="alert__title">{t('offline.title')}</div>
          <p className="alert__next">{t('offline.next')}</p>
        </div>
      )}
    </div>
  );
}
