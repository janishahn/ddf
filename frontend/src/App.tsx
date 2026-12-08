import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Play, Rewind } from "lucide-react";

import { fetchRandomAlbum, type AgeBucket, type RandomAlbumResponse } from "@/api";
import { analyseCover, composeInlay, type Inlay, type Piece } from "./inlay";

type Entry = {
  key: number;
  res: RandomAlbumResponse;
  src: string;
  number: string | null;
  title: string;
  /** The portrait J-card rebuilt from the square cover; null when the cover's layout wasn't recognised. */
  inlay: Inlay | null;
  /** 0–1: how far side A has been played, so each tape's packs look individually used. */
  played: number;
};

/** How the current pair arrived: slid in forward, slid in back, or simply there (the first pick). */
type Motion = "next" | "back" | "none";
type Leaving = { entry: Entry; motion: Motion };
type Draw = { promise: Promise<Entry>; controller: AbortController };
type LoadError = "offline" | "empty";
type Boot = { kind: "loading"; slow: boolean } | { kind: "error"; error: LoadError } | { kind: "ready" };
/** Approximates the real tape generations: early cream shells, late-80s paper labels, then black printed shells. */
type Shell = "cream" | "paper" | "black";

const ERAS: { value: AgeBucket; label: string }[] = [
  { value: "all", label: "All" },
  { value: "old", label: "Old" },
  { value: "medium", label: "Middle" },
  { value: "new", label: "New" },
];
const BUFFER = 2;
const MAX_LEAVING = 3;
const HISTORY = 30;

let entryKey = 0;

function parseName(name: string) {
  const clean = name.trim().replace(/\s+-\s+(EP|Single)$/i, "");
  const match = /^Folge\s+(\d+)\s*[:.\-–—]\s*(.+)$/i.exec(clean);
  return match ? { number: match[1], title: match[2] } : { number: null, title: clean };
}

// Many titles continue the series name ("und der Super-Papagei"); give them their subject back.
function fullTitle(title: string) {
  return /^und\s/.test(title) ? `Die drei ??? ${title}` : title;
}

function shellFor(year: number): Shell {
  if (year < 1985) return "cream";
  if (year < 1990) return "paper";
  return "black";
}

/** Cover pixels needed: the logo and painting are enlarged ~115× (mm per cover side) on the card. */
function artworkSize() {
  const mm = Math.min(window.innerWidth / 87, 6.8);
  return Math.min(1200, Math.max(600, Math.ceil((mm * window.devicePixelRatio * 115) / 100) * 100));
}

function errorKind(error: unknown): LoadError {
  return error instanceof Error && error.message === "no_albums" ? "empty" : "offline";
}

function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

async function drawEntry(age: AgeBucket | undefined, reroll: boolean, size: number, signal: AbortSignal) {
  const res = await fetchRandomAlbum(age, reroll, signal);
  const src = res.album.artwork_url.replace(/\d+x\d+(bb)?\.(jpg|png|webp)$/, `${size}x${size}bb.jpg`);
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = src;
  await image.decode();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  // Read the cover while the main thread is idle, so it never lands inside a swap animation.
  await new Promise<void>((resolve) =>
    "requestIdleCallback" in window ? requestIdleCallback(() => resolve(), { timeout: 400 }) : setTimeout(resolve, 0),
  );
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  entryKey += 1;
  return {
    key: entryKey,
    res,
    src,
    ...parseName(res.album.collection_name),
    inlay: (() => {
      const analysis = analyseCover(image);
      return analysis && composeInlay(analysis);
    })(),
    played: (res.album.collection_id % 997) / 997,
  } satisfies Entry;
}

/** A faint paper-grain tile for the table, generated once per mount (a few KB). */
function bakeNoise(): Promise<string | null> {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);
  const data = ctx.createImageData(size, size);
  for (let i = 0; i < data.data.length; i += 4) {
    const r = Math.random();
    if (r < 0.6) continue; // most pixels stay clear; the rest are a light or dark fleck
    const v = r < 0.8 ? 0 : 255;
    data.data[i] = v;
    data.data[i + 1] = v;
    data.data[i + 2] = v;
    data.data[i + 3] = 12;
  }
  ctx.putImageData(data, 0, 0);
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : null)));
}

/**
 * Contact shadows are baked once into small images: a large live box-shadow blur costs a full raster each time a new
 * pair mounts. Footprints and pads are in mm of the object and match the .kassette__shade geometry in kassette.css.
 */
const FOOTPRINTS = { case: { w: 70.4, h: 107, r: 1.2 }, tape: { w: 63.8, h: 100.4, r: 3 } } as const;
const SHADES = {
  // The tight occlusion line at rest: sharp, so it is baked at a high scale
  rest: {
    pad: 5,
    scale: 6,
    layers: [
      [0, 0.2, 0.4, 0.55],
      [0.6, 1.2, 2.4, 0.22],
    ],
  },
  // The wide, faint penumbra away from the top-left light
  wide: { pad: 18, scale: 1.5, layers: [[2, 4.5, 11, 0.16]] },
} as const;

