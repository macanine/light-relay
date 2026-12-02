/**
 * The Light Relay brand artwork, as markup rather than as files, so its two colours follow the
 * active palette: the frame in the foreground ink and the bolt in the accent.
 */
export type BrandShape = 'wordmark' | 'mark';

export interface BrandColors {
  ink: string;
  accent: string;
}

const INK = '__INK__';
const ACCENT = '__ACCENT__';

interface BrandDrawing {
  viewBox: string;
  width: number;
  height: number;
  body: string;
}

const MARK_FRAME =
  'M 16 2 H 48 A 14 14 0 0 1 62 16 V 48 A 14 14 0 0 1 48 62 H 16 A 14 14 0 0 1 2 48 V 16 A 14 14 0 0 1 16 2 Z ' +
  'M 17 10 A 7 7 0 0 0 10 17 V 47 A 7 7 0 0 0 17 54 H 47 A 7 7 0 0 0 54 47 V 17 A 7 7 0 0 0 47 10 Z';
const MARK_BOLT = 'M 36 13 L 19 36 H 30 L 27 51 L 45 27 H 33.5 Z';

const MARK_BODY = `<path fill="${INK}" d="${MARK_FRAME}" fill-rule="evenodd"/><path fill="${ACCENT}" d="${MARK_BOLT}"/>`;

const DRAWINGS: Record<BrandShape, BrandDrawing> = {
  wordmark: {
    viewBox: '2 2 284 60',
    width: 284,
    height: 60,
    body:
      MARK_BODY +
      `<text x="78" y="45" font-size="36" font-weight="600" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" ` +
      `textLength="206" lengthAdjust="spacingAndGlyphs" fill="${INK}">Light <tspan fill="${ACCENT}">Relay</tspan></text>`,
  },
  mark: {
    viewBox: '2 2 60 60',
    width: 60,
    height: 60,
    body: MARK_BODY,
  },
};

/** The mark's two outlines as path data, for a caller that draws the mark in its own medium. */
export function brandMarkPaths(): BrandColors {
  return { ink: MARK_FRAME, accent: MARK_BOLT };
}

export function brandDrawing(shape: BrandShape): Omit<BrandDrawing, 'body'> {
  const { viewBox, width, height } = DRAWINGS[shape];
  return { viewBox, width, height };
}

export function brandMarkup(shape: BrandShape, colors: BrandColors): string {
  return DRAWINGS[shape].body.split(INK).join(colors.ink).split(ACCENT).join(colors.accent);
}

export function brandDataUri(shape: BrandShape, colors: BrandColors): string {
  const { viewBox, width, height } = brandDrawing(shape);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${width}" height="${height}">${brandMarkup(shape, colors)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
