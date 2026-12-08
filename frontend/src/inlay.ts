/**
 * Rebuilds the portrait J-card of a real Europa cassette from the square digital cover.
 *
 * The square covers carry the same printed elements as the cassette inlay, laid out differently: the logo and title in
 * a black band on top, the number circle in a black column on the left, the painting as a block to
 * the lower right. A small copy of the cover is read once per album (during prefetch) to find those elements; the
 * card is then composed from crops of the full image.
 */

/** A region of the cover, in fractions of its side. */
export type Box = { x: number; y: number; w: number; h: number };

export type Analysis = {
  /** The cover's own card black, so crops sit on the card without seams. */
  bg: string;
  logo: Box;
  title: Box;
  /** Word gaps in the title line, as fractions of the cover side: where the title may break onto two lines. */
  gaps: { start: number; end: number }[];
  number: Box | null;
  painting: Box;
  /** Horizontal centre of interest inside the painting, 0–1. */
  focus: number;
};

/** A crop of the cover placed on the card, in millimetres of the 64 × 101 mm front panel. */
export type Piece = {
  kind: "logo" | "title" | "number" | "painting";
  src: Box;
  x: number;
  y: number;
  scale: number;
};
type Spot = { x: number; y: number; w: number; h: number };
export type Inlay = {
  bg: string;
  pieces: Piece[];
  numberAt: Spot;
};

export const CARD = { w: 64, h: 101 } as const;

/** Side of the analysis copy. Small enough to read in a couple of milliseconds. */
const N = 160;

