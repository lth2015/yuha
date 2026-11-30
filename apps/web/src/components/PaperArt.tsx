/**
 * Paper-collage art (product owner, 2026-11-30, after a friend's poster: torn
 * paper, watercolour washes, lavender, a record, a staff of notes). One piece
 * per page, never the same one twice, so each screen has its own object.
 *
 * Every piece is drawn in SVG, decorative only (`aria-hidden`), and reads no
 * text: nothing here is a word a reader would miss. Colours are the ones in
 * PaperArt.css, so a piece looks the same on every page it is on.
 */
import './PaperArt.css';

/** A torn strip of paper along the bottom of a shape, as a path. */
const torn = (w: number, y: number, step = 14, depth = 5) => {
  let d = `M0 ${y}`;
  for (let x = step, i = 0; x <= w; x += step, i++) d += ` L${x} ${y + (i % 2 ? -depth : depth * 0.6)}`;
  return d;
};

function Sprig({ x, y, scale = 1, rotate = 0 }: { x: number; y: number; scale?: number; rotate?: number }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotate}) scale(${scale})`}>
      <path d="M0 120 C -1 86, 2 52, -4 8" className="pa-stem" />
      <path d="M-1 70 C -10 62, -16 64, -20 58" className="pa-stem" />
      {[[-4, 6], [3, 16], [-6, 24], [3, 34], [-5, 42], [2, 52], [-3, 60]].map(([cx, cy], i) => (
        <ellipse key={i} cx={cx} cy={cy} rx={4.2} ry={6} className={i % 2 ? 'pa-lavender' : 'pa-lavender-deep'} />
      ))}
    </g>
  );
}

function Staff({ x, y, w, notes = 4 }: { x: number; y: number; w: number; notes?: number }) {
  return (
    <g transform={`translate(${x} ${y})`} className="pa-staff">
      {[0, 6, 12, 18, 24].map((dy) => <path key={dy} d={`M0 ${dy} C ${w * 0.3} ${dy - 5}, ${w * 0.65} ${dy + 6}, ${w} ${dy - 2}`} />)}
      {Array.from({ length: notes }, (_, i) => {
        const nx = (w / (notes + 1)) * (i + 1);
        const ny = [14, 8, 18, 4, 12][i % 5]!;
        return (
          <g key={i}>
            <ellipse cx={nx} cy={ny} rx={3.4} ry={2.5} transform={`rotate(-20 ${nx} ${ny})`} className="pa-ink" />
            <path d={`M${nx + 3} ${ny} V${ny - 14}`} className="pa-ink-line" />
          </g>
        );
      })}
    </g>
  );
}

/** Home: headphones resting on a torn sheet, lavender and a line of notes, as on the poster. */
export function PaperHeadphones({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 360 300" aria-hidden="true" focusable="false">
      <path d={`${torn(300, 70)} L300 250 L0 250 Z`} transform="translate(40 20) rotate(-4)" className="pa-sheet" />
      <path d={`${torn(260, 40, 12, 4)} L260 120 L0 120 Z`} transform="translate(90 150) rotate(3)" className="pa-lilac" />
      <Staff x={120} y={110} w={200} notes={5} />
      <Sprig x={58} y={140} scale={1.1} rotate={-12} />
      {/* The headband, then each ear cup: a cream shell with a lilac cushion. */}
      <path d="M118 210 C 112 120, 262 108, 268 196" className="pa-band" />
      <path d="M118 210 C 112 120, 262 108, 268 196" className="pa-band-inner" />
      <g transform="rotate(-8 128 222)">
        <ellipse cx="128" cy="222" rx="30" ry="38" className="pa-shell" />
        <ellipse cx="140" cy="222" rx="18" ry="30" className="pa-cushion" />
      </g>
      <g transform="rotate(10 262 210)">
        <ellipse cx="262" cy="210" rx="30" ry="38" className="pa-shell" />
        <ellipse cx="250" cy="210" rx="18" ry="30" className="pa-cushion" />
      </g>
      <path d="M128 258 C 140 290, 220 300, 300 276" className="pa-cable" />
    </svg>
  );
}

/** The BGM library: a taped dusk photograph, and a record half out of a torn sleeve. */
export function PaperRecord({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 360 260" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pa-dusk" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#a99bcf" /><stop offset=".45" stopColor="#e7a7b2" /><stop offset=".62" stopColor="#f6c49b" />
          <stop offset=".63" stopColor="#8f80b8" /><stop offset="1" stopColor="#6e5c86" />
        </linearGradient>
        <radialGradient id="pa-groove">
          <stop offset=".14" stopColor="#f2b48e" /><stop offset=".15" stopColor="#3a2f45" /><stop offset=".17" stopColor="#3a2f45" />
          <stop offset=".18" stopColor="#2e2638" /><stop offset="1" stopColor="#3d3349" />
        </radialGradient>
      </defs>
      <g transform="rotate(6 270 110)">
        <rect x="200" y="10" width="140" height="176" className="pa-photo" />
        <rect x="210" y="20" width="120" height="132" fill="url(#pa-dusk)" />
        <circle cx="285" cy="98" r="11" className="pa-sun" />
        <rect x="244" y="0" width="52" height="18" className="pa-tape" />
      </g>
      <Sprig x={34} y={20} scale={0.95} rotate={-14} />
      <circle cx="150" cy="150" r="88" fill="url(#pa-groove)" className="pa-record" />
      {[30, 46, 62, 76].map((r) => <circle key={r} cx="150" cy="150" r={r} className="pa-groove-line" />)}
      <path d={`${torn(200, 186, 12, 4)} L200 270 L0 270 Z`} transform="translate(20 0)" className="pa-sleeve" />
      <Staff x={200} y={214} w={150} notes={4} />
    </svg>
  );
}

/** My songs: a cassette with a hand-lined label, taped on. */
export function PaperCassette({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 130 90" aria-hidden="true" focusable="false">
      <g transform="rotate(-6 65 45)">
        <rect x="8" y="12" width="114" height="72" rx="8" className="pa-cassette" />
        <rect x="18" y="20" width="94" height="34" rx="3" className="pa-label" />
        <path d="M26 30 H84 M26 38 H70" className="pa-ink-line" />
        <rect x="34" y="58" width="62" height="18" rx="9" className="pa-window" />
        <circle cx="48" cy="67" r="6" className="pa-reel" />
        <circle cx="82" cy="67" r="6" className="pa-reel" />
        <rect x="88" y="4" width="34" height="13" className="pa-tape" transform="rotate(18 105 10)" />
      </g>
    </svg>
  );
}

/** Create: a torn notebook page with ruled lines, a pencil and a paper clip. */
export function PaperNotebook({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 140 100" aria-hidden="true" focusable="false">
      <g transform="rotate(4 70 50)">
        <path d={`${torn(98, 0, 8, 3)} L98 82 L0 82 Z`} transform="translate(14 12)" className="pa-sheet" />
        {[32, 44, 56, 68, 80].map((y) => <path key={y} d={`M18 ${y} H108`} className="pa-rule" />)}
        <path d="M30 20 V92" className="pa-margin" />
        <path d="M38 41 C 50 34, 62 46, 76 38" className="pa-ink-line" />
        <path d="M24 12 C 22 2, 34 2, 33 12 V30 C 33 36, 26 36, 26 30 V14" className="pa-clip" />
      </g>
      <g transform="rotate(-32 110 70)">
        <rect x="76" y="64" width="58" height="9" rx="2" className="pa-pencil" />
        <path d="M134 64 L144 68.5 L134 73 Z" className="pa-cream" />
        <path d="M141 67.4 L144 68.5 L141 69.6 Z" className="pa-ink" />
        <rect x="70" y="64" width="7" height="9" rx="2" className="pa-eraser" />
      </g>
    </svg>
  );
}

/** Pricing: two concert tickets, perforated, one laid over the other. */
export function PaperTickets({ className = '' }: { className?: string }) {
  const ticket = (fill: string) => (
    <>
      <path d="M0 6 Q0 0 6 0 H134 Q140 0 140 6 V22 A8 8 0 0 0 140 38 V54 Q140 60 134 60 H6 Q0 60 0 54 V38 A8 8 0 0 0 0 22 Z" className={fill} />
      <path d="M104 6 V54" className="pa-perforation" />
      <path d="M18 20 H84 M18 30 H70" className="pa-ink-line" />
      <path d="M120 22 l3 6 6 1 -4.5 4 1 6 -5.5-3 -5.5 3 1-6 -4.5-4 6-1 Z" className="pa-star" />
    </>
  );
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 220 110" aria-hidden="true" focusable="false">
      <g transform="translate(14 30) rotate(-8)">{ticket('pa-lilac-solid')}</g>
      <g transform="translate(66 22) rotate(6)">{ticket('pa-apricot')}</g>
    </svg>
  );
}

/** Not found: a letter that went astray, with a music-note stamp. */
export function PaperEnvelope({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 160 110" aria-hidden="true" focusable="false">
      <g transform="rotate(-5 80 55)">
        <rect x="12" y="20" width="136" height="82" rx="4" className="pa-sheet" />
        <path d="M12 22 L80 66 L148 22" className="pa-fold" />
        <rect x="112" y="28" width="28" height="32" className="pa-stamp" />
        <rect x="116" y="32" width="20" height="24" className="pa-lilac-solid" />
        <path d="M128 50 V38 L134 36 V46" className="pa-ink-line" />
        <circle cx="125.5" cy="50" r="2.6" className="pa-ink" />
        <circle cx="131.5" cy="46" r="2.6" className="pa-ink" />
        <circle cx="80" cy="66" r="9" className="pa-seal" />
      </g>
    </svg>
  );
}