function bakeShades(): Promise<[prop: string, url: string][]> {
  const jobs: Promise<[string, string] | null>[] = [];
  for (const [shape, { w, h, r }] of Object.entries(FOOTPRINTS)) {
    for (const [kind, { pad, scale, layers }] of Object.entries(SHADES)) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.round((w + pad * 2) * scale);
      canvas.height = Math.round((h + pad * 2) * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      // Draw the shape off the canvas and keep only its shadow. Shadow offsets and blur are in canvas pixels.
      const away = w + pad * 2;
      for (const [x, y, blur, alpha] of layers) {
        ctx.shadowColor = `rgba(30, 25, 18, ${alpha})`;
        ctx.shadowBlur = blur * scale;
        ctx.shadowOffsetX = (x + away) * scale;
        ctx.shadowOffsetY = y * scale;
        ctx.beginPath();
        ctx.roundRect((pad - away) * scale, pad * scale, w * scale, h * scale, r * scale);
        ctx.fill();
      }
      const prop = `--k-shade-${shape}-${kind}`;
      jobs.push(
        new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ? [prop, URL.createObjectURL(blob)] : null))),
      );
    }
  }
  return Promise.all(jobs).then((baked) => baked.filter((item) => item !== null));
}

function spoken(entry: Entry) {
  const number = entry.number ? `Episode ${entry.number}, ` : "";
  return `${number}${fullTitle(entry.title)}, ${entry.res.album.year}`;
}