export function analyseCover(image: HTMLImageElement): Analysis | null {
  const canvas = document.createElement("canvas");
  canvas.width = N;
  canvas.height = N;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, N, N);
  let px: Uint8ClampedArray;
  try {
    px = ctx.getImageData(0, 0, N, N).data;
  } catch {
    return null; // tainted: the image host stopped sending CORS headers
  }
  const at = (x: number, y: number) => (y * N + x) * 4;
  const lum = (i: number) => 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];

  // Letterboxed covers have white bars; the content starts where they end.
  const rowWhite = (y: number) => {
    let sum = 0;
    for (let x = 0; x < N; x++) sum += lum(at(x, y));
    return sum / N > 215;
  };
  const colWhite = (x: number, y0: number, y1: number) => {
    let sum = 0;
    for (let y = y0; y < y1; y++) sum += lum(at(x, y));
    return sum / (y1 - y0) > 215;
  };
  let top = 0;
  let bottom = N;
  while (top < N / 4 && rowWhite(top)) top++;
  while (bottom > N * 0.75 && rowWhite(bottom - 1)) bottom--;
  let left = 0;
  let right = N;
  while (left < N / 4 && colWhite(left, top, bottom)) left++;
  while (right > N * 0.75 && colWhite(right - 1, top, bottom)) right--;

  // The card black, sampled at the top-left corner of the content
  const samples: number[][] = [[], [], []];
  for (let y = top + 1; y < top + N * 0.05; y++) {
    for (let x = left + 1; x < left + N * 0.07; x++) {
      const i = at(x, y);
      for (let c = 0; c < 3; c++) samples[c].push(px[i + c]);
    }
  }
  const bg = samples.map((s) => s.sort((a, b) => a - b)[s.length >> 1]);
  if (Math.max(...bg) > 70) return null; // not a black card
  const off = (d: Uint8ClampedArray, i: number) =>
    Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]);
  const card = (x: number, y: number) => off(px, at(x, y)) < 54;
  const rowCard = (y: number, x0: number, x1: number) => {
    let n = 0;
    for (let x = x0; x < x1; x++) if (card(x, y)) n++;
    return n / (x1 - x0);
  };
  const colCard = (x: number, y0: number, y1: number) => {
    let n = 0;
    for (let y = y0; y < y1; y++) if (card(x, y)) n++;
    return n / (y1 - y0);
  };

  // Painting top: a clean row, then rows of colour across the painting's width. Grey pixels are type.
  const paint = (x: number, y: number) => {
    if (card(x, y)) return false;
    const i = at(x, y);
    return Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 30;
  };
  const lowY0 = Math.round(N * 0.55);
  const lowY1 = Math.round(N * 0.85);
  let probeLeft = left;
  while (probeLeft < left + N * 0.3 && colCard(probeLeft, lowY0, lowY1) > 0.6) probeLeft++;
  const rowPaint = (y: number) => {
    let n = 0;
    for (let x = probeLeft + 1; x < right - 2; x++) if (paint(x, y)) n++;
    return n / (right - 3 - probeLeft);
  };
  // Two readings, the earlier wins. Colour: a clean row, then rows of colour (a title line meets another clean row
  // soon; the painting does not). Dark paintings have little colour: a long run of rows that are not plain card.
  let byColour = -1;
  let byRun = -1;
  for (let y = Math.round(top + N * 0.13); y < top + N * 0.5 && byColour < 0; y++) {
    if (rowPaint(y - 1) > 0.08) continue;
    let mean = 0;
    let min = 1;
    for (let k = 0; k < 16; k++) {
      const f = rowPaint(y + k);
      mean += f / 16;
      min = Math.min(min, f);
    }
    if (mean > 0.25 && min > 0.08) byColour = y;
  }
  for (let y = Math.round(top + N * 0.13); y < top + N * 0.5 && byRun < 0; y++) {
    if (rowCard(y - 1, probeLeft + 1, right - 2) < 0.95) continue;
    let k = 0;
    while (k < 28 && rowCard(y + k, probeLeft + 1, right - 2) < 0.95) k++;
    if (k === 28) byRun = y;
  }
  // A reading that cuts through the title leaves a band without a whole logo and title: then try the other.
  for (const paintTop of [byRun, byColour].filter((y) => y >= 0).sort((a, b) => a - b)) {
    const found = read(paintTop);
    if (found) return found;
  }
  return null;

  function read(paintTop: number): Analysis | null {
    // Painting bottom, left and right: where the card black takes over again
    const wideX0 = Math.round(left + (right - left) * 0.35);
    const wideX1 = right - 2;
    let paintBottom = bottom;
    for (let y = bottom - 1; y > paintTop + N * 0.3; y--) {
      if (rowCard(y, wideX0, wideX1) < 0.9) {
        paintBottom = y + 1;
        break;
      }
    }
    const midY0 = Math.round(paintTop + (paintBottom - paintTop) * 0.15);
    const midY1 = Math.round(paintBottom - (paintBottom - paintTop) * 0.15);
    // Painting left: the first column that drops clearly below the plain card of the column beside it
    let paintLeft = left;
    if (colCard(left + 1, midY0, midY1) > 0.9) {
      paintLeft = -1;
      for (let x = left + 2; x < left + N * 0.35; x++) {
        const before = colCard(x - 1, midY0, midY1);
        if (before > 0.9 && colCard(x, midY0, midY1) < before - 0.12 && colCard(x + 1, midY0, midY1) < before - 0.12) {
          paintLeft = x;
          break;
        }
      }
      // No clear edge where the painting is dark: the column of the standard cover layout
      if (paintLeft < 0) paintLeft = Math.round(left + N * 0.155);
    }
    let paintRight = right;
    for (let x = right - 1; x > paintLeft + N * 0.3; x--) {
      if (colCard(x, midY0, midY1) < 0.6) {
        paintRight = x + 1;
        break;
      }
    }
    const painting = {
      x: paintLeft / N,
      y: paintTop / N,
      w: (paintRight - paintLeft) / N,
      h: (paintBottom - paintTop) / N,
    };
    if (painting.w < 0.4 || painting.h < 0.4) return null;

    // Number circle: in the left column when there is one, otherwise in the band beside the logo
    const blue = (x: number, y: number) => {
      const i = at(x, y);
      return px[i + 2] > 70 && px[i + 2] > px[i] + 45 && px[i + 1] > 40;
    };
    const column = paintLeft > left + N * 0.06;
    let number = column
      ? bounds(
          left,
          top,
          Math.min(paintLeft - 1, left + N * 0.16),
          Math.round(paintTop + (paintBottom - paintTop) * 0.3),
          blue,
        )
      : bounds(left, top, Math.round(left + N * 0.25), paintTop, blue);
    if (number && (number.w < 0.035 || number.w > 0.14 || number.h / number.w < 0.7 || number.h / number.w > 1.4)) {
      number = null;
    }

    // Band text, read at full resolution: the logo block, then the title block below it
    const textX0 = number && number.y < paintTop / N ? number.x + number.w + 0.008 : left / N;
    const band = region(image, {
      x: textX0,
      y: top / N,
      w: right / N - 0.012 - textX0,
      h: (paintTop - 2 - top) / N,
    });
    if (!band) return null;
    const ink = (x: number, y: number) => off(band.data, (y * band.w + x) * 4) > 120;
    const rows: number[] = [];
    for (let y = 0; y < band.h; y++) {
      let n = 0;
      for (let x = 0; x < band.w; x++) if (ink(x, y)) n++;
      rows.push(n);
    }
    const blocks: { y0: number; y1: number; ink: number }[] = [];
    rows.forEach((n, y) => {
      if (n < 2) return;
      const last = blocks.at(-1);
      if (last && last.y1 === y - 1) {
        last.y1 = y;
        last.ink += n;
      } else blocks.push({ y0: y, y1: y, ink: n });
    });
    if (blocks.length === 0) return null;
    // The logo is the heaviest block; a ® mark above it belongs to it, everything below is the title.
    const li = blocks.reduce((best, block, i) => (block.ink > blocks[best].ink ? i : best), 0);
    let logoRows: [number, number] = [blocks[0].y0, blocks[li].y1];
    let titleRows: [number, number];
    if (li < blocks.length - 1) {
      titleRows = [blocks[li + 1].y0, blocks.at(-1)!.y1];
    } else {
      // Logo and title touch at this size: split at the thinnest row in the block's lower half
      const [y0, y1] = logoRows;
      let split = Math.round(y0 + (y1 - y0) * 0.45);
      for (let y = split; y < y0 + (y1 - y0) * 0.8; y++) if (rows[y] < rows[split]) split = y;
      logoRows = [y0, split - 1];
      titleRows = [split + 1, y1];
    }
    const extent = (y0: number, y1: number): Box | null => {
      let x0 = -1;
      let x1 = -1;
      for (let x = 0; x < band.w; x++) {
        for (let y = y0; y <= y1; y++) {
          if (!ink(x, y)) continue;
          if (x0 < 0) x0 = x;
          x1 = x;
          break;
        }
      }
      if (x0 < 0) return null;
      const s = band.side;
      return {
        x: (band.sx + x0) / s,
        y: (band.sy + y0) / s,
        w: (x1 + 1 - x0) / s,
        h: (y1 + 1 - y0) / s,
      };
    };
    const [titleY0, titleY1] = titleRows;
    const logo = extent(...logoRows);
    const title = extent(titleY0, titleY1);
    if (!logo || !title || logo.w < 0.3 || logo.w > 0.75 || logo.h < 0.085 || title.h < 0.02)
      return null;

    // Word gaps in the title: empty column runs wider than letter spacing, relative to the type size
    const gaps: { start: number; end: number }[] = [];
    const minGap = (titleY1 - titleY0) * 0.2;
    let run = -1;
    const gx0 = Math.round(title.x * band.side) - band.sx;
    const gx1 = Math.round((title.x + title.w) * band.side) - band.sx;
    for (let x = gx0; x < gx1; x++) {
      let empty = true;
      for (let y = titleY0; y <= titleY1 && empty; y++) empty = !ink(x, y);
      if (empty && run < 0) run = x;
      if (!empty && run >= 0) {
        if (x - run >= minGap)
          gaps.push({
            start: (band.sx + run) / band.side,
            end: (band.sx + x) / band.side,
          });
        run = -1;
      }
    }

    return {
      bg: `rgb(${bg.join(" ")})`,
      logo: pad(logo, 0.006),
      title: pad(title, 0.006),
      gaps,
      number: number && pad(number, 0.004),
      painting: pad(painting, -0.004),
      focus: focusOf(px, painting),
    };
  }

  function bounds(x0: number, y0: number, x1: number, y1: number, hit: (x: number, y: number) => boolean): Box | null {
    let minX = N;
    let minY = N;
    let maxX = -1;
    let maxY = -1;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (!hit(x, y)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    return maxX < 0
      ? null
      : {
          x: minX / N,
          y: minY / N,
          w: (maxX + 1 - minX) / N,
          h: (maxY + 1 - minY) / N,
        };
  }
}

