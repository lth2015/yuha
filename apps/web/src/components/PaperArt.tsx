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

/**
 * Beside the song page's lyrics: an old ribbon microphone in front of a torn
 * lilac sheet of handwritten lines, notes drifting off it (product owner,
 * 2026-12-01: the right of the lyrics panel was bare). Wide screens only.
 */
export function PaperMic({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 240 300" aria-hidden="true" focusable="false">
      <g transform="rotate(-7 120 140)">
        <path d="M40 30 H196 l-6 12 8 10 -7 14 7 12 -6 16 6 14 -7 12 7 16 -6 12 6 14 -7 14 7 12 -6 14 6 16 -7 12 V260 H40 Z" className="pa-lilac" />
        <g className="pa-ink-line">
          {[62, 84, 106, 128, 150, 172, 194, 216].map((y, i) => <path key={y} d={`M58 ${y} H${150 - (i % 3) * 22}`} />)}
        </g>
      </g>
      <g transform="rotate(6 150 160)">
        <rect x="120" y="70" width="64" height="104" rx="32" className="pa-cream" />
        <g className="pa-staff">{[92, 104, 116, 128, 140, 152].map((y) => <path key={y} d={`M126 ${y} H178`} />)}</g>
        <path d="M152 174 V214" className="pa-stick" />
        <path d="M118 214 H186" className="pa-stick" />
        <path d="M112 120 C 104 160, 118 186, 152 188 C 186 186, 200 160, 192 120" className="pa-cable" />
      </g>
      <g className="pa-ink">
        <path d="M64 268 V246 L80 242 V262" className="pa-ink-line" />
        <circle cx="61" cy="268" r="4" />
        <circle cx="77" cy="263" r="4" />
        <path d="M206 64 V48" className="pa-ink-line" />
        <circle cx="203" cy="64" r="3.4" />
      </g>
      <path d="M24 196 l3 7 7 1 -5 5 1 7 -6 -4 -6 4 1 -7 -5 -5 7 -1 z" className="pa-star" />
      <rect x="96" y="20" width="44" height="14" rx="2" className="pa-tape" transform="rotate(-10 118 27)" />
    </svg>
  );
}

/**
 * The song page's invitation: a folded card tied with a ribbon and sealed,
 * a sheet of music tucked behind it. Not the stray envelope of the 404 page:
 * this one is on its way to somebody.
 */
export function PaperInvite({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 160 130" aria-hidden="true" focusable="false">
      <g transform="rotate(8 104 52)">
        <rect x="70" y="10" width="66" height="84" rx="3" className="pa-photo" />
        <g className="pa-staff">{[30, 38, 46, 54, 62].map((y) => <path key={y} d={`M78 ${y} H128`} />)}</g>
        <path d="M96 52 V34 L110 30 V48" className="pa-ink-line" />
        <circle cx="93" cy="52" r="3.4" className="pa-ink" />
        <circle cx="107" cy="48" r="3.4" className="pa-ink" />
      </g>
      <g transform="rotate(-6 70 80)">
        <rect x="18" y="38" width="104" height="80" rx="5" className="pa-sheet" />
        <rect x="18" y="38" width="104" height="80" rx="5" className="pa-lilac" opacity=".35" />
        <path d="M18 74 H122" className="pa-ribbon" />
        <path d="M64 38 V118" className="pa-ribbon" />
        <path d="M64 74 C 52 60, 40 66, 50 76 C 40 86, 54 90, 64 74 Z" className="pa-apricot" />
        <path d="M64 74 C 76 60, 88 66, 78 76 C 88 86, 74 90, 64 74 Z" className="pa-apricot" />
        <path d="M64 77 c -3 -4 -8 -1 -5 3 l5 5 5 -5 c 3 -4 -2 -7 -5 -3 z" className="pa-seal" />
      </g>
    </svg>
  );
}

/**
 * The song page's video: a portrait frame with a dusk scene, a line of lyric
 * along the bottom and the waveform under it — what the person will hold in
 * their hand once it is made.
 */
