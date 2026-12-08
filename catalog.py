import asyncio
import logging
import re
from datetime import date
from typing import Dict, List, Optional

import httpx

from cache import CacheManager
from dreimetadaten import fetch_series
from itunes_client import ARTIST_ID, iTunesClient
from models import Album


logger = logging.getLogger(__name__)

CATALOG_VERSION = 5
FOLGE = re.compile(r"^Folge (\d+):")


class CatalogBuilder:
    """Builds the episode catalog: numbering from dreimetadaten.de, playable editions from Apple"""

    def __init__(self, cache_manager: CacheManager, itunes_client: iTunesClient):
        self.cache_manager = cache_manager
        self.itunes_client = itunes_client
        self._lock = asyncio.Lock()
        self._refresh_state = "idle"
        self._last_album_count = len(self.cache_manager.get_albums())
        self._refresh_reason: Optional[str] = None

    async def build_catalog(self, force_refresh: bool = False) -> List[Album]:
        """Rebuild the catalog once a day (or when forced); concurrent callers share one build"""
        async with self._lock:
            today = date.today().isoformat()
            meta = self.cache_manager.get_catalog_meta()
            cached_albums = self.cache_manager.get_albums()
            if (
                not force_refresh
                and cached_albums
                and meta
                and meta["date"] == today
                and meta["version"] == CATALOG_VERSION
            ):
                return cached_albums

            self._refresh_state = "running"
            self._refresh_reason = None
            try:
                albums = await self._fetch_albums(today)
            except (httpx.HTTPError, KeyError, ValueError):
                logger.exception("Catalog refresh failed")
                self._refresh_state = "error"
                self._refresh_reason = "fetch_failed"
                return cached_albums

            if not albums:
                self._refresh_state = "error"
                self._refresh_reason = "empty"
                return cached_albums

            self.cache_manager.set_albums(albums)
            self.cache_manager.set_catalog_meta(
                today, albums[-1].episode, CATALOG_VERSION
            )
            await self._precompute_buckets(albums)
            self._refresh_state = "idle"
            self._last_album_count = len(albums)
            return albums

    async def _fetch_albums(self, today: str) -> List[Album]:
        """One album per released episode, keyed by episode number, so nothing duplicates"""
        episodes = await fetch_series(self.itunes_client.client)
        released = [e for e in episodes if e.release_date <= today]

        # Newest uploads first: covers episodes the list has no Apple id for yet, and replaced ids
        newest: Dict[int, dict] = {}
        for raw in await self.itunes_client.recent_artist_albums():
            match = FOLGE.match(raw.get("collectionName", ""))
            if match and raw.get("artistId") == ARTIST_ID:
                newest.setdefault(int(match.group(1)), raw)

        listed = await self.itunes_client.lookup_albums(
            [e.apple_music_id for e in released if e.apple_music_id]
        )

        albums = []
        for episode in released:
            raw = listed.get(episode.apple_music_id) or newest.get(episode.number)
            if raw is None or raw.get("artistId") != ARTIST_ID:
                logger.warning("No Apple Music album for Folge %d", episode.number)
                continue
            albums.append(
                Album(
                    episode=episode.number,
                    collection_id=raw["collectionId"],
                    collection_name=f"Folge {episode.number}: {episode.title}",
                    artwork_url=raw["artworkUrl100"].replace(
                        "100x100bb", "1000x1000bb"
                    ),
                    release_date=episode.release_date,
                    apple_music_url=raw["collectionViewUrl"].split("?")[0],
                    year=int(episode.release_date[:4]),
                    runtime_millis=episode.runtime_millis,
                )
            )
        albums.sort(key=lambda album: album.episode)
        return albums

    async def _precompute_buckets(self, albums: List[Album]):
        """Precompute age-based buckets: old, medium, new, all"""
        buckets = {
            "all": [album.collection_id for album in albums],
        }

        chronological_albums = sorted(albums, key=self._release_sort_key)

        n = len(chronological_albums)
        if n > 0:
            third_size = n // 3
            remainder = n % 3

            old_end = third_size + (1 if remainder > 0 else 0)
            medium_end = old_end + third_size + (1 if remainder > 1 else 0)

            old_albums = chronological_albums[:old_end]
            medium_albums = chronological_albums[old_end:medium_end]
            new_albums = chronological_albums[medium_end:]

            buckets["old"] = [album.collection_id for album in old_albums]
            buckets["medium"] = [album.collection_id for album in medium_albums]
            buckets["new"] = [album.collection_id for album in new_albums]
        else:
            buckets["old"] = []
            buckets["medium"] = []
            buckets["new"] = []

        self.cache_manager.set_buckets(buckets)

    def _release_sort_key(self, album: Album) -> str:
        """Sort key that prefers precise release dates, then year, defaults newest last"""
        if album.release_date:
            return album.release_date
        if album.year:
            return f"{album.year:04d}-12-31T23:59:59Z"
        return "9999-12-31T23:59:59Z"

    def get_buckets(self) -> Dict[str, List[int]]:
        """Get precomputed buckets"""
        return self.cache_manager.get_buckets()

    def get_refresh_status(self) -> dict[str, int | str | None]:
        """Get catalog refresh status"""
        return {
            "state": self._refresh_state,
            "last_album_count": self._last_album_count,
            "reason": self._refresh_reason,
        }

    def mark_refresh_error(self, reason: str) -> None:
        """Mark the current refresh as failed"""
        self._refresh_state = "error"
        self._refresh_reason = reason

    def get_album_by_id(self, collection_id: int) -> Optional[Album]:
        """Get album by collection ID"""
        return self.cache_manager.get_album_by_id(collection_id)