function pad(box: Box, by: number): Box {
  return { x: box.x - by, y: box.y - by, w: box.w + by * 2, h: box.h + by * 2 };
}

/** Read a region of the cover at up to 500 px per cover side: sharp enough for type, cheap to scan. */
function region(image: HTMLImageElement, box: Box) {
  const full = image.naturalWidth;
  const side = Math.min(full, 500);
  const sx = Math.max(0, Math.floor(box.x * side));
  const sy = Math.max(0, Math.floor(box.y * side));
  const w = Math.min(side - sx, Math.ceil(box.w * side));
  const h = Math.min(side - sy, Math.ceil(box.h * side));
  if (w < 1 || h < 1) return null;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const k = full / side;
  ctx.drawImage(image, sx * k, sy * k, w * k, h * k, 0, 0, w, h);
  return { data: ctx.getImageData(0, 0, w, h).data, w, h, sx, sy, side };
}

/** Where the detail is: a weighted centre of edge energy across the painting's columns. */
function focusOf(px: Uint8ClampedArray, p: Box) {
  const x0 = Math.round(p.x * N) + 1;
  const x1 = Math.round((p.x + p.w) * N) - 1;
  const y0 = Math.round(p.y * N) + 1;
  const y1 = Math.round((p.y + p.h) * N) - 1;
  let sum = 0;
  let weighted = 0;
  for (let x = x0; x < x1; x++) {
    let energy = 0;
    for (let y = y0; y < y1; y++) {
      const i = (y * N + x) * 4;
      const j = i - 4;
      const k = i - N * 4;
      for (let c = 0; c < 3; c++) energy += Math.abs(px[i + c] - px[j + c]) + Math.abs(px[i + c] - px[k + c]);
    }
    sum += energy;
    weighted += energy * (x - x0 + 0.5);
  }
  if (sum === 0) return 0.5;
  const centre = weighted / sum / (x1 - x0);
  return 0.5 + (centre - 0.5) * 0.7;
}