export default function App() {
  const [current, setCurrent] = useState<Entry | null>(null);
  const [motion, setMotion] = useState<Motion>("next");
  const [leaving, setLeaving] = useState<Leaving[]>([]);
  const [history, setHistory] = useState<Entry[]>([]);
  const [age, setAge] = useState<AgeBucket | null>(null);
  const [boot, setBoot] = useState<Boot>({ kind: "loading", slow: false });
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [spaceDown, setSpaceDown] = useState(false);

  const queue = useRef<Draw[]>([]);
  const pressToken = useRef(0);
  const ageRef = useRef<AgeBucket | null>(null);
  const currentRef = useRef<Entry | null>(null);
  const sizeRef = useRef(1000);
  const pendingTimer = useRef<number | undefined>(undefined);

  const enqueue = useCallback((age: AgeBucket) => {
    const controller = new AbortController();
    const promise = drawEntry(age, true, sizeRef.current, controller.signal);
    const draw = { promise, controller };
    // A failed draw must not sit in the buffer and fail the next press too.
    promise.catch(() => {
      queue.current = queue.current.filter((d) => d !== draw);
    });
    queue.current.push(draw);
    return draw;
  }, []);

  const topUp = useCallback(() => {
    const age = ageRef.current;
    if (!age) return;
    while (queue.current.length < BUFFER) enqueue(age);
  }, [enqueue]);

  const clearQueue = useCallback(() => {
    for (const draw of queue.current) draw.controller.abort();
    queue.current = [];
  }, []);

  const show = useCallback((entry: Entry, direction: Motion) => {
    const previous = currentRef.current;
    currentRef.current = entry;
    if (previous) {
      if (direction === "next") setHistory((h) => [...h, previous].slice(-HISTORY));
      // Pairs still sliding out are pushed on by one place; by the third they are well off the table.
      setLeaving((list) =>
        [...list.filter((l) => l.entry.key !== entry.key), { entry: previous, motion: direction }].slice(-MAX_LEAVING),
      );
    }
    setMotion(previous ? direction : "none");
    setCurrent(entry);
    setAnnouncement(spoken(entry));
  }, []);

  const next = useCallback(async () => {
    const age = ageRef.current;
    if (!age) return;
    const token = ++pressToken.current;
    const draw = queue.current.shift() ?? enqueue(age);
    queue.current = queue.current.filter((d) => d !== draw);
    window.clearTimeout(pendingTimer.current);
    pendingTimer.current = window.setTimeout(() => setPending(true), 350);
    setNotice(null);
    try {
      const entry = await draw.promise;
      if (token !== pressToken.current) return;
      show(entry, "next");
      setBoot({ kind: "ready" });
    } catch (error) {
      if (isAbort(error) || token !== pressToken.current) return;
      if (currentRef.current) {
        setNotice(
          errorKind(error) === "empty"
            ? "No episodes in this era yet."
            : "Couldn’t load the next episode. Press again to retry.",
        );
      } else {
        setBoot({ kind: "error", error: errorKind(error) });
      }
    } finally {
      if (token === pressToken.current) {
        window.clearTimeout(pendingTimer.current);
        setPending(false);
        topUp();
      }
    }
  }, [enqueue, show, topUp]);

  const back = useCallback(() => {
    const previous = history.at(-1);
    if (!previous) return;
    pressToken.current += 1;
    window.clearTimeout(pendingTimer.current);
    setPending(false);
    setNotice(null);
    setHistory(history.slice(0, -1));
    show(previous, "back");
  }, [history, show]);

  const chooseAge = useCallback(
    (value: AgeBucket) => {
      if (value === ageRef.current) return;
      ageRef.current = value;
      setAge(value);
      clearQueue();
      void next();
    },
    [clearQueue, next],
  );

  const firstLoad = useCallback(
    async (signal: AbortSignal) => {
      const slowTimer = window.setTimeout(() => setBoot({ kind: "loading", slow: true }), 1500);
      try {
        const entry = await drawEntry(ageRef.current ?? undefined, false, sizeRef.current, signal);
        ageRef.current = entry.res.age;
        setAge(entry.res.age);
        show(entry, "next");
        setBoot({ kind: "ready" });
        topUp();
      } catch (error) {
        if (!isAbort(error)) setBoot({ kind: "error", error: errorKind(error) });
      } finally {
        window.clearTimeout(slowTimer);
      }
    },
    [show, topUp],
  );

  const bootController = useRef<AbortController | null>(null);

  const retryBoot = useCallback(() => {
    bootController.current?.abort();
    const controller = new AbortController();
    bootController.current = controller;
    setBoot({ kind: "loading", slow: false });
    void firstLoad(controller.signal);
  }, [firstLoad]);

  useEffect(() => {
    sizeRef.current = artworkSize();
    const controller = new AbortController();
    bootController.current = controller;
    void firstLoad(controller.signal);
    return () => {
      bootController.current?.abort();
      clearQueue();
      window.clearTimeout(pendingTimer.current);
    };
  }, [firstLoad, clearQueue]);

  const ready = current !== null;
  const primary = ready ? next : boot.kind === "error" ? retryBoot : undefined;
  const primaryRef = useRef(primary);
  useLayoutEffect(() => {
    primaryRef.current = primary;
  });

  useEffect(() => {
    function isControl(target: EventTarget | null) {
      return (
        target instanceof HTMLElement &&
        target.closest('button, a, input:not([type="radio"]), select, textarea, [contenteditable]')
      );
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== " " && event.key !== "Enter") return;
      if (event.metaKey || event.ctrlKey || event.altKey || isControl(event.target)) return;
      event.preventDefault();
      setSpaceDown(true);
      if (!event.repeat) void primaryRef.current?.();
    }
    function onKeyUp(event: KeyboardEvent) {
      if (event.key === " " || event.key === "Enter") setSpaceDown(false);
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onKeyUp as () => void);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onKeyUp as () => void);
    };
  }, []);

  const onLeft = useCallback((key: number) => {
    setLeaving((list) => list.filter((l) => l.entry.key !== key));
  }, []);

  const outgoing = leaving.filter((l) => l.entry.key !== current?.key);
  const cases = [
    // The newest pair pushed off each side is one place along the table, the one before it two, and so on. Pairs
    // keep to the side they left by, so a reversal never sends one back across the table.
    ...outgoing.map((l, i) => ({
      ...l,
      role: "leaving" as const,
      depth: outgoing.slice(i).filter((o) => o.motion === l.motion).length,
    })),
    ...(current ? [{ entry: current, motion, role: "current" as const, depth: 0 }] : []),
  ].sort((a, b) => a.entry.key - b.entry.key);

  const primaryLabel = boot.kind === "error" && !ready ? "Try again" : "Reroll";

  const rootRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let urls: string[] = [];
    let cancelled = false;
    void Promise.all([bakeNoise(), bakeShades()]).then(([noise, shades]) => {
      const baked: [string, string][] = noise ? [["--k-noise", noise], ...shades] : shades;
      urls = baked.map(([, url]) => url);
      if (cancelled) urls.forEach((url) => URL.revokeObjectURL(url));
      else for (const [prop, url] of baked) rootRef.current?.style.setProperty(prop, `url(${url})`);
    });
    return () => {
      cancelled = true;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  // The lid's reflection follows a fine pointer. Writes one custom property per frame at most.
  useEffect(() => {
    const stage = stageRef.current;
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    if (!stage || !fine.matches || prefersReducedMotion()) return;
    let frame = 0;
    let x = 0;
    const apply = () => {
      frame = 0;
      stage.style.setProperty("--k-tilt-x", x.toFixed(3));
    };
    const onMove = (event: PointerEvent) => {
      const rect = stage.getBoundingClientRect();
      x = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1));
      if (!frame) frame = requestAnimationFrame(apply);
    };
    const onLeave = () => {
      x = 0;
      if (!frame) frame = requestAnimationFrame(apply);
    };
    stage.addEventListener("pointermove", onMove);
    stage.addEventListener("pointerleave", onLeave);
    return () => {
      cancelAnimationFrame(frame);
      stage.removeEventListener("pointermove", onMove);
      stage.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  return (
    <main className="kassette" ref={rootRef}>
      <div className="kassette__stage" ref={stageRef}>
        <div className="kassette__slot">
          {cases.map((c) => (
            <Unit key={c.entry.key} entry={c.entry} role={c.role} depth={c.depth} motion={c.motion} onLeft={onLeft} />
          ))}
          {!current && <EmptyUnit boot={boot} />}
        </div>
      </div>

      <div className="kassette__caption">
        {current && (
          <div className="kassette__caption-text" key={current.key}>
            {/* The J-card already prints the title */}
            <h1 className="kassette__sr">{fullTitle(current.title)}</h1>
            {current.number && <p className="kassette__caption-title">Folge {current.number}</p>}
            <p className="kassette__caption-meta">Released {current.res.album.year}</p>
          </div>
        )}
      </div>

      <div className="kassette__controls">
        {notice && (
          <p className="kassette__notice" role="status">
            {notice}
          </p>
        )}
        <fieldset className="kassette__era" disabled={!age}>
          <legend className="kassette__sr">Era</legend>
          <div className="kassette__segments" data-age={age ?? undefined}>
            <span className="kassette__thumb" aria-hidden="true" />
            {ERAS.map((era) => (
              <label key={era.value} className="kassette__segment">
                <input
                  type="radio"
                  name="kassette-era"
                  value={era.value}
                  checked={age === era.value}
                  onChange={() => chooseAge(era.value)}
                />
                <span>{era.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="kassette__keys">
          <button
            type="button"
            className="kassette__btn kassette__btn--quiet"
            onClick={back}
            disabled={history.length === 0}
            aria-label="Previous episode"
          >
            <Rewind aria-hidden="true" />
            <span className="kassette__btn-caption">Back</span>
          </button>

          <button
            type="button"
            className="kassette__btn kassette__btn--primary"
            onClick={() => void primary?.()}
            disabled={!primary}
            data-pressed={spaceDown ? "" : undefined}
            aria-busy={pending || undefined}
          >
            {pending ? "Loading…" : primaryLabel}
          </button>

          {current ? (
            <a
              className="kassette__btn kassette__btn--quiet"
              href={current.res.album.apple_music_url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Play “${fullTitle(current.title)}” in Apple Music (opens in new tab)`}
            >
              <Play aria-hidden="true" />
              <span className="kassette__btn-caption">Listen</span>
            </a>
          ) : (
            <button
              type="button"
              className="kassette__btn kassette__btn--quiet"
              disabled
              aria-label="Play in Apple Music"
            >
              <Play aria-hidden="true" />
              <span className="kassette__btn-caption">Listen</span>
            </button>
          )}
        </div>
      </div>

      <p className="kassette__sr" aria-live="polite">
        {announcement}
      </p>
      <a className="kassette__credit" href="https://dreimetadaten.de" target="_blank" rel="noopener noreferrer">
        Episode data: dreimetadaten.de
      </a>
    </main>
  );
}

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const SLIDE_MS = 500;
/** The tape under the case starts this much later: the case drags it along. */
const TRAIL_MS = 10;
/** Friction turns a travelling pair a little; both objects turn together so the stack stays one piece. */
const TURN_IN = 1.6;
const TURN_OUT = 1.2;
const REST: Keyframe = { transform: "translate3d(0, 0, 0) rotate(0deg)" };

/**
 * A damped spring (ζ 0.8, ω 16) that starts with some velocity, like a cassette given a firm shove along the table:
 * it covers 85% of the way in 150ms, passes its spot at 250ms, runs 1.6% long and settles without wobble. Sampled
 * once into a CSS linear() easing so WAAPI can run it on the compositor; a strong ease-out where that's unsupported.
 */
const SPRING = (() => {
  const zeta = 0.8;
  const omega = 16;
  const velocity = 4; // initial velocity, in distances per second
  const damped = omega * Math.sqrt(1 - zeta * zeta);
  const steps = 50;
  const points: string[] = [];
  let landing = SLIDE_MS;
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * (SLIDE_MS / 1000);
    const x =
      1 -
      Math.exp(-zeta * omega * t) *
        (Math.cos(damped * t) + ((zeta * omega - velocity) / damped) * Math.sin(damped * t));
    if (x >= 1 && landing === SLIDE_MS) landing = t * 1000;
    points.push(i === steps ? "1" : x.toFixed(4));
  }
  const supported = typeof CSS !== "undefined" && CSS.supports("transition-timing-function", "linear(0, 1)");
  return { easing: supported ? `linear(${points.join(", ")})` : EASE_OUT, landing };
})();

function snapshot(el: Element): Keyframe {
  const { transform } = getComputedStyle(el);
  return { transform: transform === "none" ? REST.transform : transform };
}

/** How far a pair travels to be fully off the table on either side, so pairs on the move stay evenly spaced. */
function travel(unit: HTMLElement) {
  const slot = unit.parentElement?.getBoundingClientRect();
  const room = unit.closest(".kassette")?.getBoundingClientRect();
  if (!slot || !room) return window.innerWidth;
  return Math.max(room.right - slot.left, slot.right - room.left) + 48;
}

function glide(obj: HTMLElement, keyframes: Keyframe[], delay: number, fill: FillMode) {
  obj.style.willChange = "transform";
  const animation = obj.animate(keyframes, { duration: SLIDE_MS, delay, easing: SPRING.easing, fill });
  void animation.finished.then(
    () => (obj.style.willChange = ""),
    () => undefined, // cancelled: the next glide took over
  );
  return animation;
}

function trails(obj: HTMLElement) {
  return obj.classList.contains("kassette__obj--tape");
}

/** Where the pair this one pushes is now, so the incoming pair starts one full spacing behind it. */
function leadOffset(unit: HTMLElement, motion: Motion) {
  const lead = unit.parentElement?.querySelector(
    `.kassette__unit[data-role="leaving"][data-depth="1"][data-motion="${motion}"] .kassette__obj--case`,
  );
  return lead ? new DOMMatrixReadOnly(getComputedStyle(lead).transform).m41 : 0;
}

/**
 * Slide the pair in from beyond the table edge. It stays fully opaque the whole way: only transforms move. Friction
 * turns each object a little while it travels; the contact shadow seats as it slows down.
 */
function slideIn(unit: HTMLElement, motion: Motion) {
  const sign = motion === "back" ? -1 : 1;
  const start = sign * travel(unit) + leadOffset(unit, motion);
  const timers: number[] = [];
  for (const obj of unit.querySelectorAll<HTMLElement>(".kassette__obj")) {
    const isCase = obj.classList.contains("kassette__obj--case");
    const delay = trails(obj) ? TRAIL_MS : 0;
    glide(obj, [{ transform: `translate3d(${start}px, 0, 0) rotate(${sign * TURN_IN}deg)` }, REST], delay, "backwards");
    obj
      .querySelector(".kassette__shade--rest")
      ?.animate([{ opacity: 0.45 }, { opacity: 0.45, offset: 0.35 }, { opacity: 1, offset: 0.7 }], {
        duration: SLIDE_MS,
        delay,
        fill: "backwards",
      });
    if (isCase) {
      timers.push(window.setTimeout(() => navigator.vibrate?.(8), delay + SPRING.landing));
    } else {
      // Fast-forward while it travels, winding down as it settles
      for (const hub of obj.querySelectorAll(".kassette__hub")) {
        hub.animate([{ transform: "rotate(0deg)" }, { transform: `rotate(${sign * -720}deg)` }], {
          duration: 700,
          delay,
          easing: EASE_OUT,
        });
      }
    }
  }
  return () => timers.forEach((t) => window.clearTimeout(t));
}

// Memoised: a swap re-renders only the units whose role or place changed, not every tape on screen.
const Unit = memo(function Unit({
  entry,
  role,
  depth,
  motion,
  onLeft,
}: {
  entry: Entry;
  role: "current" | "leaving";
  /** 0 for the current pair, 1 for the pair just pushed off, 2 for the one before. */
  depth: number;
  motion: Motion;
  onLeft: (key: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    const unit = ref.current;
    if (!unit) return;
    const sign = motion === "back" ? -1 : 1;
    const wasMounted = mounted.current;
    mounted.current = true;
    const objs = [...unit.querySelectorAll<HTMLElement>(".kassette__obj")];

    if (prefersReducedMotion()) {
      for (const animation of unit.getAnimations({ subtree: true })) animation.cancel();
      if (role === "current") {
        if (!wasMounted && motion !== "none")
          unit.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: EASE_OUT });
        return;
      }
      // Stay fully opaque under the incoming pair until it has faded in, so the table never shows through.
      const hold = unit.animate([{ opacity: 1 }, { opacity: 1 }], { duration: 180 });
      hold.onfinish = () => onLeft(entry.key);
      return;
    }

    if (role === "current" && !wasMounted) return motion === "none" ? undefined : slideIn(unit, motion);

    // Interrupted or pushed on: every object retargets from exactly where it is now, never from the start.
    const distance = travel(unit);
    const glides = objs.map((obj) => {
      const from = snapshot(obj);
      for (const animation of obj.getAnimations()) animation.cancel();
      if (role === "current") return glide(obj, [from, REST], 0, "none");
      const to = { transform: `translate3d(${-sign * distance * depth}px, 0, 0) rotate(${-sign * TURN_OUT}deg)` };
      return glide(obj, [from, to], depth === 1 && trails(obj) ? TRAIL_MS : 0, "forwards");
    });
    if (role === "leaving") {
      void Promise.all(glides.map((g) => g.finished)).then(
        () => onLeft(entry.key),
        () => undefined,
      );
    }
  }, [role, depth, motion, entry.key, onLeft]);

  const { album } = entry.res;
  const shell = shellFor(album.year);
  return (
    <div
      ref={ref}
      className="kassette__unit"
      data-role={role}
      data-depth={depth}
      data-motion={motion}
      aria-hidden={role === "leaving" || undefined}
    >
      <Pair
        tape={<Tape shell={shell} number={entry.number} title={entry.title} year={album.year} played={entry.played} />}
        kase={<Case shell={shell} number={entry.number} title={entry.title} card={<JCard entry={entry} />} />}
      />
    </div>
  );
});

/** Case and tape, each travelling with its own contact shadows. The case lies over the tape where they meet. */
function Pair({ tape, kase }: { tape: ReactNode; kase: ReactNode }) {
  return (
    <>
      <div className="kassette__obj kassette__obj--tape">
        <span className="kassette__shade kassette__shade--wide" aria-hidden="true" />
        <span className="kassette__shade kassette__shade--rest" aria-hidden="true" />
        {tape}
      </div>
      <div className="kassette__obj kassette__obj--case">
        <span className="kassette__shade kassette__shade--wide" aria-hidden="true" />
        <span className="kassette__shade kassette__shade--rest" aria-hidden="true" />
        <span className="kassette__cast" aria-hidden="true" />
        {kase}
      </div>
    </>
  );
}

const mm = (n: number) => `calc(var(--u) * ${n.toFixed(3)})`;

/** The front panel of the J-card, composed from crops of the cover. Every crop is the same decoded image. */
function JCard({ entry }: { entry: Entry }) {
  const { inlay, src, number } = entry;
  const alt = `Cover of “${fullTitle(entry.title)}”`;
  if (!inlay) {
    // Layout not recognised: the whole cover under a printed band, still a believable card
    return (
      <div className="kassette__print-card" data-plain="">
        <div className="kassette__plain-band">
          <Logo />
          <span className="kassette__plain-title">{entry.title}</span>
        </div>
        <img className="kassette__plain-art" src={src} crossOrigin="anonymous" decoding="sync" alt={alt} />
      </div>
    );
  }
  const has = (kind: Piece["kind"]) => inlay.pieces.some((p) => p.kind === kind);
  const { numberAt } = inlay;
  return (
    <div className="kassette__print-card" style={{ backgroundColor: inlay.bg }}>
      {inlay.pieces.map((piece) => (
        <span
          key={`${piece.kind}-${piece.y}`}
          className="kassette__crop"
          data-kind={piece.kind}
          style={{
            left: mm(piece.x),
            top: mm(piece.y),
            width: mm(piece.src.w * piece.scale),
            height: mm(piece.src.h * piece.scale),
          }}
        >
          <img
            src={src}
            crossOrigin="anonymous"
            decoding="sync"
            alt={piece.kind === "painting" ? alt : ""}
            style={{
              width: mm(piece.scale),
              height: mm(piece.scale),
              left: mm(-piece.src.x * piece.scale),
              top: mm(-piece.src.y * piece.scale),
            }}
          />
        </span>
      ))}
      {!has("number") && number && (
        <span
          className="kassette__circle"
          style={{ left: mm(numberAt.x), top: mm(numberAt.y), width: mm(numberAt.w), height: mm(numberAt.h) }}
        >
          {number}
        </span>
      )}
    </div>
  );
}

function EmptyUnit({ boot }: { boot: Boot }) {
  let title = "Finding an episode…";
  let note = "";
  if (boot.kind === "loading" && boot.slow) {
    title = "Building the episode list…";
    note = "The first visit can take a minute.";
  }
  if (boot.kind === "error") {
    title = boot.error === "empty" ? "No episodes found" : "Couldn’t load an episode";
    note = boot.error === "empty" ? "Try again in a moment." : "Check your connection and try again.";
  }
  return (
    <div className="kassette__unit" data-role="current" data-state={boot.kind}>
      <Pair
        tape={<Tape shell="black" number={null} title={null} year={null} played={0.5} />}
        kase={
          <Case
            shell="black"
            number={null}
            title={null}
            card={
              <div className="kassette__print-card" data-empty="">
                <span className="kassette__marks" aria-hidden="true">
                  <span>?</span>
                  <span>?</span>
                  <span>?</span>
                </span>
                <div className="kassette__status" role={boot.kind === "error" ? "alert" : "status"}>
                  <h1 className="kassette__status-title">{title}</h1>
                  {note && <p className="kassette__note">{note}</p>}
                </div>
              </div>
            }
          />
        }
      />
    </div>
  );
}

function Logo() {
  return (
    <span className="kassette__logo">
      Die drei ?<span className="kassette__q-red">?</span>
      <span className="kassette__q-blue">?</span>
    </span>
  );
}

/**
 * Norelco case (110 × 69 × 17 mm) as a real box, seen a little from the upper left. The clear lid shows its front
 * and its top and hinge walls; through the clear margins you look into the case, down to the tray. The J-card
 * lies under the lid front and folds round into the hinge wall as the printed spine.
 */
function Case({
  shell,
  number,
  title,
  card,
}: {
  shell: Shell;
  number: string | null;
  title: string | null;
  card: ReactNode;
}) {
  return (
    <div className="kassette__case" data-tray={shell === "black" ? "clear" : "red"}>
      <div className="kassette__box">
        <div className="kassette__tray" aria-hidden="true">
          <span className="kassette__ribs" />
        </div>
        <div className="kassette__face kassette__face--right" aria-hidden="true" />
        <div className="kassette__face kassette__face--bottom" aria-hidden="true" />
        <div className="kassette__face kassette__face--top" aria-hidden="true" />
        <div className="kassette__face kassette__face--spine" aria-hidden="true">
          <div className="kassette__spine-card">
            <div className="kassette__spine-print">
              <Logo />
              {number && <span className="kassette__spine-num">{number}</span>}
              {title && <span className="kassette__spine-title">{title}</span>}
            </div>
          </div>
          <span className="kassette__knuckle" data-at="top" />
          <span className="kassette__knuckle" data-at="bottom" />
        </div>
        <div className="kassette__lid">
          <div className="kassette__jcard">{card}</div>
          <span className="kassette__glare" aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}

const LEGAL =
  "Alle Urheber- und Leistungsschutzrechte vorbehalten. Kein Verleih! Keine unerlaubte Vervielfältigung, Vermietung, Aufführung, Sendung!";

const HUBS = [28.9, 71.5] as const;
const HUB_CORE = 5.6;
const PACK_MAX = 19.5;
const SCREWS = [
  [3.6, 3.6],
  [96.8, 3.6],
  [3.6, 60.2],
  [96.8, 60.2],
  [50.2, 55.2],
] as const;

/**
 * The tape, a 12 mm shell: its face is drawn in landscape (100.4 × 63.8 mm) and laid upright with CSS, over the two
 * walls the camera sees. Hub centres, the window and the
 * head holes are cut out of the shell, so the table shows through like on a real cassette. Printing is HTML so long
 * titles can wrap.
 */
function Tape({
  shell,
  number,
  title,
  year,
  played,
}: {
  shell: Shell;
  number: string | null;
  title: string | null;
  year: number | null;
  played: number;
}) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const cut = `kassette-cut-${id}`;
  const win = `kassette-win-${id}`;
  const body = `kassette-body-${id}`;
  const edge = `kassette-edge-${id}`;
  const metal = `kassette-metal-${id}`;
  const suffix = number ? ` (${number})` : "";
  const classic = shell !== "black";

  // Tape moves from the left pack to the right one; total tape (pack area) stays constant.
  const p = 0.1 + played * 0.8;
  const span = PACK_MAX ** 2 - HUB_CORE ** 2;
  const packs = [Math.sqrt(HUB_CORE ** 2 + (1 - p) * span), Math.sqrt(HUB_CORE ** 2 + p * span)];

  return (
    <div className="kassette__tape" data-shell={shell} aria-hidden="true">
      <span className="kassette__twall kassette__twall--left" />
      <span className="kassette__twall kassette__twall--top" />
      <div className="kassette__tape-face">
        <svg className="kassette__shell" viewBox="0 0 100.4 63.8">
          <defs>
            <mask id={cut} maskUnits="userSpaceOnUse" x="0" y="0" width="100.4" height="63.8">
              <rect width="100.4" height="63.8" fill="#fff" />
              <rect x="40.2" y="23.3" width="20" height="10.4" rx="0.8" fill="#000" />
              {HUBS.map((cx) => (
                <circle key={cx} cx={cx} cy="28.5" r="3.4" fill="#000" />
              ))}
            </mask>
            <clipPath id={win}>
              <rect x="40.2" y="23.3" width="20" height="10.4" rx="0.8" />
            </clipPath>
            <linearGradient id={body} x1="0" y1="0" x2="0.35" y2="1">
              <stop className="kassette__stop-hi" offset="0" />
              <stop className="kassette__stop-mid" offset="0.5" />
              <stop className="kassette__stop-lo" offset="1" />
            </linearGradient>
            {/* Key light from the top left: lit edges catch a highlight, far edges fall into shade */}
            <linearGradient id={edge} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0.28" />
              <stop offset="0.5" stopColor="#fff" stopOpacity="0.04" />
              <stop offset="1" stopColor="#000" stopOpacity="0.45" />
            </linearGradient>
            <radialGradient id={metal} cx="0.35" cy="0.3" r="0.8">
              <stop offset="0" stopColor="#c9c7c1" />
              <stop offset="0.6" stopColor="#8a8780" />
              <stop offset="1" stopColor="#57544e" />
            </radialGradient>
          </defs>

          <g mask={`url(#${cut})`}>
            <rect x="0" y="0" width="100.4" height="63.8" rx="3" fill={`url(#${body})`} />
            <rect
              x="0.3"
              y="0.3"
              width="99.8"
              height="63.2"
              rx="2.75"
              fill="none"
              stroke={`url(#${edge})`}
              strokeWidth="0.55"
            />
            {/* Recessed label field: shaded on the lit side, caught light on the far side */}
            {shell === "paper" ? (
              <rect className="kassette__s-paper" x="4.8" y="3.6" width="90.8" height="46.6" rx="0.8" />
            ) : (
              <rect className="kassette__s-field" x="4.6" y="3.4" width="91.2" height="47" rx="1.8" />
            )}
            <rect
              className="kassette__s-field-edge"
              x="4.6"
              y="3.4"
              width="91.2"
              height="47"
              rx="1.8"
              transform="translate(-0.18 -0.18)"
            />
            <rect className="kassette__s-field-lip" x="4.6" y="3.4" width="91.2" height="47" rx="1.8" />

            <path className="kassette__s-head" d="M14.2 63.8 18.8 52.4H81.6L86.2 63.8Z" />
            <path className="kassette__s-head-lit" d="M14.4 63.6 18.9 52.5H81.5" />
            <circle className="kassette__s-slot-hole" cx="25.6" cy="58.6" r="1.5" />
            <circle className="kassette__s-slot-hole" cx="74.8" cy="58.6" r="1.5" />
            <rect className="kassette__s-slot-hole" x="34.6" y="57.3" width="2.8" height="2.6" rx="0.3" />
            <rect className="kassette__s-slot-hole" x="63" y="57.3" width="2.8" height="2.6" rx="0.3" />
            <rect className="kassette__s-slot-hole" x="7" y="0" width="5" height="1.6" />
            <rect className="kassette__s-slot-hole" x="88.4" y="0" width="5" height="1.6" />
            <rect className="kassette__s-slot-hole" x="42.2" y="61.4" width="16" height="2.4" />
            <rect className="kassette__s-tape" x="42.2" y="62.9" width="16" height="0.9" />

            <rect className="kassette__s-recess" x="18.4" y="18.3" width="63.6" height="20.6" rx="10.3" />
            <rect
              className="kassette__s-recess-edge"
              x="18.4"
              y="18.3"
              width="63.6"
              height="20.6"
              rx="10.3"
              transform="translate(-0.2 -0.2)"
            />
            {HUBS.map((cx) => (
              <circle key={cx} className="kassette__s-pit" cx={cx} cy="28.5" r="5.4" />
            ))}

            {SCREWS.map(([cx, cy]) => (
              <g key={`${cx}-${cy}`} transform={`translate(${cx} ${cy})`}>
                <circle className="kassette__s-screw-pit" r="1.3" />
                <circle r="0.95" fill={`url(#${metal})`} />
                <path className="kassette__s-cross" d="M-0.55 0H0.55M0 -0.55V0.55" />
              </g>
            ))}
          </g>

          {/* Tape packs wound round the hubs, seen through the window */}
          <g clipPath={`url(#${win})`}>
            {HUBS.map((cx, i) => (
              <g key={cx}>
                <circle className="kassette__s-pack" cx={cx} cy="28.5" r={packs[i]} />
                <circle className="kassette__s-wind" cx={cx} cy="28.5" r={packs[i] * 0.82} />
                <circle className="kassette__s-wind" cx={cx} cy="28.5" r={packs[i] * 0.6} />
              </g>
            ))}
          </g>
          <rect className="kassette__s-glass" x="40.2" y="23.3" width="20" height="10.4" rx="0.8" />
          <path className="kassette__s-glint" d="M41.2 24.4H59.2" />
          {Array.from({ length: 11 }, (_, i) => (
            <line
              key={i}
              className="kassette__s-tick"
              x1={41.4 + i * 1.76}
              x2={41.4 + i * 1.76}
              y1={i % 5 === 0 ? 31.6 : 32.3}
              y2="33.1"
            />
          ))}
          <text className="kassette__s-scale" y="35.9">
            <tspan x="41.4" textAnchor="middle">
              100
            </tspan>
            <tspan x="50.2" textAnchor="middle">
              50
            </tspan>
            <tspan x="59" textAnchor="middle">
              0
            </tspan>
          </text>
        </svg>
        {/* Hubs are their own small layers so the fast-forward spin is composited, not an SVG repaint */}
        {HUBS.map((cx) => (
          <svg
            key={cx}
            className="kassette__hub"
            viewBox="-5 -5 10 10"
            style={{ left: `calc(var(--u) * ${cx - 5})`, top: "calc(var(--u) * 23.5)" }}
          >
            <path
              className="kassette__s-hub"
              d="M0-5A5 5 0 1 1 0 5A5 5 0 1 1 0-5ZM0-3.4A3.4 3.4 0 1 0 0 3.4A3.4 3.4 0 1 0 0-3.4Z"
            />
            {[0, 60, 120, 180, 240, 300].map((deg) => (
              <rect
                key={deg}
                className="kassette__s-hub"
                x="-0.45"
                y="-3.5"
                width="0.9"
                height="0.95"
                transform={`rotate(${deg})`}
              />
            ))}
          </svg>
        ))}

        {classic ? (
          <div className="kassette__print" data-style="classic">
            <span className="kassette__europa">EUROPA</span>
            <span className="kassette__side">
              Seite
              <b>1</b>
            </span>
            <span className="kassette__ptitle">
              <b>DIE DREI ???{suffix}</b>
              {title && <span>{title.toUpperCase()}</span>}
            </span>
            <span className="kassette__studio">Eine Studio EUROPA-Produktion</span>
            <span className="kassette__stereo">STEREO</span>
          </div>
        ) : (
          <div className="kassette__print" data-style="modern">
            <span className="kassette__ptitle">
              <b>Die drei ???</b>
              {title && (
                <span>
                  {title}
                  {suffix}
                </span>
              )}
            </span>
            <span className="kassette__stereo">
              STEREO
              {year && <small>℗ {year}</small>}
            </span>
            <span className="kassette__europa">EUROPA</span>
            <span className="kassette__side">
              Seite
              <b>1</b>
            </span>
            <span className="kassette__legal">{LEGAL}</span>
          </div>
        )}
      </div>
    </div>
  );
}