export function PaperClip({ className = '' }: { className?: string }) {
  return (
    <svg className={`paper-art ${className}`} viewBox="0 0 160 130" aria-hidden="true" focusable="false">
      <g transform="rotate(6 92 66)">
        <rect x="58" y="6" width="68" height="118" rx="12" className="pa-phone" />
        <rect x="63" y="12" width="58" height="106" rx="8" className="pa-sheet" />
        <rect x="63" y="12" width="58" height="62" rx="8" className="pa-lilac" />
        <circle cx="98" cy="52" r="12" className="pa-sun" />
        <path d="M63 66 C 78 56, 90 62, 100 58 S 116 56, 121 60 V74 H63 Z" className="pa-apricot" />
        <path d="M70 86 H112 M76 94 H106" className="pa-ink-line" />
        <g className="clip-wave">
          {[6, 10, 14, 8, 12, 16, 9, 13, 7].map((h, i) => (
            <rect key={i} x={70 + i * 5} y={108 - h / 2} width="2.6" height={h} rx="1.3" className="pa-bar" />
          ))}
        </g>
      </g>
      <g transform="rotate(-10 40 96)">
        <rect x="16" y="74" width="42" height="42" rx="4" className="pa-photo" />
        <rect x="20" y="78" width="34" height="27" className="pa-cream" />
        <circle cx="31" cy="88" r="5" className="pa-sun" />
      </g>
      <path d="M140 30 l3 7 7 1 -5 5 1 7 -6 -4 -6 4 1 -7 -5 -5 7 -1 z" className="pa-star" />
    </svg>
  );
}

/**
 * AI background music: the video the music is for, seen through a camera's
 * viewfinder, with one object for the use chosen (product owner, 2026-11-30:
 * the right of the form was bare, and a picture of the result invites making
 * one). It follows the "use" chips, so choosing 旅行 shows a ticket and 宠物 a
 * paw; the waveform along the bottom is the soundtrack being added.
 */