const MARGIN = 3.2;
const LOGO_W = 50;
const CIRCLE = 8.4;

/** Lay the found pieces out like a real Europa J-card: logo and title on top, the painting below, edge to edge. */
export function composeInlay(a: Analysis): Inlay {
  const kLogo = LOGO_W / a.logo.w;
  const logoY = MARGIN - 0.8;
  let y = logoY + a.logo.h * kLogo + 0.2;

  // Title: one line if it fits beside the number circle, otherwise broken at the word gap that balances the lines.
  const avail = CARD.w - MARGIN * 2 - CIRCLE - 1.6;
  const kMax = kLogo * 1.25;
  const oneLine = Math.min(kMax, avail / a.title.w);
  let lines: Box[] = [a.title];
  let kTitle = oneLine;
  let best = Infinity;
  for (const gap of a.gaps) {
    const first = { ...a.title, w: gap.start - a.title.x + 0.004 };
    const second = {
      ...a.title,
      x: gap.end - 0.004,
      w: a.title.x + a.title.w - gap.end + 0.004,
    };
    const widest = Math.max(first.w, second.w);
    if (widest >= best) continue;
    best = widest;
    const k = Math.min(kMax, avail / widest);
    if (k > oneLine * 1.3) {
      lines = [first, second];
      kTitle = k;
    }
  }
  const titleTop = y;
  const titles: Piece[] = [];
  for (const line of lines) {
    titles.push({
      kind: "title",
      src: line,
      x: MARGIN - 0.6,
      y,
      scale: kTitle,
    });
    y += a.title.h * kTitle - 0.2;
  }
  const titleBottom = y + 0.2;
  const numberAt = {
    x: CARD.w - MARGIN - CIRCLE,
    y: Math.max(titleTop, (titleTop + titleBottom) / 2 - CIRCLE / 2),
    w: CIRCLE,
    h: CIRCLE,
  };

  // Painting: cover-fit into the rest of the card, cropped around its centre of interest
  const paintingTop = Math.max(titleBottom, numberAt.y + CIRCLE) + 2.4;
  const aspect = CARD.w / (CARD.h - paintingTop);
  const p = a.painting;
  let src: Box;
  if (p.w / p.h > aspect) {
    const w = p.h * aspect;
    src = {
      x: p.x + Math.min(p.w - w, Math.max(0, a.focus * p.w - w / 2)),
      y: p.y,
      w,
      h: p.h,
    };
  } else {
    const h = p.w / aspect;
    src = { x: p.x, y: p.y + (p.h - h) * 0.35, w: p.w, h };
  }
  const pieces: Piece[] = [
    { kind: "painting", src, x: 0, y: paintingTop, scale: CARD.w / src.w },
    { kind: "logo", src: a.logo, x: MARGIN - 0.6, y: logoY, scale: kLogo },
    ...titles,
  ];
  if (a.number)
    pieces.push({
      kind: "number",
      src: a.number,
      x: numberAt.x,
      y: numberAt.y,
      scale: CIRCLE / a.number.w,
    });

  return { bg: a.bg, pieces, numberAt };
}
