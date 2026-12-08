import json
from pathlib import Path
from typing import Optional, Dict, Any
from pydantic import ValidationError

from models import CacheData, Album


class CacheManager:
    """Manages disk and in-memory caching for albums and buckets"""

    def __init__(self, cache_dir: str = "cache"):
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(exist_ok=True)

        # In-memory cache
        self._cache_data: Optional[CacheData] = None

        # File paths
        self.albums_file = self.cache_dir / "albums.json"
        self.buckets_file = self.cache_dir / "buckets.json"
        self.catalog_meta_file = self.cache_dir / "catalog_meta.json"
        self.analytics_file = self.cache_dir / "analytics.json"

    def load_cache(self) -> CacheData:
        """Load cache data from disk, with fallback to empty cache if files don't exist"""
        if self._cache_data is not None:
            return self._cache_data

        # Create empty cache data
        self._cache_data = CacheData()

        # Load albums
        if self.albums_file.exists():
            with open(self.albums_file, "r") as f:
                albums_data = json.load(f)
            try:
                self._cache_data.albums = [Album(**album) for album in albums_data]
            except ValidationError:
                # Written by an older catalog version; the next build replaces it
                self._cache_data.albums = []

        # Load buckets
        if self.buckets_file.exists():
            with open(self.buckets_file, "r") as f:
                self._cache_data.buckets = json.load(f)

        return self._cache_data

    def save_cache(self):
        """Save all cache data to disk"""
        if self._cache_data is None:
            return

        # Save albums
        albums_data = [album.model_dump() for album in self._cache_data.albums]
        with open(self.albums_file, "w") as f:
            json.dump(albums_data, f)

        # Save buckets
        with open(self.buckets_file, "w") as f:
            json.dump(self._cache_data.buckets, f)

    def get_albums(self) -> list[Album]:
        """Get all albums from cache"""
        return self.load_cache().albums

    def get_album_by_id(self, collection_id: int) -> Optional[Album]:
        """Get a specific album by collection_id"""
        for album in self.get_albums():
            if album.collection_id == collection_id:
                return album
        return None

    def set_albums(self, albums: list[Album]):
        """Set albums in cache"""
        cache = self.load_cache()
        cache.albums = albums
        self.save_cache()

    def get_buckets(self) -> dict:
        """Get precomputed buckets"""
        return self.load_cache().buckets

    def set_buckets(self, buckets: dict):
        """Set buckets in cache"""
        cache = self.load_cache()
        cache.buckets = buckets
        self.save_cache()

    def get_catalog_meta(self) -> Optional[Dict[str, Any]]:
        """Get the cached catalog meta"""
        if not self.catalog_meta_file.exists():
            return None

        with open(self.catalog_meta_file, "r") as f:
            return json.load(f)

    def set_catalog_meta(self, date_str: str, max_episode: int, version: int):
        """Set the cached catalog meta"""
        with open(self.catalog_meta_file, "w") as f:
            json.dump(
                {"date": date_str, "max_episode": max_episode, "version": version},
                f,
            )