const SCENE_OBJECTS: Record<string, JSX.Element> = {
  travel: (
    <g>
      <g transform="rotate(-8 190 170)">
        <rect x="120" y="120" width="150" height="80" rx="8" className="pa-sheet" />
        <path d="M228 120 V200" className="pa-perforation" />
        <path d="M138 146 H206 M138 160 H190 M138 174 H200" className="pa-ink-line" />
        <path d="M245 150 l14 6 -14 6 4 -6 z" className="pa-ink" />
      </g>
      <g transform="rotate(10 280 222)">
        <rect x="258" y="200" width="44" height="58" rx="6" className="pa-apricot" />
        <circle cx="280" cy="212" r="4" className="pa-sheet" />
        <path d="M280 200 C 276 186, 262 182, 252 186" className="pa-stem" />
      </g>
    </g>
  ),
  food: (
    <g>
      <path d="M150 170 H250 L240 245 Q238 255 228 255 H172 Q162 255 160 245 Z" className="pa-cream" />
      <path d="M250 185 C 275 185, 275 225, 246 222" className="pa-cable" />
      <ellipse cx="200" cy="170" rx="50" ry="9" className="pa-mug-top" />
      <path d="M182 150 C 172 135, 192 125, 182 108 M200 150 C 190 132, 212 122, 200 100 M218 150 C 208 135, 228 125, 218 110" className="pa-steam" />
      <ellipse cx="200" cy="262" rx="80" ry="10" className="pa-lilac" />
    </g>
  ),
  pet: (
    <g>
      <circle cx="190" cy="200" r="34" className="pa-lavender" />
      {[[150, 150], [178, 132], [210, 132], [238, 150]].map(([x, y]) => <ellipse key={x} cx={x} cy={y} rx="14" ry="17" className="pa-lavender-deep" />)}
      <circle cx="268" cy="236" r="26" className="pa-apricot" />
      <path d="M248 226 C 262 236, 276 222, 290 236 M250 248 C 266 240, 280 252, 292 244" className="pa-ink-line" />
      <path d="M268 262 C 268 280, 300 280, 312 268" className="pa-cable" />
    </g>
  ),
  vlog: (
    <g>
      <path d="M232 250 L270 290" className="pa-stick" />
      <g transform="rotate(-10 200 180)">
        <rect x="158" y="108" width="84" height="150" rx="14" className="pa-phone" />
        <rect x="166" y="122" width="68" height="112" rx="6" fill="url(#pa-scene-dusk)" />
        <circle cx="200" cy="246" r="4" className="pa-sheet" />
        <circle cx="222" cy="134" r="4" className="pa-rec" />
      </g>
    </g>
  ),
  ad: (
    <g>
      <path d="M150 160 H240 L232 262 H158 Z" className="pa-apricot" />
      <path d="M172 160 C 172 130, 218 130, 218 160" className="pa-cable" />
      <g transform="rotate(14 262 160)">
        <path d="M240 140 H292 V176 H240 L228 158 Z" className="pa-sheet" />
        <circle cx="240" cy="158" r="4" className="pa-lilac-solid" />
        <path d="M252 152 H282 M252 164 H274" className="pa-ink-line" />
      </g>
    </g>
  ),
  tech: (
    <g>
      <rect x="140" y="130" width="140" height="92" rx="8" className="pa-phone" />
      <rect x="150" y="140" width="120" height="72" rx="3" fill="url(#pa-scene-dusk)" />
      <path d="M124 222 H296 L284 236 H136 Z" className="pa-cream" />
      <path d="M176 166 h12 v20 h-12 z M196 160 h12 v26 h-12 z M216 170 h12 v16 h-12 z" className="pa-sheet" />
    </g>
  ),
  holiday: (
    <g>
      <rect x="150" y="170" width="110" height="86" rx="6" className="pa-lavender-deep" />
      <rect x="142" y="152" width="126" height="24" rx="5" className="pa-lavender" />
      <path d="M205 152 V256" className="pa-ribbon" />
      <path d="M205 152 C 180 126, 168 150, 205 152 C 242 150, 230 126, 205 152" className="pa-ribbon" />
      {[[130, 120], [290, 136], [270, 100], [150, 96]].map(([x, y], i) => <circle key={i} cx={x} cy={y} r="4" className={i % 2 ? 'pa-apricot' : 'pa-lilac-solid'} />)}
    </g>
  ),
};

export function BgmScene({ scenario, className = '' }: { scenario: string; className?: string }) {
  const corner = 'pa-viewfinder';
  return (
    <svg className={`paper-art bgm-scene ${className}`} viewBox="0 0 400 340" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pa-scene-dusk" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#a99bcf" /><stop offset=".55" stopColor="#e7a7b2" /><stop offset="1" stopColor="#f6c49b" />
        </linearGradient>
      </defs>
      <rect x="40" y="40" width="320" height="250" rx="22" className="pa-screen" />
      <path d="M40 80 V60 Q40 40 60 40 H80 M320 40 H340 Q360 40 360 60 V80 M360 250 V270 Q360 290 340 290 H320 M80 290 H60 Q40 290 40 270 V250" className={corner} />
      <circle cx="70" cy="66" r="5" className="pa-rec" />
      <path d="M82 62 h18 M82 70 h12" className="pa-ink-line" />
      <g key={scenario} className="bgm-scene__object">{SCENE_OBJECTS[scenario] ?? SCENE_OBJECTS.vlog}</g>
      <g className="bgm-scene__wave">
        {Array.from({ length: 22 }, (_, i) => {
          const h = [10, 18, 28, 16, 34, 22, 12, 26, 38, 20, 14, 30, 24, 40, 18, 28, 12, 32, 22, 16, 26, 10][i]!;
          return <rect key={i} x={76 + i * 11.6} y={318 - h / 2} width="5" height={h} rx="2.5" className="pa-bar" style={{ animationDelay: `${(i % 7) * 120}ms` }} />;
        })}
      </g>
    </svg>
  );
}
