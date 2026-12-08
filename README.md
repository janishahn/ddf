# Die drei ??? Album Viewer

A FastAPI application that displays random album covers from the "Die drei ???" series with age-based filtering.

## Features

- Shows a random *Die drei ???* episode as a cassette on a table: the cover rebuilt as a portrait J-card inside a 3D clear case, with the tape lying beside or under it
- Tape shell and case styled after the real Europa releases of the episode's era (cream, paper label, black printed shell)
- Title, episode number and year below the cassette
- "Reroll" (or Space/Enter) slides in the next episode, already preloaded; "Back" steps through recent picks
- Era filter: All · Old · Middle · New, remembered by cookie (90 days)
- "Listen" opens the episode in Apple Music

## Architecture

- **FastAPI** - JSON API and static SPA hosting
- **React + Vite** - Single-page app frontend, plain CSS
- **[dreimetadaten.de](https://dreimetadaten.de)** - Numbered episode list with curated Apple Music ids (CC BY 4.0)
- **iTunes lookup API** - Artwork and Apple Music links

## How It Works

1. On startup and then daily, the backend fetches the episode list from dreimetadaten.de. Each episode number appears once, so nothing duplicates, and unreleased episodes are left out.
2. It resolves the listed Apple Music ids in batches of 100 via the iTunes lookup API. These are the streamable editions; the old iTunes Store purchases are not. The artist's newest albums fill in ids the list doesn't have yet, such as a release from the last few days.
3. Episodes are split by release date into three buckets: Old, Middle, New.
4. The current episode is displayed with the option to reroll or filter by era, which is remembered in a cookie.

## Local Development

```bash
# Install dependencies
uv sync

# Run the backend
uvicorn main:app --reload

# In another terminal, run the frontend
cd frontend
npm run dev

# Visit http://localhost:8000
```

The Vite dev server proxies `/api` to `http://localhost:8000`.

## Production

```bash
# Build the frontend
cd frontend
npm run build

# Run the backend + static SPA
uvicorn main:app --host 0.0.0.0 --port 8000
```

## Project Structure

- `main.py` - FastAPI application and routes
- `models.py` - Pydantic data models
- `cache.py` - Disk and in-memory caching
- `dreimetadaten.py` - Episode list client
- `itunes_client.py` - iTunes lookup client
- `catalog.py` - Album catalog building and bucketing
- `analytics.py` - Usage analytics tracking
- `cookies.py` - Cookie management helpers
- `frontend/` - Vite React SPA (`src/App.tsx` UI, `src/inlay.ts` J-card reconstruction from the square cover)
- `cache/` - Cached data (albums, buckets, catalog date, analytics)
